import {
  changelistActionNeedsPreview,
  type ChangelistAction,
  ChangelistError,
  type ChangelistRunInput,
  type ChangelistRunResult,
  type ChangelistsInput,
  type ChangelistsResult,
} from "@t3tools/contracts/changelists";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SwarmReviewRequests from "../sourceControl/swarm/swarmReviewRequests.ts";
import {
  withCheckpointRestoreReservation,
  withGitCheckoutLease,
} from "../workspace/workspaceLease.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

/** These change files on disk; submitting makes them read-only and can expand keywords. */
const REWRITES_FILES: ReadonlySet<ChangelistAction["type"]> = new Set([
  "revert",
  "resolve",
  "unshelve",
  "submit",
  "sync",
  "switchStream",
]);
export const changelistActionRewritesFiles = (action: Pick<ChangelistAction, "type">) =>
  REWRITES_FILES.has(action.type);

/** Pending changelists of a workspace whose version control system has them, for users and agents. */
export class WorkspaceChangelists extends Context.Service<
  WorkspaceChangelists,
  {
    readonly list: (input: ChangelistsInput) => Effect.Effect<ChangelistsResult, ChangelistError>;
    /**
     * `beforeWrite` runs once nothing but the write is left, and can still refuse it. A write that
     * has begun goes on when the caller is interrupted, and keeps its locks until it is done; only
     * a sync stops.
     */
    readonly run: (
      input: ChangelistRunInput,
      beforeWrite?: (workspaceRoot: string) => Effect.Effect<void, ChangelistError>,
    ) => Effect.Effect<ChangelistRunResult, ChangelistError>;
  }
>()("t3/vcs/WorkspaceChangelists") {}

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const statuses = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requestReview = yield* SwarmReviewRequests.make;

  const changelistsIn = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const failure = (cause?: unknown) =>
      new ChangelistError({
        operation,
        cwd,
        detail: "This folder is not a Perforce workspace that T3 Code is set up for.",
        ...(cause === undefined ? {} : { cause }),
      });
    const handle = yield* registry.detect({ cwd }).pipe(Effect.mapError(failure));
    return handle?.driver.workspace?.changelists ?? (yield* failure());
  });

  return WorkspaceChangelists.of({
    list: Effect.fn("WorkspaceChangelists.list")(function* (input) {
      return yield* (yield* changelistsIn("list", input.cwd)).list(input);
    }),
    run: Effect.fn("WorkspaceChangelists.run")(function* (input, beforeWrite = () => Effect.void) {
      const changelists = yield* changelistsIn(input.action.type, input.cwd);
      const { action } = input;
      const write: VcsDriver.VcsWorkspaceWrite = (root, effect) => {
        const checked = Effect.andThen(beforeWrite(root), effect);
        // Holds off turns that would start anywhere in the workspace meanwhile.
        return changelistActionRewritesFiles(action)
          ? withCheckpointRestoreReservation(fileSystem, path, root, checked)
          : checked;
      };
      const run =
        action.type === "requestReview"
          ? requestReview(changelists, { ...input, action }, write)
          : changelists.run(input, write);
      if (input.confirm === undefined && changelistActionNeedsPreview(input.action))
        return yield* run;
      const guarded = withGitCheckoutLease(input.cwd, run).pipe(
        // A command can fail after it changed some of the files.
        Effect.ensuring(statuses.refreshLocalStatus(input.cwd).pipe(Effect.ignoreCause)),
      );
      return yield* action.type === "sync"
        ? guarded
        : Effect.flatMap(Effect.forkDetach(guarded), Fiber.join);
    }),
  });
});

export const layer = Layer.effect(WorkspaceChangelists, make);
