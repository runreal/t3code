import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  Changelist,
  ChangelistAction,
  ChangelistFile,
  ChangelistRunResult,
} from "@t3tools/contracts/changelists";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { changelistEnvironment } from "~/state/changelists";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { StartTruncatedPath } from "../StartTruncatedPath";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";

export type RequestedReview = NonNullable<
  Extract<ChangelistRunResult, { readonly _tag: "Done" }>["review"]
>;
type Preview = Extract<ChangelistRunResult, { readonly _tag: "Preview" }>;

/** An action that still needs a description, which then completes it. */
interface Draft {
  readonly title: string;
  readonly text: string;
  readonly complete: (description: string) => ChangelistAction;
}

const ACTION_TITLES: Readonly<Record<ChangelistAction["type"], string>> = {
  open: msg("Open files"),
  find: msg("Open changed files"),
  create: msg("New changelist"),
  describe: msg("Edit description"),
  move: msg("Move files"),
  delete: msg("Delete changelist"),
  revert: msg("Revert files"),
  resolve: msg("Resolve files"),
  shelve: msg("Shelve files"),
  unshelve: msg("Unshelve files"),
  deleteShelf: msg("Delete shelf"),
  requestReview: msg("Request review"),
  submit: msg("Submit changelist"),
  sync: msg("Get latest"),
  switchStream: msg("Switch stream"),
};
const losesWork = (action: ChangelistAction) =>
  action.type === "revert" ||
  action.type === "delete" ||
  action.type === "deleteShelf" ||
  (action.type === "resolve" && action.how === "theirs");
/** These do something although they name no file. */
const NAMES_NO_FILES: ReadonlySet<ChangelistAction["type"]> = new Set(["delete", "switchStream"]);

