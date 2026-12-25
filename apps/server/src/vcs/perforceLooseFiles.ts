// oxlint-disable effecttsgo/node-builtin-import -- a workspace can hold hundreds of thousands of files; one Effect per file would dominate the walk
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { loadP4, type P4Module } from "./rip4.ts";

const FOLDERS_AT_ONCE = 64;
/** Never part of a game's source, and big enough to use up the time limit. */
const SKIPPED_FOLDERS = new Set([".git", "node_modules"]);

type IgnoreRules = Awaited<ReturnType<P4Module["loadP4IgnoreRules"]>>;

export interface LooseFilesInput {
  readonly folder: string;
  /** Absolute folders to leave out. */
  readonly excluded: ReadonlySet<string>;
  /** Only files written at or after this time, in epoch milliseconds. */
  readonly since: number | null;
  readonly timeLimitMs: number;
  readonly maxFiles: number;
}

/**
 * The files under `folder` that can be written to and that P4IGNORE does not cover. Perforce keeps
 * a synced file read-only until it is opened, so these are the open files and the ones that changed
 * without `p4 edit`. Null when there are too many files or too little time to tell.
 */
export const findLooseFiles = Effect.fn("perforceLooseFiles.findLooseFiles")(function* (
  input: LooseFilesInput,
) {
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const p4 = loadP4();
  const deadline = performance.now() + input.timeLimitMs;
  const loadRules = (folder: string) => p4.loadP4IgnoreRules(folder, { env });
  const [configured, rootRules] = yield* Effect.all([
    Effect.promise(() => p4.resolveVariable("P4IGNORE", { cwd: input.folder, env })),
    Effect.promise(() => loadRules(input.folder)),
  ]);
  const names = new Set(
    (configured ?? ".p4ignore;p4ignore.txt").split(platform === "win32" ? ";" : /[;:]/),
  );
  const found: string[] = [];
  const pending: Array<{ readonly folder: string; readonly rules: IgnoreRules }> = [
    { folder: input.folder, rules: rootRules },
  ];
  let gaveUp = false;

  /** A later `!` rule can bring back something inside an ignored folder. */
  const canSkip = (folder: string, rules: IgnoreRules) => {
    // One rule covers names with nothing in common only if it covers the folder.
    const [one, other] = ["x", "0"].map((name) =>
      p4.matchP4Ignore(NodePath.join(folder, name), rules),
    );
    return (
      one!.ignored &&
      one!.rule === other!.rule &&
      !rules.slice(0, rules.indexOf(one!.rule!)).some((earlier) => earlier.negated)
    );
  };
  const visit = async ({ folder, rules: inherited }: (typeof pending)[number]) => {
    // A folder can disappear, or belong to somebody else.
    const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []);
    const rules =
      folder !== input.folder && entries.some((entry) => names.has(entry.name))
        ? await loadRules(folder)
        : inherited;
    for (const entry of entries) {
      if (performance.now() > deadline) gaveUp = true;
      if (gaveUp) return;
      const file = NodePath.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_FOLDERS.has(entry.name) || input.excluded.has(file)) continue;
        if (!canSkip(file, rules)) pending.push({ folder: file, rules });
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await NodeFSP.stat(file).catch(() => null);
      if (info === null || (info.mode & 0o200) === 0) continue;
      if (input.since !== null && info.mtimeMs < input.since) continue;
      if (p4.matchP4Ignore(file, rules).ignored) continue;
      found.push(file);
      if (found.length > input.maxFiles) gaveUp = true;
    }
  };
  while (pending.length > 0 && !gaveUp) {
    yield* Effect.forEach(
      pending.splice(-FOLDERS_AT_ONCE),
      (next) => Effect.promise(() => visit(next)),
      { concurrency: "unbounded", discard: true },
    );
  }
  return gaveUp ? null : found.toSorted();
});
