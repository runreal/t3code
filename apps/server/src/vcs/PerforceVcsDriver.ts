import type { OpenedFile } from "@rip4/p4";
import type { VcsStatusLocalResult, VcsWorkspaceStatus } from "@t3tools/contracts/git";
import type {
  ReviewDiffFileStat,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { VcsRepositoryDetectionError, VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ContentDiffStore from "./contentDiffStore.ts";
import * as PerforceConnections from "./PerforceConnections.ts";
import * as VcsDriver from "./VcsDriver.ts";

// A reconcile can open a whole game's content; the list still shows files past these limits.
const MAX_COMPARED_FILES = 1_000;
const MAX_COMPARED_FILE_BYTES = 1024 * 1024;
const PRINT_BATCH = 50;
const STATUS_MAX_FILES = 1_000;
const PATCH_MAX_BYTES = 120_000;
const FILE_PATCH_MAX_BYTES = 1024 * 1024;
const CACHED_REVISIONS = 5_000;
// The reads of one file each that follow a file list are of the same state of the workspace.
const SNAPSHOT_REUSE_MS = 60_000;

const ADDS = new Set(["add", "branch", "move/add", "import"]);
const DELETES = new Set(["delete", "move/delete", "purge", "archive"]);
const BINARY_TYPE = /^(?:[a-z]*binary|tempobj|apple|resource|uresource|xtempobj)\b/;

interface Snapshot {
  readonly takenAt: number;
  readonly root: string;
  readonly trees: ContentDiffStore.ContentTrees;
  /** Open files that were not compared. */
  readonly uncompared: ReadonlyArray<string>;
}

/** `//client/dir/a%40b.txt` as `dir/a@b.txt`; null for a path outside the workspace. */
function workspaceRelativePath(clientFile: string, client: string): string | null {
  const prefix = `//${client}/`;
  if (!clientFile.startsWith(prefix)) return null;
  const encoded: Readonly<Record<string, string>> = { "23": "#", "25": "%", "2A": "*", "40": "@" };
  const relative = clientFile
    .slice(prefix.length)
    .replace(/%(23|25|2A|40)/giu, (whole, code: string) => encoded[code.toUpperCase()] ?? whole);
  // One path per line and per NUL-terminated record; `..` cannot come from a client view.
  return relative === "" || /[\0\r\n]/.test(relative) || relative.split("/").includes("..")
    ? null
    : relative;
}

export const makeVcsDriver = Effect.fn("PerforceVcsDriver.make")(function* () {
  const connections = yield* PerforceConnections.PerforceConnections;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ContentDiffStore.make("perforce");
  const locks = yield* KeyedLock.make<string>();
  // Submitted revisions never change; least recently used first.
  const revisions = new Map<string, ContentDiffStore.ContentId>();
  const snapshots = new Map<string, Snapshot>();

  const rememberRevision = (key: string, id: ContentDiffStore.ContentId) => {
    revisions.delete(key);
    revisions.set(key, id);
    if (revisions.size > CACHED_REVISIONS) revisions.delete(revisions.keys().next().value!);
  };

  const openWorkspace = Effect.fn("PerforceVcsDriver.openWorkspace")(function* (cwd: string) {
    const workspace = yield* connections.workspace(cwd);
    const real = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
    const [folder, root] = yield* Effect.all([real(cwd), real(workspace.root)]);
    const relative = path.relative(root, folder);
    // P4CLIENT can come from the environment and name a workspace somewhere else.
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new PerforceConnections.PerforceError({
        operation: "openWorkspace",
        cwd,
        problem: "no-workspace",
      });
    }
    return { ...workspace, root };
  });

  /** Placeholder content for a file that is not read: Git reports a NUL as a binary change. */
  const placeholder = (identity: string) => new TextEncoder().encode(`\0${identity}\n`);

  const compare = Effect.fn("PerforceVcsDriver.compare")(function* (
    workspace: PerforceConnections.PerforceWorkspace,
    opened: ReadonlyArray<OpenedFile>,
  ) {
    const files = opened.flatMap((file) => {
      const relative = workspaceRelativePath(file.clientFile, workspace.name);
      return relative === null ? [] : [{ file, relative }];
    });
    const compared = files.slice(0, MAX_COMPARED_FILES);

    const locals = yield* Effect.forEach(
      compared,
      ({ file, relative }) =>
        DELETES.has(file.action)
          ? Effect.succeed(null)
          : fileSystem.stat(path.join(workspace.root, relative)).pipe(
              Effect.map((info) => (info.type === "File" ? info : null)),
              Effect.orElseSucceed(() => null),
            ),
      { concurrency: 16 },
    );
    const skipped = compared.map(
      ({ file }, index) =>
        BINARY_TYPE.test(file.type) || Number(locals[index]?.size ?? 0) > MAX_COMPARED_FILE_BYTES,
    );
    const baseKeys = compared.map(({ file }) =>
      ADDS.has(file.action) || typeof file.haveRev !== "number"
        ? null
        : `${file.depotFile}#${file.haveRev}`,
    );

    const missing = [
      ...new Set(
        baseKeys.flatMap((key, index) =>
          key === null || skipped[index] || revisions.has(key) ? [] : [key],
        ),
      ),
    ];
    for (let at = 0; at < missing.length; at += PRINT_BATCH) {
      const batch = missing.slice(at, at + PRINT_BATCH);
      const printed = yield* workspace.run("print", (p4) => p4.print(batch));
      const ids = yield* store.addContents(printed.map((file) => file.content));
      printed.forEach((file, index) =>
        rememberRevision(`${file.depotFile}#${file.rev}`, ids[index]!),
      );
    }

    // Both sides of a file that is not compared, so that it still shows as changed.
    const placeholders = yield* store.addContents(
      compared.flatMap(({ file }, index) =>
        skipped[index]
          ? [
              placeholder(baseKeys[index] ?? ""),
              placeholder(
                `${file.clientFile} ${locals[index]?.size} ${Option.getOrUndefined(locals[index]?.mtime ?? Option.none())?.getTime()}`,
              ),
            ]
          : [],
      ),
    );
    const readable = compared.flatMap(({ relative }, index) =>
      skipped[index] || locals[index] === null ? [] : [path.join(workspace.root, relative)],
    );
    const localIds = yield* store.addFiles(readable);

    let nextPlaceholder = 0;
    let nextLocal = 0;
    const changes = compared.map(({ relative }, index): ContentDiffStore.ContentChange => {
      const key = baseKeys[index]!;
      const hasLocal = locals[index] !== null;
      if (skipped[index]) {
        const before = placeholders[nextPlaceholder++]!;
        const after = placeholders[nextPlaceholder++]!;
        return {
          path: relative,
          before: key === null ? null : before,
          after: hasLocal ? after : null,
        };
      }
      return {
        path: relative,
        before: key === null ? null : (revisions.get(key) ?? null),
        after: hasLocal ? localIds[nextLocal++]! : null,
      };
    });
    return {
      trees: yield* store.trees(changes),
      uncompared: files.slice(MAX_COMPARED_FILES).map(({ relative }) => relative),
    };
  });

  const takeSnapshot = Effect.fn("PerforceVcsDriver.takeSnapshot")(function* (cwd: string) {
    const workspace = yield* openWorkspace(cwd);
    const opened = yield* workspace.run("opened", (p4) => p4.opened());
    const snapshot: Snapshot = {
      takenAt: yield* Effect.clockWith((clock) => clock.currentTimeMillis),
      root: workspace.root,
      ...(yield* compare(workspace, opened)),
    };
    snapshots.set(cwd, snapshot);
    return { workspace, snapshot };
  });

  const snapshotForFile = Effect.fn("PerforceVcsDriver.snapshotForFile")(function* (cwd: string) {
    const recent = snapshots.get(cwd);
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (recent !== undefined && now - recent.takenAt < SNAPSHOT_REUSE_MS) return recent;
    return (yield* takeSnapshot(cwd)).snapshot;
  });

  const listChanged = Effect.fn("PerforceVcsDriver.listChanged")(function* (
    snapshot: Snapshot,
    ignoreWhitespace: boolean,
  ) {
    const files = yield* store.changedFiles(snapshot.trees, ignoreWhitespace);
    return [
      ...files,
      ...snapshot.uncompared.map((name): ReviewDiffFileStat => ({
        path: name,
        previousPath: null,
        additions: 0,
        deletions: 0,
      })),
    ];
  });

  const localStatus: VcsDriver.VcsWorkspaceOps["localStatus"] = Effect.fn(
    "PerforceVcsDriver.localStatus",
  )(
    function* (cwd) {
      const { workspace, snapshot } = yield* locks.withLock(cwd, takeSnapshot(cwd));
      const files = yield* listChanged(snapshot, false);
      const sum = (key: "additions" | "deletions") =>
        files.reduce((total, file) => total + file[key], 0);
      return statusOf(
        {
          kind: "perforce",
          name: workspace.name,
          ...(workspace.stream === null ? {} : { stream: workspace.stream }),
          ...(workspace.server === null ? {} : { server: workspace.server }),
        },
        {
          rootPath: workspace.root,
          files: files.slice(0, STATUS_MAX_FILES).map((file) => ({
            path: file.path,
            insertions: file.additions,
            deletions: file.deletions,
          })),
          fileCount: files.length,
          // Edits that keep the counts still change what a diff shows.
          filesDigest: `${snapshot.trees.before}:${snapshot.trees.after}:${files.length}`,
          insertions: sum("additions"),
          deletions: sum("deletions"),
        },
      );
    },
    Effect.catchTags({
      // A status says what is wrong instead of failing: the user has to sign in, not to retry.
      PerforceError: (error) =>
        Effect.logDebug("Perforce status unavailable", error).pipe(
          Effect.as(
            statusOf(
              { kind: "perforce", problem: error.problem },
              { files: [], insertions: 0, deletions: 0 },
            ),
          ),
        ),
    }),
    Effect.scoped,
    Effect.catchTags({ PlatformError: Effect.die }),
  );

  const reviewError =
    (operation: string, cwd: string) => (cause: PerforceConnections.PerforceError) =>
      new VcsRepositoryDetectionError({ operation, cwd, detail: cause.message, cause });

  const getReviewDiffPreview: VcsDriver.VcsWorkspaceOps["getReviewDiffPreview"] = Effect.fn(
    "PerforceVcsDriver.getReviewDiffPreview",
  )(
    function* (input) {
      const result = (sources: ReadonlyArray<ReviewDiffPreviewSource>) =>
        Effect.map(DateTime.now, (generatedAt): ReviewDiffPreviewResult => ({
          cwd: input.cwd,
          generatedAt,
          sources,
        }));
      const requested = input.files ?? (input.file ? [input.file] : undefined);
      const kind = requested?.[0]?.sourceKind ?? input.sourceKind ?? "working-tree";
      // There is no branch to compare with and no commit to show.
      if (input.commitSha !== undefined || kind !== "working-tree") return yield* result([]);

      const ignoreWhitespace = input.ignoreWhitespace ?? false;
      const snapshot = yield* locks.withLock(
        input.cwd,
        requested === undefined
          ? Effect.map(takeSnapshot(input.cwd), (taken) => taken.snapshot)
          : snapshotForFile(input.cwd),
      );
      const all = yield* listChanged(snapshot, ignoreWhitespace);
      const identity = `${snapshot.trees.before}:${snapshot.trees.after}:${ignoreWhitespace}`;
      const source = (
        files: ReadonlyArray<ReviewDiffFileStat>,
        patch: { readonly stdout: string; readonly stdoutTruncated: boolean } | null,
        name: string,
      ): ReviewDiffPreviewSource => ({
        id: "working-tree",
        kind: "working-tree",
        title: "Opened files",
        baseRef: null,
        headRef: null,
        diff: patch?.stdout ?? "",
        diffHash: `${identity}:${patch === null}:${name}`,
        truncated: patch?.stdoutTruncated ?? false,
        ...(patch === null ? { patchesDeferred: true } : {}),
        files: input.includeFileFingerprints
          ? files
          : files.map(({ fingerprint: _fingerprint, ...file }) => file),
      });
      const readPatch = (files: ReadonlyArray<ReviewDiffFileStat>, maxOutputBytes: number) =>
        store.patch(snapshot.trees, {
          ignoreWhitespace,
          maxOutputBytes,
          paths: files.flatMap((file) => [
            file.path,
            ...(file.previousPath === null ? [] : [file.previousPath]),
          ]),
        });

      if (requested === undefined) {
        const patch = input.metadataOnly ? null : yield* readPatch([], PATCH_MAX_BYTES);
        return yield* result([source(all, patch, "")]);
      }
      const byPath = new Map(all.map((file) => [file.path, file]));
      const sources = yield* Effect.forEach(
        requested,
        Effect.fnUntraced(function* ({ path: name }) {
          const file = byPath.get(name);
          const files = file === undefined ? [] : [file];
          const patch =
            file === undefined || snapshot.uncompared.includes(name)
              ? { stdout: "", stdoutTruncated: false }
              : yield* readPatch(files, FILE_PATCH_MAX_BYTES);
          return source(files, patch, name);
        }),
        { concurrency: 4 },
      );
      return yield* result(sources);
    },
    (effect, input) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchTags({
          PerforceError: (error) =>
            Effect.fail(reviewError("PerforceVcsDriver.getReviewDiffPreview", input.cwd)(error)),
          PlatformError: Effect.die,
        }),
      ),
  );

  const getReviewDiffFileContents: VcsDriver.VcsWorkspaceOps["getReviewDiffFileContents"] =
    Effect.fn("PerforceVcsDriver.getReviewDiffFileContents")(
      function* (input) {
        const snapshot = yield* locks.withLock(input.cwd, snapshotForFile(input.cwd));
        const read = (tree: string, name: string) =>
          store.read(tree, name, MAX_COMPARED_FILE_BYTES).pipe(Effect.map(({ stdout }) => stdout));
        const [oldContents, newContents] = yield* Effect.all(
          [
            input.changeType === "new"
              ? Effect.succeed("")
              : read(snapshot.trees.before, input.oldPath),
            input.changeType === "deleted"
              ? Effect.succeed("")
              : read(snapshot.trees.after, input.newPath),
          ],
          { concurrency: 2 },
        );
        return { oldContents, newContents };
      },
      (effect, input) =>
        effect.pipe(
          Effect.scoped,
          Effect.catchTags({
            PerforceError: (error) =>
              Effect.fail(
                reviewError("PerforceVcsDriver.getReviewDiffFileContents", input.cwd)(error),
              ),
            PlatformError: Effect.die,
          }),
        ),
    );

  const unsupported = (operation: string) => () =>
    Effect.fail(
      new VcsUnsupportedOperationError({
        operation: `PerforceVcsDriver.${operation}`,
        kind: "perforce",
        detail: "Perforce workspaces do not support this yet.",
      }),
    );
  const freshness = Effect.map(DateTime.now, (observedAt) => ({
    source: "live-local" as const,
    observedAt,
    expiresAt: Option.none(),
  }));

  return VcsDriver.VcsDriver.of({
    execute: unsupported("execute"),
    checkpoints: {
      captureCheckpoint: unsupported("captureCheckpoint"),
      resolveCleanHead: unsupported("resolveCleanHead"),
      captureHeadCheckpoint: unsupported("captureHeadCheckpoint"),
      hasCheckpointRef: unsupported("hasCheckpointRef"),
      copyCheckpointRef: unsupported("copyCheckpointRef"),
      copyCheckpointRefIfUnchanged: unsupported("copyCheckpointRefIfUnchanged"),
      restoreCheckpoint: unsupported("restoreCheckpoint"),
      saveIndex: () => Effect.succeed(Effect.void),
      diffCheckpoints: unsupported("diffCheckpoints"),
      listAuthoredPaths: unsupported("listAuthoredPaths"),
      deleteCheckpointRefs: unsupported("deleteCheckpointRefs"),
    },
    workspace: { localStatus, getReviewDiffPreview, getReviewDiffFileContents },
    // `.t3code/vcs.json` names Perforce, so no server has to confirm it. The status then reports a
    // missing sign-in or workspace; "no repository" would hide the reason.
    detectRepository: Effect.fn("PerforceVcsDriver.detectRepository")((cwd) =>
      Effect.map(freshness, (observed) => ({
        kind: "perforce" as const,
        rootPath: cwd,
        metadataPath: null,
        freshness: observed,
      })),
    ),
    isInsideWorkTree: Effect.fn("PerforceVcsDriver.isInsideWorkTree")(() => Effect.succeed(true)),
    listWorkspaceFiles: unsupported("listWorkspaceFiles"),
    listRemotes: Effect.fn("PerforceVcsDriver.listRemotes")(() =>
      Effect.map(freshness, (observed) => ({ remotes: [], freshness: observed })),
    ),
    filterIgnoredPaths: Effect.fn("PerforceVcsDriver.filterIgnoredPaths")(
      function* (cwd, relativePaths) {
        const p4 = yield* Effect.promise(() => import("@rip4/p4"));
        const rules = new Map<string, Awaited<ReturnType<typeof p4.loadP4IgnoreRules>>>();
        const kept: string[] = [];
        for (const name of relativePaths) {
          const file = path.resolve(cwd, name);
          const folder = path.dirname(file);
          let applied = rules.get(folder);
          if (applied === undefined) {
            applied = yield* Effect.promise(() => p4.loadP4IgnoreRules(folder));
            rules.set(folder, applied);
          }
          if (!p4.matchP4Ignore(file, applied).ignored) kept.push(name);
        }
        return kept;
      },
    ),
    initRepository: unsupported("initRepository"),
  });
});

function statusOf(
  workspace: VcsWorkspaceStatus,
  workingTree: VcsStatusLocalResult["workingTree"],
): VcsStatusLocalResult {
  return {
    isRepo: false,
    workspace,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: workingTree.files.length > 0,
    workingTree,
  };
}
