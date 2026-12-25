import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import {
  canEditPullRequestComment,
  canResolvePullRequestThread,
} from "@t3tools/client-runtime/pull-request-editing";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  PullRequestDetailView,
  PullRequestRef,
  PullRequestReviewVerdict,
} from "@t3tools/contracts/pullRequest";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ArrowLeftIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects, useQuietThreadShellSelector } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { DiffPanelLoadingState } from "../DiffPanelShell";
import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import type { PullRequestAgentSelectionInput } from "../pullRequest/PullRequestCodeTab";
import {
  buildAddSelectionToAgentHandoff,
  buildFixFindingHandoff,
  buildPullRequestCommentContext,
  buildPullRequestContext,
  type PullRequestChatSubject,
  type PullRequestFinding,
  pullRequestHandoffLabels,
  readableFailure,
  seenPullRequestHead,
} from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestMarkdown } from "../pullRequest/PullRequestMarkdown";
import {
  PullRequestMarkdownTextarea,
  pullRequestCompletionScope,
} from "../pullRequest/PullRequestMarkdownTextarea";
import {
  PullRequestActorLabel,
  PullRequestCheckStatusIcon,
  PullRequestDiffStat,
  PullRequestMetaLine,
  pullRequestCheckStatusLabel,
} from "../pullRequest/pullRequestPresentation";
import { ReviewThreadCard } from "../pullRequest/PullRequestReviewAnnotation";
import { PullRequestReviewerPicker } from "../pullRequest/PullRequestReviewerPicker";
import {
  pullRequestReviewKey,
  usePendingReviewComments,
  usePullRequestReviewStore,
} from "../pullRequest/pullRequestReviewStore";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { usePullRequestDetail } from "../pullRequest/usePullRequestDetail";
import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { RelativeTime } from "../RelativeTime";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  openTaskCount,
  type SwarmConversation,
  swarmConversations,
  swarmLinkTarget,
  swarmReviewReference,
  swarmReviewState,
  swarmVotes,
} from "./swarmReview.logic";

const PullRequestCodeTab = lazy(() => import("../pullRequest/PullRequestCodeTab"));

/** Reads a review again wherever it is shown next, not only when its answers are old. */
export function refreshSwarmReview(environmentId: EnvironmentId, reference: PullRequestRef) {
  const input = { ...reference };
  const { detail, activity, diff } = pullRequestEnvironment;
  appAtomRegistry.refresh(detail({ environmentId, input: { ...input, allowStale: false } }));
  appAtomRegistry.refresh(activity({ environmentId, input }));
  appAtomRegistry.refresh(diff({ environmentId, input }));
}

type RunWrite = (
  title: string | Msg,
  write: () => Promise<AtomCommandResult<unknown, unknown>>,
) => Promise<boolean>;

