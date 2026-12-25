import type { SwarmComment, SwarmReview, SwarmReviewState } from "@rip4/swarm";
import type {
  PullRequestActor,
  PullRequestComment,
  PullRequestConversationThread,
  PullRequestListState,
  PullRequestOverviewThread,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import type {
  ProviderChangeRequest,
  ProviderChangeRequestActivity,
  ProviderCheck,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";

const TITLE_MAX = 200;

export const swarmActor = (login: string): PullRequestActor => ({
  login,
  name: null,
  avatarUrl: null,
});

const isoTime = (seconds: number | undefined) =>
  DateTime.formatIso(DateTime.makeUnsafe((seconds ?? 0) * 1000));

/** The first line and the rest, as a commit message is split. */
export function splitDescription(review: Pick<SwarmReview, "id" | "description">) {
  const [first = "", ...rest] = review.description.trim().split(/\r?\n/);
  const title = first.trim() || `Review ${review.id}`;
  return title.length > TITLE_MAX
    ? { title: `${title.slice(0, TITLE_MAX - 1)}…`, body: review.description.trim() }
    : { title, body: rest.join("\n").trim() };
}

/** An approved review stays open until its work is submitted. */
export function swarmState(review: Pick<SwarmReview, "state" | "pending">): PullRequestState {
  if (review.state === "rejected" || review.state === "archived") return "closed";
  return review.state === "approved" && review.pending === false ? "merged" : "open";
}

/** The Swarm states that can hold a review of `state`; the exact answer also needs `swarmState`. */
export const swarmStatesFor = (
  state: PullRequestListState,
): ReadonlyArray<SwarmReviewState> | undefined =>
  state === "open"
    ? ["needsReview", "needsRevision", "approved"]
    : state === "merged"
      ? ["approved"]
      : state === "closed"
        ? ["rejected", "archived"]
        : undefined;

const currentVote = (review: SwarmReview, user: string) => {
  const participant = review.participants[user];
  return participant === undefined || participant.voteStale ? 0 : (participant.vote ?? 0);
};

export const reviewersOf = (review: SwarmReview) =>
  Object.keys(review.participants).filter((user) => user !== review.author);

/** Only the state approves a review: a vote up is advice to whoever sets it. */
function reviewDecision(review: SwarmReview): PullRequestReviewDecision {
  if (review.state === "approved") return "approved";
  return review.state === "needsRevision" ||
    reviewersOf(review).some((user) => currentVote(review, user) === -1)
    ? "changes-requested"
    : "review-required";
}

const TEST_STATES: Readonly<Record<string, Pick<ProviderCheck, "status"> & { rollup: string }>> = {
  pass: { status: "success", rollup: "passing" },
  fail: { status: "failure", rollup: "failing" },
  running: { status: "pending", rollup: "pending" },
};

export function swarmChecks(review: SwarmReview, url: string) {
  const known = TEST_STATES[review.testStatus ?? ""];
  return known === undefined
    ? { checks: [], checksState: null }
    : {
        checks: [{ name: "Swarm tests", status: known.status, description: null, url }],
        checksState: known.rollup as "passing" | "failing" | "pending",
      };
}

const reviewUrl = (baseUrl: string, id: number) => `${baseUrl}/reviews/${id}`;

export function toChangeRequest(review: SwarmReview, baseUrl: string) {
  const state = swarmState(review);
  const updatedAt = isoTime(review.updated ?? review.created);
  const url = reviewUrl(baseUrl, review.id);
  const size = review.complexity;
  // Swarm counts a changed line once, where a diff shows it removed and added.
  const edited = size?.linesEdited ?? 0;
  return {
    number: review.id,
    title: splitDescription(review).title,
    url,
    author: swarmActor(review.author),
    headBranch: `review-${review.id}`,
    baseBranch: review.versions.at(-1)?.stream ?? "depot",
    state,
    isDraft: false,
    mergeability: "unknown",
    additions: (size?.linesAdded ?? 0) + edited,
    deletions: (size?.linesDeleted ?? 0) + edited,
    createdAt: isoTime(review.created ?? review.updated),
    // Swarm keeps no time for these; nothing usually happens to a review after them.
    closedAt: state === "open" ? null : updatedAt,
    mergedAt: state === "merged" ? updatedAt : null,
    updatedAt,
    reviewRequestLogins: reviewersOf(review).filter((user) => currentVote(review, user) === 0),
    labels: [],
    reviewDecision: reviewDecision(review),
    checksState: swarmChecks(review, url).checksState,
    hostState: review.state,
  } satisfies ProviderChangeRequest;
}

/** A version's name where Git hosts put a commit: `v3` is the third. */
export const versionId = (version: number) => `v${version}`;
export function parseVersionId(id: string): number | null {
  const version = Number(/^v(\d{1,6})$/u.exec(id)?.[1]);
  return version > 0 ? version : null;
}

const isTaskDone = (comment: SwarmComment) =>
  comment.taskState === "addressed" || comment.taskState === "verified";

/** Comments with the thread each belongs to: Swarm lets a reply answer another reply. */
export function threadsOf(comments: ReadonlyArray<SwarmComment>) {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const threads = new Map<number, SwarmComment[]>();
  for (const comment of comments) {
    let root = comment;
    const seen = new Set([root.id]);
    for (;;) {
      const parent = byId.get(root.context.comment ?? 0);
      if (parent === undefined || seen.has(parent.id)) break;
      seen.add(parent.id);
      root = parent;
    }
    const thread = threads.get(root.id) ?? [];
    threads.set(root.id, thread);
    if (comment === root) thread.unshift(comment);
    else thread.push(comment);
  }
  return threads;
}

export function toActivity(input: {
  readonly review: SwarmReview;
  readonly comments: ReadonlyArray<SwarmComment>;
  readonly skipped: number;
  readonly baseUrl: string;
  readonly viewer: string;
  /** The workspace path of a depot file, as the diff names it. */
  readonly pathOf: (depotFile: string) => string;
}): ProviderChangeRequestActivity {
  const { review, viewer } = input;
  const url = reviewUrl(input.baseUrl, review.id);
  const written = (comment: SwarmComment) => ({
    id: String(comment.id),
    author: swarmActor(comment.user),
    body: comment.body,
    createdAt: isoTime(comment.time),
    editedAt: comment.edited === undefined ? null : isoTime(comment.edited),
    url: `${url}#comment-${comment.id}`,
    canEdit: comment.user === viewer,
  });

  const comments: PullRequestComment[] = [];
  const reviewThreads: PullRequestReviewThread[] = [];
  const overviewThreads: PullRequestOverviewThread[] = [];
  for (const thread of threadsOf(input.comments).values()) {
    const root = thread[0]!;
    const { file, leftLine, rightLine, version } = root.context;
    const isTask = root.taskState !== "comment";
    if (file === undefined && !isTask && thread.length === 1) {
      comments.push({ ...written(root), kind: "issue-comment", path: null, reviewState: null });
      continue;
    }
    const common = {
      id: String(root.id),
      side: rightLine == null && leftLine != null ? "left" : "right",
      isResolved: isTaskDone(root),
      isOutdated: version !== undefined && version < review.versions.length,
      comments: thread.map(written),
      canResolve: isTask,
    } satisfies Omit<PullRequestConversationThread, "path" | "line">;
    if (file === undefined) overviewThreads.push({ ...common, path: null, line: null });
    else {
      reviewThreads.push({
        ...common,
        path: input.pathOf(file),
        line: rightLine ?? leftLine ?? null,
      });
    }
  }
  // Swarm keeps no time for a vote, so a current one is shown at the review's last change.
  for (const user of reviewersOf(review)) {
    const vote = currentVote(review, user);
    if (vote === 0) continue;
    comments.push({
      id: `vote-${user}`,
      kind: "review",
      author: swarmActor(user),
      body: "",
      createdAt: isoTime(review.updated),
      url: null,
      path: null,
      reviewState: vote === 1 ? "APPROVED" : "CHANGES_REQUESTED",
    });
  }

  return {
    author: swarmActor(review.author),
    reviewers: reviewersOf(review).map(swarmActor),
    currentApprovers: reviewersOf(review)
      .filter((user) => currentVote(review, user) === 1)
      .map(swarmActor),
    comments: comments.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
    commentCount: comments.length,
    commentsTruncated: input.skipped > 0,
    reviewThreads,
    overviewThreads,
    commits: review.versions.map((version, index) => ({
      oid: versionId(index + 1),
      messageHeadline: `Version ${index + 1}`,
      committedDate: isoTime(version.time),
      ...(version.user === undefined ? {} : { authors: [swarmActor(version.user)] }),
    })),
  };
}
