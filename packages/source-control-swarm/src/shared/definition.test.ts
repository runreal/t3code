import { expect, it } from "@effect/vitest";

import { definition, parseChangeRequestUrl } from "./definition.ts";

it.each([
  ["https://swarm.acme.com/reviews/12", "swarm.acme.com", "https://swarm.acme.com/reviews"],
  ["https://swarm.acme.com/reviews/12/v3/", "swarm.acme.com", "https://swarm.acme.com/reviews"],
  [
    "https://p4.acme.com/swarm/reviews/12#comment-4",
    "p4.acme.com",
    "https://p4.acme.com/swarm/reviews",
  ],
  [
    "https://review.acme.internal/reviews/12",
    "review.acme.internal",
    "https://review.acme.internal/reviews",
  ],
])("reads %s as a review", (url, host, repositoryUrl) => {
  expect(parseChangeRequestUrl(new URL(url))).toEqual({
    host,
    repository: "swarm/reviews",
    number: 12,
    repositoryUrl,
  });
});

it("keeps a port, which names another server", () => {
  expect(parseChangeRequestUrl(new URL("https://127.0.0.1:8443/reviews/5"))).toMatchObject({
    host: "127.0.0.1",
    authority: "127.0.0.1:8443",
    number: 5,
  });
});

it.each([
  "https://books.example.com/reviews/12",
  "https://swarm.acme.com/reviews",
  "https://swarm.acme.com/changes/12",
  "ftp://swarm.acme.com/reviews/12",
])("does not read %s as a review", (url) => {
  expect(parseChangeRequestUrl(new URL(url))).toBeNull();
});

it("builds a review's URL below the server's own path", () => {
  const input = { host: "p4.acme.com", repository: "swarm/reviews", number: 12 };
  expect(definition.changeRequestUrl(input)).toBe("https://p4.acme.com/reviews/12");
  expect(
    definition.changeRequestUrl({ ...input, webUrl: "https://p4.acme.com/swarm/reviews" }),
  ).toBe("https://p4.acme.com/swarm/reviews/12");
});
