import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  type ParsedChangeRequestUrl,
  projectChangeRequestHost,
} from "@t3tools/source-control-core/shared/definition";
import { parseUrl } from "@t3tools/shared/url";

/** Review numbers are unique on a Swarm server, so all of its reviews share one repository. */
export const SWARM_REPOSITORY = "swarm/reviews";

const KIND = SourceControlProviderKind.make("swarm");
const REVIEW_PATH = /^((?:\/[^/]+)*?\/reviews)\/(\d+)(?:\/|$)/u;
const PRIVATE_HOST =
  /^(?:[^.]+|\[[0-9a-f:]+\]|\d+(?:\.\d+){3}|.*\.(?:corp|home\.arpa|internal|intranet|lan|local|localhost|test))$/u;

/**
 * `/reviews/12` is also a page on many public sites, so a public host has to call itself Swarm.
 * A project's own server is recognised by its web URL instead, whatever its name.
 */
const isSwarmHost = (hostname: string) =>
  /swarm|perforce|p4/u.test(hostname) || PRIVATE_HOST.test(hostname);

export function parseChangeRequestUrl(url: URL): ParsedChangeRequestUrl | null {
  const hostname = url.hostname.toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !isSwarmHost(hostname)) {
    return null;
  }
  const match = REVIEW_PATH.exec(url.pathname);
  const number = Number(match?.[2]);
  return match?.[1] && Number.isSafeInteger(number) && number > 0
    ? {
        host: hostname,
        repository: SWARM_REPOSITORY,
        number,
        repositoryUrl: `${url.origin}${match[1]}`,
        ...(url.port ? { authority: url.host.toLowerCase() } : {}),
      }
    : null;
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "Perforce Swarm",
  pickerLabel: "Perforce Swarm",
  icon: null,
  searchKeywords: ["perforce", "p4", "swarm", "code review"],
  changeRequest: {
    shortLabel: "review",
    shortLabelWithArticle: "a review",
    singular: "review",
    plural: "reviews",
  },
  hostsRepositories: false,
  repositoryPathHint: SWARM_REPOSITORY,
  publicHost: null,
  publishDescription: "Your Swarm server",
  publishHost: (signedInHost) => signedInHost,
  newRepositoryOwner: () => null,
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, number, webUrl }) =>
    `${webUrl?.replace(/\/+$/u, "") ?? `https://${host}/reviews`}/${number}`,
  parseChangeRequestUrl,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["close", "reopen"] as const),
  // Swarm keeps the current version shelved in the changelist that has the review's number.
  checkoutCommand: ({ number }) => `p4 unshelve -s ${number}`,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (reference) => {
    const url = parseUrl(reference);
    return url !== null && parseChangeRequestUrl(url) !== null;
  },
  checkoutChangeRequestHost: (identity) => projectChangeRequestHost(identity, KIND),
  // Only the server writes such a remote, for a Perforce workspace whose server names its Swarm.
  recognizeRemote: ({ host, remoteUrl }) =>
    parseUrl(remoteUrl)?.pathname === `/${SWARM_REPOSITORY}`
      ? { kind: KIND, name: "Perforce Swarm", baseUrl: `https://${host}` }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
});
