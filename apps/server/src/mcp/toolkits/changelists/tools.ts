import {
  ChangelistAction,
  ChangelistError,
  ChangelistRunInput,
  ChangelistRunResult,
  ChangelistsInput,
  ChangelistsResult,
} from "@t3tools/contracts/changelists";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([ChangelistError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    WorkspaceChangelists.WorkspaceChangelists,
  ],
};

const PerforceReadTool = Tool.make("perforce_read", {
  ...shared,
  description:
    "List this thread's Perforce workspace, its stream, and its pending changelists with their open files. With `diff`, also show what changed in them. Prefer it to `p4 opened`, `p4 changes` and `p4 diff`: it needs no approval and works without `p4`.",
  parameters: Schema.Struct({
    includeStreams: ChangelistsInput.fields.includeStreams,
    diff: ChangelistsInput.fields.diff,
  }),
  success: ChangelistsResult,
})
  .annotate(Tool.Title, "Read Perforce changelists")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PerforceRunTool = Tool.make("perforce_run", {
  ...shared,
  description:
    "Act on this thread's Perforce workspace. Prefer it to `p4` in a shell. Synced files are read-only: `open` them before you edit. `open`, `create`, `describe` and `move` run at once. `requestReview` shelves a changelist for a Swarm review, or updates the review it has, and links the review to this thread. Every other action first returns a `Preview`; check it, then call again with its `action` and `confirm`. When files need resolving, `resolve` with `merge` first; for what is left use `markers`, edit out the markers, and keep what both sides meant. Submit, request a review, sync, switch streams, or revert or replace work you did not make only when the user asks.",
  parameters: Schema.Struct({
    action: ChangelistAction,
    confirm: ChangelistRunInput.fields.confirm,
  }),
  success: ChangelistRunResult,
})
  .annotate(Tool.Title, "Change Perforce changelists")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ChangelistsToolkit = Toolkit.make(PerforceReadTool, PerforceRunTool);
