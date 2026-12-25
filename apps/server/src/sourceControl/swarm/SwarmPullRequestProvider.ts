import type { SwarmClient, SwarmComment, SwarmCommentContext } from "@rip4/swarm";
import type {
  PullRequestCapabilities,
  PullRequestReviewCommentDraft,
  PullRequestReviewVerdict,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as ContentDiffStore from "../../vcs/contentDiffStore.ts";
import { PerforceError } from "../../vcs/PerforceConnections.ts";
import { fromPerforce, SWARM, SwarmConnections, SwarmError } from "./SwarmConnections.ts";
import * as SwarmDiffs from "./swarmDiffs.ts";
import {
  parseVersionId,
  reviewersOf,
  splitDescription,
  swarmActor,
  swarmChecks,
  swarmState,
  swarmStatesFor,
  threadsOf,
  toActivity,
  toChangeRequest,
  versionId,
} from "./swarmReviews.ts";

const VERDICTS: ReadonlyArray<PullRequestReviewVerdict> = ["comment", "approve", "request-changes"];
const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  // Swarm can also submit an approved review, which T3 Code leaves to the changelist's owner.
  actions: ["close", "reopen"],
  mergeMethods: [],
  search: false,
  reactions: false,
  viewedFiles: "environment",
  review: { inlineComment: true, reply: true, resolve: true, verdicts: VERDICTS },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: false, comment: true },
};

const PAGE_SIZE = 100;
/** Bounds a listing whose filter matches few of the rows that Swarm returns. */
const MAX_LIST_PAGES = 5;
const MAX_USERS = 1_000;
const MAX_CANDIDATES = 50;
const PATCH_MAX_BYTES = 4 * 1024 * 1024;
const FILE_MAX_BYTES = 1024 * 1024;
/** Swarm shows an inline comment with the lines before it, and finds the line again by them. */
const CONTEXT_LINES = 5;
// What `SwarmClient.addComment` takes; it would refuse only once earlier comments are posted.
const MAX_COMMENT_LENGTH = 65_536;
const MAX_CONTEXT_LINE_LENGTH = 8_192;
const MAX_CONTEXT_BYTES = 64 * 1024;
const fitsSwarm = (content: ReadonlyArray<string>) =>
  content.every((line) => line.length <= MAX_CONTEXT_LINE_LENGTH && !line.includes("\0")) &&
  Buffer.byteLength(JSON.stringify(content)) <= MAX_CONTEXT_BYTES;

type ReviewRef = ProviderRepositoryRef & { readonly number: number };

const isSwarmError = Schema.is(SwarmError);
const isPerforceError = Schema.is(PerforceError);
const fail = (operation: string) => (cause: unknown) => {
  const known = isSwarmError(cause)
    ? cause
    : isPerforceError(cause)
      ? fromPerforce(operation)(cause)
      : null;
  const detail = known?.detail ?? (cause instanceof Error ? cause.message : "The request failed.");
  return new PullRequestProviderError({
    provider: SWARM,
    operation,
    reason: known?.reason ?? "failed",
    detail,
    // A list shows only this part of a failure, and most of them need a step on the server.
    accessHint: detail,
    cause,
  });
};
const refuse = (operation: string, detail: string, reason: SwarmError["reason"] = "failed") =>
  new SwarmError({ operation, reason, detail });

const reviewKey = (input: ReviewRef) => `${input.cwd}\n${input.host}\n${input.number}`;
const parseReviewKey = (key: string) => {
  const [cwd = "", host = "", number = ""] = key.split("\n");
  return { cwd, host, number: Number(number) };
};

/** The line a comment is on, and which side of the comparison has it. */
function anchorOf({ position }: PullRequestReviewCommentDraft) {
  switch (position.kind) {
    case "added":
      return { side: "after", line: position.newLine } as const;
    case "deleted":
      return { side: "before", line: position.oldLine } as const;
    case "context":
      return position.side === "left"
        ? ({ side: "before", line: position.oldLine } as const)
        : ({ side: "after", line: position.newLine } as const);
  }
}

