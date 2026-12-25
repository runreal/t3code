import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { P4CommandError, type Output, type Transport } from "@rip4/p4";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { type ChangelistAction, ChangelistError } from "@t3tools/contracts/changelists";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as PerforceConnections from "./PerforceConnections.ts";
import * as PerforceVcsDriver from "./PerforceVcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const stat = (record: Record<string, string>): Output => ({ kind: "stat", record });
const opened = (path: string, action: string, haveRev: string, type = "text") =>
  stat({
    depotFile: `//depot/${path}`,
    clientFile: `//ws/${path}`,
    rev: "1",
    haveRev,
    action,
    change: "default",
    type,
    user: "dev",
    client: "ws",
  });

/** Answers like p4d 2026.1 does for the workspace `ws` at `root`, and records each command. */
function fakeServer(root: string, commands: string[], failure?: Error): Transport {
  const answers = function* (command: string, args: ReadonlyArray<unknown>): Generator<Output> {
    if (command === "info") {
      yield stat({
        userName: "dev",
        clientName: "ws",
        clientRoot: root,
        clientStream: "//streams/main",
        clientCwd: root,
        clientHost: "host",
        clientAddress: "127.0.0.1",
        serverVersion: "P4D/TEST/2026.1",
        serverDate: "2026/12/24",
        caseHandling: "sensitive",
      });
    } else if (command === "opened") {
      yield opened("edited%231.txt", "edit", "3");
      yield opened("added.txt", "add", "none");
      yield opened("removed.txt", "delete", "1");
      yield opened("art.uasset", "edit", "2", "binary+l");
    } else if (command === "print") {
      for (const path of args) {
        const [depotFile = "", rev = ""] = String(path).split("#");
        yield stat({ depotFile, rev, change: "1", action: "edit", type: "text", time: "1" });
        yield { kind: "text", data: new TextEncoder().encode("one\ntwo\n") };
      }
    }
  };
  const transport: Transport = {
    kind: "fake",
    persistent: true,
    async *run(command, args) {
      commands.push([command, ...args].join(" "));
      if (failure) throw failure;
      yield* answers(command, args);
    },
    with: () => transport,
    close: async () => {},
  };
  return transport;
}

const layerDriver = (transport: Transport) =>
  PerforceConnections.layer.pipe(
    Layer.provide(
      Layer.succeed(PerforceConnections.PerforceTransports, {
        open: () => Effect.succeed(transport),
      }),
    ),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-perforce-" })),
    Layer.provideMerge(layerPlatform),
  );

const makeWorkspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-perforce-ws-" }),
  );
  yield* fileSystem.writeFileString(path.join(root, "edited#1.txt"), "one\nTWO\nthree\n");
  yield* fileSystem.writeFileString(path.join(root, "added.txt"), "new\n");
  yield* fileSystem.writeFileString(path.join(root, "art.uasset"), "not read");
  return root;
});