function FileRow(props: {
  file: ChangelistFile;
  selected?: boolean;
  onToggle?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { path, action, needsResolve } = props.file;
  return (
    <li className="flex items-center gap-2 px-2 py-1 font-mono text-xs">
      {props.onToggle ? (
        <Checkbox
          aria-label={gt`Select ${{ path }}`}
          checked={props.selected ?? false}
          onCheckedChange={props.onToggle}
        />
      ) : null}
      <StartTruncatedPath path={path} className="flex-1" />
      {needsResolve ? (
        <span className="shrink-0 font-sans text-warning">
          <T>Needs resolving</T>
        </span>
      ) : null}
      <span className="shrink-0 text-muted-foreground">{action}</span>
    </li>
  );
}

function ShownFiles(props: { shown: number; total: number }) {
  const gt = useGT();
  if (props.total <= props.shown) return null;
  return (
    <p className="px-1 text-xs text-muted-foreground">
      {gt`Showing the first ${{ shown: props.shown }} of ${{ total: props.total }} files`}
    </p>
  );
}

function ChangelistSection(props: {
  changelist: Changelist;
  selected: ReadonlySet<string>;
  disabled: boolean;
  canRequestReview: boolean;
  onToggle: (path: string) => void;
  onAction: (action: ChangelistAction) => void;
  onDraft: (draft: Draft) => void;
}) {
  const { changelist, selected, onAction, onDraft } = props;
  const gt = useGT();
  const { id, description, files, fileCount, hasShelf } = changelist;
  const chosen = files.filter((file) => selected.has(file.path)).map((file) => file.path);
  const named = chosen.length === 0 ? {} : { files: chosen };
  const elsewhere = [...selected].filter((path) => !chosen.includes(path));
  const isEmpty = fileCount === 0;
  const unresolved = files.filter(
    (file) => file.needsResolve && (chosen.length === 0 || selected.has(file.path)),
  );
  const resolve = (how: Extract<ChangelistAction, { readonly type: "resolve" }>["how"]) =>
    onAction({
      type: "resolve",
      change: id,
      how,
      ...(unresolved.length === 0 ? {} : { files: unresolved.map((file) => file.path) }),
    });
  const shelve = () =>
    id === "default"
      ? onDraft({
          title: gt`Shelve files`,
          text: "",
          complete: (text) => ({ type: "shelve", change: id, description: text, ...named }),
        })
      : onAction({ type: "shelve", change: id, ...named });
  const requestReview = () =>
    id === "default"
      ? onDraft({
          title: gt`Request review`,
          text: "",
          complete: (text) => ({ type: "requestReview", change: id, description: text }),
        })
      : onAction({ type: "requestReview", change: id });
  const submit = () =>
    id === "default"
      ? onDraft({
          title: gt`Submit changelist`,
          text: "",
          complete: (text) => ({ type: "submit", change: id, description: text }),
        })
      : onAction({ type: "submit", change: id });

  return (
    <section className="space-y-1 rounded-lg border border-border p-2">
      <div className="flex items-start gap-2 px-1">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">
            {id === "default" ? (
              <T>Default changelist</T>
            ) : (
              <T>
                Changelist <Var>{id}</Var>
              </T>
            )}
          </h3>
          {description === "" ? null : (
            <p dir="auto" className="line-clamp-2 text-xs text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        {id === "default" ? null : (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`More actions for changelist ${{ id }}`}
                  disabled={props.disabled}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                onClick={() =>
                  onDraft({
                    title: gt`Edit description`,
                    text: description,
                    complete: (text) => ({ type: "describe", change: id, description: text }),
                  })
                }
              >
                <T>Edit description</T>
              </MenuItem>
              {hasShelf ? (
                <>
                  <MenuItem onClick={() => onAction({ type: "unshelve", change: id, into: id })}>
                    <T>Unshelve files</T>
                  </MenuItem>
                  <MenuItem onClick={() => onAction({ type: "deleteShelf", change: id })}>
                    <T>Delete shelf</T>
                  </MenuItem>
                </>
              ) : null}
              {isEmpty && !hasShelf ? (
                <>
                  <MenuSeparator />
                  <MenuItem onClick={() => onAction({ type: "delete", change: id })}>
                    <T>Delete changelist</T>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        )}
      </div>
      {isEmpty ? (
        <p className="px-1 text-xs text-muted-foreground">
          {hasShelf ? <T>Only shelved files</T> : <T>No open files</T>}
        </p>
      ) : (
        <ul>
          {files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              selected={selected.has(file.path)}
              onToggle={() => props.onToggle(file.path)}
            />
          ))}
        </ul>
      )}
      <ShownFiles shown={files.length} total={fileCount} />
      {unresolved.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-warning-surface px-2 py-1.5">
          <p className="min-w-0 flex-1 text-xs text-warning-foreground">
            <T>Newer revisions have to be combined with your changes.</T>
          </p>
          <Menu>
            <MenuTrigger render={<Button variant="outline" size="xs" disabled={props.disabled} />}>
              <T>Choose a version</T>
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => resolve("yours")}>
                <T>Keep mine</T>
              </MenuItem>
              <MenuItem onClick={() => resolve("theirs")}>
                <T>Take theirs</T>
              </MenuItem>
              <MenuItem onClick={() => resolve("markers")}>
                <T>Add conflict markers</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
          <Button size="xs" disabled={props.disabled} onClick={() => resolve("merge")}>
            <T context="verb, combine two versions of files">Merge</T>
          </Button>
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2 px-1">
        {elsewhere.length > 0 ? (
          <Button
            variant="outline"
            size="xs"
            disabled={props.disabled}
            onClick={() => onAction({ type: "move", files: elsewhere, change: id })}
          >
            <T>Move selected here</T>
          </Button>
        ) : null}
        {props.canRequestReview && isEmpty && hasShelf ? (
          <Button variant="outline" size="xs" disabled={props.disabled} onClick={requestReview}>
            <T>Request review</T>
          </Button>
        ) : null}
        {isEmpty ? null : (
          <>
            <Button
              variant="destructive-outline"
              size="xs"
              disabled={props.disabled}
              onClick={() => onAction({ type: "revert", change: id, ...named })}
            >
              {chosen.length === 0 ? <T>Revert</T> : <T>Revert selected</T>}
            </Button>
            <Button variant="outline" size="xs" disabled={props.disabled} onClick={shelve}>
              {chosen.length === 0 ? <T>Shelve</T> : <T>Shelve selected</T>}
            </Button>
            {props.canRequestReview ? (
              <Button
                variant="outline"
                size="xs"
                disabled={props.disabled || chosen.length > 0}
                onClick={requestReview}
              >
                <T>Request review</T>
              </Button>
            ) : null}
            <Button size="xs" disabled={props.disabled || chosen.length > 0} onClick={submit}>
              <T context="verb, submit a Perforce changelist">Submit</T>
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

/** The pending changelists of a Perforce workspace. */
export function ChangelistsView(props: {
  environmentId: EnvironmentId;
  cwd: string;
  /** Changes when an agent or the user changes files, so the list is read again. */
  workspaceRevision: string | null;
  /** Absent where the server names no Swarm to request a review from. */
  onReviewRequested:
    | ((review: RequestedReview, warnings: ReadonlyArray<string>) => void)
    | undefined;
}) {
  const { environmentId, cwd } = props;
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    changelistEnvironment.list({ environmentId, input: { cwd, includeStreams: true } }),
  );
  useLiveRefresh(query.refresh, { key: `changelists:${environmentId}:${cwd}` });
  const { workspaceRevision } = props;
  const seenRevision = useRef(workspaceRevision);
  const refreshForRevision = useEffectEvent(() => query.refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the changelists again once the workspace changed on disk
  useEffect(() => {
    if (workspaceRevision === seenRevision.current) return;
    seenRevision.current = workspaceRevision;
    refreshForRevision();
  }, [workspaceRevision]);
  const run = useAtomCommand(changelistEnvironment.run, { reportFailure: false });
  const canWrite = useAtomValue(changelistEnvironment.run.permissionAtom(environmentId));
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notices, setNotices] = useState<ReadonlyArray<string>>([]);

  const { data } = query;
  const disabled = isRunning || !canWrite;
  const otherStreams = (data?.streams ?? []).filter((stream) => stream !== data?.stream);
  const openPaths = new Set(
    data?.changelists.flatMap((changelist) => changelist.files.map((file) => file.path)),
  );
  const current = new Set([...selected].filter((path) => openPaths.has(path)));

  // A second click can come before the first one has disabled the button.
  const running = useRef(false);
  const content = useRef<HTMLDivElement | null>(null);
  const perform = async (action: ChangelistAction, confirm?: string) => {
    if (running.current) return;
    running.current = true;
    setIsRunning(true);
    setError(null);
    setNotices([]);
    const result = await run({
      environmentId,
      input: { cwd, action, ...(confirm === undefined ? {} : { confirm }) },
    });
    running.current = false;
    setIsRunning(false);
    if (result._tag === "Failure") {
      setPreview(null);
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : gt`Perforce refused this action.`);
      }
      // Some of the files can have changed before the failure.
      query.refresh();
      return;
    }
    // The description stays until it is used, to go back to from the preview.
    if (result.value._tag === "Preview") {
      setPreview(result.value);
      // The button that was pressed is gone, and the keyboard's place with it.
      content.current?.focus();
      return;
    }
    setDraft(null);
    setPreview(null);
    setSelected(new Set());
    setNotices([
      ...(result.value.change !== undefined && action.type === "submit"
        ? [gt`Submitted as change ${{ change: result.value.change }}.`]
        : []),
      ...result.value.warnings,
    ]);
    query.refresh();
    if (result.value.review !== undefined) {
      props.onReviewRequested?.(result.value.review, result.value.warnings);
    }
  };
  const startDraft = (next: Draft) => {
    setError(null);
    setNotices([]);
    setDraft(next);
  };
  const back = () => {
    if (preview === null) setDraft(null);
    setPreview(null);
    setError(null);
  };
  const title = preview ? messages(ACTION_TITLES[preview.action.type]) : (draft?.title ?? null);
  const hasNothingToDo =
    preview !== null &&
    preview.fileCount === 0 &&
    preview.warnings.length === 0 &&
    !NAMES_NO_FILES.has(preview.action.type);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={content}
        tabIndex={-1}
        data-workspace-focus-default
        className="min-h-0 flex-1 overflow-y-auto p-4 outline-none"
      >
        <div className="space-y-3">
          {title === null ? (
            <p dir="ltr" className="truncate text-xs text-muted-foreground">
              {[data?.workspace, data?.stream].filter(Boolean).join(" · ")}
            </p>
          ) : (
            <h2 className="text-sm font-medium">{title}</h2>
          )}
          {error === null ? null : (
            <Alert variant="error">
              <AlertDescription className="whitespace-pre-wrap">{error}</AlertDescription>
            </Alert>
          )}
          {notices.length === 0 ? null : (
            <Alert variant="info">
              <AlertDescription className="whitespace-pre-wrap">
                {notices.join("\n")}
              </AlertDescription>
            </Alert>
          )}
          {preview !== null ? (
            <>
              {preview.warnings.length === 0 ? null : (
                <Alert variant="warning">
                  <AlertDescription className="whitespace-pre-wrap">
                    {preview.warnings.join("\n")}
                  </AlertDescription>
                </Alert>
              )}
              {hasNothingToDo ? (
                <p className="text-sm text-muted-foreground">
                  <T>There is nothing to do.</T>
                </p>
              ) : null}
              <ul>
                {preview.files.map((file) => (
                  <FileRow key={file.path} file={file} />
                ))}
              </ul>
              <ShownFiles shown={preview.files.length} total={preview.fileCount} />
            </>
          ) : draft !== null ? (
            <Textarea
              aria-label={gt`Description`}
              placeholder={gt`Describe the change`}
              value={draft.text}
              onChange={(event) => setDraft({ ...draft, text: event.target.value })}
              autoFocus
            />
          ) : data === null ? (
            query.error === null ? (
              <Spinner size="sm" />
            ) : (
              <Alert variant="error">
                <AlertDescription>{query.error}</AlertDescription>
              </Alert>
            )
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() => void perform({ type: "sync" })}
                >
                  <T>Get latest</T>
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() => void perform({ type: "find", change: "default" })}
                >
                  <T>Find changed files</T>
                </Button>
                {otherStreams.length === 0 ? null : (
                  <Menu>
                    <MenuTrigger
                      render={<Button variant="outline" size="xs" disabled={disabled} />}
                    >
                      <T>Switch stream</T>
                    </MenuTrigger>
                    <MenuPopup>
                      {otherStreams.map((stream) => (
                        <MenuItem
                          key={stream}
                          onClick={() => void perform({ type: "switchStream", stream })}
                        >
                          <span dir="ltr">{stream}</span>
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                )}
                <Button
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  onClick={() =>
                    startDraft({
                      title: gt`New changelist`,
                      text: "",
                      complete: (description) => ({
                        type: "create",
                        description,
                        ...(current.size === 0 ? {} : { files: [...current] }),
                      }),
                    })
                  }
                >
                  {current.size === 0 ? <T>New changelist</T> : <T>New changelist from selected</T>}
                </Button>
                {isRunning ? <Spinner size="sm" /> : null}
              </div>
              {data.changelists.map((changelist) => (
                <ChangelistSection
                  key={changelist.id}
                  changelist={changelist}
                  selected={current}
                  disabled={disabled}
                  canRequestReview={props.onReviewRequested !== undefined}
                  onToggle={(path) => {
                    const next = new Set(current);
                    if (!next.delete(path)) next.add(path);
                    setSelected(next);
                  }}
                  onAction={(action) => void perform(action)}
                  onDraft={startDraft}
                />
              ))}
            </>
          )}
        </div>
      </div>
      {preview === null && draft === null ? null : (
        <div className="flex shrink-0 justify-end gap-2 border-t border-border/60 px-4 py-3">
          <Button variant="outline" size="sm" disabled={isRunning} onClick={back}>
            <T>Back</T>
          </Button>
          {hasNothingToDo ? null : preview !== null ? (
            <Button
              size="sm"
              variant={losesWork(preview.action) ? "destructive" : "default"}
              disabled={disabled}
              onClick={() => void perform(preview.action, preview.confirm)}
            >
              {isRunning ? <Spinner size="sm" /> : null}
              {title}
            </Button>
          ) : draft !== null ? (
            <Button
              size="sm"
              disabled={disabled || draft.text.trim() === ""}
              onClick={() => void perform(draft.complete(draft.text.trim()))}
            >
              {isRunning ? <Spinner size="sm" /> : null}
              <T>Continue</T>
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
