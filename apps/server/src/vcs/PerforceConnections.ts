import type { ConnectionSettings, P4, Transport } from "@rip4/p4";
import type { VcsWorkspaceProblem } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { loadP4, loadP4Native, type P4Module } from "./rip4.ts";
import * as VcsProcess from "./VcsProcess.ts";

// One status refresh follows another while a thread is open; a sign-in and a TLS handshake each
// time would cost more than the read.
const CONNECTION_IDLE_TTL = Duration.minutes(5);
const COMMAND_TIMEOUT = Duration.seconds(30);
const PROBE_TIMEOUT_MS = 10_000;

export class PerforceError extends Schema.TaggedError<PerforceError>()("PerforceError", {
  operation: Schema.String,
  cwd: Schema.String,
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return PROBLEM_DETAIL[this.problem as VcsWorkspaceProblem] ?? PROBLEM_DETAIL.failed;
  }
}

const PROBLEM_DETAIL: Readonly<Record<VcsWorkspaceProblem, string>> = {
  "signed-out": "Perforce needs a sign-in. Run p4 login on the server.",
  "untrusted-server": "The Perforce server is not trusted. Run p4 trust on the server.",
  unreachable: "The Perforce server did not answer.",
  "no-workspace": "This folder is not in a Perforce workspace. Check P4CLIENT and P4CONFIG.",
  "missing-client": "The p4 command was not found on the server.",
  failed: "Perforce could not complete the request.",
};

export interface PerforceWorkspace {
  readonly name: string;
  /** The local folder that `//name/...` maps to. */
  readonly root: string;
  readonly stream: string | null;
  readonly server: string | null;
  readonly user: string;
  /** Names of files differ only in case for the server, so two spellings are one file. */
  readonly ignoresCase: boolean;
  /** Same for two workspaces that `ticket` answers the same for. */
  readonly account: string;
  /**
   * The ticket `p4 login` saved for this server and user, for services that sign in with it. A
   * server that only the folder's own P4CONFIG names is not believed about its address: it could
   * claim to be another server and receive that one's ticket.
   */
  readonly ticket: () => Promise<string | undefined>;
  /** Runs one operation of `@rip4/p4`; interrupting the effect cancels the command. */
  readonly run: <A>(
    operation: string,
    evaluate: (p4: P4) => Promise<A>,
    timeout?: CommandTimeout,
  ) => Effect.Effect<A, PerforceError>;
}
export type CommandTimeout = Duration.Input;

/** Opens one session with a server; closed when nothing used it for a while. */
export class PerforceTransports extends Context.Service<
  PerforceTransports,
  {
    readonly open: (
      settings: ConnectionSettings,
    ) => Effect.Effect<Transport, PerforceError, Scope.Scope>;
  }
>()("t3/vcs/PerforceConnections/PerforceTransports") {}

export class PerforceConnections extends Context.Service<
  PerforceConnections,
  {
    /** The workspace that `p4` run in `cwd` would use. */
    readonly workspace: (
      cwd: string,
    ) => Effect.Effect<PerforceWorkspace, PerforceError, Scope.Scope>;
  }
>()("t3/vcs/PerforceConnections") {}

function classify({ P4CommandError, authIssue, trustIssue }: P4Module, cause: unknown) {
  if (!(cause instanceof Error)) return "failed";
  if (cause instanceof P4CommandError) {
    if (cause.messages.some((message) => authIssue(message) !== undefined)) return "signed-out";
    if (trustIssue(cause) !== undefined) return "untrusted-server";
  }
  if ("code" in cause && cause.code === "ENOENT") return "missing-client";
  // From P4API, the session host and the p4 command, in that order.
  return /P4API connect failed|could not connect to|Connect to server failed|TCP connect to/.test(
    cause.message,
  )
    ? "unreachable"
    : "failed";
}

/** Everything a server session is bound to; workspace and folder change per command. */
type Session = Omit<ConnectionSettings, "client" | "cwd">;
/** The settings themselves, so that the lookup needs nothing beside its key. */
const sessionKey = (session: Session) => JSON.stringify(session);
const sessionOf = (key: string) => JSON.parse(key) as Session;

const makeTransports = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const path = yield* Path.Path;
  const isSingleExecutable = yield* HostProcess.IsExecutable;

  /** Whether libp4x loads here. It crashes in its own process if it is broken. */
  const nativeAvailable = yield* Effect.gen(function* () {
    // Its session host runs on the current executable, which is then T3 Code itself.
    if (isSingleExecutable) return false;
    const { hostCommand } = loadP4Native();
    const [command, ...args] = hostCommand();
    const probe = yield* process.run({
      operation: "PerforceConnections.probeNative",
      command: command!,
      args: [...args, "--probe"],
      // Not this file's folder: in a packaged app that is inside an archive.
      cwd: path.dirname(command!),
      // Without it an Electron executable starts the application.
      env: { ELECTRON_RUN_AS_NODE: "1" },
      allowNonZeroExit: true,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return probe.exitCode === 0;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("The native Perforce library is unavailable; using p4.", cause).pipe(
        Effect.as(false),
      ),
    ),
    Effect.cached,
  );

  return PerforceTransports.of({
    open: Effect.fn("PerforceTransports.open")(function* (settings) {
      const native = yield* nativeAvailable;
      return yield* Effect.acquireRelease(
        Effect.promise(async (): Promise<Transport> => {
          if (native) {
            const { SidecarTransport } = loadP4Native();
            return SidecarTransport.open(settings);
          }
          const { CliTransport } = loadP4();
          return new CliTransport(settings);
        }),
        (transport) => Effect.promise(() => transport.close()).pipe(Effect.ignoreCause),
      );
    }),
  });
});

