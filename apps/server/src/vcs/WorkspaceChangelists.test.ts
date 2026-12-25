import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ChangelistRunResult } from "@t3tools/contracts/changelists";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { SwarmConnections } from "../sourceControl/swarm/SwarmConnections.ts";
import { withTurnStartLease, withTurnStartReservation } from "../workspace/workspaceLease.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as WorkspaceChangelists from "./WorkspaceChangelists.ts";

const DONE: ChangelistRunResult = { _tag: "Done", files: [], fileCount: 0, warnings: [] };

const layerWith = (changelists: object, log: string[]) =>
  WorkspaceChangelists.layer.pipe(
    Layer.provide(
      Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, {
        detect: () =>
          Effect.succeed({
            kind: "perforce",
            repository: { rootPath: process.cwd() },
            driver: { workspace: { changelists } },
          } as never),
      } as unknown as VcsDriverRegistry.VcsDriverRegistry["Service"]),
    ),
    Layer.provide(
      Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
        refreshLocalStatus: () =>
          Effect.sync(() => {
            log.push("status");
          }) as never,
      } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
    ),
    Layer.provide(Layer.succeed(SwarmConnections, {} as SwarmConnections["Service"])),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

it.live("a write goes on without its caller, and nothing else writes before it is done", () =>
  Effect.gen(function* () {
    const log: string[] = [];
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const changelists = {
      list: () => Effect.die("not listed here"),
      run: (
        input: { readonly action: { readonly type: string } },
        write: <A, E>(root: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
      ) =>
        write(
          process.cwd(),
          input.action.type === "submit"
            ? Effect.gen(function* () {
                log.push("submit starts");
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                log.push("submit ends");
                return DONE;
              })
            : Effect.sync(() => {
                log.push(input.action.type);
                return DONE;
              }),
        ),
    };
    const layer = layerWith(changelists, log);
    yield* Effect.gen(function* () {
      const { run } = yield* WorkspaceChangelists.WorkspaceChangelists;
      const cwd = process.cwd();
      const path = yield* Path.Path;
      const caller = yield* Effect.forkChild(
        run({ cwd, action: { type: "submit", change: 1 }, confirm: "seen" }),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(caller);
      const next = yield* Effect.forkChild(
        run({ cwd, action: { type: "revert", change: 1 }, confirm: "seen" }),
      );
      // One elsewhere takes the same steps, so by its end the next one here waits.
      const elsewhere = path.dirname(cwd);
      yield* run({ cwd: elsewhere, action: { type: "create", description: "x" } });
      assert.deepEqual(log.splice(1), ["create", "status"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(next);
      assert.deepEqual(log, ["submit starts", "submit ends", "status", "revert", "status"]);
    }).pipe(Effect.provide(Layer.merge(layer, NodeServices.layer)));
  }),
);

it.live("a change that is planned while a turn starts does not wait for it forever", () =>
  Effect.gen(function* () {
    const log: string[] = [];
    const planning = yield* Deferred.make<void>();
    const planned = yield* Deferred.make<void>();
    const changelists = {
      run: (
        _input: unknown,
        write: <A, E>(root: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(planning, undefined);
          yield* Deferred.await(planned);
          return yield* write(
            process.cwd(),
            Effect.sync(() => {
              log.push("written");
              return DONE;
            }),
          );
        }),
    };
    yield* Effect.gen(function* () {
      const { run } = yield* WorkspaceChangelists.WorkspaceChangelists;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = process.cwd();
      const change = yield* Effect.forkChild(
        run({ cwd, action: { type: "submit", change: 1 }, confirm: "seen" }),
      );
      yield* Deferred.await(planning);
      // As a turn starts: it reserves the folder, then takes its lease.
      const turn = yield* Effect.forkChild(
        withTurnStartReservation(
          fileSystem,
          path,
          cwd,
          withTurnStartLease(
            cwd,
            Effect.sync(() => {
              log.push("turn");
            }),
          ),
        ),
      );
      // One elsewhere takes the same steps, so by its end this one holds or awaits its reservation.
      const elsewhere = path.join(path.dirname(cwd), "t3-elsewhere", "folder");
      yield* withTurnStartReservation(fileSystem, path, elsewhere, Effect.void);
      yield* Deferred.succeed(planned, undefined);
      yield* Fiber.join(change);
      yield* Fiber.join(turn);
      assert.deepEqual(log, ["written", "status", "turn"]);
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.provide(Layer.merge(layerWith(changelists, log), NodeServices.layer)),
    );
  }),
);

it.live("a write that still waits is dropped with its caller", () =>
  Effect.gen(function* () {
    const log: string[] = [];
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const changelists = {
      run: (
        _input: unknown,
        write: <A, E>(root: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
      ) =>
        Deferred.succeed(waiting, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            write(
              process.cwd(),
              Effect.sync(() => {
                log.push("written");
                return DONE;
              }),
            ),
          ),
        ),
    };
    yield* Effect.gen(function* () {
      const { run } = yield* WorkspaceChangelists.WorkspaceChangelists;
      const caller = yield* Effect.forkChild(
        run({ cwd: process.cwd(), action: { type: "delete", change: 1 }, confirm: "seen" }),
      );
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(caller);
      yield* Deferred.succeed(release, undefined);
      assert.deepEqual(log, ["status"]);
    }).pipe(Effect.provide(Layer.merge(layerWith(changelists, log), NodeServices.layer)));
  }),
);
