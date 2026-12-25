import type { PullRequestComment, PullRequestReviewThread } from "@t3tools/contracts/pullRequest";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  isSwarmReview,
  openTaskCount,
  swarmConversations,
  swarmReviewState,
  swarmVotes,
} from "./swarmReview.logic";

const label = (review: Parameters<typeof swarmReviewState>[0]) =>
  mSource(swarmReviewState(review).label);
const actor = (login: string) => ({ login, name: null, avatarUrl: null });
const comment = (id: string, extra: Partial<PullRequestComment> = {}): PullRequestComment => ({
  id,
  kind: "issue-comment",
  author: actor("bob"),
  body: id,
  createdAt: `2026-01-0${id.at(-1)}T00:00:00.000Z`,
  url: null,
  path: null,
  reviewState: null,
  ...extra,
});
const thread = (id: string, extra: Partial<PullRequestReviewThread> = {}) =>
  ({
    id,
    path: "src/a.ts",
    line: 3,
    side: "right",
    isResolved: false,
    isOutdated: false,
    canResolve: false,
    comments: [comment(id)],
    ...extra,
  }) as PullRequestReviewThread;

it("tells Swarm reviews from pull requests", () => {
  expect(isSwarmReview({ repository: "swarm/reviews" })).toBe(true);
  expect(isSwarmReview({ repository: "acme/web" })).toBe(false);
  const repository = "swarm/reviews";
  expect(isSwarmReview({ repository, host: "reviews.example.com" })).toBe(true);
  expect(isSwarmReview({ repository, host: "github.com" })).toBe(false);
  const url = "https://github.com/swarm/reviews/pull/7";
  expect(isSwarmReview({ repository, url })).toBe(false);
});

describe("swarmReviewState", () => {
  it("uses Swarm's own names", () => {
    expect(label({ state: "open", hostState: "needsRevision" })).toBe("Needs revision");
    expect(label({ state: "open", hostState: "approved" })).toBe("Approved");
    expect(label({ state: "merged", hostState: "approved" })).toBe("Submitted");
    expect(label({ state: "closed", hostState: "rejected" })).toBe("Rejected");
  });

  it("follows an action that Swarm's name does not reflect yet", () => {
    expect(label({ state: "closed", hostState: "needsReview" })).toBe("Archived");
    expect(label({ state: "open", hostState: "archived" })).toBe("Needs review");
  });
});

it("reads votes apart from the conversations", () => {
  const detail = {
    comments: [
      comment("c3"),
      comment("vote-1", { kind: "review", author: actor("Ann"), reviewState: "APPROVED" }),
      comment("vote-2", { kind: "review", reviewState: "CHANGES_REQUESTED" }),
    ],
    reviewThreads: [thread("t2")],
    overviewThreads: [
      { ...thread("t1", { canResolve: true }), path: null, line: null },
      { ...thread("t4", { canResolve: true, isResolved: true }), path: null, line: null },
    ],
  };
  expect(swarmVotes(detail)).toEqual(
    new Map([
      ["ann", "up"],
      ["bob", "down"],
    ]),
  );
  const conversations = swarmConversations(detail);
  expect(conversations.map((entry) => [entry.thread.id, entry.path, entry.isTask])).toEqual([
    ["t1", null, true],
    ["t2", "src/a.ts", false],
    ["c3", null, false],
    ["t4", null, true],
  ]);
  expect(openTaskCount(conversations)).toBe(1);
});
