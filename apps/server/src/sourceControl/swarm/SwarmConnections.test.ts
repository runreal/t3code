import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PerforceConnections from "../../vcs/PerforceConnections.ts";
import * as SwarmConnections from "./SwarmConnections.ts";

it.effect("a folder that moves to another server does not keep the first one's Swarm", () =>
  Effect.gen(function* () {
    let server = "staging";
    const workspace = () => ({
      name: "ws",
      root: process.cwd(),
      stream: null,
      server,
      user: "dev",
      ignoresCase: false,
      account: `${server}\0dev`,
      ticket: async () => `ticket of ${server}`,
      run: () => Effect.succeed(`https://swarm.${server}.example.com/`),
    });
    const layer = Layer.effect(SwarmConnections.SwarmConnections, SwarmConnections.make).pipe(
      Layer.provide(
        Layer.succeed(PerforceConnections.PerforceConnections, {
          workspace: () => Effect.sync(workspace) as never,
        }),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(FeatureFlags.layerTest({ perforce: true })),
    );
    yield* Effect.gen(function* () {
      const connections = yield* SwarmConnections.SwarmConnections;
      const first = yield* connections.open(process.cwd());
      assert.strictEqual(first.host, "swarm.staging.example.com");
      server = "production";
      const second = yield* connections.open(process.cwd());
      assert.strictEqual(second.host, "swarm.production.example.com");
      assert.notStrictEqual(second.client, first.client);
      const identity = yield* connections.identity(process.cwd());
      assert.strictEqual(identity?.webUrl, "https://swarm.production.example.com/reviews");
    }).pipe(Effect.scoped, Effect.provide(layer));
  }),
);
