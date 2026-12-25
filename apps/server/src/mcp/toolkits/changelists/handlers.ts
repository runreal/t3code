import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  changelistActionNeedsPreview,
  ChangelistError,
  type ChangelistRunInput,
  type ChangelistRunResult,
} from "@t3tools/contracts/changelists";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SWARM_REPOSITORY } from "@t3tools/source-control-swarm/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../../../sourceControl/threadPullRequests.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, assertLiveCaller, readThread, unavailable } from "../../threadAccess.ts";
import { ChangelistsToolkit } from "./tools.ts";

// The counts say how many there are; a model does not need a thousand paths.
const MAX_FILES = 100;
const firstFiles = <A extends { readonly files: ReadonlyArray<unknown> }>(value: A): A => ({
  ...value,
  files: value.files.slice(0, MAX_FILES),
});

const callerWorkspace = Effect.fn("ChangelistsToolkit.callerWorkspace")(function* () {
  const caller = yield* readThread();
  const { thread } = caller.projection;
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The project was not found.",
    });
  }
  return { caller, cwd: thread.worktreePath ?? project.value.workspaceRoot };
});

/** `p4` in the agent's shell would ask for these too. */
const assertAllowed = Effect.fn("ChangelistsToolkit.assertAllowed")(function* (
  caller: Parameters<typeof assertFullAccess>[0],
  input: Pick<ChangelistRunInput, "action" | "confirm">,
) {
  if (input.confirm !== undefined && changelistActionNeedsPreview(input.action)) {
    yield* assertFullAccess(
      caller,
      "Only a thread with full access can do this without asking. Tell the user what to do in the thread's Perforce panel.",
    );
  } else if (caller.limits.interactionMode === "plan") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This thread is in plan mode, which changes nothing.",
    });
  }
});

const linkReview = Effect.fn("ChangelistsToolkit.linkReview")(function* (
  threadId: ThreadId,
  { url, number }: NonNullable<Extract<ChangelistRunResult, { readonly _tag: "Done" }>["review"]>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Not read from the URL's name: a server can have any.
  const target = normalizeThreadPullRequestKey({
    host: new URL(url).host,
    repository: SWARM_REPOSITORY,
    number,
  });
  yield* threads.dispatch({
    type: "thread.pull-request.link",
    // Stable, so a later version of the review does not bring back a link that was removed.
    commandId: CommandId.make(
      `server:thread-review-request:${threadId}:${threadPullRequestKeyOf(target)}`,
    ),
    threadId,
    host: target.host,
    repository: target.repository,
    number: target.number,
    url,
    source: "created",
  });
});

export const layer = McpToolAccess.toLayer(ChangelistsToolkit, {
  perforce_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* callerWorkspace();
      const changelists = yield* WorkspaceChangelists.WorkspaceChangelists;
      const result = yield* changelists.list({ ...input, cwd });
      return {
        ...result,
        changelists: result.changelists.map(firstFiles),
        ...(result.diff === undefined ? {} : { diff: firstFiles(result.diff) }),
      };
    }),
  ),
  perforce_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { caller, cwd } = yield* callerWorkspace();
      yield* assertAllowed(caller, input);
      const services = yield* Effect.context<Effect.Services<ReturnType<typeof readThread>>>();
      // The wait for other work can be long, and the user can change the thread's access meanwhile.
      const beforeWrite = () =>
        readThread().pipe(
          // The write is not stopped with the turn that asked for it.
          Effect.tap(assertLiveCaller),
          Effect.flatMap((current) => assertAllowed(current, input)),
          Effect.mapError(
            (cause) =>
              new ChangelistError({
                operation: input.action.type,
                cwd,
                detail: cause.message,
                cause,
              }),
          ),
          Effect.provide(services),
        );
      const changelists = yield* WorkspaceChangelists.WorkspaceChangelists;
      const result = firstFiles(yield* changelists.run({ ...input, cwd }, beforeWrite));
      if (result._tag !== "Done" || result.review === undefined) return result;
      return yield* linkReview(caller.projection.thread.id, result.review).pipe(
        Effect.as(result),
        Effect.catchCause(() =>
          Effect.succeed({
            ...result,
            warnings: [...result.warnings, "The review was not linked to this thread."],
          }),
        ),
      );
    }),
  ),
});
