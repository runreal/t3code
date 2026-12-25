import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  PullRequestComment,
  PullRequestDetailView,
  PullRequestListEntry,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";
import { msg, type Msg } from "gt-react";

const SWARM = sourceControlClients.get("swarm");

/** True for a panel tab that names a review on a Swarm server. */
export const isSwarmReview = (target: { readonly repository: string }) =>
  target.repository === SWARM.repositoryPathHint;

export interface SwarmStatePresentation {
  readonly label: string | Msg;
  readonly variant: "warning" | "error" | "success" | "secondary" | "info";
}

const STATES: Readonly<Record<string, SwarmStatePresentation>> = {
  needsReview: { label: msg("Needs review"), variant: "info" },
  needsRevision: { label: msg("Needs revision"), variant: "warning" },
  approved: { label: msg({ context: "review state" })`Approved`, variant: "success" },
  rejected: { label: msg("Rejected"), variant: "error" },
  archived: { label: msg("Archived"), variant: "secondary" },
};
const SUBMITTED: SwarmStatePresentation = {
  label: msg({ context: "review state" })`Submitted`,
  variant: "success",
};

/** Swarm's state of a review. Its own name can trail `state`, which an action updates at once. */
export function swarmReviewState(
  review: Pick<PullRequestListEntry, "state" | "hostState">,
): SwarmStatePresentation {
  const named = review.hostState ?? "";
  if (review.state === "merged") return SUBMITTED;
  if (review.state === "closed") return named === "rejected" ? STATES.rejected! : STATES.archived!;
  return (
    (named === "rejected" || named === "archived" ? undefined : STATES[named]) ??
    STATES.needsReview!
  );
}

export type SwarmVote = "up" | "down";

/** The current vote of each reviewer who has one, by lower-case login. */
export function swarmVotes(
  detail: Pick<PullRequestDetailView, "comments">,
): ReadonlyMap<string, SwarmVote> {
  return new Map(
    detail.comments.flatMap(({ kind, author, reviewState }) =>
      kind !== "review" || author === null || reviewState === null
        ? []
        : [[author.login.toLowerCase(), reviewState === "APPROVED" ? "up" : "down"] as const],
    ),
  );
}

export interface SwarmConversation {
  readonly thread: PullRequestReviewThread;
  /** Null for a conversation on the review itself. */
  readonly path: string | null;
  /** Someone has to act on it, so it is open until it is resolved. */
  readonly isTask: boolean;
  /** The remark alone, where no thread was read for it. */
  readonly comment: PullRequestComment | null;
}

/** Every conversation of a review, oldest first as Swarm lists them. */
export function swarmConversations(
  detail: Pick<PullRequestDetailView, "comments" | "reviewThreads" | "overviewThreads">,
): ReadonlyArray<SwarmConversation> {
  const threads = [...detail.reviewThreads, ...(detail.overviewThreads ?? [])].map(
    (thread): SwarmConversation => ({
      thread: { ...thread, path: thread.path ?? "" },
      path: thread.path,
      isTask: thread.canResolve === true,
      comment: null,
    }),
  );
  const remarks = detail.comments.flatMap((comment): ReadonlyArray<SwarmConversation> =>
    comment.kind === "review"
      ? []
      : [
          {
            thread: {
              id: comment.id,
              path: "",
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: false,
              canResolve: false,
              comments: [comment],
            },
            path: null,
            isTask: false,
            comment,
          },
        ],
  );
  const startedAt = ({ thread }: SwarmConversation) => thread.comments[0]?.createdAt ?? "";
  return [...threads, ...remarks].toSorted((left, right) =>
    startedAt(left).localeCompare(startedAt(right)),
  );
}

export const openTaskCount = (conversations: ReadonlyArray<SwarmConversation>) =>
  conversations.filter(({ isTask, thread }) => isTask && !thread.isResolved).length;