export const make = Effect.gen(function* () {
  const connections = yield* SwarmConnections;
  const store = yield* ContentDiffStore.make({ label: "swarm" }).pipe(Effect.orDie);

  const connect = Effect.fn("SwarmPullRequestProvider.connect")(function* (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
  }) {
    const connection = yield* connections.open(input.cwd);
    if (input.host !== undefined && input.host.toLowerCase() !== connection.host) {
      return yield* refuse(
        "connect",
        `This workspace's Perforce server uses the Swarm server ${connection.host}.`,
        "not-found",
      );
    }
    return connection;
  });

  // Opening a review reads its detail, activity and checks at once, and all start from it.
  const reviews = yield* Cache.makeWith(
    (key: string) => {
      const ref = parseReviewKey(key);
      return connect(ref).pipe(
        Effect.flatMap(({ run }) =>
          run("getReview", (client, signal) => client.get(ref.number, signal)),
        ),
        Effect.scoped,
      );
    },
    { capacity: 256, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 second" : 0) },
  );
  const getReview = (input: ReviewRef) => Cache.get(reviews, reviewKey(input));
  const forget = (input: ReviewRef) => Cache.invalidate(reviews, reviewKey(input));

  // A version's content never changes, but submitting it moves the content from a shelf.
  const versions = yield* Cache.makeWith(
    (key: string) => {
      const [, version = "", , ...ref] = key.split("\n");
      const input = parseReviewKey(ref.join("\n"));
      return Effect.gen(function* () {
        const connection = yield* connect(input);
        const review = yield* Cache.get(reviews, ref.join("\n"));
        return yield* SwarmDiffs.readVersion(store, connection, review, Number(version));
      }).pipe(Effect.scoped);
    },
    { capacity: 64, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 hour" : 0) },
  );
  const readDiff = Effect.fn("SwarmPullRequestProvider.readDiff")(function* (
    input: ReviewRef,
    commit?: string,
  ) {
    const review = yield* getReview(input);
    const version = commit === undefined ? review.versions.length : parseVersionId(commit);
    if (version === null) return yield* refuse("getDiff", "Swarm names versions v1, v2 and so on.");
    const pending = review.versions[version - 1]?.pending ?? false;
    // Another user may see less, and another workspace names the files differently.
    const { workspace } = yield* connect(input);
    const viewer = `${workspace.account}\0${workspace.name}`;
    return yield* Cache.get(versions, `${viewer}\n${version}\n${pending}\n${reviewKey(input)}`);
  });

  // The cached versions name contents of the store.
  const collector = yield* ContentDiffStore.makeCollector(store, Cache.invalidateAll(versions));

  /** Runs one write as the workspace's user, and drops what was read before it. */
  const write = <A>(
    input: ReviewRef,
    operation: string,
    request: (client: SwarmClient, signal: AbortSignal) => Promise<A>,
  ) =>
    connect(input).pipe(
      Effect.flatMap(({ run }) => run(operation, request)),
      Effect.scoped,
      Effect.ensuring(forget(input)),
    );

  const permissionsOf = Effect.fn("SwarmPullRequestProvider.permissionsOf")(function* (
    input: ReviewRef,
  ) {
    const { run, workspace } = yield* connect(input);
    const [review, transitions] = yield* Effect.all(
      [
        getReview(input),
        run("getTransitions", (client, signal) => client.transitions(input.number, signal)),
      ],
      { concurrency: "unbounded" },
    );
    const isClosed = swarmState(review) === "closed";
    return {
      actions: isClosed
        ? transitions.needsReview === undefined
          ? []
          : ["reopen"]
        : transitions.archived === undefined
          ? []
          : ["close"],
      comment: true,
      resolve: true,
      // Swarm does not count an author's vote.
      verdicts: review.author === workspace.user ? ["comment"] : VERDICTS,
      requestReviewers: true,
      headSha: versionId(review.versions.length),
    } satisfies PullRequestViewerPermissions & { readonly headSha: string };
  }, Effect.scoped);

  const readComments = (input: ReviewRef) =>
    connect(input).pipe(
      Effect.flatMap(({ run }) =>
        run("getComments", (client, signal) => client.comments(input.number, signal)),
      ),
      Effect.scoped,
    );

  /** The first comment of a thread, read from the review it must belong to. */
  const threadRoot = Effect.fn("SwarmPullRequestProvider.threadRoot")(function* (
    input: ReviewRef & { readonly threadId: string },
  ): Effect.fn.Return<SwarmComment, SwarmError> {
    const { comments } = yield* readComments(input);
    const root = threadsOf(comments).get(Number(input.threadId))?.[0];
    return (
      root ?? (yield* refuse("readThread", "This conversation is not on the review.", "not-found"))
    );
  });

  const inlineContext = Effect.fn("SwarmPullRequestProvider.inlineContext")(function* (
    input: ReviewRef,
    version: number,
    comment: PullRequestReviewCommentDraft,
  ) {
    const diff = yield* readDiff(input, versionId(version));
    const file = diff.files.find((candidate) => candidate.path === comment.path);
    if (file === undefined || file.isUnread) {
      return yield* refuse("submitReview", `${comment.path} has no lines to comment on.`);
    }
    const { side, line } = anchorOf(comment);
    const { stdout } = yield* store.read(diff.trees[side], comment.path, FILE_MAX_BYTES);
    const lines = stdout.split(/\r?\n/);
    if (line > lines.length) {
      return yield* refuse("submitReview", `${comment.path} has no line ${line} in this version.`);
    }
    const content = lines.slice(Math.max(0, line - CONTEXT_LINES), line);
    if (!fitsSwarm(content)) {
      return yield* refuse(
        "submitReview",
        `Line ${line} of ${comment.path} is too long to comment on in Swarm.`,
      );
    }
    return {
      file: file.depotFile,
      version,
      leftLine: side === "before" ? line : null,
      rightLine: side === "after" ? line : null,
      content,
    } satisfies SwarmCommentContext;
  });

  const provider: PullRequestProviderApi = {
    kind: SWARM,
    capabilities: CAPABILITIES,
    unavailableRequirement: {
      missing: "Perforce Swarm needs a workspace whose server names a Swarm server.",
      unauthenticated: "Run p4 login -a on the server to read Swarm reviews.",
    },

    // One Swarm serves many Perforce accounts, and each folder has its own.
    scopesByFolder: true,
    credentialScope: ({ cwd }) =>
      cwd === undefined
        ? Effect.succeed("")
        : connections.open(cwd).pipe(
            Effect.map(({ workspace }) => workspace.user),
            Effect.scoped,
            // Not the account of another folder that cannot be read either.
            Effect.orElseSucceed(() => `?${cwd}`),
          ),

    getViewer: Effect.fn("SwarmPullRequestProvider.getViewer")(
      function* (input) {
        return (yield* connect(input)).workspace.user;
      },
      Effect.scoped,
      Effect.mapError(fail("getViewer")),
    ),

    listChangeRequests: Effect.fn("SwarmPullRequestProvider.listChangeRequests")(
      function* (input) {
        const { run, baseUrl, workspace } = yield* connect(input);
        const states = swarmStatesFor(input.state);
        const items: ProviderChangeRequest[] = [];
        let after = Number(input.cursor?.resumeAfter) || undefined;
        let hasMore = true;
        let hasUnread = false;
        for (
          let page = 0;
          page < MAX_LIST_PAGES && hasMore && items.length < input.limit;
          page += 1
        ) {
          // Never more than is still wanted, so that no row is dropped between two pages.
          const max = Math.min(PAGE_SIZE, input.limit - items.length);
          const from = after;
          const listed = yield* run("listReviews", (client, signal) =>
            client.listPage(
              {
                max,
                ...(from === undefined ? {} : { after: from }),
                ...(states === undefined ? {} : { state: states }),
                ...(input.involvement === "all"
                  ? {}
                  : {
                      currentUser: input.involvement === "authored" ? "author" : "participant",
                    }),
              },
              signal,
            ),
          );
          for (const review of listed.reviews) {
            if (input.involvement === "reviewing" && review.author === workspace.user) continue;
            const item = toChangeRequest(review, baseUrl);
            if (input.state === "all" || item.state === input.state) items.push(item);
          }
          hasUnread ||= listed.skipped > 0;
          const next = listed.lastSeen;
          // Newest first, so a position that does not go down would read the same page again.
          const advances = next !== null && next > 0 && (from === undefined || next < from);
          hasMore = advances && listed.reviews.length + listed.skipped >= max;
          after = advances ? next : undefined;
        }
        return {
          items,
          truncated: hasMore || hasUnread,
          continues: hasMore,
          ...(hasMore && after !== undefined ? { resumeAfter: String(after) } : {}),
        };
      },
      Effect.scoped,
      Effect.mapError(fail("listChangeRequests")),
    ),

    getChangeRequestSummary: Effect.fn("SwarmPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const [{ baseUrl }, review] = yield* Effect.all([connect(input), getReview(input)]);
        return {
          ...toChangeRequest(review, baseUrl),
          changedFiles: review.complexity?.filesModified ?? 0,
          headSha: versionId(review.versions.length),
        };
      },
      Effect.scoped,
      Effect.mapError(fail("getChangeRequestSummary")),
    ),

    getChangeRequestChecks: Effect.fn("SwarmPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const [{ baseUrl }, review] = yield* Effect.all([connect(input), getReview(input)]);
        const { state, url } = toChangeRequest(review, baseUrl);
        return { state, checks: swarmChecks(review, url).checks };
      },
      Effect.scoped,
      Effect.mapError(fail("getChangeRequestChecks")),
    ),

    getChangeRequest: Effect.fn("SwarmPullRequestProvider.getChangeRequest")(
      function* (input) {
        const [{ baseUrl }, review, permissions] = yield* Effect.all(
          [connect(input), getReview(input), permissionsOf(input)],
          { concurrency: "unbounded" },
        );
        const { headSha, ...viewerPermissions } = permissions;
        const item = toChangeRequest(review, baseUrl);
        return {
          ...item,
          headSha,
          body: splitDescription(review).body,
          changedFiles: review.complexity?.filesModified ?? 0,
          reviewers: reviewersOf(review).map(swarmActor),
          checks: swarmChecks(review, item.url).checks,
          mergeCapabilities: { merge: false, squash: false, rebase: false },
          viewerPermissions,
        };
      },
      Effect.scoped,
      Effect.mapError(fail("getChangeRequest")),
    ),

    forgetChangeRequestReads: () => Cache.invalidateAll(reviews),

    getChangeRequestActivity: Effect.fn("SwarmPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const [{ workspace, baseUrl }, review, { comments, skipped }] = yield* Effect.all(
          [connect(input), getReview(input), readComments(input)],
          { concurrency: "unbounded" },
        );
        const paths = yield* SwarmDiffs.workspacePaths(
          workspace,
          comments.flatMap(({ context }) => context.file ?? []),
        );
        return toActivity({
          review,
          comments,
          skipped,
          baseUrl,
          viewer: workspace.user,
          pathOf: (depotFile) => paths.get(depotFile) ?? depotFile,
        });
      },
      Effect.scoped,
      Effect.mapError(fail("getChangeRequestActivity")),
    ),

    getViewerPermissions: (input) =>
      permissionsOf(input).pipe(Effect.mapError(fail("getViewerPermissions"))),

    getDiff: Effect.fn("SwarmPullRequestProvider.getDiff")(
      function* (input) {
        const { trees, isPartial } = yield* readDiff(input, input.commit);
        const { stdout: patch, stdoutTruncated } = yield* store.diff(trees, {
          format: "patch",
          ignoreWhitespace: false,
          maxOutputBytes: PATCH_MAX_BYTES,
          ...(input.path === undefined ? {} : { paths: [input.path] }),
        });
        return {
          patch,
          truncated: isPartial || stdoutTruncated,
          nextCursor: null,
        };
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("getDiff")),
    ),

    getDiffFilePaths: Effect.fn("SwarmPullRequestProvider.getDiffFilePaths")(
      function* (input) {
        const { trees } = yield* readDiff(input, input.commit);
        const files = yield* store.changedFiles(trees, false);
        return {
          files: files.map(({ path, previousPath }) => ({
            oldPath: previousPath ?? path,
            newPath: path,
          })),
          nextCursor: null,
        };
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("getDiffFilePaths")),
    ),

    getDiffFileContents: Effect.fn("SwarmPullRequestProvider.getDiffFileContents")(
      function* (input) {
        const { trees } = yield* readDiff(input, input.commit);
        const read = (tree: string, path: string) =>
          store.read(tree, path, FILE_MAX_BYTES).pipe(Effect.map(({ stdout }) => stdout));
        const [oldContents, newContents] = yield* Effect.all([
          input.changeType === "new" ? Effect.succeed("") : read(trees.before, input.oldPath),
          input.changeType === "deleted" ? Effect.succeed("") : read(trees.after, input.newPath),
        ]);
        return { oldContents, newContents };
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("getDiffFileContents")),
    ),

    getFileStats: Effect.fn("SwarmPullRequestProvider.getFileStats")(
      function* (input) {
        const { trees, isPartial } = yield* readDiff(input);
        const files = yield* store.changedFiles(trees, false);
        return {
          files: files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
          truncated: isPartial,
        };
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("getFileStats")),
    ),

    getFileRevisions: Effect.fn("SwarmPullRequestProvider.getFileRevisions")(
      function* (input) {
        const { trees, isPartial } = yield* readDiff(input);
        const files = yield* store.changedFiles(trees, false);
        return {
          revisions: new Map(
            files.flatMap(({ path, changeType, fingerprint }) =>
              fingerprint === undefined
                ? []
                : [[path, changeType === "deleted" ? "" : (fingerprint.split(":")[1] ?? "")]],
            ),
          ),
          complete: !isPartial,
        };
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("getFileRevisions")),
    ),

    runAction: (input) => {
      const target =
        input.action === "close" ? "archived" : input.action === "reopen" ? "needsReview" : null;
      return (
        target === null
          ? refuse("runAction", "Swarm reviews can only be archived and opened again from here.")
          : write(input, "runAction", (client, signal) =>
              client.transition(input.number, target, signal),
            )
      ).pipe(Effect.asVoid, Effect.mapError(fail("runAction")));
    },

    comment: (input) =>
      write(input, "comment", (client, signal) =>
        client.addComment(input.number, { body: input.body }, signal),
      ).pipe(Effect.asVoid, Effect.mapError(fail("comment"))),

    updateComment: Effect.fn("SwarmPullRequestProvider.updateComment")(
      function* (input) {
        const { comments } = yield* readComments(input);
        const id = Number(input.commentId);
        if (!comments.some((comment) => comment.id === id)) {
          return yield* refuse("updateComment", "This comment is not on the review.", "not-found");
        }
        yield* write(input, "updateComment", (client, signal) =>
          client.editComment(id, { body: input.body }, signal),
        );
      },
      Effect.mapError(fail("updateComment")),
    ),

    submitReview: Effect.fn("SwarmPullRequestProvider.submitReview")(
      function* (input) {
        const review = yield* getReview(input);
        const version = review.versions.length;
        if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== versionId(version)) {
          return yield* refuse("submitReview", "The review has a newer version. Look at it first.");
        }
        // Everything that can be refused is checked before the first comment is posted.
        if (version < 1 && (input.verdict !== "comment" || input.comments.length > 0)) {
          return yield* refuse("submitReview", "Swarm is still reading the files of this review.");
        }
        for (const body of [input.body, ...input.comments.map((comment) => comment.body)]) {
          if (body.length > MAX_COMMENT_LENGTH || body.includes("\0")) {
            return yield* refuse("submitReview", "A comment is too long for Swarm.");
          }
        }
        if (input.comments.some((comment) => comment.body.trim() === "")) {
          return yield* refuse("submitReview", "A line comment is empty.");
        }
        const contexts = yield* Effect.forEach(input.comments, (comment) =>
          inlineContext(input, version, comment),
        );
        if (input.verdict !== "comment") {
          const { verdicts } = yield* permissionsOf(input);
          if (!verdicts.includes(input.verdict)) {
            return yield* refuse("submitReview", "Swarm does not count a vote on your own review.");
          }
        }
        yield* Effect.forEach(input.comments, (comment, index) =>
          write(input, "submitReview", (client, signal) =>
            client.addComment(
              input.number,
              { body: comment.body, context: contexts[index]! },
              signal,
            ),
          ),
        );
        if (input.body.trim() !== "") {
          yield* write(input, "submitReview", (client, signal) =>
            client.addComment(input.number, { body: input.body }, signal),
          );
        }
        if (input.verdict === "comment") return;
        const vote = input.verdict === "approve" ? "up" : "down";
        yield* write(input, "submitReview", (client, signal) =>
          client.vote(input.number, version, vote, signal),
        );
      },
      Effect.scoped,
      collector.use,
      Effect.mapError(fail("submitReview")),
    ),

    listReviewerCandidates: Effect.fn("SwarmPullRequestProvider.listReviewerCandidates")(
      function* (input) {
        const [{ workspace }, review] = yield* Effect.all([connect(input), getReview(input)]);
        const query = input.query?.trim().toLowerCase() ?? "";
        const list = (...names: ReadonlyArray<string>) =>
          workspace.run("users", (p4) => p4.run("users", ["-m", String(MAX_USERS), ...names]));
        const { records: first } = yield* list();
        // Past the first ones Perforce finds users by login only, and the case as it is typed.
        const typed = input.query?.trim() ?? "";
        const { records: found } =
          first.length < MAX_USERS || !/^[\w.-]+$/u.test(typed)
            ? { records: [] }
            : yield* list(...new Set([typed, query].map((name) => `*${name}*`)));
        const records = [
          ...new Map([...first, ...found].map((record) => [record.User, record])).values(),
        ];
        const matches = records.flatMap(({ User: login, FullName: name }) =>
          login === undefined ||
          login === review.author ||
          ![login, name ?? ""].some((text) => text.toLowerCase().includes(query))
            ? []
            : [
                {
                  ...swarmActor(login),
                  id: login,
                  name: name ?? null,
                  kind: "user" as const,
                  isRequested: Object.hasOwn(review.participants, login),
                },
              ],
        );
        return {
          candidates: matches.slice(0, MAX_CANDIDATES),
          truncated: matches.length > MAX_CANDIDATES || first.length >= MAX_USERS,
        };
      },
      Effect.scoped,
      Effect.mapError(fail("listReviewerCandidates")),
    ),

    setReviewerRequest: (input) =>
      (input.requested
        ? write(input, "setReviewerRequest", (client, signal) =>
            client.appendReviewers(
              input.number,
              input.reviewers.map(({ id }) => id),
              signal,
            ),
          )
        : refuse("setReviewerRequest", "Remove a reviewer in Swarm itself.")
      ).pipe(Effect.asVoid, Effect.mapError(fail("setReviewerRequest"))),

    replyToThread: Effect.fn("SwarmPullRequestProvider.replyToThread")(
      function* (input) {
        const root = yield* threadRoot(input);
        yield* write(input, "replyToThread", (client, signal) =>
          client.addComment(
            input.number,
            { body: input.body, context: { comment: root.id } },
            signal,
          ),
        );
      },
      Effect.mapError(fail("replyToThread")),
    ),

    setReaction: () => fail("setReaction")(refuse("setReaction", "Swarm reactions stay in Swarm.")),

    setThreadResolution: Effect.fn("SwarmPullRequestProvider.setThreadResolution")(
      function* (input) {
        const root = yield* threadRoot(input);
        if (root.taskState === "comment") {
          return yield* refuse("setThreadResolution", "Only a task can be resolved in Swarm.");
        }
        yield* write(input, "setThreadResolution", (client, signal) =>
          client.editComment(root.id, { taskState: input.resolved ? "addressed" : "open" }, signal),
        );
      },
      Effect.mapError(fail("setThreadResolution")),
    ),
  };
  return provider;
});
