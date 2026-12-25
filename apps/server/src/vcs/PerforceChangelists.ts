import type { OpenedFile, P4 } from "@rip4/p4";
import {
  changelistActionNeedsPreview,
  ChangelistError,
  type Changelist,
  type ChangelistAction,
  type ChangelistFile,
  type ChangelistId,
  type ChangelistRunInput,
  type ChangelistsInput,
} from "@t3tools/contracts/changelists";
import type { VcsError } from "@t3tools/contracts/vcs";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type * as PlatformError from "effect/PlatformError";

import { collapseBinaryFormatPatches } from "./binaryFormatDiff.ts";
import type * as ContentDiffStore from "./contentDiffStore.ts";
import type * as PerforceConnections from "./PerforceConnections.ts";
import { findLooseFiles } from "./perforceLooseFiles.ts";
import * as WorkspaceFiles from "./perforceWorkspaceFiles.ts";
import { loadP4 } from "./rip4.ts";
import type * as VcsDriver from "./VcsDriver.ts";

const MAX_LISTED_FILES = 1_000;
const MAX_STREAMS = 500;
// About 15,000 tokens: an agent asks for more by file.
const PATCH_MAX_BYTES = 60_000;
const MAX_FOUND_FILES = 1_000;
const FIND_TIME_MS = 60_000;
const PREVIEW_TIMEOUT = "5 minutes";
// A sync or submit moves whole files, which can take as long as the network needs.
const TRANSFER_TIMEOUT = "2 hours";

/** Said about a command that had nothing to do, which an empty file list shows already. */
const NOTHING_TO_DO = /up-to-date\.|^No file\(s\) to|no file\(s\) to reconcile|not opened/i;

interface Plan {
  /** The action with everything filled in that a preview decided. */
  readonly action: ChangelistAction;
  readonly files: ReadonlyArray<ChangelistFile>;
  readonly warnings?: ReadonlyArray<string>;
  /** What else has to be the same when the action runs. */
  readonly basis?: ReadonlyArray<string>;
  readonly execute: Effect.Effect<
    { readonly warnings?: ReadonlyArray<string>; readonly change?: number },
    PerforceConnections.PerforceError | ChangelistError
  >;
}

/** As `p4 resolve -af` writes them around lines that both sides changed. */
const CONFLICT_START = /^>>>> ORIGINAL /m;
const CONFLICT_END = /^<<<<\r?$/m;
const RESOLVE_FLAGS = { merge: "-am", yours: "-ay", theirs: "-at", markers: "-af" } as const;
const RESOLVE_WARNINGS = {
  merge: [],
  yours: ["Submitting then undoes the newer changes in these files."],
  theirs: ["Your changes in these files will be lost."],
  markers: ["Edit the files afterwards: both sides stay in them until you remove the markers."],
} as const;

/** Enough of an unfinished line to tell a marker from other text. */
const LINE_START = 64;

const countFiles = (count: number, rest: string) =>
  `${count} ${count === 1 ? "file" : "files"}${rest}`;