it.live("reports open files, and serves their diffs from one read of the workspace", () =>
  Effect.gen(function* () {
    const root = yield* makeWorkspace;
    const commands: string[] = [];
    yield* Effect.gen(function* () {
      const { workspace } = yield* PerforceVcsDriver.makeVcsDriver();
      const status = yield* workspace!.localStatus(root);
      assert.strictEqual(status.isRepo, false);
      assert.deepInclude(status.workspace, {
        kind: "perforce",
        name: "ws",
        stream: "//streams/main",
      });
      assert.deepEqual(status.workingTree.files, [
        { path: "added.txt", insertions: 1, deletions: 0 },
        { path: "art.uasset", insertions: 0, deletions: 0 },
        { path: "edited#1.txt", insertions: 2, deletions: 1 },
        { path: "removed.txt", insertions: 0, deletions: 2 },
      ]);
      // A binary asset can be gigabytes: only its change is reported, never its content.
      assert.isFalse(commands.some((command) => command.includes("art.uasset")));

      commands.length = 0;
      const { sources } = yield* workspace!.getReviewDiffPreview({
        cwd: root,
        files: [{ path: "edited#1.txt", previousPath: null, sourceKind: "working-tree" }],
      });
      assert.include(sources[0]?.diff, "@@ -1,2 +1,3 @@\n one\n-two\n+TWO\n+three\n");
      const contents = yield* workspace!.getReviewDiffFileContents({
        cwd: root,
        sourceKind: "working-tree",
        changeType: "change",
        baseRef: null,
        headRef: null,
        oldPath: "edited#1.txt",
        newPath: "edited#1.txt",
      });
      assert.deepEqual(contents, { oldContents: "one\ntwo\n", newContents: "one\nTWO\nthree\n" });
      assert.deepEqual(commands, []);

      const { list } = workspace!.changelists;
      const { diff } = yield* list({ cwd: root, diff: { files: ["edited#1.txt"] } });
      assert.include(diff?.patch, "-two\n+TWO\n+three\n");
      assert.deepEqual(diff?.files, [{ path: "edited#1.txt", additions: 2, deletions: 1 }]);
      const closed = yield* Effect.flip(list({ cwd: root, diff: { files: ["other.txt"] } }));
      assert.strictEqual(closed.message, "other.txt is not open.");
      commands.length = 0;

      // Submitted revisions never change, so a new read asks for the open files only.
      yield* workspace!.localStatus(root);
      assert.deepEqual(commands, ["info", "opened"]);
    }).pipe(Effect.provide(layerDriver(fakeServer(root, commands))));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.live("says what a user has to fix instead of showing an empty workspace", () =>
  Effect.gen(function* () {
    const root = yield* makeWorkspace;
    const signedOut = new P4CommandError(
      "info",
      [],
      [{ severity: 3, generic: 36, text: "Perforce password (P4PASSWD) invalid or unset." }],
    );
    for (const [folder, failure, problem] of [
      [root, signedOut, "signed-out"],
      [root, new Error("Perforce client error: Connect to server failed"), "unreachable"],
      // P4CLIENT names a workspace that this folder is not in.
      [process.cwd(), undefined, "no-workspace"],
    ] as const) {
      const status = yield* Effect.gen(function* () {
        const { workspace } = yield* PerforceVcsDriver.makeVcsDriver();
        return yield* workspace!.localStatus(folder);
      }).pipe(Effect.provide(layerDriver(fakeServer(root, [], failure))));
      assert.strictEqual(status.workspace?.problem, problem);
    }
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

// Without the routing, Git commands would run in the Perforce workspace, or in a repository around it.
it.live("a Perforce workspace never reaches Git, and needs its flag", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* makeWorkspace;
    yield* fileSystem.makeDirectory(path.join(root, ".t3code"));
    yield* fileSystem.writeFileString(
      path.join(root, ".t3code", "vcs.json"),
      '{"vcs":{"kind":"perforce"}}',
    );
    const inspect = (perforce: boolean) =>
      Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const handle = yield* registry.detect({ cwd: root });
        return {
          kind: handle?.kind ?? null,
          root: yield* workflow.repositoryRoot(root),
          branch: yield* workflow.currentBranch(root),
          refs: (yield* workflow.listRefs({ cwd: root })).isRepo,
          create: (yield* Effect.flip(workflow.createRef({ cwd: root, refName: "x" }))).detail,
        };
      }).pipe(
        Effect.provide(
          GitWorkflowService.layerGitOnly.pipe(
            Layer.provideMerge(VcsDriverRegistry.layer),
            Layer.provideMerge(GitVcsDriver.layer),
            Layer.provideMerge(FeatureFlags.layerTest({ perforce })),
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "t3-perforce-" })),
            Layer.provideMerge(layerPlatform),
          ),
        ),
      );
    assert.deepEqual(yield* inspect(true), {
      kind: "perforce",
      root: null,
      branch: null,
      refs: false,
      create: "This action needs a Git repository.",
    });
    assert.strictEqual((yield* inspect(false)).kind, null);
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

/** A workspace whose open files, submitted changes and synced files a test sets as it goes. */
interface WorkspaceState {
  opened: ReadonlyArray<readonly [path: string, action: string, haveRev: string]>;
  synced: ReadonlyArray<string>;
  submitted: ReadonlyArray<{ readonly change: string; readonly path: string }>;
}

function fakeWorkspace(root: string, state: WorkspaceState): Transport {
  const base = fakeServer(root, []);
  const transport: Transport = {
    ...base,
    async *run(command, args, options) {
      const names = args.map(String);
      if (command === "opened") {
        for (const file of state.opened) yield opened(...file);
      } else if (command === "client") {
        yield stat({
          Client: "ws",
          Owner: "dev",
          Description: "",
          Root: root,
          Options: "noallwrite noclobber nocompress unlocked nomodtime normdir",
          SubmitOptions: "submitunchanged",
          LineEnd: "local",
          View0: "//depot/... //ws/...",
        });
      } else if (command === "changes") {
        const from = names.includes("-e") ? Number(names[names.indexOf("-e") + 1]) : 0;
        const newest = state.submitted.filter(({ change }) => Number(change) >= from);
        for (const { change } of newest.toReversed().slice(0, names.includes("-c") ? 20 : 1)) {
          yield stat({
            change,
            time: "1",
            user: "dev",
            client: "ws",
            status: "submitted",
            changeType: "public",
            desc: "",
          });
        }
      } else if (command === "describe") {
        const { change, path } = state.submitted.find((other) => other.change === names.at(-1))!;
        yield stat({
          change,
          time: "1",
          user: "dev",
          client: "ws",
          status: "submitted",
          changeType: "public",
          desc: "",
          depotFile0: `//depot/${path}`,
          action0: "edit",
          type0: "text",
          rev0: "2",
        });
      } else if (command === "where") {
        for (const name of names) {
          const path = name.slice("//depot/".length);
          yield stat({ depotFile: name, clientFile: `//ws/${path}`, path: `${root}/${path}` });
        }
      } else if (command === "fstat") {
        for (const name of names) {
          const path = name.slice("//ws/".length);
          if (!state.synced.includes(path)) continue;
          yield stat({
            depotFile: `//depot/${path}`,
            clientFile: `${root}/${path}`,
            headType: "text",
            haveRev: "1",
          });
        }
      } else yield* base.run(command, args, options);
    },
    with: () => transport,
  };
  return transport;
}

it.live("a turn's diff has what the turn changed, open in Perforce or not", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-perforce-ws-" }),
    );
    // Old enough that `p4 edit`, which keeps the time, can be told from an edit.
    const past = 1_700_000_000;
    const write = (name: string, content: string, mode = 0o644, at?: number) =>
      Effect.gen(function* () {
        const file = path.join(root, name);
        yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        yield* fileSystem.remove(file, { force: true });
        yield* fileSystem.writeFileString(file, content);
        if (at) yield* fileSystem.utimes(file, at, at);
        yield* fileSystem.chmod(file, mode);
      });
    const synced = ["edited.txt", "opened.txt", "loose.txt", "sent.txt"];
    for (const name of synced) yield* write(name, "one\ntwo\n", 0o444, past);
    yield* write("mine.txt", "mine\nsecret of the user\n", 0o644, past);
    yield* write(".p4ignore", "out/*\n!out/kept.txt\nlogs/\n", 0o644, past);
    const state: WorkspaceState = {
      opened: [["mine.txt", "add", "none"]],
      synced,
      submitted: [{ change: "7", path: "edited.txt" }],
    };

    yield* Effect.gen(function* () {
      const { checkpoints } = yield* PerforceVcsDriver.makeVcsDriver();
      const ref = (ordinal: number) => CheckpointRef.make(`refs/t3/test/${ordinal}`);
      const capture = (ordinal: number) =>
        checkpoints.captureCheckpoint({
          cwd: root,
          checkpointRef: ref(ordinal),
          ...(ordinal === 0 ? {} : { previousCheckpointRef: ref(ordinal - 1) }),
        });
      const numstat = (from: number, to: number) =>
        checkpoints
          .diffCheckpoints({
            cwd: root,
            fromCheckpointRef: ref(from),
            toCheckpointRef: ref(to),
            ignoreWhitespace: false,
            format: "numstat",
          })
          .pipe(Effect.map((output) => output.split("\0").filter(Boolean)));

      assert.isNull(yield* capture(0));
      yield* write("edited.txt", "one\nTWO\n");
      yield* fileSystem.chmod(path.join(root, "opened.txt"), 0o644);
      yield* write("loose.txt", "one\ntwo\nthree\n");
      yield* write("sent.txt", "one\ntwo\nsent\n", 0o444);
      yield* write("new.txt", "new\n");
      yield* write("out/kept.txt", "kept\n");
      yield* write("out/ignored.txt", "ignored\n");
      yield* write("logs/a.txt", "ignored\n");
      state.opened = [
        ["mine.txt", "add", "none"],
        ["edited.txt", "edit", "1"],
        ["opened.txt", "edit", "1"],
      ];
      state.submitted = [...state.submitted, { change: "8", path: "sent.txt" }];
      const range = yield* capture(1);
      assert.isFalse(range?.unchanged);
      const firstTurn = [
        "1\t1\tedited.txt",
        "1\t0\tloose.txt",
        "1\t0\tnew.txt",
        "1\t0\tout/kept.txt",
        "1\t0\tsent.txt",
      ];
      assert.deepEqual(yield* numstat(0, 1), firstTurn);

      // Submitting changes no content, so the turn that only did that has an empty diff.
      state.opened = [];
      state.submitted = [...state.submitted, { change: "9", path: "edited.txt" }];
      assert.isTrue((yield* capture(2))?.unchanged);
      assert.deepEqual(yield* numstat(0, 2), firstTurn);

      yield* checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [ref(1)] });
      assert.isFalse(yield* checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: ref(1) }));
      const patch = yield* checkpoints.diffCheckpoints({
        cwd: root,
        fromCheckpointRef: ref(0),
        toCheckpointRef: ref(2),
        ignoreWhitespace: false,
        filePaths: ["loose.txt"],
      });
      assert.include(patch, "@@ -1,2 +1,3 @@\n one\n two\n+three\n");
      assert.notInclude(patch, "new.txt");
    }).pipe(Effect.provide(layerDriver(fakeWorkspace(root, state))));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);

