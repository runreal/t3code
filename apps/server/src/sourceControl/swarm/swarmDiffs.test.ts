import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { P4, type Output, type Transport } from "@rip4/p4";
import { SwarmClient, supportedSwarmVersion, type SwarmReview } from "@rip4/swarm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ContentDiffStore from "../../vcs/contentDiffStore.ts";
import type { OpenWorkspace } from "../../vcs/perforceWorkspaceFiles.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import type { SwarmConnection } from "./SwarmConnections.ts";
import { readVersion } from "./swarmDiffs.ts";

const text = (value: string) => new TextEncoder().encode(value);

/** p4d reports a shelved file with the revision it was opened at, and `none` for a new one. */
const contents: Readonly<Record<string, { rev: string; text: string }>> = {
  "//depot/a%401.txt#1": { rev: "1", text: "one\ntwo\n" },
  "//depot/a%401.txt@=8": { rev: "1", text: "one\nTWO\n" },
  "//depot/new.txt@=8": { rev: "none", text: "new\n" },
};
const printed: string[] = [];
const transport: Transport = {
  kind: "fake",
  persistent: true,
  async *run(command, args): AsyncGenerator<Output> {
    for (const arg of args.map(String)) {
      const depotFile = arg.replace(/(?:#|@=).*$/u, "");
      if (command === "where" && depotFile.includes("a%40")) {
        const clientFile = depotFile.replace("//depot/", "//ws/src/");
        yield { kind: "stat", record: { depotFile, clientFile, path: "/ws/src" } };
      }
      if (command !== "print") continue;
      printed.push(arg);
      const { rev, text: content } = contents[arg]!;
      yield {
        kind: "stat",
        record: { depotFile, rev, change: "8", action: "edit", type: "text", time: "1" },
      };
      yield { kind: "text", data: text(content) };
    }
  },
  with: () => transport,
  close: async () => {},
};

const file = (depotFile: string, action: string, type = "text") => ({
  depotFile,
  action,
  type,
  rev: "1",
  fileSize: "9",
  digest: "D",
});
const client = new SwarmClient({
  baseUrl: "https://swarm.example.com",
  user: "ana",
  ticket: () => "0".repeat(32),
  fetch: (async (input) =>
    Response.json(
      String(input).endsWith("/api/version")
        ? { version: supportedSwarmVersion, apiVersions: [9, 11], year: "2026" }
        : {
            error: null,
            messages: [],
            data: {
              root: "//depot",
              limited: false,
              files: [
                file("//depot/a%401.txt", "edit"),
                file("//depot/new.txt", "add"),
                file("//depot/art.uasset", "edit", "binary"),
              ],
            },
          },
    )) as typeof fetch,
});
const workspace: OpenWorkspace = {
  name: "ws",
  root: "/ws",
  folder: "/ws",
  clientRoot: "/ws",
  stream: null,
  server: null,
  user: "ana",
  ignoresCase: false,
  account: "",
  ticket: async () => undefined,
  run: (_operation, evaluate) => Effect.promise(() => evaluate(new P4(transport))),
};
const connection: SwarmConnection = {
  client,
  workspace,
  baseUrl: client.baseUrl,
  host: "swarm.example.com",
  run: (_operation, request) => Effect.promise((signal) => request(client, signal)),
};
const review: SwarmReview = {
  id: 9,
  author: "ana",
  changes: [8],
  description: "Improve",
  state: "needsReview",
  participants: {},
  versions: [{ change: 9, archiveChange: 8, pending: true }],
};

it.live("compares each shelved file with the revision it was opened at", () =>
  Effect.gen(function* () {
    const store = yield* ContentDiffStore.make({ label: "swarm-test" });
    const diff = yield* readVersion(store, connection, review, 1);
    const files = yield* store.changedFiles(diff.trees, false);
    expect(files.map(({ path, additions, deletions }) => [path, additions, deletions])).toEqual([
      // A file outside the workspace view keeps its depot path.
      ["depot/art.uasset", 0, 0],
      ["depot/new.txt", 1, 0],
      ["src/a@1.txt", 1, 1],
    ]);
    // A binary's content stays on the server.
    expect(printed.toSorted()).toEqual(Object.keys(contents).toSorted());
    expect(yield* Effect.flip(readVersion(store, connection, review, 2))).toMatchObject({
      reason: "not-found",
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
