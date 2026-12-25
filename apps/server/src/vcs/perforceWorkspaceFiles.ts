import type { FileStat, OpenedFile } from "@rip4/p4";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as ContentDiffStore from "./contentDiffStore.ts";
import * as PerforceConnections from "./PerforceConnections.ts";

export const MAX_READ_FILE_BYTES = 1024 * 1024;
export const isTooLarge = (size: number) => size > MAX_READ_FILE_BYTES;
const PRINT_BATCH = 50;
const CACHED_REVISIONS = 5_000;

const ADDS = new Set(["add", "branch", "move/add", "import"]);
const DELETES = new Set(["delete", "move/delete", "purge", "archive"]);
// A symlink's content is the path it points to, while reading it on disk gives the target's.
const BINARY_TYPE = /^(?:[a-z]*binary|[cx]?tempobj|apple|u?resource|symlink)\b/;

export const isAdd = (action: string) => ADDS.has(action);
export const isDelete = (action: string) => DELETES.has(action);
export const isBinary = (type: string) => BINARY_TYPE.test(type);

/** `//client/dir/a%40b.txt` as `dir/a@b.txt`; null for a path outside the workspace. */
export function workspaceRelativePath(clientFile: string, client: string): string | null {
  const prefix = `//${client}/`;
  // A server that ignores case answers with the workspace's name as it was created.
  if (clientFile.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  const encoded: Readonly<Record<string, string>> = { "23": "#", "25": "%", "2A": "*", "40": "@" };
  const relative = clientFile
    .slice(prefix.length)
    .replace(/%(23|25|2A|40)/giu, (whole, code: string) => encoded[code.toUpperCase()] ?? whole);
  // One path per line and per NUL-terminated record; `..` cannot come from a client view.
  return relative === "" || /[\0\r\n]/.test(relative) || relative.split("/").includes("..")
    ? null
    : relative;
}

/** The reverse: `dir/a@b.txt` in the syntax commands take. */
export const clientPath = (relative: string, client: string) =>
  `//${client}/${relative.replace(/[#%*@]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** Perforce reads `...` in a name as "everything below", and has no way to escape it. */
export const isNameable = (relative: string) => !relative.includes("...");

// The session host takes 256 KiB for one command, and Windows 32,767 characters.
const BATCH_FILES = 200;
const BATCH_CHARACTERS = 24_000;
/** Names in groups that fit one command each. */
export function batches(names: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> {
  const groups: string[][] = [];
  let size = 0;
  for (const name of names) {
    const last = groups.at(-1);
    if (last === undefined || last.length >= BATCH_FILES || size + name.length > BATCH_CHARACTERS) {
      groups.push([name]);
      size = name.length + 1;
    } else {
      last.push(name);
      size += name.length + 1;
    }
  }
  return groups;
}

/** What to look a file up by, where the server can spell a name differently than the disk. */
export const nameKey = (workspace: { readonly ignoresCase: boolean }, name: string) =>
  workspace.ignoresCase ? name.toLowerCase() : name;

export interface WorkspaceFile {
  /** Relative to the workspace root, `/`-separated. */
  readonly path: string;
  /** The synced revision, as `//depot/a.txt#3`; null when the depot has none here. */
  readonly baseKey: string | null;
  readonly hasLocal: boolean;
  /** Left unread: the file then only shows that it changed. */
  readonly isUnread: boolean;
  /** What an earlier read found, used again while size and time still match. */
  readonly known?: Pick<FileContents, "local" | "size" | "mtimeMs"> | undefined;
}

export interface FileContents {
  readonly base: ContentDiffStore.ContentId | null;
  readonly local: ContentDiffStore.ContentId | null;
  readonly size: number;
  readonly mtimeMs: number;
}

export function describeOpened(
  file: OpenedFile,
  workspace: PerforceConnections.PerforceWorkspace,
): WorkspaceFile | null {
  const path = workspaceRelativePath(file.clientFile, workspace.name);
  if (path === null) return null;
  return {
    path,
    baseKey:
      isAdd(file.action) || typeof file.haveRev !== "number"
        ? null
        : `${file.depotFile}#${file.haveRev}`,
    hasLocal: !isDelete(file.action),
    isUnread: isBinary(file.type),
  };
}

/** A file that is not open, from its `fstat`. */
export function describeSynced(file: FileStat, workspace: OpenWorkspace): WorkspaceFile | null {
  const path =
    file.clientFile === undefined ? null : localRelativePath(file.clientFile, workspace.clientRoot);
  if (path === null) return null;
  return {
    path,
    baseKey: typeof file.haveRev === "number" ? `${file.depotFile}#${file.haveRev}` : null,
    hasLocal: true,
    isUnread: isBinary(file.headType ?? ""),
  };
}

/** `fstat` names local files below the root as the workspace spells it. */
export function localRelativePath(file: string, clientRoot: string) {
  const isWindows = /^(?:[a-z]:|\\\\)/i.test(clientRoot);
  const slashed = (name: string) => (isWindows ? name.replaceAll("\\", "/") : name);
  const root = slashed(clientRoot).replace(/\/$/, "");
  const local = slashed(file);
  const spelled = (name: string) => (isWindows ? name.toLowerCase() : name);
  return spelled(local.slice(0, root.length + 1)) === spelled(`${root}/`)
    ? local.slice(root.length + 1)
    : null;
}

