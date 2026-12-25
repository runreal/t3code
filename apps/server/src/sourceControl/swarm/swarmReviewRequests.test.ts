import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { SwarmClient } from "@rip4/swarm";
import {
  type ChangelistAction,
  ChangelistError,
  type ChangelistRunInput,
} from "@t3tools/contracts/changelists";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as VcsDriver from "../../vcs/VcsDriver.ts";
import { type SwarmConnection, SwarmConnections } from "./SwarmConnections.ts";
import * as SwarmReviewRequests from "./swarmReviewRequests.ts";

type RequestReview = Extract<ChangelistAction, { readonly type: "requestReview" }>;

/** A Swarm that adds a version whenever the changelist of its review is shelved. */
const setUp = (options: {
  readonly review?: { readonly id: number; readonly state: string };
  readonly fileCount?: number;
  readonly hasShelf?: boolean;
}) => {
  const log: string[] = [];
  let versions = options.review === undefined ? 0 : 1;
  let shelfToken = "shelf-1";
  const review = () => ({
    id: options.review?.id ?? 9,
    state: options.review?.state ?? "needsReview",
    versions: Array.from({ length: versions }, () => ({})),
  });
  const client = {
    list: async ({ change }: { change: number }) => {
      log.push(`find ${change}`);
      return options.review === undefined ? [] : [review()];
    },
    get: async () => review(),
    create: async (change: number, extra: object) => {
      log.push(`create ${change} ${JSON.stringify(extra)}`);
      versions += 1;
      return review();
    },
    appendReviewers: async (id: number, names: ReadonlyArray<string>) => {
      log.push(`reviewers ${id} ${names.join()}`);
    },
  } as unknown as SwarmClient;
  const connection = {
    client,
    workspace: {
      name: "ws",
      root: "/ws",
      run: (operation: string) =>
        Effect.succeed(
          operation === "describe"
            ? { files: [{ depotFile: "//depot/a.txt", action: "edit", digest: shelfToken }] }
            : [{ depotFile: "//depot/a.txt", clientFile: "//ws/a.txt", excluded: false }],
        ),
    },
    baseUrl: "https://swarm.example.com",
    host: "swarm.example.com",
    run: <A>(_: string, request: (client: SwarmClient, signal: AbortSignal) => Promise<A>) =>
      Effect.promise((signal) => request(client, signal)),
  } as unknown as SwarmConnection;
  const changelists: VcsDriver.VcsWorkspaceOps["changelists"] = {
    list: () =>
      Effect.succeed({
        workspace: "ws",
        stream: null,
        changelists: (["default", 8] as const).map((id) => ({
          id,
          description: "",
          files: [],
          fileCount: options.fileCount ?? 1,
          hasShelf: options.hasShelf ?? false,
        })),
      }),
    run: (input: ChangelistRunInput) =>
      Effect.sync(() => {
        assert.strictEqual(input.action.type, "shelve");
        const files = { files: [{ path: "a.txt", action: "edit" }], fileCount: 1, warnings: [] };
        if (input.confirm === undefined) {
          return { _tag: "Preview" as const, ...files, action: input.action, confirm: shelfToken };
        }
        assert.strictEqual(input.confirm, shelfToken);
        log.push(`shelve ${JSON.stringify(input.action)}`);
        if (options.review !== undefined) versions += 1;
        return { _tag: "Done" as const, ...files, change: 8 };
      }),
  };
  let isAllowed = () => true;
  const guard: VcsDriver.VcsWorkspaceWrite = (_root, write) =>
    Effect.suspend(() =>
      isAllowed()
        ? Effect.void
        : new ChangelistError({ operation: "test", cwd: "/ws", detail: "Stopped." }),
    ).pipe(Effect.andThen(write));
  const run = (action: RequestReview, confirm?: string) =>
    SwarmReviewRequests.make.pipe(
      Effect.flatMap((request) =>
        request(
          changelists,
          { cwd: "/ws", action, ...(confirm === undefined ? {} : { confirm }) },
          guard,
        ),
      ),
      Effect.provide(
        Layer.merge(
          NodeCrypto.layer,
          Layer.succeed(
            SwarmConnections,
            SwarmConnections.of({
              open: () => Effect.succeed(connection),
              identity: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
  const confirmOf = (action: RequestReview) =>
    run(action).pipe(
      Effect.map((preview) => {
        assert.strictEqual(preview._tag, "Preview");
        return preview._tag === "Preview" ? preview : assert.fail();
      }),
    );
  return {
    log,
    run,
    confirmOf,
    allowWhile: (check: () => boolean) => {
      isAllowed = check;
    },
    editFile: () => {
      shelfToken = "shelf-2";
    },
  };
};

it.live("requests a new review only as previewed", () =>
  Effect.gen(function* () {
    const { log, run, confirmOf, editFile } = setUp({});
    const action = {
      type: "requestReview",
      change: "default",
      description: "Jump twice",
      reviewers: ["ann"],
    } as const;
    const stale = yield* confirmOf(action);
    assert.include(stale.warnings[0], "new review");
    editFile();
    assert.include((yield* Effect.flip(run(action, stale.confirm))).message, "changed since");
    const { confirm } = yield* confirmOf(action);
    const others = yield* Effect.flip(run({ ...action, reviewers: ["bob"] }, confirm));
    assert.include(others.message, "changed since");
    assert.deepEqual(log, []);

    const done = yield* run(action, confirm);
    assert.deepEqual(done._tag === "Done" ? [done.change, done.review, done.warnings] : null, [
      8,
      { number: 9, url: "https://swarm.example.com/reviews/9", created: true },
      [],
    ]);
    assert.deepEqual(log, [
      'shelve {"type":"shelve","change":"default","description":"Jump twice"}',
      'create 8 {"description":"Jump twice","reviewers":["ann"]}',
    ]);
  }),
);

it.live("adds a version to the review a changelist has, by shelving it", () =>
  Effect.gen(function* () {
    const { log, run, confirmOf } = setUp({ review: { id: 12, state: "archived" } });
    const action = { type: "requestReview", change: 8, reviewers: ["ann"] } as const;
    const { confirm, warnings } = yield* confirmOf(action);
    assert.include(warnings[0], "Adds a version to review 12");
    assert.include(warnings[1], "archived");
    log.length = 0;
    const done = yield* run(action, confirm);
    assert.deepEqual(done._tag === "Done" ? done.review : null, {
      number: 12,
      url: "https://swarm.example.com/reviews/12",
      created: false,
    });
    assert.deepEqual(log, ["find 8", 'shelve {"type":"shelve","change":8}', "reviewers 12 ann"]);
  }),
);

it.live("uses the shelf of a changelist without open files", () =>
  Effect.gen(function* () {
    const action = { type: "requestReview", change: 8 } as const;
    const shelved = setUp({ fileCount: 0, hasShelf: true });
    const stale = yield* shelved.confirmOf(action);
    assert.deepEqual(stale.files, [{ path: "a.txt", action: "edit" }]);
    shelved.editFile();
    assert.include(
      (yield* Effect.flip(shelved.run(action, stale.confirm))).message,
      "changed since",
    );
    const { confirm } = yield* shelved.confirmOf(action);
    yield* shelved.run(action, confirm);
    assert.deepEqual(shelved.log.slice(-1), ["create 8 {}"]);

    const empty = yield* Effect.flip(setUp({ fileCount: 0 }).run(action));
    assert.include(empty.message, "no files to review");
    const reviewed = setUp({
      fileCount: 0,
      hasShelf: true,
      review: { id: 12, state: "needsReview" },
    });
    assert.include((yield* Effect.flip(reviewed.run(action))).message, "no open files to add");
  }),
);

it.live("does not publish a shelf once the caller may no longer go on", () =>
  Effect.gen(function* () {
    const { log, run, confirmOf, allowWhile } = setUp({});
    const action = { type: "requestReview", change: 8 } as const;
    const { confirm } = yield* confirmOf(action);
    allowWhile(() => !log.some((entry) => entry.startsWith("shelve")));
    const error = yield* Effect.flip(run(action, confirm));
    assert.strictEqual(error.message, "Stopped.");
    assert.isFalse(log.some((entry) => entry.startsWith("create")));
  }),
);
