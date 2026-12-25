import type { ReviewDiffChangeType, ReviewDiffFileStat } from "@t3tools/contracts/review";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { PATCH_RENDER_PREFIX_ARGS } from "./GitVcsDriverCore.ts";
import * as VcsProcess from "./VcsProcess.ts";

/** A file's content on one side of a comparison: an object id of this store. */
export type ContentId = string;

export interface ContentChange {
  readonly path: string;
  readonly before: ContentId | null;
  readonly after: ContentId | null;
}

export interface ContentTrees {
  readonly before: string;
  readonly after: string;
}

const CHANGE_TYPES: Readonly<Record<string, ReviewDiffChangeType>> = { A: "new", D: "deleted" };

/** `--raw --numstat -z` output: one `:`-record and one count record per file. */
function parseChangedFiles(stdout: string): ReadonlyArray<ReviewDiffFileStat> {
  const fields = stdout.split("\0");
  const raw = new Map<string, { changeType: ReviewDiffChangeType; fingerprint: string }>();
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.startsWith(":")) {
      const [, , before, after, status = ""] = field.slice(1).split(" ");
      const renamed = /^[RC]/.test(status);
      if (renamed) index += 1;
      raw.set(fields[++index]!, {
        changeType: renamed
          ? before === after
            ? "rename-pure"
            : "rename-changed"
          : (CHANGE_TYPES[status] ?? "change"),
        fingerprint: `${before}:${after}`,
      });
      continue;
    }
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!counts) continue;
    const previousPath = counts[3] === "" ? fields[++index]! : null;
    const path = previousPath === null ? counts[3]! : fields[++index]!;
    files.push({
      path,
      previousPath,
      ...raw.get(path),
      additions: Number(counts[1]) || 0,
      deletions: Number(counts[2]) || 0,
    });
  }
  return files;
}

/**
 * Compares files of a system other than Git with Git itself, so a diff has the format, rename
 * detection and binary handling that clients already read. The repository holds only what was
 * compared, never a checkout. Without `keepIn` it is removed with the scope.
 */
