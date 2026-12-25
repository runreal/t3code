import {
  type ChangelistAction,
  ChangelistError,
  type ChangelistRunInput,
  type ChangelistRunResult,
} from "@t3tools/contracts/changelists";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as Scope from "effect/Scope";

import type * as VcsDriver from "../../vcs/VcsDriver.ts";
import {
  fromPerforce,
  type SwarmConnection,
  SwarmConnections,
  type SwarmError,
} from "./SwarmConnections.ts";
import { workspacePaths } from "./swarmDiffs.ts";

type Changelists = VcsDriver.VcsWorkspaceOps["changelists"];
type RequestReview = Extract<ChangelistAction, { readonly type: "requestReview" }>;

/** Swarm reads a shelf in the background, usually within a second. */
const VERSION_CHECKS = 20;
/** A review that has versions gets no new one when the files did not change. */
const UPDATE_CHECKS = 10;
const VERSION_CHECK_DELAY = "500 millis";
const PUT_AWAY = new Set(["archived", "rejected"]);

const MAX_LISTED_FILES = 1_000;

/** The shelf as the preview shows it; the token changes with what is on it. */
const readShelf = Effect.fn("SwarmReviewRequests.readShelf")(
  function* ({ workspace }: SwarmConnection, change: number) {
    const { files } = yield* workspace.run("describe", (p4) =>
      p4.describe(change, { shelved: true }),
    );
    const shown = files.slice(0, MAX_LISTED_FILES);
    const paths = yield* workspacePaths(
      workspace,
      shown.map(({ depotFile }) => depotFile),
    );
    return {
      _tag: "Preview" as const,
      files: shown.map(({ depotFile, action }) => ({ path: paths.get(depotFile)!, action })),
      fileCount: files.length,
      warnings: [],
      confirm: files
        .map(({ depotFile, action, digest }) => `${depotFile} ${action} ${digest ?? ""}`)
        .join("\n"),
    };
  },
  Effect.mapError(fromPerforce("readShelf")),
);

/**
 * Requests a review of a changelist by shelving it. Shelving a changelist that has a review adds
 * a version to that review: Swarm watches the shelf, and refuses to be told about it again.
 */
