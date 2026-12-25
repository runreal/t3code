import { expect, it } from "@effect/vitest";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";

import { resolveTarget } from "./pullRequestTarget.ts";

// Nothing in this server's name says Swarm, so only the project's own address does.
const project = {
  repositoryIdentity: {
    canonicalKey: "code.example.com/swarm/reviews",
    locator: {
      source: "git-remote",
      remoteName: "swarm",
      remoteUrl: "https://code.example.com/swarm/reviews",
    },
    webUrl: "https://code.example.com/tools/reviews",
    displayName: "swarm/reviews",
    provider: SourceControlProviderKind.make("swarm"),
  },
} as OrchestrationProjectShell;
const expected = {
  host: "code.example.com",
  repository: "swarm/reviews",
  number: 12,
  url: "https://code.example.com/tools/reviews/12",
};

it.effect.each([
  { url: "https://code.example.com/tools/reviews/12" },
  { url: "https://code.example.com/tools/reviews/12/v3#comment-4" },
  { number: 12 },
])("finds a review of the project's own Swarm server from %j", (target) =>
  Effect.gen(function* () {
    expect(yield* resolveTarget(target, project)).toEqual(expected);
  }),
);

it.effect.each([
  "https://code.example.com/tools/reviews",
  "https://code.example.com/tools/reviews/latest",
  "https://other.example.com/tools/reviews/12",
])("does not take %s for one", (url) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(resolveTarget({ url }, project));
    expect(error._tag).toBe("PullRequestUrlInvalidError");
  }),
);
