import {
  changelistActionNeedsPreview,
  ChangelistError,
  type ChangelistRunInput,
  type ChangelistRunResult,
  type ChangelistsInput,
  type ChangelistsResult,
} from "@t3tools/contracts/changelists";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SwarmReviewRequests from "../sourceControl/swarm/swarmReviewRequests.ts";
import { withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

/** Pending changelists of a workspace whose version control system has them, for users and agents. */
export class WorkspaceChangelists extends Context.Service<
  WorkspaceChangelists,
  {
    readonly list: (input: ChangelistsInput) => Effect.Effect<ChangelistsResult, ChangelistError>;
    /** `beforeWrite` runs once nothing but the write is left, and can still refuse it. */
    readonly run: (
      input: ChangelistRunInput,
      beforeWrite?: Effect.Effect<void, ChangelistError>,
    ) => Effect.Effect<ChangelistRunResult, ChangelistError>;
  }
>()("t3/vcs/WorkspaceChangelists") {}

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const statuses = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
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
    run: Effect.fn("WorkspaceChangelists.run")(function* (input, beforeWrite = Effect.void) {
      const changelists = yield* changelistsIn(input.action.type, input.cwd);
      const { action } = input;
      const run =
        action.type === "requestReview"
          ? requestReview(changelists, { ...input, action }, beforeWrite)
          : changelists.run(input, beforeWrite);
      if (input.confirm === undefined && changelistActionNeedsPreview(input.action))
        return yield* run;
      return yield* withGitCheckoutLease(input.cwd, run).pipe(
        // A command can fail after it changed some of the files.
        Effect.ensuring(statuses.refreshLocalStatus(input.cwd).pipe(Effect.ignoreCause)),
      );
    }),
  });
});

export const layer = Layer.effect(WorkspaceChangelists, make);