export const make = Effect.fn("contentDiffStore.make")(function* (options: {
  readonly label: string;
  /** Where to keep the repository, for content that has to outlive the server process. */
  readonly keepIn?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-${options.label}-diff-` });
  const repository = options.keepIn ?? path.join(root, "objects.git");
  let sequence = 0;
  let isCreated = false;
  const creating = yield* Semaphore.make(1);

  const git = (
    operation: string,
    args: ReadonlyArray<string>,
    options: Partial<VcsProcess.VcsProcessInput> = {},
  ) =>
    process.run({
      operation: `contentDiffStore.${operation}`,
      command: "git",
      args,
      cwd: root,
      ...options,
      env: {
        GIT_DIR: repository,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        ...options.env,
      },
    });
  // Not `Effect.cached`, which would also keep an interruption. Running `git init` again is safe.
  const create = Effect.suspend(() =>
    isCreated
      ? Effect.void
      : fileSystem.makeDirectory(path.dirname(repository), { recursive: true }).pipe(
          Effect.andThen(git("init", ["init", "--quiet", "--bare", repository])),
          Effect.andThen(
            Effect.sync(() => {
              isCreated = true;
            }),
          ),
        ),
  );

  // Two of them at once would meet at the repository's config file.
  const created = Effect.suspend(() => (isCreated ? Effect.void : creating.withPermits(1)(create)));

  /** Stores the files at `paths` byte for byte; the ids are in the same order. */
  const addFiles = Effect.fn("contentDiffStore.addFiles")(function* (paths: ReadonlyArray<string>) {
    if (paths.length === 0) return [];
    yield* created;
    const { stdout } = yield* git(
      "addFiles",
      ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      { stdin: `${paths.join("\n")}\n` },
    );
    return stdout.trim().split("\n");
  });

  /** Like `addFiles`, with null for a file that is gone: people and agents work on these files. */
  const addFilesIfPresent = Effect.fn("contentDiffStore.addFilesIfPresent")(
    (paths: ReadonlyArray<string>) =>
      addFiles(paths).pipe(
        Effect.map((ids): ReadonlyArray<ContentId | null> => ids),
        Effect.catchTags({
          VcsProcessExitError: () => Effect.forEach(paths, addFileIfPresent, { concurrency: 8 }),
        }),
      ),
  );
  const addFileIfPresent = (file: string) =>
    addFiles([file]).pipe(
      Effect.map((ids): ContentId | null => ids[0]!),
      Effect.catchTags({
        VcsProcessExitError: (cause) =>
          fileSystem.exists(file).pipe(
            Effect.orElseSucceed(() => false),
            // Only a file that is gone; any other reason stays an error.
            Effect.flatMap((exists) => (exists ? Effect.fail(cause) : Effect.succeed(null))),
          ),
      }),
    );

  const addContents = Effect.fn("contentDiffStore.addContents")(function* (
    contents: ReadonlyArray<Uint8Array>,
  ) {
    if (contents.length === 0) return [];
    const folder = path.join(root, `add-${(sequence += 1)}`);
    yield* fileSystem.makeDirectory(folder);
    const paths = contents.map((_, index) => path.join(folder, String(index)));
    return yield* Effect.forEach(
      contents,
      (bytes, index) => fileSystem.writeFile(paths[index]!, bytes),
      { concurrency: 8, discard: true },
    ).pipe(
      Effect.andThen(addFiles(paths)),
      Effect.ensuring(fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore)),
    );
  });

  const setRef = (ref: string, commit: string) =>
    git("setRef", ["update-ref", ref, commit]).pipe(Effect.asVoid);

  const addCommit = Effect.fn("contentDiffStore.addCommit")(function* (
    ref: string,
    entries: ReadonlyArray<readonly [path: string, id: ContentId]>,
  ) {
    const tree = yield* writeTree(entries);
    const { stdout } = yield* git("commitTree", ["commit-tree", "-m", "t3 checkpoint", tree], {
      env: {
        GIT_AUTHOR_NAME: "T3 Code",
        GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
        GIT_COMMITTER_NAME: "T3 Code",
        GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
      },
    });
    const commit = stdout.trim();
    yield* setRef(ref, commit);
    return commit;
  });

  const resolveCommit = Effect.fn("contentDiffStore.resolveCommit")(function* (ref: string) {
    yield* created;
    const { exitCode, stdout } = yield* git(
      "resolveCommit",
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { allowNonZeroExit: true },
    );
    return exitCode === 0 ? stdout.trim() : null;
  });

  const deleteRefs = Effect.fn("contentDiffStore.deleteRefs")(function* (
    refs: ReadonlyArray<string>,
  ) {
    if (refs.length === 0) return;
    yield* created;
    yield* git("deleteRefs", ["update-ref", "--stdin", "-z"], {
      stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
    });
  });

  const writeTree = Effect.fn("contentDiffStore.writeTree")(function* (
    entries: ReadonlyArray<readonly [path: string, id: ContentId]>,
  ) {
    yield* created;
    const index = path.join(root, `index-${(sequence += 1)}`);
    const env = { GIT_INDEX_FILE: index };
    return yield* git("index", ["update-index", "-z", "--index-info"], {
      env,
      stdin: entries.map(([name, id]) => `100644 ${id}\t${name}\0`).join(""),
    }).pipe(
      Effect.andThen(git("writeTree", ["write-tree"], { env })),
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.ensuring(fileSystem.remove(index).pipe(Effect.ignore)),
    );
  });

  const side = (changes: ReadonlyArray<ContentChange>, key: "before" | "after") =>
    changes.flatMap((change) => {
      const id = change[key];
      return id === null ? [] : [[change.path, id] as const];
    });

  const diffArgs = (ignoreWhitespace: boolean) => [
    "-c",
    "diff.suppressBlankEmpty=false",
    "diff",
    "--find-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    // A server can store LF and write CRLF to the workspace.
    ignoreWhitespace ? "--ignore-all-space" : "--ignore-cr-at-eol",
    ...PATCH_RENDER_PREFIX_ARGS,
  ];

  return {
    addFiles,
    addFilesIfPresent,
    addContents,
    /** Names a commit of these contents `ref`, which keeps them until the ref is deleted. */
    addCommit,
    setRef,
    resolveCommit,
    deleteRefs,
    /** Drops contents that no ref keeps. The caller must not hold an id from before. */
    collectGarbage: Effect.suspend(() =>
      isCreated
        ? git("collectGarbage", ["gc", "--quiet", "--prune=now"], { timeoutMs: 120_000 })
        : Effect.void,
    ).pipe(Effect.asVoid),
    /** The compared files as `git diff` prints them, for readers of Git's own output. */
    diff: (
      trees: ContentTrees,
      options: {
        readonly format: "patch" | "numstat";
        readonly ignoreWhitespace: boolean;
        readonly paths?: ReadonlyArray<string>;
        readonly maxOutputBytes: number;
      },
    ) =>
      git(
        "diff",
        [
          ...diffArgs(options.ignoreWhitespace),
          ...(options.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          trees.before,
          trees.after,
          "--",
          ...(options.paths ?? []).map((name) => `:(top,literal)${name}`),
        ],
        {
          maxOutputBytes: options.maxOutputBytes,
          outputMode: options.format === "numstat" ? "error" : "truncate",
        },
      ),
    trees: (changes: ReadonlyArray<ContentChange>) =>
      Effect.all({
        before: writeTree(side(changes, "before")),
        after: writeTree(side(changes, "after")),
      }),
    changedFiles: (trees: ContentTrees, ignoreWhitespace: boolean) =>
      git(
        "changedFiles",
        [
          ...diffArgs(ignoreWhitespace),
          "--raw",
          "--no-abbrev",
          "--numstat",
          "-z",
          trees.before,
          trees.after,
        ],
        { maxOutputBytes: 16 * 1024 * 1024 },
      ).pipe(Effect.map(({ stdout }) => parseChangedFiles(stdout))),
    patch: (
      trees: ContentTrees,
      options: {
        readonly ignoreWhitespace: boolean;
        readonly paths: ReadonlyArray<string>;
        readonly maxOutputBytes: number;
      },
    ) =>
      git(
        "patch",
        [
          ...diffArgs(options.ignoreWhitespace),
          "--patch",
          trees.before,
          trees.after,
          "--",
          ...options.paths.map((name) => `:(top,literal)${name}`),
        ],
        { maxOutputBytes: options.maxOutputBytes, appendTruncationMarker: true },
      ),
    read: (tree: string, name: string, maxOutputBytes: number) =>
      git("read", ["cat-file", "blob", `${tree}:${name}`], { maxOutputBytes }),
  };
});

export type ContentDiffStore = Effect.Success<ReturnType<typeof make>>;

const COLLECT_INTERVAL_MS = 60 * 60 * 1_000;
const EVERYBODY = Number.MAX_SAFE_INTEGER;

/**
 * Keeps a store without refs from growing for as long as the server runs. Everything that holds
 * ids of the store runs inside `use`; when nothing does, `forget` drops the ids that are cached
 * and the contents go with them.
 */
export const makeCollector = Effect.fn("contentDiffStore.makeCollector")(function* (
  store: Pick<ContentDiffStore, "collectGarbage">,
  forget: Effect.Effect<void>,
) {
  const users = yield* Semaphore.make(EVERYBODY);
  const scope = yield* Effect.scope;
  let collectedAt = yield* Clock.currentTimeMillis;
  const collect = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - collectedAt < COLLECT_INTERVAL_MS) return;
    yield* users.withPermitsIfAvailable(EVERYBODY)(
      Effect.suspend(() => {
        collectedAt = now;
        return Effect.andThen(forget, store.collectGarbage);
      }),
    );
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Diff store cleanup failed", { cause })));
  return {
    // Apart from the reader: stopped with it, Git's own children could go on deleting.
    use: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tap(users.withPermits(1)(effect), () => Effect.forkIn(collect, scope)),
  };
});
