import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChangelistRunInput } from "@t3tools/contracts/changelists";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as WorkspaceChangelists from "../../../vcs/WorkspaceChangelists.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ChangelistsHandlers from "./handlers.ts";
import { ChangelistsToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:changelists");

const runFrom = (
  modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  input: Omit<ChangelistRunInput, "cwd">,
  stopsMeanwhile = false,
) => {
  const ran: ChangelistRunInput[] = [];
  let shell = McpToolAccessTestkit.liveThreadShell(threadId, modes);
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({ name: "changelists" });
  const layer = Layer.mergeAll(
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          getThreadShell: () => Effect.sync(() => shell),
          getProjectThreadRecords: () =>
            Effect.sync(() => McpToolAccessTestkit.idleThreadProjection(shell)),
        }),
      ),
    ),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getById: (id) =>
            Effect.succeedSome({
              id,
              title: "Game",
              workspaceRoot: "/game",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
      ),
    ),
    Layer.succeed(WorkspaceChangelists.WorkspaceChangelists, {
      list: () => Effect.die("not listed here"),
      run: (request, beforeWrite = () => Effect.void) =>
        Effect.gen(function* () {
          if (stopsMeanwhile) {
            shell = McpToolAccessTestkit.liveThreadShell(threadId, { ...modes, activeRunId: null });
          }
          yield* beforeWrite("/game");
          ran.push(request);
          return { _tag: "Done" as const, files: [], fileCount: 0, warnings: [] };
        }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:changelists"),
      requestNamespace: "provider-session:changelists",
      thread: {
        threadId,
        providerSessionId: "provider-session:changelists",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 0,
    }),
  ).pipe(Layer.provideMerge(layerBase));
  return Effect.gen(function* () {
    const toolkit = yield* ChangelistsToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(ChangelistsHandlers.layer)),
    );
    const results = yield* toolkit
      .handle("perforce_run", {
        action: input.action,
        ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    return { ran, result: results.at(-1)?.result as { readonly message?: string } };
  }).pipe(Effect.provide(layer), Effect.scoped);
};

const submit = { action: { type: "submit", change: 7 }, confirm: "abc" } as const;
const open = { action: { type: "open", files: ["a.txt"], change: "default" } } as const;

// The shell would ask before `p4 submit` in these modes; the tool must not be a way around that.
it.live("only a full-access thread writes to the Perforce server without asking", () =>
  Effect.gen(function* () {
    const auto = { runtimeMode: "auto", interactionMode: "default" } as const;
    const refused = yield* runFrom(auto, submit);
    assert.include(refused.result.message, "Only a thread with full access");
    assert.deepEqual(refused.ran, []);
    assert.lengthOf((yield* runFrom(auto, { action: submit.action })).ran, 1);
    assert.lengthOf((yield* runFrom(auto, open)).ran, 1);

    const plan = yield* runFrom({ runtimeMode: "full-access", interactionMode: "plan" }, open);
    assert.include(plan.result.message, "plan mode");
    assert.deepEqual(plan.ran, []);

    const { ran } = yield* runFrom(
      { runtimeMode: "full-access", interactionMode: "default" },
      submit,
    );
    assert.deepEqual(ran, [{ ...submit, cwd: "/game" }]);
  }),
);

it.live("a write that waited does not outlive the turn that asked for it", () =>
  Effect.gen(function* () {
    const full = { runtimeMode: "full-access", interactionMode: "default" } as const;
    const stopped = yield* runFrom(full, submit, true);
    assert.include(stopped.result.message, "no longer owns an active thread run");
    assert.deepEqual(stopped.ran, []);
  }),
);
