import * as Schema from "effect/Schema";

import { NonBlankString, NonNegativeInt, PositiveInt } from "./baseSchemas.ts";

const FILE_LIST_MAX = 1_000;

/** `default` holds the open files that are in no numbered changelist. */
export const ChangelistId = Schema.Union([Schema.Literal("default"), PositiveInt]);
export type ChangelistId = typeof ChangelistId.Type;

const FilePaths = Schema.Array(NonBlankString).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(FILE_LIST_MAX),
);

export const ChangelistFile = Schema.Struct({
  /** Relative to the workspace root. */
  path: Schema.String,
  /** Such as `edit`, `add` or `delete`. */
  action: Schema.String,
  /** A newer revision still has to be merged with the open file. */
  needsResolve: Schema.optionalKey(Schema.Boolean),
});
export type ChangelistFile = typeof ChangelistFile.Type;

export const Changelist = Schema.Struct({
  id: ChangelistId,
  description: Schema.String,
  /** At most the first 1,000; `fileCount` counts all. */
  files: Schema.Array(ChangelistFile),
  fileCount: NonNegativeInt,
  hasShelf: Schema.Boolean,
});
export type Changelist = typeof Changelist.Type;

export const ChangelistsInput = Schema.Struct({
  cwd: NonBlankString,
  /** Also list the streams the workspace could switch to. */
  includeStreams: Schema.optional(Schema.Boolean),
  /** Also compare open files with their synced revisions. */
  diff: Schema.optional(
    Schema.Struct({
      change: Schema.optionalKey(
        ChangelistId.annotate({ description: "Only this changelist's files." }),
      ),
      files: Schema.optionalKey(
        FilePaths.annotate({ description: "Only these open files, workspace-relative." }),
      ),
    }).annotate({
      description: "Unified diff of open files against their synced revisions. {} for all.",
    }),
  ),
});
export type ChangelistsInput = typeof ChangelistsInput.Type;

export const ChangelistsResult = Schema.Struct({
  workspace: Schema.String,
  stream: Schema.NullOr(Schema.String),
  streams: Schema.optional(Schema.Array(Schema.String)),
  diff: Schema.optional(
    Schema.Struct({
      patch: Schema.String,
      /** The patch stops early. `files` still has every file, to ask for the rest by name. */
      truncated: Schema.Boolean,
      fileCount: NonNegativeInt,
      files: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          additions: NonNegativeInt,
          deletions: NonNegativeInt,
        }),
      ),
    }),
  ),
  changelists: Schema.Array(Changelist),
});
export type ChangelistsResult = typeof ChangelistsResult.Type;

const change = PositiveInt.annotate({ description: "Numbered pending changelist." });
const files = Schema.optionalKey(
  FilePaths.annotate({ description: "Workspace-relative open files. Omit for all of them." }),
);
const newDescription = Schema.optionalKey(
  NonBlankString.annotate({
    description: "Required for `default`, whose files then move to a new changelist.",
  }),
);

export const ChangelistAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("open").annotate({
      description: "Open files for edit, add or delete, whichever fits each file.",
    }),
    files: FilePaths.annotate({ description: "Workspace-relative." }),
    change: ChangelistId,
  }),
  Schema.Struct({
    type: Schema.Literal("find").annotate({
      description: "Open the files that were changed or added without being open.",
    }),
    change: ChangelistId,
  }),
  Schema.Struct({
    type: Schema.Literal("create"),
    description: NonBlankString,
    files: Schema.optionalKey(
      FilePaths.annotate({ description: "Workspace-relative open files to move into it." }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("describe"), change, description: NonBlankString }),
  Schema.Struct({ type: Schema.Literal("move"), files: FilePaths, change: ChangelistId }),
  Schema.Struct({
    type: Schema.Literal("delete").annotate({ description: "Delete an empty changelist." }),
    change,
  }),
  Schema.Struct({
    type: Schema.Literal("revert"),
    change: ChangelistId,
    files,
    unchangedOnly: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("resolve").annotate({
      description: "Settle open files whose newer revision was synced.",
    }),
    /** A sync brings conflicts to files of any changelist. */
    change: Schema.optionalKey(
      ChangelistId.annotate({ description: "Omit for the open files of every changelist." }),
    ),
    files,
    how: Schema.Literals(["merge", "yours", "theirs", "markers"]).annotate({
      description:
        "`merge` combines both and leaves files with conflicting lines unresolved. For those: `markers` writes both sides into the file for you to edit, `yours` ignores the newer revision, `theirs` discards the open file's changes.",
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("shelve"),
    change: ChangelistId,
    files,
    description: newDescription,
  }),
  Schema.Struct({
    type: Schema.Literal("requestReview").annotate({
      description:
        "Shelve the changelist and request a Swarm review of it, or add a version to the review it has.",
    }),
    change: ChangelistId,
    description: newDescription,
    reviewers: Schema.optionalKey(
      Schema.Array(NonBlankString)
        .check(Schema.isMinLength(1), Schema.isMaxLength(100))
        .annotate({ description: "Perforce user names. Only added, never removed." }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("unshelve"), change, into: ChangelistId }),
  Schema.Struct({ type: Schema.Literal("deleteShelf"), change }),
  Schema.Struct({
    type: Schema.Literal("submit"),
    change: ChangelistId,
    description: newDescription,
  }),
  Schema.Struct({
    type: Schema.Literal("sync"),
    /** The preview fills it in, so that a change submitted meanwhile does not alter the sync. */
    toChange: Schema.optionalKey(
      PositiveInt.annotate({ description: "Sync to this submitted change. Omit for the latest." }),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("switchStream"), stream: NonBlankString }),
]);
export type ChangelistAction = typeof ChangelistAction.Type;

/** Easy to undo, and name exactly what they change; the others preview first. */
const IMMEDIATE_ACTIONS: ReadonlySet<ChangelistAction["type"]> = new Set([
  "open",
  "create",
  "describe",
  "move",
]);
export const changelistActionNeedsPreview = (action: Pick<ChangelistAction, "type">) =>
  !IMMEDIATE_ACTIONS.has(action.type);

export const ChangelistRunInput = Schema.Struct({
  cwd: NonBlankString,
  action: ChangelistAction,
  /** From the preview of this action. Without it, an action that needs a preview only previews. */
  confirm: Schema.optional(NonBlankString),
});
export type ChangelistRunInput = typeof ChangelistRunInput.Type;

const outcome = {
  files: Schema.Array(ChangelistFile),
  fileCount: NonNegativeInt,
  warnings: Schema.Array(Schema.String),
};

export const ChangelistRunResult = Schema.Union([
  Schema.TaggedStruct("Preview", {
    ...outcome,
    /** Pass both back to run what this previewed. */
    action: ChangelistAction,
    confirm: Schema.String,
  }),
  Schema.TaggedStruct("Done", {
    ...outcome,
    /** The changelist it made or submitted. */
    change: Schema.optionalKey(PositiveInt),
    /** The Swarm review it requested or added a version to. */
    review: Schema.optionalKey(
      Schema.Struct({ number: PositiveInt, url: Schema.String, created: Schema.Boolean }),
    ),
  }),
]);
export type ChangelistRunResult = typeof ChangelistRunResult.Type;

export class ChangelistError extends Schema.TaggedError<ChangelistError>()("ChangelistError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