export interface OpenWorkspace extends PerforceConnections.PerforceWorkspace {
  /** The real path of the folder that was asked for; `root` is a real path too. */
  readonly folder: string;
  /** The root as the workspace spells it. */
  readonly clientRoot: string;
}

export const makeOpenWorkspace = Effect.gen(function* () {
  const connections = yield* PerforceConnections.PerforceConnections;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  /** The workspace that `cwd` is in. */
  return Effect.fn("perforceWorkspaceFiles.openWorkspace")(function* (cwd: string) {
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
    return { ...workspace, root, folder, clientRoot: workspace.root } satisfies OpenWorkspace;
  });
});

/** Placeholder content for a file that is not read: Git reports a NUL as a binary change. */
export const placeholder = (identity: string) => new TextEncoder().encode(`\0${identity}\n`);

/** Puts synced revisions and local files into `store`. */
export const makeReader = Effect.fn("perforceWorkspaceFiles.makeReader")(function* (
  store: ContentDiffStore.ContentDiffStore,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Submitted revisions never change; least recently used first.
  const revisions = new Map<string, ContentDiffStore.ContentId>();
  type Server = Pick<PerforceConnections.PerforceWorkspace, "server" | "ignoresCase">;
  // Two servers can both have a //depot/a.txt#1.
  const revisionKey = (from: Server, baseKey: string) =>
    `${from.server ?? ""}\0${nameKey(from, baseKey)}`;
  const remember = (from: Server, baseKey: string, id: ContentDiffStore.ContentId) => {
    const key = revisionKey(from, baseKey);
    revisions.delete(key);
    revisions.set(key, id);
    if (revisions.size > CACHED_REVISIONS) revisions.delete(revisions.keys().next().value!);
  };

  const read = Effect.fn("perforceWorkspaceFiles.read")(function* (
    workspace: PerforceConnections.PerforceWorkspace,
    files: ReadonlyArray<WorkspaceFile>,
  ) {
    const locals = yield* Effect.forEach(
      files,
      (file) =>
        file.hasLocal
          ? fileSystem.stat(path.join(workspace.root, file.path)).pipe(
              Effect.map((info) =>
                info.type === "File" || file.isUnread
                  ? {
                      size: Number(info.size),
                      mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
                    }
                  : null,
              ),
              Effect.orElseSucceed(() => null),
            )
          : Effect.succeed(null),
      { concurrency: 16 },
    );
    const skipped = files.map(
      (file, index) => file.isUnread || isTooLarge(locals[index]?.size ?? 0),
    );
    const known = files.map(({ known: earlier }, index) => {
      const local = locals[index];
      return earlier !== undefined &&
        local != null &&
        earlier.size === local.size &&
        earlier.mtimeMs === local.mtimeMs
        ? earlier.local
        : null;
    });

    // Held here too, since a long list can push its own first revisions out of the cache.
    const bases = new Map<string, ContentDiffStore.ContentId>();
    const missing = new Set<string>();
    files.forEach(({ baseKey }, index) => {
      if (baseKey === null || skipped[index]) return;
      const id = revisions.get(revisionKey(workspace, baseKey));
      if (id === undefined) missing.add(baseKey);
      else bases.set(nameKey(workspace, baseKey), id);
    });
    const keys = [...missing];
    for (let at = 0; at < keys.length; at += PRINT_BATCH) {
      const batch = keys.slice(at, at + PRINT_BATCH);
      const printed = yield* workspace.run("print", (p4) => p4.print(batch));
      const ids = yield* store.addContents(printed.map((file) => file.content));
      printed.forEach((file, index) => {
        const key = `${file.depotFile}#${file.rev}`;
        bases.set(nameKey(workspace, key), ids[index]!);
        remember(workspace, key, ids[index]!);
      });
    }

    // Both sides of a file that is not read, so that it still shows as changed.
    const placeholders = yield* store.addContents(
      files.flatMap((file, index) =>
        skipped[index]
          ? [
              placeholder(file.baseKey ?? ""),
              placeholder(`${file.path} ${locals[index]?.size} ${locals[index]?.mtimeMs}`),
            ]
          : [],
      ),
    );
    const isRead = (index: number) =>
      !skipped[index] && locals[index] !== null && known[index] === null;
    const localIds = yield* store.addFilesIfPresent(
      files.flatMap((file, index) => (isRead(index) ? [path.join(workspace.root, file.path)] : [])),
    );

    let nextPlaceholder = 0;
    let nextLocal = 0;
    return files.map(({ baseKey }, index): FileContents => {
      const local = locals[index] ?? null;
      const stat = { size: local?.size ?? 0, mtimeMs: local?.mtimeMs ?? 0 };
      if (skipped[index]) {
        const base = placeholders[nextPlaceholder++]!;
        const changed = placeholders[nextPlaceholder++]!;
        return {
          ...stat,
          base: baseKey === null ? null : base,
          local: local === null ? null : (known[index] ?? changed),
        };
      }
      return {
        ...stat,
        base: baseKey === null ? null : (bases.get(nameKey(workspace, baseKey)) ?? null),
        local: isRead(index) ? localIds[nextLocal++]! : (known[index] ?? null),
      };
    });
  });

  return {
    read,
    remember,
    forget: () => revisions.clear(),
  };
});
