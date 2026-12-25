import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { changelistActionNeedsPreview } from "@t3tools/contracts/changelists";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { sourceControlDefinitions } from "../../../sourceControl/sourceControlDefinitions.ts";
import { threadPullRequestKeyOf } from "../../../sourceControl/threadPullRequests.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, readThread, unavailable } from "../../threadAccess.ts";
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

const linkReview = Effect.fn("ChangelistsToolkit.linkReview")(function* (
  threadId: ThreadId,
  url: string,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const target = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
  if (target === undefined) return yield* Effect.die("not a review address");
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
      // `p4` in the agent's shell would ask for these too.
      if (input.confirm !== undefined && changelistActionNeedsPreview(input.action)) {
        yield* assertFullAccess(
          caller,
          "Only a thread with full access can do this without asking. Tell the user what to do under Changelists in the thread's details.",
        );
      } else if (caller.limits.interactionMode === "plan") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This thread is in plan mode, which changes nothing.",
        });
      }
      const changelists = yield* WorkspaceChangelists.WorkspaceChangelists;
      const result = firstFiles(yield* changelists.run({ ...input, cwd }));
      if (result._tag !== "Done" || result.review === undefined) return result;
      return yield* linkReview(caller.projection.thread.id, result.review.url).pipe(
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
