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

  const workspaceIn = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const failure = (cause?: unknown) =>
      new ChangelistError({
        operation,
        cwd,
        detail: "This folder is not a Perforce workspace that T3 Code is set up for.",
        ...(cause === undefined ? {} : { cause }),
      });
    const handle = yield* registry.detect({ cwd }).pipe(Effect.mapError(failure));
    const changelists = handle?.driver.workspace?.changelists;
    if (handle === null || changelists === undefined) return yield* failure();
    return { changelists, root: handle.repository.rootPath };
  });

  return WorkspaceChangelists.of({
    list: Effect.fn("WorkspaceChangelists.list")(function* (input) {
      return yield* (yield* workspaceIn("list", input.cwd)).changelists.list(input);
    }),
    run: Effect.fn("WorkspaceChangelists.run")(function* (input, beforeWrite = () => Effect.void) {
      const { changelists, root } = yield* workspaceIn(input.action.type, input.cwd);
      const { action } = input;
      let isStarted = false;
      const write: VcsDriver.VcsWorkspaceWrite = (root, effect) =>
        Effect.andThen(
          beforeWrite(root),
          Effect.suspend(() => {
            isStarted = true;
            return effect;
          }),
        );
      const run =
        action.type === "requestReview"
          ? requestReview(changelists, { ...input, action }, write)
          : changelists.run(input, write);
      if (input.confirm === undefined && changelistActionNeedsPreview(input.action))
        return yield* run;
      const leased = withGitCheckoutLease(input.cwd, run);
      // Holds off turns that would start anywhere in the workspace meanwhile. A starting turn
      // reserves before it takes the lease, so the other way round the two wait for each other.
      const reserved = changelistActionRewritesFiles(action)
        ? withCheckpointRestoreReservation(fileSystem, path, root, leased)
        : leased;
      const guarded = reserved.pipe(
        // A command can fail after it changed some of the files.
        Effect.ensuring(statuses.refreshLocalStatus(input.cwd).pipe(Effect.ignoreCause)),
      );
      if (action.type === "sync") return yield* guarded;
      // What has begun is finished without its caller; what still waits is dropped with it.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(Effect.forkDetach(restore(guarded)), (fiber) =>
          restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => (isStarted ? Effect.void : Fiber.interrupt(fiber))),
            ),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(WorkspaceChangelists, make);
