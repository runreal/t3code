import { VcsRepositoryDetectionError, VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import type { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ContentDiffStore from "./contentDiffStore.ts";
import type * as PerforceConnections from "./PerforceConnections.ts";
import { findLooseFiles } from "./perforceLooseFiles.ts";
import * as WorkspaceFiles from "./perforceWorkspaceFiles.ts";
import { loadP4 } from "./rip4.ts";
import * as VcsDriver from "./VcsDriver.ts";

// Files past this one are recorded by size and time, so that they still show as changed.
const MAX_READ_FILES = 1_000;
const MAX_LOOSE_FILES = 1_000;
const MAX_SUBMITTED_CHANGES = 20;
const MAX_SUBMITTED_FILES = 1_000;
// A turn waits for the first checkpoint of its thread, which has five seconds in all.
const FIRST_WALK_MS = 2_000;
const TURN_WALK_MS = 20_000;
// An edit this soon before a read can leave a file's size and time as they were.
const RACY_MS = 2_000;
const STATE_MAX_BYTES = 32 * 1024 * 1024;
const STATE_PATH = "state.json";
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

const NullableString = Schema.NullOr(Schema.String);
const CheckpointEntry = Schema.Struct({
  path: Schema.String,
  /** The file in the workspace; null when it was not there. */
  local: NullableString,
  size: Schema.Number,
  mtimeMs: Schema.Number,
  /** The depot revision it had before it was opened or changed; null when it was new. */
  baseKey: NullableString,
  base: NullableString,
  /** The contents only stand for a size and time; later checkpoints have to do the same. */
  isUnread: Schema.Boolean,
});
type CheckpointEntry = typeof CheckpointEntry.Type;

/**
 * What a turn can have changed: the open files, the ones changed without `p4 edit`, and every file
 * an earlier checkpoint of the thread holds. All others are as the depot has them.
 */
const CheckpointState = Schema.Struct({
  version: Schema.Literal(1),
  takenAt: Schema.Number,
  /** Whether every file that was changed without `p4 edit` is listed. */
  hasLooseFiles: Schema.Boolean,
  /** The newest submitted change on the server. */
  change: Schema.Number,
  /** Whose revisions the entries name; absent from an earlier version. */
  server: Schema.optionalKey(Schema.String),
  /** Two spellings of a name are one file; absent from an earlier version. */
  ignoresCase: Schema.optionalKey(Schema.Boolean),
  entries: Schema.Array(CheckpointEntry),
});
type CheckpointState = typeof CheckpointState.Type;
const CheckpointStateJson = Schema.fromJsonString(CheckpointState);
const encodeState = Schema.encodeEffect(CheckpointStateJson);
const decodeState = Schema.decodeUnknownEffect(CheckpointStateJson);

/**
 * The folder whose private Git repository has the checkpoints of threads that work in `cwd`. The
 * repository is its `.git`: the server's Git refuses to discover a bare one.
 */
export const checkpointRepositoryPath = Effect.fn("PerforceCheckpoints.checkpointRepositoryPath")(
  function* (stateDir: string, cwd: string) {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(path.resolve(cwd)))
      .pipe(Effect.orDie);
    return path.join(stateDir, "perforce-checkpoints", Hex.encode(hash).slice(0, 32));
  },
);

/** Pairs two checkpoints. A file only one of them holds was as the depot has it in the other. */
function pairCheckpoints(
  from: Pick<CheckpointState, "takenAt" | "entries">,
  to: Pick<CheckpointState, "entries" | "ignoresCase">,
): ReadonlyArray<ContentDiffStore.ContentChange> {
  const key = (name: string) =>
    WorkspaceFiles.nameKey({ ignoresCase: to.ignoresCase ?? false }, name);
  const before = new Map(from.entries.map((entry) => [key(entry.path), entry]));
  const after = new Map(to.entries.map((entry) => [key(entry.path), entry]));
  return [...new Set([...before.keys(), ...after.keys()])].map((name) => {
    const old = before.get(name);
    const now = after.get(name);
    const { path } = (now ?? old)!;
    if (old !== undefined) return { path, before: old.local, after: now ? now.local : old.base };
    // `p4 edit` alone leaves the time as it was, so the content is what the turn started with.
    const isOnlyOpened =
      now!.baseKey !== null && now!.local !== null && now!.mtimeMs < from.takenAt - RACY_MS;
    return { path, before: isOnlyOpened ? now!.local : now!.base, after: now!.local };
  });
}

export const make = Effect.fn("PerforceCheckpoints.make")(function* () {
  const context = yield* Effect.context<
    Path.Path | Digest.Digest | Effect.Services<ReturnType<typeof ContentDiffStore.make>>
  >();
  const path = yield* Path.Path;
  // Optional only so bare registry test harnesses build; the server always provides it.
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const openWorkspace = yield* WorkspaceFiles.makeOpenWorkspace;
  const locks = yield* KeyedLock.make<string>();

  const makeStore = Effect.fn("PerforceCheckpoints.makeStore")(function* (cwd: string) {
    const store = yield* ContentDiffStore.make({
      label: "perforce-checkpoint",
      keepIn: path.join(
        yield* checkpointRepositoryPath(Option.getOrThrow(config).stateDir, cwd),
        ".git",
      ),
    });
    return { store, reader: yield* WorkspaceFiles.makeReader(store), cleanedAt: 0 };
  });
  const stores = new Map<string, Effect.Success<ReturnType<typeof makeStore>>>();

  /** Runs with the folder's store, one at a time: cleaning up must not meet a capture. */
  const withStore = <A, E, R>(
    cwd: string,
    use: (opened: Effect.Success<ReturnType<typeof makeStore>>) => Effect.Effect<A, E, R>,
  ) => {
    const key = path.resolve(cwd);
    return locks.withLock(
      key,
      Effect.gen(function* () {
        let opened = stores.get(key);
        if (opened === undefined) {
          opened = yield* makeStore(cwd).pipe(Effect.provideContext(context));
          stores.set(key, opened);
        }
        return yield* use(opened);
      }),
    );
  };

  const readState = Effect.fn("PerforceCheckpoints.readState")(function* (
    store: ContentDiffStore.ContentDiffStore,
    commit: string,
  ) {
    const { stdout } = yield* store.read(commit, STATE_PATH, STATE_MAX_BYTES);
    return yield* decodeState(stdout);
  });

  const isInside = (folder: string, file: string) => folder === "" || file.startsWith(`${folder}/`);

  /** Files that were opened and submitted since `change`, as they were before. */
  const submittedSince = Effect.fn("PerforceCheckpoints.submittedSince")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
    change: number,
  ) {
    // `-e` starts at a change number; a `//...@>` path would make the server read every revision.
    const { records: changes } = yield* workspace.run("changes", (p4) =>
      p4.run("changes", [
        "-s",
        "submitted",
        "-c",
        workspace.name,
        "-m",
        String(MAX_SUBMITTED_CHANGES),
        "-e",
        String(change + 1),
      ]),
    );
    const first = new Map<
      string,
      { depotFile: string; baseKey: string | null; type: string; isDeleted: boolean }
    >();
    // Newest first. A file submitted twice started as the first of them found it.
    for (const { change: number } of changes) {
      const { files } = yield* workspace.run("describe", (p4) => p4.describe(Number(number)));
      for (const { depotFile, action, rev, type } of files) {
        const key = WorkspaceFiles.nameKey(workspace, depotFile);
        const latest = first.get(key);
        first.set(key, {
          depotFile,
          baseKey:
            WorkspaceFiles.isAdd(action) || typeof rev !== "number" || rev < 2
              ? null
              : `${depotFile}#${rev - 1}`,
          type,
          isDeleted: latest?.isDeleted ?? WorkspaceFiles.isDelete(action),
        });
      }
    }
    const submitted = [...first.values()].slice(0, MAX_SUBMITTED_FILES);
    if (submitted.length === 0) return [];
    const { where } = loadP4();
    const mappings = yield* Effect.forEach(
      WorkspaceFiles.batches(submitted.map(({ depotFile }) => depotFile)),
      (batch) => workspace.run("where", (p4) => where(p4, batch)),
    );
    return mappings.flat().flatMap((mapping): ReadonlyArray<WorkspaceFiles.WorkspaceFile> => {
      const file = first.get(WorkspaceFiles.nameKey(workspace, mapping.depotFile));
      const name = WorkspaceFiles.workspaceRelativePath(mapping.clientFile, workspace.name);
      return mapping.excluded || file === undefined || name === null
        ? []
        : [
            {
              path: name,
              baseKey: file.baseKey,
              hasLocal: !file.isDeleted,
              isUnread: WorkspaceFiles.isBinary(file.type),
            },
          ];
    });
  });

  /** Files changed without `p4 edit`; null when they cannot be told from the synced ones. */
  const looseFiles = Effect.fn("PerforceCheckpoints.looseFiles")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
    input: VcsDriver.VcsCaptureCheckpointInput,
    previous: CheckpointState | null,
    listed: ReadonlySet<string>,
  ) {
    const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
    const { Options: options } = yield* workspace.run("client", (p4) => p4.clientSpec());
    const isAllWrite = options.includes("allwrite");
    // Everything can be written to in such a workspace, so only the time tells what a turn changed.
    const isByTime = isAllWrite || previous?.hasLooseFiles === false;
    if (isByTime && previous === null) return null;
    // Some file systems keep whole seconds only.
    const since = isByTime ? previous!.takenAt - RACY_MS : null;
    const found = yield* findLooseFiles({
      folder: workspace.folder,
      excluded: new Set(
        (input.excludePaths ?? []).map((name) => path.join(workspace.folder, name)),
      ),
      since,
      timeLimitMs: previous === null ? FIRST_WALK_MS : TURN_WALK_MS,
      maxFiles: MAX_LOOSE_FILES,
    });
    if (found === null) {
      yield* Effect.logInfo("Perforce checkpoint covers open files only", { cwd: input.cwd });
      return null;
    }
    const names = found
      .map((file) => path.relative(workspace.root, file).split(path.sep).join("/"))
      .filter((name) => !listed.has(key(name)) && !/[\r\n]/.test(name));
    const synced = new Map<string, WorkspaceFiles.WorkspaceFile>();
    for (const batch of WorkspaceFiles.batches(
      names
        .filter(WorkspaceFiles.isNameable)
        .map((name) => WorkspaceFiles.clientPath(name, workspace.name)),
    )) {
      for (const stat of yield* workspace.run("fstat", (p4) => p4.fstat([...batch]))) {
        const file = WorkspaceFiles.describeSynced(stat, workspace);
        if (file !== null) synced.set(key(file.path), file);
      }
    }
    return {
      isComplete: since === null,
      files: names.map(
        (name): WorkspaceFiles.WorkspaceFile =>
          synced.get(key(name)) ?? { path: name, baseKey: null, hasLocal: true, isUnread: false },
      ),
    };
  });

  const takeState = Effect.fn("PerforceCheckpoints.takeState")(function* (
    input: VcsDriver.VcsCaptureCheckpointInput,
    reader: Effect.Success<ReturnType<typeof WorkspaceFiles.makeReader>>,
    previous: CheckpointState | null,
  ) {
    const takenAt = yield* Clock.currentTimeMillis;
    const workspace = yield* openWorkspace(input.cwd);
    const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
    if (previous !== null && previous.server === (workspace.server ?? "")) {
      for (const { baseKey, base, isUnread, size } of previous.entries) {
        // A file that was not read has a placeholder for its revision.
        if (baseKey === null || base === null || isUnread || WorkspaceFiles.isTooLarge(size))
          continue;
        reader.remember(workspace, baseKey, base);
      }
    }
    const folder = path.relative(workspace.root, workspace.folder).split(path.sep).join("/");
    const excluded = (input.excludePaths ?? []).map((name) =>
      folder === "" ? name : `${folder}/${name}`,
    );
    const isCovered = (name: string) =>
      isInside(key(folder), key(name)) &&
      !excluded.some((other) => isInside(key(other), key(name)));

    // Read before the files, so that a change submitted meanwhile is the next turn's too.
    const [newest] = yield* workspace.run("changes", (p4) =>
      p4.changes({ status: "submitted", max: 1, longDescriptions: false }),
    );
    const change = newest?.change ?? 0;
    const earlier = new Map(previous?.entries.map((entry) => [key(entry.path), entry]));
    const files = new Map<string, WorkspaceFiles.WorkspaceFile>();
    const list = (file: WorkspaceFiles.WorkspaceFile | null) => {
      if (file !== null && isCovered(file.path) && !files.has(key(file.path))) {
        files.set(key(file.path), file);
      }
    };
    for (const file of yield* workspace.run("opened", (p4) => p4.opened())) {
      list(WorkspaceFiles.describeOpened(file, workspace));
    }
    for (const entry of earlier.values()) {
      list({
        path: entry.path,
        baseKey: entry.baseKey,
        hasLocal: true,
        isUnread: entry.isUnread,
      });
    }
    if (previous !== null && change > previous.change) {
      const submitted = yield* submittedSince(workspace, previous.change).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Perforce checkpoint leaves out submitted files", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
      submitted.forEach(list);
    }
    const loose = yield* looseFiles(workspace, input, previous, new Set(files.keys()));
    loose?.files.forEach(list);

    const listed = [...files.values()].map((file, index): WorkspaceFiles.WorkspaceFile => {
      const entry = earlier.get(key(file.path));
      return {
        ...file,
        isUnread: file.isUnread || entry?.isUnread === true || index >= MAX_READ_FILES,
        known:
          entry !== undefined && previous !== null && entry.mtimeMs < previous.takenAt - RACY_MS
            ? entry
            : undefined,
      };
    });
    const contents = yield* reader.read(workspace, listed);
    return {
      version: 1,
      takenAt,
      hasLooseFiles: loose?.isComplete ?? false,
      change,
      server: workspace.server ?? "",
      ignoresCase: workspace.ignoresCase,
      entries: listed.map(({ path: name, baseKey, isUnread }, index): CheckpointEntry => ({
        path: name,
        baseKey,
        isUnread,
        ...contents[index]!,
      })),
    } satisfies CheckpointState;
  });

  const failure = (operation: string, cwd: string) => (cause: { readonly message: string }) =>
    new VcsRepositoryDetectionError({
      operation: `PerforceCheckpoints.${operation}`,
      cwd,
      detail: cause.message,
      cause,
    });
  /** Everything but Git's own errors, which callers already tell apart. */
  const mapErrors =
    (operation: string, cwd: string) =>
    <A, E extends { readonly _tag: string; readonly message: string }, R>(
      effect: Effect.Effect<A, E | PerforceConnections.PerforceError, R>,
    ) =>
      effect.pipe(
        Effect.mapError((error) =>
          error._tag.startsWith("Vcs")
            ? (error as Extract<E, { readonly _tag: `Vcs${string}` }>)
            : failure(operation, cwd)(error),
        ),
      );
  const unsupported = (operation: string) => () =>
    Effect.fail(
      new VcsUnsupportedOperationError({
        operation: `PerforceCheckpoints.${operation}`,
        kind: "perforce",
        detail: "Perforce workspaces do not support this yet.",
      }),
    );

  const captureCheckpoint: VcsDriver.VcsCheckpointOps["captureCheckpoint"] = Effect.fn(
    "PerforceCheckpoints.captureCheckpoint",
  )(
    function* (input) {
      return yield* withStore(
        input.cwd,
        Effect.fnUntraced(function* (opened) {
          const { store, reader } = opened;
          // Storage cleanup deletes contents that no checkpoint holds any more, so only what the
          // previous checkpoint holds is known to be there.
          reader.forget();
          const previousCommit =
            input.previousCheckpointRef === undefined
              ? null
              : yield* store.resolveCommit(input.previousCheckpointRef);
          const previous = previousCommit === null ? null : yield* readState(store, previousCommit);
          const state = yield* takeState(input, reader, previous);
          const [stateId] = yield* store.addContents([
            new TextEncoder().encode(yield* encodeState(state)),
          ]);
          const kept = new Set(
            state.entries.flatMap(({ base, local }) => [base, local]).filter((id) => id !== null),
          );
          const commit = yield* store.addCommit(input.checkpointRef, [
            [STATE_PATH, stateId!],
            ...[...kept].map((id) => [`contents/${id}`, id] as const),
          ]);
          if (previousCommit === null || previous === null) return null;

          const trees = yield* store.trees(pairCheckpoints(previous, state));
          // After a turn nobody waits for the capture, unlike a thread's first one.
          if (state.takenAt - opened.cleanedAt > CLEANUP_INTERVAL_MS) {
            opened.cleanedAt = state.takenAt;
            yield* store.collectGarbage.pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Perforce checkpoint cleanup failed", { cause }),
              ),
            );
          }
          return {
            from: previousCommit,
            to: commit,
            fromCapturedAt: String(Math.floor(previous.takenAt / 1_000)),
            startHead: "",
            endHead: "",
            unchanged: trees.before === trees.after,
          };
        }),
      );
    },
    (effect, input) => effect.pipe(Effect.scoped, mapErrors("captureCheckpoint", input.cwd)),
  );

  const diffCheckpoints: VcsDriver.VcsCheckpointOps["diffCheckpoints"] = Effect.fn(
    "PerforceCheckpoints.diffCheckpoints",
  )(
    function* (input) {
      if (input.filePaths?.length === 0) return "";
      return yield* withStore(
        input.cwd,
        Effect.fnUntraced(function* ({ store }) {
          const from = input.range?.from ?? (yield* store.resolveCommit(input.fromCheckpointRef));
          const to = input.range?.to ?? (yield* store.resolveCommit(input.toCheckpointRef));
          if (from === null || to === null) {
            return yield* failure(
              "diffCheckpoints",
              input.cwd,
            )(new Error("The checkpoint is unavailable."));
          }
          const trees = yield* store.trees(
            pairCheckpoints(yield* readState(store, from), yield* readState(store, to)),
          );
          return yield* store
            .diff(trees, {
              format: input.format ?? "patch",
              ignoreWhitespace: input.ignoreWhitespace,
              ...(input.filePaths === undefined ? {} : { paths: input.filePaths }),
              maxOutputBytes: input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
            })
            .pipe(Effect.map(({ stdout }) => stdout));
        }),
      );
    },
    (effect, input) => effect.pipe(mapErrors("diffCheckpoints", input.cwd)),
  );

  return {
    captureCheckpoint,
    diffCheckpoints,
    hasCheckpointRef: Effect.fn("PerforceCheckpoints.hasCheckpointRef")(
      function* (input) {
        return yield* withStore(input.cwd, ({ store }) =>
          Effect.map(store.resolveCommit(input.checkpointRef), (commit) => commit !== null),
        );
      },
      (effect, input) => effect.pipe(mapErrors("hasCheckpointRef", input.cwd)),
    ),
    copyCheckpointRef: Effect.fn("PerforceCheckpoints.copyCheckpointRef")(
      function* (input) {
        return yield* withStore(
          input.cwd,
          Effect.fnUntraced(function* ({ store }) {
            const refs: ReadonlyArray<CheckpointRef> = [
              input.toCheckpointRef,
              input.fromCheckpointRef,
            ];
            const [existing, commit] = yield* Effect.forEach(refs, store.resolveCommit);
            if (existing != null) return true;
            if (commit == null) return false;
            yield* store.setRef(input.toCheckpointRef, commit);
            return true;
          }),
        );
      },
      (effect, input) => effect.pipe(mapErrors("copyCheckpointRef", input.cwd)),
    ),
    deleteCheckpointRefs: Effect.fn("PerforceCheckpoints.deleteCheckpointRefs")(
      function* (input) {
        yield* withStore(input.cwd, ({ store }) =>
          store.deleteRefs([...new Set(input.checkpointRefs)]),
        );
      },
      (effect, input) => effect.pipe(mapErrors("deleteCheckpointRefs", input.cwd)),
    ),
    // Null means that every changed file belongs to the turn: a sync does not touch open files.
    listAuthoredPaths: () => Effect.succeed(null),
    // These three serve repositories nested in a thread's folder, which are always Git's.
    resolveCleanHead: () => Effect.succeed(null),
    copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
    captureHeadCheckpoint: unsupported("captureHeadCheckpoint"),
    // T3 Code restores files only in a worktree of the thread's own, which Perforce has none of.
    restoreCheckpoint: unsupported("restoreCheckpoint"),
    saveIndex: () => Effect.succeed(Effect.void),
  } satisfies VcsDriver.VcsCheckpointOps;
});