it.live("a changelist action runs only as previewed, and never submits conflict markers", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* makeWorkspace;
    const commands: string[] = [];
    const base = fakeServer(root, commands);
    let newestChange = "7";
    const transport: Transport = {
      ...base,
      async *run(command, args, options) {
        if (command === "changes" && args.includes("submitted")) {
          yield stat({
            change: newestChange,
            time: "1",
            user: "dev",
            client: "other",
            status: "submitted",
            changeType: "public",
            desc: "",
          });
        } else if (command === "client") {
          yield stat({
            Client: "ws",
            Owner: "dev",
            Description: "",
            Root: root,
            Options: "noallwrite noclobber",
            SubmitOptions: "submitunchanged",
            LineEnd: "local",
          });
        } else if (command === "opened" && args.includes("-So")) {
          // No stream spec is open.
        } else {
          if (command === "revert" && args.includes("-n")) yield opened("added.txt", "add", "none");
          yield* base.run(command, args, options);
        }
      },
      with: () => transport,
    };
    yield* Effect.gen(function* () {
      const { workspace } = yield* PerforceVcsDriver.makeVcsDriver();
      const { run } = workspace!.changelists;
      const preview = Effect.fnUntraced(function* (action: ChangelistAction) {
        const result = yield* run({ cwd: root, action }, Effect.void);
        assert.strictEqual(result._tag, "Preview");
        return result as Extract<typeof result, { readonly _tag: "Preview" }>;
      });
      const ran = () =>
        commands.filter((command) => /^(?:revert|sync) (?!-n)/.test(command)).splice(0);

      const revert = yield* preview({ type: "revert", change: "default", files: ["added.txt"] });
      yield* fileSystem.writeFileString(path.join(root, "added.txt"), "edited since\n");
      const confirmed = { cwd: root, action: revert.action, confirm: revert.confirm };
      const stale = yield* Effect.flip(run(confirmed, Effect.void));
      assert.include(stale.message, "changed since the preview");
      const again = yield* preview(revert.action);
      const busy = new ChangelistError({ operation: "revert", cwd: root, detail: "busy" });
      const refused = yield* Effect.flip(
        run({ ...confirmed, confirm: again.confirm }, Effect.fail(busy)),
      );
      assert.strictEqual(refused.message, "busy");
      assert.deepEqual(ran(), []);

      // Another user submits between the preview and the sync.
      const sync = yield* preview({ type: "sync" });
      newestChange = "8";
      const done = yield* run(
        { cwd: root, action: sync.action, confirm: sync.confirm },
        Effect.void,
      );
      assert.strictEqual(done._tag, "Done");
      assert.deepEqual(ran(), ["sync //ws/...@7"]);

      const file = path.join(root, "edited#1.txt");
      const submit = { type: "submit", change: "default", description: "Merged" } as const;
      yield* fileSystem.writeFileString(
        file,
        ">>>> ORIGINAL //depot/a#1\none\n==== THEIRS //depot/a#2\ntwo\n==== YOURS //ws/a\nthree\n<<<<\n",
      );
      const marked = yield* Effect.flip(run({ cwd: root, action: submit }, Effect.void));
      assert.include(marked.message, "Conflict markers are still in edited#1.txt");
      yield* fileSystem.writeFileString(file, "two and three\n");
      yield* preview(submit);
    }).pipe(Effect.provide(layerDriver(transport)));
  }).pipe(Effect.scoped, Effect.provide(layerPlatform)),
);
