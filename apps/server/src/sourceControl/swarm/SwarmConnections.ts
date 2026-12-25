import type { SwarmClient } from "@rip4/swarm";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import type { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { SWARM_REPOSITORY } from "@t3tools/source-control-swarm/shared/definition";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as PerforceConnections from "../../vcs/PerforceConnections.ts";
import * as WorkspaceFiles from "../../vcs/perforceWorkspaceFiles.ts";
import { loadP4, loadSwarm, type SwarmModule } from "../../vcs/rip4.ts";

export const SWARM = SourceControlProviderKind.make("swarm");

/** The server property that administrators set for P4V, and the only place T3 Code reads the address. */
const URL_PROPERTY = "P4.Swarm.URL";
const ADDRESS_TTL = Duration.minutes(15);
const NO_ADDRESS_TTL = Duration.minutes(1);
const MAX_ACCOUNTS = 64;
function keep<A>(entries: Map<string, A>, key: string, value: A) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > MAX_ACCOUNTS) entries.delete(entries.keys().next().value!);
}

const SIGN_IN =
  "Swarm needs a Perforce ticket that is valid on every host. Run p4 login -a on the server. If you did, and P4PORT comes from a P4CONFIG file, also name the server with p4 set P4PORT.";

export class SwarmError extends Schema.TaggedError<SwarmError>()("SwarmError", {
  operation: Schema.String,
  reason: Schema.Literals(["unauthenticated", "forbidden", "rate-limited", "not-found", "failed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface SwarmConnection {
  readonly client: SwarmClient;
  readonly workspace: WorkspaceFiles.OpenWorkspace;
  /** The server's address without a trailing slash; its reviews are at `/reviews/<number>`. */
  readonly baseUrl: string;
  /** With the port, as a project's repository key names it. */
  readonly host: string;
  /** Runs one request; interrupting the effect cancels it. */
  readonly run: <A>(
    operation: string,
    request: (client: SwarmClient, signal: AbortSignal) => Promise<A>,
  ) => Effect.Effect<A, SwarmError>;
}

/** Reaches the Swarm server that a workspace's Perforce server names. */
export class SwarmConnections extends Context.Service<
  SwarmConnections,
  {
    readonly open: (cwd: string) => Effect.Effect<SwarmConnection, SwarmError, Scope.Scope>;
    /** What a project in `cwd` is, as far as reviews go; null when its server names no Swarm. */
    readonly identity: (cwd: string) => Effect.Effect<RepositoryIdentity | null, SwarmError>;
  }
>()("t3/sourceControl/swarm/SwarmConnections") {}

const HTTP_REASONS: Readonly<Record<number, PullRequestProviderError["reason"]>> = {
  401: "unauthenticated",
  403: "forbidden",
  404: "not-found",
  429: "rate-limited",
};

function classify(swarm: SwarmModule, operation: string, cause: unknown): SwarmError {
  const failed = (reason: SwarmError["reason"], detail: string) =>
    new SwarmError({ operation, reason, detail, cause });
  if (cause instanceof swarm.SwarmSchemaError) return failed("failed", cause.message);
  if (!(cause instanceof swarm.SwarmError)) {
    return failed("failed", "The Swarm request could not be completed.");
  }
  if (cause.kind === "authentication") return failed("unauthenticated", SIGN_IN);
  const reason = HTTP_REASONS[cause.status ?? 0];
  switch (reason) {
    case "forbidden":
      return failed(reason, "Swarm does not let your account do this.");
    case "not-found":
      return failed(reason, "Swarm has no such review, or your account cannot see it.");
    case "rate-limited":
      return failed(reason, "Swarm is limiting requests. Try again later.");
    default:
      return failed("failed", cause.message);
  }
}

export const fromPerforce = (operation: string) => (cause: PerforceConnections.PerforceError) =>
  new SwarmError({
    operation,
    reason: cause.problem === "signed-out" ? "unauthenticated" : "failed",
    detail: cause.message,
    cause,
  });

/** @public */
export const make = Effect.gen(function* () {
  const { perforce: isEnabled } = yield* FeatureFlags.FeatureFlags;
  const openWorkspace = yield* WorkspaceFiles.makeOpenWorkspace;
  // A client checks its server's version once, so one is kept for each account. Oldest first.
  const clients = new Map<
    string,
    { readonly client: SwarmClient; workspace: WorkspaceFiles.OpenWorkspace }
  >();
  // By account and never by folder: a folder can move to another server, whose ticket must not go
  // to the address of the first.
  const addresses = new Map<string, { readonly value: string | null; readonly until: number }>();

  const readAddress = Effect.fn("SwarmConnections.readAddress")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const known = addresses.get(workspace.account);
    if (known !== undefined && now < known.until) return known.value;
    const { property } = loadP4();
    const read = yield* workspace.run("property", (p4) => property(p4, URL_PROPERTY));
    const value = read?.trim() || null;
    keep(addresses, workspace.account, {
      value,
      until: now + Duration.toMillis(value === null ? NO_ADDRESS_TTL : ADDRESS_TTL),
    });
    return value;
  });

  /** Refuses cleartext addresses: every request carries the ticket. */
  const baseUrlOf = Effect.fn("SwarmConnections.baseUrlOf")(function* (
    workspace: WorkspaceFiles.OpenWorkspace,
  ) {
    const address = yield* readAddress(workspace).pipe(Effect.mapError(fromPerforce("address")));
    if (address === null) return null;
    const swarm = loadSwarm();
    return yield* Effect.try({
      try: () => swarm.normalizeSwarmUrl(address),
      catch: (cause) => classify(swarm, "address", cause),
    });
  });

  const open: SwarmConnections["Service"]["open"] = Effect.fn("SwarmConnections.open")(
    function* (cwd) {
      const workspace = isEnabled
        ? yield* openWorkspace(cwd).pipe(Effect.mapError(fromPerforce("open")))
        : null;
      const baseUrl = workspace === null ? null : yield* baseUrlOf(workspace);
      if (workspace === null || baseUrl === null) {
        return yield* new SwarmError({
          operation: "open",
          reason: "failed",
          detail: `The Perforce server does not name a Swarm server. An administrator can set the ${URL_PROPERTY} property.`,
        });
      }
      const swarm = loadSwarm();
      const key = [baseUrl, workspace.account].join("\0");
      const known = clients.get(key);
      // The ticket is looked up by what the server said last, not when the client was made.
      const entry = known ?? {
        workspace,
        client: new swarm.SwarmClient({
          baseUrl,
          user: workspace.user,
          ticket: async () => (await clients.get(key)?.workspace.ticket()) ?? "",
          timeoutMs: 20_000,
        }),
      };
      entry.workspace = workspace;
      keep(clients, key, entry);
      const { client } = entry;
      return {
        client,
        workspace,
        baseUrl,
        host: new URL(baseUrl).host,
        run: (operation, request) =>
          Effect.tryPromise({
            try: (signal) => request(client, signal),
            catch: (cause) => classify(swarm, operation, cause),
          }),
      };
    },
  );

  const identity: SwarmConnections["Service"]["identity"] = Effect.fn("SwarmConnections.identity")(
    function* (cwd) {
      if (!isEnabled) return null;
      const workspace = yield* openWorkspace(cwd).pipe(Effect.mapError(fromPerforce("identity")));
      const baseUrl = yield* baseUrlOf(workspace);
      if (baseUrl === null) return null;
      const { host, origin } = new URL(baseUrl);
      const source = workspace.stream ?? `//${workspace.name}`;
      const [owner, name] = SWARM_REPOSITORY.split("/") as [string, string];
      return {
        canonicalKey: `${host}/${SWARM_REPOSITORY}`,
        locator: {
          source: "git-remote",
          remoteName: "swarm",
          remoteUrl: `${origin}/${SWARM_REPOSITORY}`,
        },
        webUrl: `${baseUrl}/reviews`,
        rootPath: workspace.root,
        displayName: SWARM_REPOSITORY,
        provider: SWARM,
        owner,
        name,
        // Clients group projects by this: one Swarm serves streams that have nothing in common.
        origin: {
          canonicalKey: `perforce/${workspace.server ?? ""}${source}`.toLowerCase(),
          displayName: source,
        },
      } satisfies RepositoryIdentity;
    },
    Effect.scoped,
  );

  return SwarmConnections.of({ open, identity });
});

export const layer = Layer.effect(SwarmConnections, make).pipe(
  Layer.provide(PerforceConnections.layerLive),
);