export const make = Effect.fn("PerforceChangelists.make")(function* (options: {
  readonly openWorkspace: Effect.Success<typeof WorkspaceFiles.makeOpenWorkspace>;
  readonly store: ContentDiffStore.ContentDiffStore;
  readonly compare: (
    workspace: PerforceConnections.PerforceWorkspace,
    opened: ReadonlyArray<OpenedFile>,
  ) => Effect.Effect<
    {
      readonly trees: ContentDiffStore.ContentTrees;
      readonly uncompared: ReadonlyArray<string>;
    },
    PerforceConnections.PerforceError | PlatformError.PlatformError | VcsError
  >;
}) {
  const { openWorkspace, store, compare } = options;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<string>();
  const p4Module = Effect.sync(loadP4);

  const toChangelistError = (operation: string, cwd: string) =>
    Effect.fnUntraced(function* (
      error:
        | PerforceConnections.PerforceError
        | ChangelistError
        | PlatformError.PlatformError
        | VcsError,
    ) {
      if (error._tag === "ChangelistError") return yield* error;
      if (error._tag !== "PerforceError") {
        return yield* new ChangelistError({ operation, cwd, detail: error.message, cause: error });
      }
      const { P4CommandError } = yield* p4Module;
      const { cause } = error;
      // A refused command says why, such as the output of a submit trigger.
      const said =
        error.problem !== "failed"
          ? ""
          : cause instanceof P4CommandError
            ? cause.messages.map((message) => message.text.trim()).join("\n")
            : cause instanceof Error
              ? cause.message
              : "";
      return yield* new ChangelistError({
        operation,
        cwd,
        detail: said.slice(0, 4_000) || error.message,
        cause: error,
      });
    });

  const openFiles = Effect.fn("PerforceChangelists.openFiles")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
  ) {
    const opened = yield* workspace.run("opened", (p4) => p4.opened());
    return opened.map((file) => ({
      ...file,
      path: WorkspaceFiles.workspaceRelativePath(file.clientFile, workspace.name) ?? file.depotFile,
    }));
  });
  type OpenFile = OpenedFile & { readonly path: string };

  /** Open files whose newer revision is synced but not merged yet. */
  const unresolvedFiles = Effect.fn("PerforceChangelists.unresolvedFiles")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
  ) {
    const { records } = yield* workspace.run("resolve", (p4) => p4.run("resolve", ["-n", "-o"]));
    const files = new Map<string, { readonly isText: boolean; readonly basis: string }>();
    for (const record of records) {
      const local = WorkspaceFiles.localRelativePath(record.clientFile ?? "", workspace.clientRoot);
      if (local === null) continue;
      const name = WorkspaceFiles.nameKey(workspace, local);
      const earlier = files.get(name);
      files.set(name, {
        // A move or a type change can need its own decision beside the content.
        isText:
          (earlier?.isText ?? true) &&
          record.resolveType === "content" &&
          record.contentResolveType === "3waytext",
        basis: `${earlier?.basis ?? ""} ${record.resolveType} ${record.fromFile}#${record.endFromRev}`,
      });
    }
    return {
      size: files.size,
      get: (name: string) => files.get(WorkspaceFiles.nameKey(workspace, name)),
      has: (name: string) => files.has(WorkspaceFiles.nameKey(workspace, name)),
    };
  });

  const listed = ({ path: name, action }: OpenFile): ChangelistFile => ({ path: name, action });
  const depotFiles = (files: ReadonlyArray<OpenFile>) => files.map((file) => file.depotFile);

  const diffOf = Effect.fn("PerforceChangelists.diffOf")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
    cwd: string,
    opened: ReadonlyArray<OpenFile>,
    { change, files }: NonNullable<ChangelistsInput["diff"]>,
  ) {
    const wanted = files === undefined ? undefined : new Set(files);
    const chosen = opened.filter(
      (file) =>
        (change === undefined || file.change === change) &&
        (wanted === undefined || wanted.has(file.path)),
    );
    const missing = files?.find((name) => !chosen.some((file) => file.path === name));
    if (missing !== undefined) {
      return yield* new ChangelistError({
        operation: "diff",
        cwd,
        detail: `${missing} is not open${change === undefined ? "" : ` in changelist ${change}`}.`,
      });
    }
    if (chosen.length === 0) return { patch: "", truncated: false, fileCount: 0, files: [] };
    const { trees, uncompared } = yield* compare(workspace, chosen);
    const [changed, patch] = yield* Effect.all(
      [
        store.changedFiles(trees, false),
        store.patch(trees, { ignoreWhitespace: false, paths: [], maxOutputBytes: PATCH_MAX_BYTES }),
      ],
      { concurrency: 2 },
    );
    return {
      patch: collapseBinaryFormatPatches(patch.stdout),
      truncated: patch.stdoutTruncated || uncompared.length > 0,
      fileCount: changed.length + uncompared.length,
      files: [
        ...changed.map(({ path: name, additions, deletions }) => ({
          path: name,
          additions,
          deletions,
        })),
        ...uncompared.map((name) => ({ path: name, additions: 0, deletions: 0 })),
      ],
    };
  });

  const list = Effect.fn("PerforceChangelists.list")(
    function* (input: ChangelistsInput) {
      const workspace = yield* openWorkspace(input.cwd);
      const [opened, unresolved, pending] = yield* Effect.all(
        [
          openFiles(workspace),
          unresolvedFiles(workspace),
          workspace.run("changes", (p4) =>
            p4.changes({ status: "pending", client: workspace.name }),
          ),
        ],
        { concurrency: 2 },
      );
      const describe = (id: ChangelistId, description: string, hasShelf: boolean): Changelist => {
        const files = opened
          .filter((file) => file.change === id)
          .map((file) => ({
            ...listed(file),
            ...(unresolved.has(file.path) ? { needsResolve: true } : {}),
          }));
        return {
          id,
          description,
          files: files.slice(0, MAX_LISTED_FILES),
          fileCount: files.length,
          hasShelf,
        };
      };
      const { streams } = yield* p4Module;
      const { stream } = workspace;
      const offered =
        input.includeStreams && stream !== null
          ? yield* workspace.run("streams", (p4) =>
              streams(p4, { path: `${stream.split("/", 3).join("/")}/...`, max: MAX_STREAMS }),
            )
          : undefined;
      const diff =
        input.diff === undefined
          ? undefined
          : yield* diffOf(workspace, input.cwd, opened, input.diff);
      return {
        workspace: workspace.name,
        stream,
        ...(diff === undefined ? {} : { diff }),
        ...(offered === undefined ? {} : { streams: offered.map((other) => other.path) }),
        changelists: [
          describe("default", "", false),
          ...pending.map((change) => describe(change.change, change.desc.trim(), change.shelved)),
        ],
      };
    },
    (effect, input) =>
      effect.pipe(Effect.scoped, Effect.catch(toChangelistError("list", input.cwd))),
  );

  const plan = Effect.fn("PerforceChangelists.plan")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
    cwd: string,
    action: ChangelistAction,
  ) {
    const refuse = (detail: string) =>
      Effect.fail(new ChangelistError({ operation: action.type, cwd, detail }));
    const p4s = yield* p4Module;
    const runCommand = (
      command: string,
      args: ReadonlyArray<string>,
      timeout?: PerforceConnections.CommandTimeout,
    ) =>
      workspace
        .run(command, (p4) => p4.run(command, args), timeout)
        .pipe(
          Effect.map(({ records, warnings, info }) => ({
            records,
            info,
            warnings: warnings
              .map((message) => message.text.trim())
              .filter((text) => !NOTHING_TO_DO.test(text)),
          })),
        );
    const change = (id: ChangelistId) => ["-c", p4s.changeArg(id)];
    /** One command for each group of files that fits it, as a single result. */
    const runOnFiles = Effect.fnUntraced(function* (
      command: string,
      args: ReadonlyArray<string>,
      files: ReadonlyArray<string>,
      timeout?: PerforceConnections.CommandTimeout,
    ) {
      let done = 0;
      const results = yield* Effect.forEach(WorkspaceFiles.batches(files), (group) =>
        runCommand(command, [...args, ...group], timeout).pipe(
          Effect.tap(() => Effect.sync(() => (done += group.length))),
          Effect.catch(
            (error): Effect.Effect<never, PerforceConnections.PerforceError | ChangelistError> =>
              done === 0 || args.includes("-n")
                ? Effect.fail(error)
                : toChangelistError(
                    action.type,
                    cwd,
                  )(error).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ChangelistError({
                          operation: action.type,
                          cwd,
                          detail: `${cause.message}\n${countFiles(done, ` of ${files.length} done before this.`)}`,
                          cause,
                        }),
                    ),
                  ),
          ),
        ),
      );
      return {
        records: results.flatMap(({ records }) => records),
        info: results.flatMap(({ info }) => info),
        warnings: results.flatMap(({ warnings }) => warnings),
      };
    });
    const recordPath = (record: Record<string, string>) => {
      const file = record.clientFile ?? "";
      return (
        WorkspaceFiles.workspaceRelativePath(file, workspace.name) ??
        WorkspaceFiles.localRelativePath(file, workspace.clientRoot) ??
        record.depotFile ??
        file
      );
    };
    const recorded = (records: ReadonlyArray<Record<string, string>>) =>
      records.flatMap((record): ReadonlyArray<ChangelistFile> =>
        record.depotFile === undefined
          ? []
          : [{ path: recordPath(record), action: record.action ?? "" }],
      );

    /** Shelves are read by depot path; everything else here is relative to the workspace. */
    const fromDepot = Effect.fnUntraced(function* (
      files: ReadonlyArray<{ readonly depotFile?: string; readonly action?: string }>,
    ) {
      const names = files.flatMap(({ depotFile }) => (depotFile === undefined ? [] : [depotFile]));
      const mapped = new Map<string, string>();
      for (const group of WorkspaceFiles.batches(names)) {
        for (const mapping of yield* workspace.run("where", (p4) => p4s.where(p4, group))) {
          const name = WorkspaceFiles.workspaceRelativePath(mapping.clientFile, workspace.name);
          if (name !== null && !mapping.excluded) mapped.set(mapping.depotFile, name);
        }
      }
      return files.flatMap(({ depotFile, action: opened = "" }): ReadonlyArray<ChangelistFile> =>
        depotFile === undefined
          ? []
          : [{ path: mapped.get(depotFile) ?? depotFile, action: opened }],
      );
    });

    /** The open files of a changelist, or only the named ones. */
    const select = Effect.fnUntraced(function* (
      id: ChangelistId | null,
      names: ReadonlyArray<string> | undefined,
    ) {
      const opened = yield* openFiles(workspace);
      const inChange = opened.filter((file) => id === null || file.change === id);
      if (names === undefined) {
        return inChange.length === 0
          ? yield* refuse(
              id === null ? "No files are open." : `Changelist ${id} has no open files.`,
            )
          : inChange;
      }
      const wanted = new Set(names);
      const selected = inChange.filter((file) => wanted.has(file.path));
      const missing = names.find((name) => !selected.some((file) => file.path === name));
      if (missing !== undefined) {
        return yield* refuse(
          `${missing} is not open${id === null ? "" : ` in changelist ${id}`}. List the changelists again.`,
        );
      }
      return selected;
    });
    /** Changes when somebody edits the file. */
    const stamps = (files: ReadonlyArray<ChangelistFile>) =>
      Effect.forEach(
        files,
        (file) =>
          fileSystem.stat(path.join(workspace.root, file.path)).pipe(
            Effect.map(
              ({ size, mtime }) => `${size} ${Option.getOrUndefined(mtime)?.getTime() ?? ""}`,
            ),
            Effect.orElseSucceed(() => ""),
          ),
        { concurrency: 16 },
      );
    /** Read in parts, as a text file can have any size. */
    const hasConflictMarkers = Effect.fnUntraced(function* (name: string) {
      const file = path.join(workspace.root, name);
      let rest = "";
      let hasStart = false;
      let hasEnd = false;
      const check = (lines: string) => {
        hasStart ||= CONFLICT_START.test(lines);
        hasEnd ||= CONFLICT_END.test(lines);
      };
      yield* fileSystem.stream(file).pipe(
        Stream.runForEach((bytes) =>
          Effect.sync(() => {
            // The markers are ASCII, so without its zero bytes UTF-16 reads the same.
            const text = Buffer.from(bytes).toString("latin1").replaceAll("\0", "");
            const lines = rest + text;
            const end = lines.lastIndexOf("\n") + 1;
            check(
              lines.slice(0, end).replace(/^(?:\u00ef\u00bb\u00bf|\u00ff\u00fe|\u00fe\u00ff)/, ""),
            );
            rest = lines.slice(end);
            if (rest.length > LINE_START) rest = rest.slice(0, LINE_START);
          }),
        ),
        Effect.catch((cause) =>
          fileSystem.exists(file).pipe(
            Effect.orElseSucceed(() => true),
            // Perforce itself refuses a file that is gone.
            Effect.flatMap((exists) =>
              exists
                ? new ChangelistError({
                    operation: action.type,
                    cwd,
                    detail: `${name} could not be read to look for conflict markers.`,
                    cause,
                  })
                : Effect.void,
            ),
          ),
        ),
      );
      check(rest);
      return hasStart && hasEnd;
    });
    /** Says where the files are after a step that followed `createWith` failed. */
    const movedTo = (created: number, which = "The files are") =>
      Effect.catch((error: PerforceConnections.PerforceError | ChangelistError) =>
        toChangelistError(
          action.type,
          cwd,
        )(error).pipe(
          Effect.mapError(
            (cause) =>
              new ChangelistError({
                operation: action.type,
                cwd,
                detail: `${cause.message}\n${which} in changelist ${created} now.`,
                cause,
              }),
          ),
        ),
      );
    const createWith = Effect.fnUntraced(function* (
      description: string,
      files: ReadonlyArray<OpenFile>,
    ) {
      const created = yield* workspace.run("change", (p4) =>
        p4.createChange(description, { excludeJobs: true }),
      );
      const { warnings } = yield* runOnFiles("reopen", change(created), depotFiles(files)).pipe(
        Effect.catch((error) =>
          workspace
            .run("change", (p4) => p4s.deleteChange(p4, created))
            .pipe(
              Effect.matchEffect({
                onSuccess: () => Effect.fail(error),
                // Perforce refuses that while some of the files are in it.
                onFailure: () => Effect.fail(error).pipe(movedTo(created, "Some of the files are")),
              }),
            ),
        ),
      );
      return { change: created, warnings };
    });
    const unresolvedWarning = Effect.map(unresolvedFiles(workspace), ({ size }) =>
      size === 0 ? [] : [countFiles(size, " still to resolve before you can submit.")],
    );

    switch (action.type) {
      case "open": {
        const spelled = action.files.map((name) => name.replaceAll("\\", "/"));
        const invalid = spelled.find(
          (name) =>
            path.isAbsolute(name) ||
            /[\0\r\n]/.test(name) ||
            name.split("/").includes("..") ||
            !WorkspaceFiles.isNameable(name),
        );
        const names = [
          ...new Set(
            spelled.map((name) =>
              name
                .split("/")
                .filter((part) => part !== "" && part !== ".")
                .join("/"),
            ),
          ),
        ];
        if (invalid !== undefined) {
          return yield* refuse(
            WorkspaceFiles.isNameable(invalid)
              ? `${invalid} is not a path relative to the workspace root.`
              : `${invalid} has ... in its name, which Perforce reads as every file below.`,
          );
        }
        const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
        const open = new Set((yield* openFiles(workspace)).map((file) => key(file.path)));
        const closed = names.filter((name) => !open.has(key(name)));
        const synced = new Set<string>();
        for (const batch of WorkspaceFiles.batches(
          closed.map((name) => WorkspaceFiles.clientPath(name, workspace.name)),
        )) {
          for (const stat of yield* workspace.run("fstat", (p4) => p4.fstat([...batch]))) {
            const file = WorkspaceFiles.describeSynced(stat, workspace);
            if (file !== null && file.baseKey !== null) synced.add(key(file.path));
          }
        }
        const files = yield* Effect.forEach(
          closed,
          (name) =>
            fileSystem.exists(path.join(workspace.root, name)).pipe(
              Effect.orElseSucceed(() => false),
              Effect.map((exists) => ({
                path: name,
                action: synced.has(key(name)) ? (exists ? "edit" : "delete") : exists ? "add" : "",
              })),
            ),
          { concurrency: 16 },
        );
        const unknown = files.find((file) => file.action === "");
        if (unknown !== undefined) {
          return yield* refuse(`${unknown.path} is neither on disk nor synced from the depot.`);
        }
        return {
          action,
          files,
          warnings:
            closed.length === names.length
              ? []
              : [countFiles(names.length - closed.length, " already open.")],
          execute: Effect.gen(function* () {
            const warnings: string[] = [];
            for (const kind of ["edit", "add", "delete"] as const) {
              const targets = files
                .filter((file) => file.action === kind)
                // `add -f` takes names with @ # % * as they are, and only local ones.
                .map(({ path: name }) =>
                  kind === "add"
                    ? path.join(workspace.clientRoot, name)
                    : WorkspaceFiles.clientPath(name, workspace.name),
                );
              const done = yield* runOnFiles(
                kind,
                [...(kind === "add" ? ["-f"] : []), ...change(action.change)],
                targets,
              );
              warnings.push(...done.warnings);
            }
            return { warnings };
          }),
        } satisfies Plan;
      }
      case "find": {
        const { Options: options } = yield* workspace.run("client", (p4) => p4.clientSpec());
        const found = yield* findLooseFiles({
          folder: workspace.folder,
          excluded: new Set(),
          since: null,
          timeLimitMs: FIND_TIME_MS,
          maxFiles: MAX_FOUND_FILES,
        });
        if (found === null) {
          return yield* refuse(
            options.includes("allwrite")
              ? "Every file in this allwrite workspace can be written to, so this would have to compare them all. Run p4 reconcile instead."
              : `More than ${MAX_FOUND_FILES} files can be written to without being open. Add build output to P4IGNORE, or run p4 reconcile.`,
          );
        }
        const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
        const open = new Set((yield* openFiles(workspace)).map((file) => key(file.path)));
        const relative = (file: string) =>
          path.relative(workspace.root, file).split(path.sep).join("/");
        const loose = found.map(relative).filter((name) => !open.has(key(name)));
        // `reconcile` expands these even in the name of one file.
        const named = loose.filter((name) => p4s.scanTargetable(name));
        const reconcile = Effect.fnUntraced(function* (
          names: ReadonlyArray<string>,
          preview: boolean,
        ) {
          const { records, warnings } = yield* runOnFiles(
            "reconcile",
            [...(preview ? ["-n"] : []), "-f", "-a", "-e", ...change(action.change)],
            names.map((name) => path.join(workspace.clientRoot, name)),
          );
          return { files: recorded(records), warnings };
        });
        const { files, warnings } = yield* reconcile(named, true);
        return {
          action,
          files,
          warnings: [
            ...warnings,
            ...(named.length === loose.length
              ? []
              : [countFiles(loose.length - named.length, " left out for a * or ... in the name.")]),
          ],
          execute:
            files.length === 0
              ? Effect.succeed({})
              : reconcile(
                  files.map((file) => file.path),
                  false,
                ),
        } satisfies Plan;
      }
      case "create": {
        const files = action.files === undefined ? [] : yield* select(null, action.files);
        return {
          action,
          files: files.map(listed),
          execute: createWith(action.description, files),
        } satisfies Plan;
      }
      case "describe":
        return {
          action,
          files: [],
          execute: workspace
            .run("change", (p4) => p4s.editChange(p4, action.change, action.description))
            .pipe(Effect.as({ change: action.change })),
        } satisfies Plan;
      case "move": {
        const files = yield* select(null, action.files);
        return {
          action,
          files: files.map(listed),
          execute: runOnFiles("reopen", change(action.change), depotFiles(files)),
        } satisfies Plan;
      }
      case "delete":
        if ((yield* openFiles(workspace)).some((file) => file.change === action.change)) {
          return yield* refuse("Only an empty changelist can be deleted.");
        }
        return {
          action,
          files: [],
          execute: workspace
            .run("change", (p4) => p4s.deleteChange(p4, action.change))
            .pipe(Effect.as({})),
        } satisfies Plan;
      case "revert": {
        const selected = yield* select(action.change, action.files);
        const args = [...(action.unchangedOnly ? ["-a"] : []), ...change(action.change)];
        const targets = depotFiles(selected);
        // Also lists the other half of a move, which goes with the one that was named.
        const { records } = yield* runOnFiles("revert", ["-n", ...args], targets);
        const opened = new Map(
          (yield* openFiles(workspace)).map((file) => [file.path, file.action]),
        );
        // Two groups of names can each list both halves of one move.
        const listing = new Map(recorded(records).map((file) => [file.path, file]));
        const files = [...listing.values()].map((file) => ({
          ...file,
          action: opened.get(file.path) ?? file.action,
        }));
        return {
          action,
          files,
          warnings: files.some((file) => file.action === "add")
            ? ["Files open for add stay on disk."]
            : [],
          basis: yield* stamps(files),
          execute: runOnFiles("revert", args, targets, TRANSFER_TIMEOUT),
        } satisfies Plan;
      }
      case "resolve": {
        const { how } = action;
        const id = action.change ?? null;
        const selected = yield* select(id, action.files);
        const unresolved = yield* unresolvedFiles(workspace);
        const pending = selected.filter((file) => unresolved.has(file.path));
        // Two versions of a binary file cannot stand in one.
        const files = pending.filter(
          (file) => how !== "markers" || unresolved.get(file.path)!.isText,
        );
        if (files.length === 0) {
          return yield* refuse(
            pending.length === 0
              ? "These files have nothing to resolve."
              : "Conflict markers only fit text files. Keep your version or take theirs.",
          );
        }
        const skipped = pending.length - files.length;
        return {
          action,
          files: files.map(listed),
          warnings: [
            ...RESOLVE_WARNINGS[how],
            ...(skipped === 0 ? [] : [countFiles(skipped, " left out: markers only fit text.")]),
          ],
          basis: [
            ...files.map((file) => unresolved.get(file.path)!.basis),
            ...(yield* stamps(files)),
          ],
          execute: Effect.gen(function* () {
            const { warnings } = yield* runOnFiles(
              "resolve",
              [RESOLVE_FLAGS[how], ...(id === null ? [] : change(id))],
              depotFiles(files),
              TRANSFER_TIMEOUT,
            );
            const left = yield* unresolvedFiles(workspace);
            const conflicts = files.filter((file) => left.has(file.path)).length;
            return {
              warnings: [
                ...warnings,
                ...(conflicts === 0
                  ? []
                  : [
                      countFiles(
                        conflicts,
                        " changed in the same place on both sides. Keep yours, take theirs, or add conflict markers.",
                      ),
                    ]),
              ],
            };
          }),
        } satisfies Plan;
      }
      case "shelve": {
        const files = yield* select(action.change, action.files);
        const { change: id, description } = action;
        if (id === "default" && description === undefined) {
          return yield* refuse("The default changelist needs a description to be shelved.");
        }
        const shelved =
          id === "default"
            ? []
            : (yield* workspace.run("describe", (p4) => p4.describe(id, { shelved: true }))).files;
        const replaced = files.filter((file) =>
          shelved.some((other) => other.depotFile === file.depotFile),
        ).length;
        const kept = shelved.length - replaced;
        return {
          action,
          files: files.map(listed),
          warnings: [
            ...(replaced === 0 ? [] : [`Replaces ${countFiles(replaced, " on the shelf now.")}`]),
            ...(kept === 0 ? [] : [countFiles(kept, " shelved earlier will stay on the shelf.")]),
          ],
          basis: [
            ...shelved.map((file) => `${file.depotFile} ${file.action} ${file.digest ?? ""}`),
            ...(yield* stamps(files)),
          ],
          execute: Effect.gen(function* () {
            const target =
              id === "default"
                ? yield* createWith(description!, files)
                : { change: id, warnings: [] };
            const shelve = runOnFiles(
              "shelve",
              ["-f", ...change(target.change)],
              depotFiles(files),
              TRANSFER_TIMEOUT,
            );
            const done = yield* id === "default" ? shelve.pipe(movedTo(target.change)) : shelve;
            return {
              change: target.change,
              warnings: [...target.warnings, ...done.warnings],
            };
          }),
        } satisfies Plan;
      }
      case "requestReview":
        return yield* refuse("Reviews are requested from the workspace's Swarm server.");
      case "unshelve": {
        const args = ["-s", p4s.changeArg(action.change), ...change(action.into)];
        const preview = yield* runCommand("unshelve", ["-n", ...args], PREVIEW_TIMEOUT);
        // `unshelve` lists no file that is open already, though it brings the shelf's version of it.
        const shelf = yield* workspace.run("describe", (p4) =>
          p4.describe(action.change, { shelved: true }),
        );
        const files = yield* fromDepot(shelf.files);
        if (files.length === 0) return yield* refuse(`Changelist ${action.change} has no shelf.`);
        const key = (name: string) => WorkspaceFiles.nameKey(workspace, name);
        const open = new Set((yield* openFiles(workspace)).map((file) => key(file.path)));
        const overlapping = files.filter((file) => open.has(key(file.path)));
        return {
          action,
          files,
          warnings: [
            ...preview.warnings,
            ...(overlapping.length === 0
              ? []
              : [countFiles(overlapping.length, " open here already, to resolve afterwards.")]),
          ],
          basis: [...shelf.files.map((file) => file.digest ?? ""), ...(yield* stamps(files))],
          execute: Effect.gen(function* () {
            const done = yield* runCommand("unshelve", args, TRANSFER_TIMEOUT);
            return { warnings: [...done.warnings, ...(yield* unresolvedWarning)] };
          }),
        } satisfies Plan;
      }
      case "deleteShelf": {
        const { files } = yield* workspace.run("describe", (p4) =>
          p4.describe(action.change, { shelved: true }),
        );
        if (files.length === 0) return yield* refuse(`Changelist ${action.change} has no shelf.`);
        return {
          action,
          files: yield* fromDepot(files),
          basis: files.map((file) => file.digest ?? ""),
          execute: runCommand("shelve", ["-d", ...change(action.change)]),
        } satisfies Plan;
      }
      case "submit": {
        const { change: id, description } = action;
        const files = yield* select(id, undefined);
        if (id === "default" && description === undefined) {
          return yield* refuse("The default changelist needs a description to be submitted.");
        }
        yield* workspace.run("opened", (p4) => p4s.assertNoOpenStreamSpec(p4, id));
        const current =
          id === "default" ? null : yield* workspace.run("describe", (p4) => p4.describe(id));
        if (current?.shelved) {
          return yield* refuse(
            `Changelist ${id} has shelved files. Delete the shelf before submitting.`,
          );
        }
        const [unresolved, states] = yield* Effect.all([
          workspace.run("resolve", (p4) => p4s.previewResolves(p4, id)),
          workspace.run("fstat", (p4) => p4s.openedWithMappings(p4, id)),
        ]);
        if (unresolved.length > 0) {
          return yield* refuse(
            countFiles(unresolved.length, " still to resolve before this can be submitted."),
          );
        }
        const outdated = states.filter(
          (file) =>
            typeof file.haveRev === "number" &&
            file.headRev !== undefined &&
            file.haveRev < file.headRev,
        );
        const removed = outdated.filter((file) => /delete/.test(file.headAction ?? ""));
        if (removed.length > 0) {
          return yield* refuse(
            countFiles(
              removed.length,
              " deleted on the server since you opened it. Revert it, or copy your version to a new file.",
            ),
          );
        }
        if (outdated.length > 0) {
          return yield* refuse(
            countFiles(
              outdated.length,
              " with a newer revision on the server. Get latest, then resolve.",
            ),
          );
        }
        const marked = yield* Effect.filter(
          files.filter(
            (file) => !WorkspaceFiles.isDelete(file.action) && !WorkspaceFiles.isBinary(file.type),
          ),
          (file) => hasConflictMarkers(file.path),
          { concurrency: 16 },
        );
        if (marked.length > 0) {
          return yield* refuse(
            `Conflict markers are still in ${marked
              .map((file) => file.path)
              .slice(0, 10)
              .join(", ")}. Edit the files, then submit.`,
          );
        }
        const names = files.map(listed);
        return {
          action,
          files: names,
          basis: [description ?? current?.desc ?? "", ...(yield* stamps(names))],
          execute: Effect.gen(function* () {
            const target = id === "default" ? (yield* createWith(description!, files)).change : id;
            if (id !== "default" && description !== undefined) {
              yield* workspace.run("change", (p4) => p4s.editChange(p4, id, description));
            }
            // The workspace's own SubmitOptions decide about files without changes.
            const submit = workspace.run("submit", (p4: P4) => p4.submit(target), TRANSFER_TIMEOUT);
            const submitted = yield* id === "default" ? submit.pipe(movedTo(target)) : submit;
            return { change: submitted };
          }),
        } satisfies Plan;
      }
      case "sync": {
        const newest =
          action.toChange ??
          (yield* workspace.run("changes", (p4) =>
            p4.changes({ status: "submitted", max: 1, longDescriptions: false }),
          ))[0]?.change;
        if (newest === undefined) return yield* refuse("The server has no submitted changes.");
        const folder = path.relative(workspace.root, workspace.folder).split(path.sep).join("/");
        const target = `${WorkspaceFiles.clientPath(folder === "" ? "..." : `${folder}/...`, workspace.name)}@${newest}`;
        const preview = yield* runCommand("sync", ["-n", target], PREVIEW_TIMEOUT);
        const { Options: options } = yield* workspace.run("client", (p4) => p4.clientSpec());
        const conflicts = preview.info.filter((line) => /- must resolve /.test(line)).length;
        const files = recorded(preview.records);
        const clobbers = options.includes("clobber");
        return {
          action: { type: "sync", toChange: newest },
          files,
          basis: [
            String(conflicts),
            // Otherwise Perforce itself refuses to replace a file that can be written to.
            ...(clobbers ? ["clobber", ...(yield* stamps(files))] : []),
          ],
          warnings: [
            ...preview.warnings,
            ...(conflicts === 0
              ? []
              : [
                  countFiles(conflicts, " open here with a newer revision, to resolve afterwards."),
                ]),
            ...(clobbers
              ? ["This workspace lets a sync overwrite files that were changed without being open."]
              : []),
          ],
          execute: Effect.gen(function* () {
            const done = yield* runCommand("sync", [target], TRANSFER_TIMEOUT);
            return { warnings: [...done.warnings, ...(yield* unresolvedWarning)] };
          }),
        } satisfies Plan;
      }
      case "switchStream": {
        if (workspace.stream === null) {
          return yield* refuse("This workspace does not follow a stream.");
        }
        if (workspace.stream === action.stream) {
          return yield* refuse(`The workspace follows ${action.stream} already.`);
        }
        const opened = yield* openFiles(workspace);
        if (opened.length > 0) {
          return yield* refuse(
            countFiles(
              opened.length,
              " still open. Submit, or shelve and revert, before switching streams.",
            ),
          );
        }
        const { Options: options } = yield* workspace.run("client", (p4) => p4.clientSpec());
        const clobbers = options.includes("clobber");
        return {
          action,
          files: [],
          warnings: [
            `Syncs the whole workspace from ${workspace.stream} to ${action.stream}.`,
            ...(clobbers
              ? ["This workspace lets a sync overwrite files that were changed without being open."]
              : []),
          ],
          basis: [workspace.stream, String(clobbers)],
          execute: Effect.gen(function* () {
            yield* workspace.run("client", (p4) => p4s.switchStream(p4, action.stream));
            const { warnings } = yield* runCommand("sync", [], TRANSFER_TIMEOUT).pipe(
              Effect.catch((error) =>
                toChangelistError(
                  action.type,
                  cwd,
                )(error).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ChangelistError({
                        operation: action.type,
                        cwd,
                        detail: `${cause.message}\nThe workspace follows ${action.stream} now, but not all of its files are here. Get latest to continue.`,
                        cause,
                      }),
                  ),
                ),
              ),
            );
            return { warnings };
          }),
        } satisfies Plan;
      }
    }
  });

  const confirmation = Effect.fnUntraced(function* ({ action, files, basis = [] }: Plan) {
    // oxlint-disable-next-line effecttsgo/global-json-in-effect -- only hashed, to tell two plans apart
    const text = JSON.stringify([action, files.map((file) => [file.path, file.action]), basis]);
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.orDie);
    return Hex.encode(hash).slice(0, 16);
  });

  const run: VcsDriver.VcsWorkspaceOps["changelists"]["run"] = Effect.fn("PerforceChangelists.run")(
    function* (input: ChangelistRunInput, write) {
      const workspace = yield* openWorkspace(input.cwd);
      return yield* locks.withLock(
        workspace.name,
        Effect.gen(function* () {
          const planned: Plan = yield* plan(workspace, input.cwd, input.action);
          const outcome = {
            files: planned.files.slice(0, MAX_LISTED_FILES),
            fileCount: planned.files.length,
          };
          if (changelistActionNeedsPreview(input.action)) {
            const confirm = yield* confirmation(planned);
            if (input.confirm === undefined) {
              return {
                _tag: "Preview" as const,
                ...outcome,
                warnings: planned.warnings ?? [],
                action: planned.action,
                confirm,
              };
            }
            if (input.confirm !== confirm) {
              return yield* new ChangelistError({
                operation: input.action.type,
                cwd: input.cwd,
                detail: "The files changed since the preview. Preview it again.",
              });
            }
          }
          const { warnings = [], change } = yield* write(workspace.root, planned.execute);
          return {
            _tag: "Done" as const,
            ...outcome,
            warnings: [...new Set(warnings)],
            ...(change === undefined ? {} : { change }),
          };
        }),
      );
    },
    (effect, input) =>
      effect.pipe(Effect.scoped, Effect.catch(toChangelistError(input.action.type, input.cwd))),
  );

  return { list, run } satisfies VcsDriver.VcsWorkspaceOps["changelists"];
});
