import type { ReviewDiffChangeType, ReviewDiffFileStat } from "@t3tools/contracts/review";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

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
 * detection and binary handling that clients already read. The repository is private to the server
 * process, holds only what was compared, and is removed with the scope.
 */
export const make = Effect.fn("contentDiffStore.make")(function* (label: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-${label}-diff-` });
  const repository = path.join(root, "objects.git");
  let sequence = 0;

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
  const created = yield* Effect.cached(git("init", ["init", "--quiet", "--bare", repository]));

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
    addContents,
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