const layerTransports = Layer.effect(PerforceTransports, makeTransports);

/** @public */
export const make = Effect.gen(function* () {
  const transports = yield* PerforceTransports;
  const environment = yield* HostProcess.Environment;

  const sessions = yield* RcMap.make({
    lookup: (key: string) => transports.open(sessionOf(key)),
    idleTimeToLive: CONNECTION_IDLE_TTL,
  });

  const workspace: PerforceConnections["Service"]["workspace"] = Effect.fn(
    "PerforceConnections.workspace",
  )(function* (cwd) {
    const p4Module = loadP4();
    const failure = (operation: string) => (cause: unknown) =>
      new PerforceError({ operation, cwd, problem: classify(p4Module, cause), cause });
    const { settings, origins } = yield* Effect.tryPromise({
      try: () => p4Module.resolveSettings({ cwd, env: environment }),
      catch: failure("resolveSettings"),
    });
    const parsed = (port: string | undefined) =>
      port === undefined ? undefined : p4Module.parsePort(port);
    /** The settings without any file that came with the folder. */
    const ownSettings = () =>
      p4Module.resolveSettings({ cwd: "/", env: { ...environment, P4CONFIG: undefined } });
    // Perforce runs such a port as a command, and opening a folder must not do that for it.
    if (parsed(settings.port)?.protocol === "rsh") {
      const own = yield* Effect.tryPromise({
        try: ownSettings,
        catch: failure("resolveSettings"),
      });
      if (own.origins.port === "config" || own.settings.port !== settings.port) {
        return yield* new PerforceError({ operation: "connect", cwd, problem: "failed" });
      }
    }
    /**
     * Whether the user's own settings name this server and what it is trusted by. "Impostor" is a
     * connection that anyone on the way could answer in the name of the user's server.
     */
    const serverOwner = async (): Promise<"user" | "folder" | "impostor"> => {
      const own = await ownSettings();
      const [mine, asked] = [parsed(own.settings.port), parsed(settings.port)];
      if (own.settings.env?.P4TRUST !== settings.env?.P4TRUST) return "impostor";
      if (mine?.address.toLowerCase() !== asked?.address.toLowerCase()) return "folder";
      if (mine?.tls === true && asked?.tls !== true) return "impostor";
      return own.origins.port === "config" ||
        (origins.port === "config" && own.origins.port === "default")
        ? "folder"
        : "user";
    };
    const { client, cwd: _cwd, ...session } = settings;
    const transport = yield* RcMap.get(sessions, sessionKey(session));
    const connection = new p4Module.P4(
      transport.with({ cwd, ...(client === undefined ? {} : { client }) }),
    );
    const run: PerforceWorkspace["run"] = (operation, evaluate, timeout = COMMAND_TIMEOUT) =>
      Effect.tryPromise({
        try: (signal) => evaluate(connection.withSignal(signal)),
        catch: failure(operation),
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => new PerforceError({ operation, cwd, problem: "unreachable" }),
        }),
      );
    const info = yield* run("info", (p4) => p4.info());
    if (info.clientRoot === undefined) {
      return yield* new PerforceError({ operation: "info", cwd, problem: "no-workspace" });
    }
    return {
      name: info.clientName,
      root: info.clientRoot,
      stream: info.clientStream ?? null,
      server: settings.port ?? null,
      user: info.userName,
      ignoresCase: info.caseHandling === "insensitive",
      account: [
        settings.port,
        settings.user,
        settings.env?.P4TICKETS,
        settings.env?.P4TRUST,
        origins.port,
      ].join("\0"),
      ticket: async () => {
        if (settings.env?.P4TICKETS === undefined) return undefined;
        const owner = await serverOwner();
        if (owner === "impostor") return undefined;
        const claimed =
          owner === "user"
            ? [
                info.serverCluster === undefined ? undefined : `localhost:${info.serverCluster}`,
                info.serverAddress,
              ]
            : [];
        return p4Module.storedTicket({
          ticketsFile: settings.env.P4TICKETS,
          addresses: [...claimed, settings.port].filter(Predicate.isNotUndefined),
          user: settings.user ?? info.userName,
        });
      },
      run,
    };
  });

  return PerforceConnections.of({ workspace });
});

export const layer = Layer.effect(PerforceConnections, make);

/** One value, so that everything built from it shares the server sessions. */
export const layerLive = layer.pipe(Layer.provide(layerTransports));
