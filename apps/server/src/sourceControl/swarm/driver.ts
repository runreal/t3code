/**
 * The Perforce Swarm driver: reviews of the Swarm server that a workspace's Perforce server names,
 * read and written as the workspace's user. It hosts no repositories, and lives in the server
 * because it shares the Perforce sessions there.
 */
import { SourceControlProviderError, type ChangeRequest } from "@t3tools/contracts/sourceControl";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { definition, SWARM_REPOSITORY } from "@t3tools/source-control-swarm/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { SWARM, SwarmConnections, SwarmError } from "./SwarmConnections.ts";
import * as SwarmPullRequestProvider from "./SwarmPullRequestProvider.ts";

const isProviderError = Schema.is(SourceControlProviderError);

const unsupported = (operation: string) => (input: { readonly cwd: string }) =>
  new SourceControlProviderError({
    provider: SWARM,
    operation,
    cwd: input.cwd,
    detail: "Perforce Swarm holds reviews, not repositories.",
  });

const make = Effect.gen(function* () {
  const connections = yield* SwarmConnections;
  const pullRequests = yield* SwarmPullRequestProvider.make;

  const getChangeRequest: SourceControlProvider.SourceControlProvider["Service"]["getChangeRequest"] =
    Effect.fn("SwarmSourceControlProvider.getChangeRequest")(
      function* ({ cwd, reference }) {
        const { host, baseUrl } = yield* connections.open(cwd);
        const reviews = `${baseUrl}/reviews/`;
        const url = parseUrl(reference);
        // As the URL parser spells it, which lowers the host and drops a default port.
        const page = url === null ? null : `${url.origin}${url.pathname}`;
        if (page !== null && !page.startsWith(reviews)) {
          return yield* new SwarmError({
            operation: "getChangeRequest",
            reason: "not-found",
            detail: `This workspace's Perforce server uses the Swarm server ${host}.`,
          });
        }
        const number = Number(
          page === null
            ? reference.replace(/^#/u, "")
            : /^(\d+)(?:\/|$)/u.exec(page.slice(reviews.length))?.[1],
        );
        if (!Number.isSafeInteger(number) || number < 1) {
          return yield* unsupported("getChangeRequest")({ cwd });
        }
        const review = yield* pullRequests.getChangeRequest({
          cwd,
          host,
          repository: SWARM_REPOSITORY,
          number,
        });
        return {
          provider: SWARM,
          number,
          title: review.title,
          url: review.url,
          baseRefName: review.baseBranch,
          headRefName: review.headBranch,
          state: review.state,
          updatedAt: DateTime.make(review.updatedAt),
        } satisfies ChangeRequest;
      },
      Effect.scoped,
      (effect, { cwd, reference }) =>
        Effect.mapError(
          effect,
          (cause) =>
            new SourceControlProviderError({
              provider: SWARM,
              operation: "getChangeRequest",
              cwd,
              reference: SourceControlProvider.transportSafeSourceControlErrorValue(reference),
              detail: isProviderError(cause) ? cause.detail : cause.message,
              cause,
            }),
        ),
    );

  return {
    sourceControl: SourceControlProvider.SourceControlProvider.of({
      kind: SWARM,
      listChangeRequests: Effect.fn("SwarmSourceControlProvider.listChangeRequests")(() =>
        Effect.succeed([]),
      ),
      getChangeRequest,
      createChangeRequest: unsupported("createChangeRequest"),
      getRepositoryCloneUrls: unsupported("getRepositoryCloneUrls"),
      createRepository: unsupported("createRepository"),
      getDefaultBranch: Effect.fn("SwarmSourceControlProvider.getDefaultBranch")(() =>
        Effect.succeed(null),
      ),
      checkoutChangeRequest: unsupported("checkoutChangeRequest"),
    }),
    discovery: {
      type: "api",
      kind: SWARM,
      label: definition.label,
      installHint: "Run p4 login -a in a Perforce workspace whose server names a Swarm server.",
      // Each project signs in through its own workspace, so there is no account to show here.
      probeAuth: Effect.succeed(
        providerAuth({
          status: "unknown",
          detail: "Uses the Perforce sign-in of each project. Run p4 login -a on the server.",
        }),
      ),
    },
    pullRequests,
  } satisfies SourceControlDriverInstance;
});

export const driver = { make };
