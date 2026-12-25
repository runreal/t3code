import type { SwarmFile, SwarmReview } from "@rip4/swarm";
import * as Effect from "effect/Effect";

import * as ContentDiffStore from "../../vcs/contentDiffStore.ts";
import type { PerforceWorkspace } from "../../vcs/PerforceConnections.ts";
import * as WorkspaceFiles from "../../vcs/perforceWorkspaceFiles.ts";
import { loadP4 } from "../../vcs/rip4.ts";
import { SwarmError, type SwarmConnection } from "./SwarmConnections.ts";

const MAX_COMPARED_FILES = 1_000;
const BATCH = 50;

export interface VersionFile {
  readonly depotFile: string;
  /** Relative to the workspace root, or the depot path when the workspace does not map it. */
  readonly path: string;
  readonly isBinary: boolean;
  /** Binary or too large, so that its lines are not known. */
  readonly isUnread: boolean;
}

export interface VersionDiff {
  readonly files: ReadonlyArray<VersionFile>;
  readonly trees: ContentDiffStore.ContentTrees;
  /** Swarm or T3 Code left files out. */
  readonly isPartial: boolean;
}

/** What each side of a file is printed from; null where the side does not have the file. */
export function printedSides(
  file: Pick<SwarmFile, "depotFile" | "action" | "rev">,
  version: { readonly isPending: boolean; readonly change: number },
): { readonly before: string | null; readonly after: string | null } {
  // A shelved file names the revision it was opened at, a submitted one the revision it became.
  const base = version.isPending ? file.rev : file.rev - 1;
  return {
    before: WorkspaceFiles.isAdd(file.action) || base < 1 ? null : `${file.depotFile}#${base}`,
    after: WorkspaceFiles.isDelete(file.action)
      ? null
      : version.isPending
        ? `${file.depotFile}@=${version.change}`
        : `${file.depotFile}#${file.rev}`,
  };
}

const batches = <A>(items: ReadonlyArray<A>) =>
  Array.from({ length: Math.ceil(items.length / BATCH) }, (_, index) =>
    items.slice(index * BATCH, (index + 1) * BATCH),
  );

/** Where the workspace keeps depot files. One it does not map keeps its depot path. */
export const workspacePaths = Effect.fn("swarmDiffs.workspacePaths")(function* (
  workspace: PerforceWorkspace,
  depotFiles: ReadonlyArray<string>,
) {
  const paths = new Map(depotFiles.map((file) => [file, file.replace(/^\/\//u, "")]));
  if (depotFiles.length === 0) return paths;
  const { where } = loadP4();
  for (const batch of batches([...paths.keys()])) {
    const mappings = yield* workspace
      .run("where", (p4) => where(p4, batch))
      .pipe(
        // Perforce answers with an error when it maps none of them.
        Effect.catchIf(
          (error) => error.problem === "failed",
          () => Effect.succeed([]),
        ),
      );
    for (const { depotFile, clientFile, excluded } of mappings) {
      const path = excluded
        ? null
        : WorkspaceFiles.workspaceRelativePath(clientFile, workspace.name);
      if (path !== null && paths.has(depotFile)) paths.set(depotFile, path);
    }
  }
  return paths;
});

/** Puts both sides of a review's version into `store`. */
export const readVersion = Effect.fn("swarmDiffs.readVersion")(function* (
  store: ContentDiffStore.ContentDiffStore,
  { run, workspace }: SwarmConnection,
  review: SwarmReview,
  number: number,
) {
  const version = review.versions[number - 1];
  if (version === undefined) {
    return yield* new SwarmError({
      operation: "getDiff",
      reason: "not-found",
      detail: `Review ${review.id} has no version ${number}.`,
    });
  }
  const list = yield* run("files", (client, signal) => client.files(review.id, number, signal));
  const listed = list.files.slice(0, MAX_COMPARED_FILES);
  const paths = yield* workspacePaths(
    workspace,
    listed.map((file) => file.depotFile),
  );
  const files = listed.map((file) => {
    const isBinary = WorkspaceFiles.isBinary(file.type);
    return {
      depotFile: file.depotFile,
      path: paths.get(file.depotFile)!,
      isBinary,
      isUnread: isBinary || (file.fileSize ?? 0) > WorkspaceFiles.MAX_READ_FILE_BYTES,
      digest: file.digest ?? "",
      ...printedSides(file, {
        isPending: version.pending,
        change: version.archiveChange ?? version.change,
      }),
    };
  });

  // Each side on its own: a shelved file is printed with the revision number of its base.
  const readSide = Effect.fn("swarmDiffs.readSide")(function* (key: "before" | "after") {
    const ids = new Map<string, ContentDiffStore.ContentId>();
    const specs = files.flatMap((file) => (file.isUnread ? [] : (file[key] ?? [])));
    for (const batch of batches(specs)) {
      const printed = yield* workspace.run("print", (p4) => p4.print(batch));
      const contents = yield* store.addContents(printed.map((file) => file.content));
      printed.forEach((file, index) => ids.set(file.depotFile, contents[index]!));
    }
    return ids;
  });
  const contents = yield* Effect.all({ before: readSide("before"), after: readSide("after") });
  const placeholders = yield* store.addContents(
    files.flatMap((file) => [
      WorkspaceFiles.placeholder(`${file.before}`),
      WorkspaceFiles.placeholder(`${file.after} ${file.digest}`),
    ]),
  );
  const side = (file: (typeof files)[number], index: number, key: "before" | "after") => {
    if (file[key] === null) return null;
    const placeholder = placeholders[index * 2 + (key === "before" ? 0 : 1)]!;
    // A revision that the server no longer has shows as a change without content.
    return file.isUnread ? placeholder : (contents[key].get(file.depotFile) ?? placeholder);
  };
  const isMissing = (file: (typeof files)[number]) =>
    (["before", "after"] as const).some(
      (key) => file[key] !== null && !contents[key].has(file.depotFile),
    );
  const trees = yield* store.trees(
    files.map((file, index) => ({
      path: file.path,
      before: side(file, index, "before"),
      after: side(file, index, "after"),
    })),
  );
  return {
    files: files.map((file) => ({
      depotFile: file.depotFile,
      path: file.path,
      isBinary: file.isBinary,
      isUnread: file.isUnread || isMissing(file),
    })),
    trees,
    isPartial: list.limited || list.skipped > 0 || list.files.length > listed.length,
  } satisfies VersionDiff;
});
