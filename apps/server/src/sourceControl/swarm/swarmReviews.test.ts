import { expect, it } from "@effect/vitest";
import type { SwarmComment, SwarmReview } from "@rip4/swarm";

import { printedSides } from "./swarmDiffs.ts";
import {
  parseVersionId,
  splitDescription,
  swarmState,
  toActivity,
  toChangeRequest,
} from "./swarmReviews.ts";

const BASE = "https://swarm.example.com";
const review: SwarmReview = {
  id: 9,
  author: "ana",
  changes: [8, 10],
  description: "Improve a file\n\nIt also adds another.\n",
  state: "needsReview",
  participants: { ana: {}, ben: { vote: 1, voteVersion: 1, voteStale: true }, cy: {} },
  versions: [
    { change: 9, archiveChange: 10, pending: true, user: "ana", time: 1_800_000_000 },
    { change: 9, archiveChange: 11, pending: true, user: "ana", time: 1_800_000_100 },
  ],
  created: 1_800_000_000,
  updated: 1_800_000_200,
  pending: true,
  commits: [],
  complexity: { filesModified: 2, linesAdded: 3, linesEdited: 2, linesDeleted: 1 },
};
const comment = (id: number, extra: Partial<SwarmComment> = {}): SwarmComment => ({
  id,
  user: "ben",
  body: `comment ${id}`,
  taskState: "comment",
  context: {},
  time: 1_800_000_000 + id,
  ...extra,
});

it("shows a review the way a pull request is listed", () => {
  expect(toChangeRequest(review, BASE)).toMatchObject({
    number: 9,
    title: "Improve a file",
    url: "https://swarm.example.com/reviews/9",
    state: "open",
    additions: 5,
    deletions: 3,
    updatedAt: "2027-01-15T08:03:20.000Z",
    // A vote on an earlier version counts as none.
    reviewRequestLogins: ["ben", "cy"],
    reviewDecision: "review-required",
    checksState: null,
  });
  expect(splitDescription(review).body).toBe("It also adds another.");
  expect(splitDescription({ id: 4, description: "\n" }).title).toBe("Review 4");
});

it.each([
  ["needsReview", true, "open"],
  ["needsRevision", true, "open"],
  ["approved", true, "open"],
  ["approved", undefined, "open"],
  ["approved", false, "merged"],
  ["rejected", true, "closed"],
  ["archived", false, "closed"],
] as const)("%s with pending work %s is %s", (state, pending, expected) => {
  expect(swarmState(pending === undefined ? { state } : { state, pending })).toBe(expected);
});

it.each([
  ["approved", {}, "approved"],
  ["needsRevision", {}, "changes-requested"],
  ["needsReview", { vote: -1 }, "changes-requested"],
  ["needsReview", { vote: -1, voteStale: true }, "review-required"],
  // Somebody still has to approve the review itself.
  ["needsReview", { vote: 1 }, "review-required"],
] as const)("state %s with vote %j reads as %s", (state, vote, expected) => {
  const participants = { ana: {}, ben: vote };
  expect(toChangeRequest({ ...review, state, participants }, BASE).reviewDecision).toBe(expected);
});

it("sorts comments into remarks, threads on lines, and tasks", () => {
  const file = "//depot/a.txt";
  const activity = toActivity({
    review: { ...review, participants: { ana: {}, ben: { vote: -1, voteVersion: 2 } } },
    comments: [
      comment(1),
      comment(2, { context: { file, version: 1, leftLine: null, rightLine: 3 } }),
      comment(3, { context: { comment: 2, version: 1 } }),
      // Swarm lets a reply answer a reply; both belong to the first comment's thread.
      comment(4, { user: "ana", context: { comment: 3 }, edited: 1_800_000_050 }),
      comment(5, { context: { file, version: 2, leftLine: 7, rightLine: null } }),
      comment(6, { taskState: "addressed" }),
      comment(7, {
        taskState: "open",
        context: { file, version: 2, leftLine: null, rightLine: 1 },
      }),
    ],
    skipped: 0,
    baseUrl: BASE,
    viewer: "ana",
    pathOf: () => "src/a.txt",
  });
  expect(activity.comments.map(({ id, kind, reviewState }) => [id, kind, reviewState])).toEqual([
    ["1", "issue-comment", null],
    ["vote-ben", "review", "CHANGES_REQUESTED"],
  ]);
  expect(
    activity.reviewThreads.map((thread) => ({
      ...thread,
      comments: thread.comments.map(({ id }) => id),
    })),
  ).toEqual([
    {
      id: "2",
      path: "src/a.txt",
      line: 3,
      side: "right",
      isResolved: false,
      isOutdated: true,
      canResolve: false,
      comments: ["2", "3", "4"],
    },
    {
      id: "5",
      path: "src/a.txt",
      line: 7,
      side: "left",
      isResolved: false,
      isOutdated: false,
      canResolve: false,
      comments: ["5"],
    },
    {
      id: "7",
      path: "src/a.txt",
      line: 1,
      side: "right",
      isResolved: false,
      isOutdated: false,
      canResolve: true,
      comments: ["7"],
    },
  ]);
  expect(activity.reviewThreads[0]?.comments[2]).toMatchObject({
    canEdit: true,
    editedAt: "2027-01-15T08:00:50.000Z",
  });
  expect(activity.overviewThreads).toMatchObject([{ id: "6", isResolved: true, canResolve: true }]);
  expect(activity.commits.map(({ oid }) => parseVersionId(oid))).toEqual([1, 2]);
});

it("reads a shelved file against the revision it was opened at, a submitted one against the last", () => {
  const file = { depotFile: "//depot/a.txt", action: "edit", rev: 3 };
  const shelf = { isPending: true, change: 10 };
  const submitted = { isPending: false, change: 12 };
  expect(printedSides(file, shelf)).toEqual({
    before: "//depot/a.txt#3",
    after: "//depot/a.txt@=10",
  });
  expect(printedSides(file, submitted)).toEqual({
    before: "//depot/a.txt#2",
    after: "//depot/a.txt#3",
  });
  expect(printedSides({ ...file, action: "add", rev: 1 }, shelf).before).toBeNull();
  expect(printedSides({ ...file, action: "delete" }, shelf).after).toBeNull();
});