export const make = Effect.gen(function* () {
  const connections = yield* SwarmConnections;
  const digest = yield* Digest.Digest;

  return Effect.fn("SwarmReviewRequests.run")(function* (
    changelists: Changelists,
    input: Omit<ChangelistRunInput, "action"> & { readonly action: RequestReview },
    write: VcsDriver.VcsWorkspaceWrite,
  ): Effect.fn.Return<ChangelistRunResult, ChangelistError, Scope.Scope> {
    const { cwd, action } = input;
    const failure = (detail: string, cause?: unknown) =>
      new ChangelistError({
        operation: action.type,
        cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const refused = (cause: SwarmError) => failure(cause.message, cause);

    const swarm = yield* connections.open(cwd).pipe(Effect.mapError(refused));
    const listed = yield* changelists.list({ cwd });
    const changelist = listed.changelists.find(({ id }) => id === action.change);
    if (changelist === undefined) {
      return yield* failure(`Changelist ${action.change} is not pending in this workspace.`);
    }
    const shelves = changelist.fileCount > 0;
    if (!shelves && !changelist.hasShelf) {
      return yield* failure(`Changelist ${action.change} has no files to review.`);
    }
    const { change } = action;
    const review =
      change === "default"
        ? undefined
        : yield* swarm
            .run("findReview", async (client, signal) => {
              const [found] = await client.list({ change, max: 1 }, signal);
              return found === undefined ? undefined : await client.get(found.id, signal);
            })
            .pipe(Effect.mapError(refused));
    if (!shelves && review !== undefined) {
      return yield* failure(
        `Changelist ${action.change} has no open files to add to review ${review.id}.`,
      );
    }

    const shelve = {
      type: "shelve",
      change: action.change,
      ...(action.change === "default" && action.description !== undefined
        ? { description: action.description }
        : {}),
    } as const;
    const shelf = shelves
      ? yield* changelists.run({ cwd, action: shelve }, (_root, run) => run)
      : yield* readShelf(swarm, Number(change)).pipe(Effect.mapError(refused));
    if (shelf._tag !== "Preview") return yield* failure("The files could not be previewed.");
    // oxlint-disable-next-line effecttsgo/global-json-in-effect -- only hashed, to tell two requests apart
    const text = JSON.stringify([
      action.change,
      action.description ?? null,
      action.reviewers ?? null,
      review?.id ?? null,
      shelf.confirm,
    ]);
    const confirm = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.orDie),
    ).slice(0, 16);
    const { files, fileCount } = shelf;
    if (input.confirm === undefined) {
      return {
        _tag: "Preview",
        files,
        fileCount,
        action,
        confirm,
        warnings: [
          review === undefined
            ? "Requests a new review in Swarm, where others can see these files."
            : `Adds a version to review ${review.id}.`,
          ...(review !== undefined && PUT_AWAY.has(review.state)
            ? [`Review ${review.id} is ${review.state}, and stays so until you reopen it.`]
            : []),
          ...(shelves ? [] : ["The review shows the files that are on the shelf now."]),
          ...shelf.warnings,
        ],
      };
    }
    if (input.confirm !== confirm) {
      return yield* failure("The files changed since the preview. Preview it again.");
    }

    const shelved = shelves
      ? yield* changelists.run({ cwd, action: shelve, confirm: shelf.confirm }, write)
      : yield* write(swarm.workspace.root, Effect.succeed(null));
    const number =
      (shelved?._tag === "Done" ? shelved.change : undefined) ??
      (action.change === "default" ? undefined : action.change);
    if (number === undefined) return yield* failure("The files could not be shelved.");
    const afterShelving = (cause: SwarmError) =>
      failure(
        `Changelist ${number} is shelved, but Swarm did not take it: ${cause.message}`,
        cause,
      );
    const { reviewers } = action;
    // Shelving can take long, and the permission to go on can end meanwhile.
    const publish = <A>(request: Effect.Effect<A, SwarmError>) =>
      write(swarm.workspace.root, request.pipe(Effect.mapError(afterShelving)));
    const id =
      review?.id ??
      (yield* publish(
        swarm.run("requestReview", (client, signal) =>
          client.create(
            number,
            {
              ...(action.description === undefined ? {} : { description: action.description }),
              ...(reviewers === undefined ? {} : { reviewers }),
            },
            signal,
          ),
        ),
      )).id;
    const warnings = [...(shelved?.warnings ?? [])];
    if (review !== undefined && reviewers !== undefined) {
      yield* publish(
        swarm.run("addReviewers", (client, signal) =>
          client.appendReviewers(id, reviewers, signal),
        ),
      ).pipe(
        Effect.catch((cause) =>
          Effect.sync(() => warnings.push(`Reviewers were not added: ${cause.message}`)),
        ),
      );
    }

    const versions = review?.versions.length ?? 0;
    const checks = review === undefined ? VERSION_CHECKS : UPDATE_CHECKS;
    let hasVersion = false;
    for (let check = 0; check < checks && !hasVersion; check += 1) {
      if (check > 0) yield* Effect.sleep(VERSION_CHECK_DELAY);
      hasVersion = yield* swarm
        .run("getReview", (client, signal) => client.get(id, signal))
        .pipe(
          Effect.map((current) => current.versions.length > versions),
          Effect.orElseSucceed(() => false),
        );
    }
    if (!hasVersion) {
      warnings.push(
        review === undefined
          ? "Swarm is still reading the files. The review has no version yet."
          : "Swarm has not added a version. It does not when the files did not change.",
      );
    }
    return {
      _tag: "Done",
      files,
      fileCount,
      warnings,
      change: number,
      review: {
        number: id,
        url: `${swarm.baseUrl}/reviews/${id}`,
        created: review === undefined,
      },
    };
  }, Effect.scoped);
});