/** A comment box that also sends the vote and the comments waiting on lines of the diff. */
function SwarmReviewComposer(props: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  /** The version on screen, which a vote and line comments are about. */
  version: string | undefined;
  onSent: () => void;
}) {
  const { environmentId, reference, detail } = props;
  const gt = useGT();
  const messages = useMessages();
  const key = pullRequestReviewKey(reference);
  const pendingComments = usePendingReviewComments(reference);
  const body = usePullRequestReviewStore((store) => store.summaries[key] ?? "");
  const submitReview = useAtomCommand(pullRequestEnvironment.submitReview, {
    reportFailure: false,
  });
  const [isSending, setIsSending] = useState(false);
  // A second press can come before the first one has disabled the buttons.
  const sending = useRef(false);
  const { verdicts } = detail.viewerPermissions;
  const vote = swarmVotes(detail).get(detail.viewer?.toLowerCase() ?? "");
  const canSend = body.trim() !== "" || pendingComments.length > 0;

  const send = async (verdict: PullRequestReviewVerdict) => {
    if (sending.current || (verdict === "comment" && !canSend)) return;
    sending.current = true;
    const store = usePullRequestReviewStore.getState();
    const comments = store.drafts[key] ?? [];
    setIsSending(true);
    const result = await submitReview({
      environmentId,
      input: {
        ...reference,
        ...(props.version === undefined ? {} : { expectedHeadSha: props.version }),
        verdict,
        body,
        comments,
      },
    });
    sending.current = false;
    setIsSending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          verdict === "comment"
            ? messages(msg("Could not post the comment"))
            : messages(msg("Could not vote")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("Swarm refused it. What you wrote is still here.")),
        ),
      });
    } else {
      store.removeComments(
        key,
        comments.map(({ id }) => id),
      );
      store.clearSummary(key, body);
    }
    props.onSent();
  };

  if (verdicts.length === 0) return null;
  return (
    <div className="shrink-0 space-y-2 border-t border-border/60 px-4 py-3">
      <PullRequestMarkdownTextarea
        completionScope={pullRequestCompletionScope(detail, environmentId, reference)}
        rows={2}
        size="sm"
        value={body}
        disabled={isSending}
        placeholder={gt`Leave a comment`}
        aria-label={gt`Comment on this review`}
        onValueChange={(next) => usePullRequestReviewStore.getState().setSummary(key, next)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.repeat) return;
          if (!isCommentSubmitShortcut(event, body, isSending, pendingComments.length > 0)) return;
          event.preventDefault();
          event.stopPropagation();
          void send("comment");
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        {pendingComments.length === 0 ? null : (
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: pendingComments.length },
              {
                one: part`${{ count: pendingComments.length }} line comment to send`,
                other: part`${{ count: pendingComments.length }} line comments to send`,
              },
            )}`}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          {verdicts.includes("approve") ? (
            <Button
              size="xs"
              variant={vote === "up" ? "secondary" : "outline"}
              disabled={isSending}
              onClick={() => void send("approve")}
            >
              <ThumbsUpIcon aria-hidden />
              {vote === "up" ? <T>Voted up</T> : <T>Vote up</T>}
            </Button>
          ) : null}
          {verdicts.includes("request-changes") ? (
            <Button
              size="xs"
              variant={vote === "down" ? "secondary" : "outline"}
              disabled={isSending}
              onClick={() => void send("request-changes")}
            >
              <ThumbsDownIcon aria-hidden />
              {vote === "down" ? <T>Voted down</T> : <T>Vote down</T>}
            </Button>
          ) : null}
          <Button size="xs" disabled={isSending || !canSend} onClick={() => void send("comment")}>
            <T context="verb, post a comment">Comment</T>
          </Button>
        </span>
      </div>
    </div>
  );
}

function SwarmReviewOverview(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  conversations: ReadonlyArray<SwarmConversation>;
  isPending: boolean;
  error: string | null;
  isWriting: boolean;
  onWrite: RunWrite;
  onRefresh: () => void;
  onOpenFile: (path: string) => void;
  onFix: (finding: PullRequestFinding) => void;
  onAddToChat: (subject: PullRequestChatSubject) => void;
}) {
  const { environmentId, threadRef, reference, detail, onWrite } = props;
  const gt = useGT();
  const messages = useMessages();
  const replyToThread = useAtomCommand(pullRequestEnvironment.replyToThread, {
    reportFailure: false,
  });
  const setThreadResolution = useAtomCommand(pullRequestEnvironment.setThreadResolution, {
    reportFailure: false,
  });
  const updateComment = useAtomCommand(pullRequestEnvironment.updateComment, {
    reportFailure: false,
  });
  const votes = swarmVotes(detail);
  const check = detail.checks[0];
  const completionScope = pullRequestCompletionScope(detail, environmentId, reference);

  return (
    <div
      tabIndex={-1}
      data-workspace-focus-default
      className="h-full space-y-5 overflow-y-auto px-4 py-4 outline-none"
    >
      {detail.body.trim() === "" ? null : (
        <PullRequestMarkdown
          className="text-sm"
          text={detail.body}
          cwd={detail.workspaceRoot}
          environmentId={environmentId}
          threadRef={threadRef}
        />
      )}
      <section aria-label={gt`Reviewers`} className="space-y-1.5">
        <div className="flex items-center gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>Reviewers</T>
          </h3>
          <PullRequestReviewerPicker
            environmentId={environmentId}
            reference={reference}
            allowed={detail.viewerPermissions.requestReviewers}
            searchable={detail.capabilities.reviewers.searchCandidates === true}
          />
        </div>
        {detail.reviewers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>Nobody is reviewing this yet.</T>
          </p>
        ) : (
          <ul className="space-y-1">
            {detail.reviewers.map((actor) => {
              const vote = votes.get(actor.login.toLowerCase());
              return (
                <li key={actor.login} className="flex items-center gap-2 text-xs">
                  <PullRequestActorLabel actor={actor} threadRef={threadRef} />
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    {vote === "up" ? (
                      <>
                        <ThumbsUpIcon aria-hidden className="size-3 text-success-foreground" />
                        <T>Voted up</T>
                      </>
                    ) : vote === "down" ? (
                      <>
                        <ThumbsDownIcon aria-hidden className="size-3 text-warning-foreground" />
                        <T>Voted down</T>
                      </>
                    ) : props.isPending ? null : (
                      <T>No vote on this version</T>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {check === undefined ? null : (
        <p className="flex items-center gap-1.5 text-xs">
          <PullRequestCheckStatusIcon status={check.status} />
          <T>
            Tests: <Var>{pullRequestCheckStatusLabel(check, messages)}</Var>
          </T>
        </p>
      )}
      <section aria-label={gt`Comments`} className="space-y-3">
        <h3 className="text-xs font-medium text-muted-foreground">
          <T>Comments</T>
        </h3>
        {props.error !== null ? (
          <Alert variant="error">
            <AlertDescription>{props.error}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={props.onRefresh}>
                <T>Retry</T>
              </Button>
            </AlertAction>
          </Alert>
        ) : props.conversations.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {props.isPending ? <T>Loading…</T> : <T>No comments yet.</T>}
          </p>
        ) : (
          props.conversations.map((conversation) => {
            const { thread, path, comment, isTask } = conversation;
            const subject: PullRequestChatSubject =
              path === null
                ? { kind: "comment", comment: comment ?? asComment(conversation) }
                : { kind: "thread", thread };
            return (
              <div key={thread.id} className="space-y-1">
                {path === null ? null : (
                  <button
                    type="button"
                    dir="ltr"
                    className="block max-w-full truncate font-mono text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => props.onOpenFile(path)}
                  >
                    {thread.line === null ? path : `${path}:${thread.line}`}
                  </button>
                )}
                {/* The card's own margins are for a line of the diff. */}
                <div className="-mx-3">
                  <ReviewThreadCard
                    thread={thread}
                    showState={isTask}
                    workspaceRoot={detail.workspaceRoot}
                    canReply={detail.viewerPermissions.comment}
                    canResolve={isTask && canResolvePullRequestThread(detail, thread)}
                    canReact={false}
                    environmentId={environmentId}
                    reference={reference}
                    completionScope={completionScope}
                    pending={props.isWriting}
                    fixLabel={pullRequestHandoffLabels(true, messages).fixFinding}
                    {...(thread.isResolved ? {} : { onFix: () => props.onFix(subject) })}
                    onAddToChat={() => props.onAddToChat(subject)}
                    // Swarm answers with every comment of a conversation.
                    onLoadMore={() => Promise.resolve(null)}
                    onReply={(body) =>
                      onWrite(msg("Reply could not be posted"), () =>
                        replyToThread({
                          environmentId,
                          input: { ...reference, threadId: thread.id, body },
                        }),
                      )
                    }
                    canEditComment={(entry) =>
                      canEditPullRequestComment(detail, {
                        author: entry.author,
                        kind: "review-comment",
                        canEdit: entry.canEdit,
                      })
                    }
                    onEditComment={(commentId, body) =>
                      onWrite(msg("The comment could not be saved"), () =>
                        updateComment({
                          environmentId,
                          input: {
                            ...reference,
                            commentId,
                            kind: comment === null ? "review-comment" : "issue-comment",
                            body,
                          },
                        }),
                      )
                    }
                    onToggleResolved={() =>
                      void onWrite(msg("The task could not be updated"), () =>
                        setThreadResolution({
                          environmentId,
                          input: {
                            ...reference,
                            threadId: thread.id,
                            resolved: !thread.isResolved,
                          },
                        }),
                      )
                    }
                    onReacted={props.onRefresh}
                  />
                </div>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

/** A conversation on the review itself, in the form that a remark goes to an agent. */
function asComment({ thread }: SwarmConversation) {
  const [root] = thread.comments;
  return {
    id: thread.id,
    kind: "issue-comment" as const,
    author: root?.author ?? null,
    body: thread.comments
      .map(({ author, body }) => `${author?.login ?? "unknown"}: ${body}`)
      .join("\n\n"),
    createdAt: root?.createdAt ?? "",
    url: root?.url ?? null,
    path: null,
    reviewState: null,
  };
}

/** One Swarm review, in Swarm's own terms. */
export function SwarmReviewPanel(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  projectId: ProjectId;
  host: string | undefined;
  number: number;
  onBack: (() => void) | undefined;
}) {
  const { environmentId, threadRef, projectId, number } = props;
  const gt = useGT();
  const messages = useMessages();
  const project = useProjects().find(
    (candidate) => candidate.id === projectId && candidate.environmentId === environmentId,
  );
  const reference = swarmReviewReference(
    { projectId, number, host: props.host },
    project?.repositoryIdentity,
  );
  const { detailQuery, activityQuery, activity, detail } = usePullRequestDetail(
    environmentId,
    reference,
    null,
  );
  const [tab, setTab] = useState<"overview" | "files">("overview");
  const [filesOpened, setFilesOpened] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ readonly path: string; readonly nonce: number } | null>(
    null,
  );
  const [refreshToken, setRefreshToken] = useState(0);
  const [isWriting, setIsWriting] = useState(false);
  const codeScroller = useRef<HTMLDivElement | null>(null);
  const openLink = useOpenLink(threadRef);
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const linking = usePullRequestLinking(environmentId);
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [isLinking, setIsLinking] = useState(false);
  const url = detail?.url ?? null;
  const linkState = useQuietThreadShellSelector(
    threadRef.environmentId === environmentId ? threadRef : null,
    (shell) =>
      shell === null || url === null || !canOperateThread || linking.mode === "unsupported"
        ? "unavailable"
        : linking.isLinked(shell, url, swarmLinkTarget(url, number))
          ? "linked"
          : "unlinked",
  );
  // A vote and line comments are about the version that was on screen, not one that came since.
  const [storedSeen, setSeen] = useState<ReturnType<typeof seenPullRequestHead> | null>(null);
  const seen = seenPullRequestHead(
    storedSeen,
    String(number),
    detailQuery.isPending ? undefined : detail?.headSha,
  );
  if (seen !== storedSeen) setSeen(seen);
  // Set while the newest version is read, which is on screen only once it came.
  const [isAdopting, setIsAdopting] = useState(false);
  if (isAdopting && !detailQuery.isPending) {
    setIsAdopting(false);
    if (detailQuery.error === null) setSeen({ key: String(number), sha: detail?.headSha });
  }
  const shownVersion = seen.sha ?? detail?.headSha;

  const { refresh: refreshDetail } = detailQuery;
  const { refresh: refreshActivity } = activityQuery;
  const refresh = () => {
    refreshDetail();
    refreshActivity();
  };
  const [isReloading, setIsReloading] = useState(false);
  /** Reads the review and its diff again, and takes what comes as the version on screen. */
  const reload = async () => {
    if (isReloading) return;
    setIsReloading(true);
    const result = await invalidate({ environmentId, input: { reference } });
    setIsReloading(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: messages(msg("Could not refresh the review")) });
      return;
    }
    if (filesOpened) setRefreshToken((token) => token + 1);
    setVersion(null);
    refreshSwarmReview(environmentId, reference);
    setIsAdopting(true);
  };
  useLiveRefresh(refresh, { key: `swarm-review:${environmentId}:${projectId}:${number}` });

  const writing = useRef(false);
  const write: RunWrite = async (title, run) => {
    if (writing.current) return false;
    writing.current = true;
    setIsWriting(true);
    const result = await run();
    writing.current = false;
    setIsWriting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: messages(title),
        description: readableFailure(
          squashAtomCommandFailure(result),
          messages(msg("Swarm refused it.")),
        ),
      });
    }
    refresh();
    return result._tag === "Success";
  };

  if (detail === null) {
    return detailQuery.error === null ? (
      <PullRequestDetailGhost {...(props.onBack ? { onBack: props.onBack } : {})} />
    ) : (
      <div className="flex h-full min-h-0 w-full flex-col bg-background">
        {props.onBack ? (
          <div className="flex h-11 shrink-0 items-center px-4">
            <Button size="xs" variant="ghost" className="-ml-2" onClick={props.onBack}>
              <ArrowLeftIcon aria-hidden />
              <T>Back to the reviews</T>
            </Button>
          </div>
        ) : null}
        <PullRequestsUnavailableState
          title={gt`Could not load the review`}
          error={detailQuery.error}
          refreshing={detailQuery.isPending}
          onRetry={refresh}
        />
      </div>
    );
  }

  const state = swarmReviewState(detail);
  const conversations = swarmConversations(detail);
  const openTasks = openTaskCount(conversations);
  const metadata = {
    number: detail.number,
    title: detail.title,
    url: detail.url,
    headBranch: detail.headBranch,
    baseBranch: detail.baseBranch,
    state: detail.state,
    isDraft: detail.isDraft,
  };
  const added = () =>
    toastManager.add({ type: "success", title: messages(msg("Added to the composer")) });
  const fix = (finding: PullRequestFinding) => {
    writeHandoffToComposer(
      props.composerDraftTarget,
      buildFixFindingHandoff({
        ...metadata,
        provider: detail.provider,
        finding,
        inThisThread: true,
      }),
    );
    added();
  };
  const addToChat = (subject: PullRequestChatSubject) => {
    const comment = buildPullRequestCommentContext(detail, subject);
    if (comment === null) return;
    const store = useComposerDraftStore.getState();
    const target = props.composerDraftTarget;
    const isNamed = (store.getComposerDraft(target)?.reviewComments ?? []).some(
      (existing) => existing.pullRequest?.url === detail.url,
    );
    if (!isNamed) {
      store.addReviewComment(target, buildPullRequestContext(metadata, detail.provider), {
        insertAtCaret: false,
      });
    }
    store.addReviewComment(target, comment, { insertAtCaret: false });
    added();
  };
  const addSelection = ({ comment, request }: PullRequestAgentSelectionInput) => {
    writeHandoffToComposer(
      props.composerDraftTarget,
      buildAddSelectionToAgentHandoff({
        ...metadata,
        provider: detail.provider,
        comment,
        request,
      }),
    );
    added();
  };
  const changeLink = async (linked: boolean) => {
    if (isLinking) return;
    setIsLinking(true);
    try {
      await linking.changeLink(
        threadRef,
        detail.url,
        linked,
        swarmLinkTarget(detail.url, detail.number),
      );
    } catch (error) {
      toastManager.add({
        type: "error",
        title: linked
          ? messages(msg("Could not link the review"))
          : messages(msg("Could not unlink the review")),
        description: readableFailure(error, messages(msg("Try again in a moment."))),
      });
    }
    setIsLinking(false);
  };
  const showTab = (next: "overview" | "files") => {
    if (next === "files" && !filesOpened) {
      // The files come from the newest version, so that is the one on screen from here on. An
      // earlier visit can have left the diff of the version before.
      refreshSwarmReview(environmentId, reference);
      setIsAdopting(true);
      setFilesOpened(true);
    }
    setTab(next);
  };
  const versionCount = Number(shownVersion?.slice(1));

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      <header className="shrink-0 space-y-2 border-b border-border/60 px-4 py-2">
        <div className="flex h-7 items-center gap-1.5 text-xs text-muted-foreground">
          {props.onBack ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              className="-ml-1.5"
              aria-label={gt`Back to the reviews`}
              onClick={props.onBack}
            >
              <ArrowLeftIcon className="size-3.5" />
            </Button>
          ) : null}
          <span className="tabular-nums">
            <T>
              Review <Var>{detail.number}</Var>
            </T>
          </span>
          <Badge size="sm" variant={state.variant}>
            {messages(state.label)}
          </Badge>
          <span className="ml-auto flex items-center gap-1">
            {linkState === "unlinked" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={isLinking}
                onClick={() => void changeLink(true)}
              >
                <T>Link to thread</T>
              </Button>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button size="icon-xs" variant="ghost" aria-label={gt`More review actions`} />
                }
              >
                <EllipsisIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => void openLink(detail.url).catch(console.error)}>
                  <ExternalLinkIcon aria-hidden />
                  <T>Open in Swarm</T>
                </MenuItem>
                <MenuItem disabled={isReloading} onClick={() => void reload()}>
                  <T>Refresh</T>
                </MenuItem>
                {linkState === "linked" ? (
                  <MenuItem disabled={isLinking} onClick={() => void changeLink(false)}>
                    <T>Unlink from this thread</T>
                  </MenuItem>
                ) : null}
                {canPerformPullRequestAction(detail, "close") ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      disabled={isWriting}
                      onClick={() =>
                        void write(msg("Could not archive the review"), () =>
                          runAction({ environmentId, input: { ...reference, action: "close" } }),
                        )
                      }
                    >
                      <T context="verb, put a review away">Archive</T>
                    </MenuItem>
                  </>
                ) : canPerformPullRequestAction(detail, "reopen") ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      disabled={isWriting}
                      onClick={() =>
                        void write(msg("Could not reopen the review"), () =>
                          runAction({ environmentId, input: { ...reference, action: "reopen" } }),
                        )
                      }
                    >
                      <T>Move back to Needs review</T>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </span>
        </div>
        <h2 className="text-sm font-medium wrap-anywhere" dir={textDirection(detail.title)}>
          {detail.title}
        </h2>
        <PullRequestMetaLine className="text-xs text-muted-foreground">
          <PullRequestActorLabel actor={detail.author} threadRef={threadRef} />
          <RelativeTime timestamp={detail.updatedAt} />
          <span dir="ltr">{detail.baseBranch}</span>
          {versionCount > 0 ? (
            <span>
              <T>
                Version <Var>{versionCount}</Var>
              </T>
            </span>
          ) : null}
          <PullRequestDiffStat additions={detail.additions} deletions={detail.deletions} />
        </PullRequestMetaLine>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            size="segmented"
            variant="segmented"
            value={[tab]}
            onValueChange={([next]) => {
              if (next === "overview" || next === "files") showTab(next);
            }}
          >
            <Toggle value="overview">
              <T>Overview</T>
            </Toggle>
            <Toggle value="files">{gt`Files (${{ count: detail.changedFiles }})`}</Toggle>
          </ToggleGroup>
          {openTasks === 0 ? null : (
            <span className="ml-auto text-xs text-warning">
              {gt`${plural(
                { count: openTasks },
                {
                  one: part`${{ count: openTasks }} open task`,
                  other: part`${{ count: openTasks }} open tasks`,
                },
              )}`}
            </span>
          )}
        </div>
      </header>
      {!isAdopting &&
      detail.headSha !== undefined &&
      shownVersion !== undefined &&
      detail.headSha !== shownVersion ? (
        <div className="shrink-0 px-4 py-2">
          <Alert variant="warning">
            <AlertDescription>
              {gt`Version ${{ version: detail.headSha.slice(1) }} of this review is available. Votes and line comments need the latest version.`}
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                disabled={isReloading}
                onClick={() => void reload()}
              >
                <T>Load it</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <div className={tab === "overview" ? "absolute inset-0" : "invisible absolute inset-0"}>
          <SwarmReviewOverview
            environmentId={environmentId}
            threadRef={threadRef}
            reference={reference}
            detail={detail}
            conversations={conversations}
            isPending={activity === null}
            error={activity === null ? activityQuery.error : null}
            isWriting={isWriting}
            onWrite={write}
            onRefresh={refresh}
            onOpenFile={(path) => {
              setVersion(null);
              setReveal({ path, nonce: (reveal?.nonce ?? 0) + 1 });
              showTab("files");
            }}
            onFix={fix}
            onAddToChat={addToChat}
          />
        </div>
        {filesOpened ? (
          <div className={tab === "files" ? "absolute inset-0" : "invisible absolute inset-0"}>
            <Suspense fallback={<DiffPanelLoadingState label={gt`Loading the review's files…`} />}>
              <PullRequestCodeTab
                scrollerRef={(node) => {
                  codeScroller.current = node;
                }}
                environmentId={environmentId}
                threadRef={threadRef}
                reference={reference}
                detail={detail}
                selectedCommitOid={version}
                onSelectedCommitChange={setVersion}
                fixFindingLabel={pullRequestHandoffLabels(true, messages).fixFinding}
                onFixFinding={fix}
                onAddToChat={addToChat}
                onAddToAgentSelection={addSelection}
                onRefresh={refresh}
                refreshToken={refreshToken}
                revealRequest={reveal}
              />
            </Suspense>
          </div>
        ) : null}
      </div>
      <SwarmReviewComposer
        environmentId={environmentId}
        reference={reference}
        detail={detail}
        version={shownVersion}
        onSent={refresh}
      />
    </div>
  );
}
