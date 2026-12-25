import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg, T, useGT } from "gt-react";

import type { DraftId } from "~/composerDraftStore";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { type RightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

import { useProjects, useQuietThreadShellSelector } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ChangelistsView, type RequestedReview } from "./ChangelistsView";
import { SwarmReviewList } from "./SwarmReviewList";
import { swarmLinkTarget, swarmReviewReference } from "./swarmReview.logic";
import { refreshSwarmReview, SwarmReviewPanel } from "./SwarmReviewPanel";

/** The changelists of a thread's Perforce workspace, and the reviews of its server's Swarm. */
export function PerforcePanel(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  projectId: ProjectId | null;
  cwd: string | null;
  workspaceRevision: string | null;
  surface: Extract<RightPanelSurface, { kind: "perforce" }>;
}) {
  const { environmentId, threadRef, projectId, cwd, surface } = props;
  const gt = useGT();
  const show = useRightPanelStore((state) => state.showPerforce);
  const identity = useProjects().find(
    (project) => project.id === projectId && project.environmentId === environmentId,
  )?.repositoryIdentity;
  const hasSwarm = identity?.provider === "swarm";
  const linking = usePullRequestLinking(environmentId);
  const canLink =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
    linking.mode !== "unsupported";
  const threadShell = useQuietThreadShellSelector(threadRef, (shell) => shell);
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const openRequested = async (review: RequestedReview, warnings: ReadonlyArray<string>) => {
    const messages = await getMessages();
    toastManager.add({
      type: warnings.length === 0 ? "success" : "warning",
      title: review.created
        ? messages(msg`Requested review ${{ number: review.number }}`)
        : messages(msg`Updated review ${{ number: review.number }}`),
      ...(warnings.length === 0 ? {} : { description: warnings.join("\n") }),
    });
    // The review can have been read before it had this version, here and on the server.
    await invalidate({ environmentId, input: {} });
    const reference =
      projectId === null
        ? null
        : swarmReviewReference({ projectId, number: review.number }, identity);
    if (reference !== null) refreshSwarmReview(environmentId, reference);
    show(threadRef, { view: "reviews", review: review.number });
    // A new thread has nothing to link to yet; the review offers it once there is.
    if (threadShell === null || !canLink) return;
    const target = swarmLinkTarget(review.url, review.number);
    if (linking.isLinked(threadShell, review.url, target)) return;
    await linking.changeLink(threadRef, review.url, true, target).catch(() =>
      toastManager.add({
        type: "error",
        title: messages(msg("Could not link the review")),
      }),
    );
  };
  const view = surface.view ?? "changelists";

  if (view === "reviews" && surface.review !== undefined && projectId !== null) {
    return (
      <SwarmReviewPanel
        key={surface.review}
        environmentId={environmentId}
        threadRef={threadRef}
        composerDraftTarget={props.composerDraftTarget}
        projectId={projectId}
        host={undefined}
        number={surface.review}
        onBack={() => show(threadRef, { view: "reviews" })}
      />
    );
  }
  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      <nav
        className="flex shrink-0 items-center gap-2 border-b border-border/60 px-4 py-2"
        aria-label={gt`Perforce views`}
      >
        <ToggleGroup
          size="segmented"
          variant="segmented"
          value={[view]}
          onValueChange={([next]) => {
            if (next === "changelists" || next === "reviews") show(threadRef, { view: next });
          }}
        >
          <Toggle value="changelists">
            <T>Changelists</T>
          </Toggle>
          <Toggle value="reviews">
            <T>Reviews</T>
          </Toggle>
        </ToggleGroup>
      </nav>
      {view === "reviews" ? (
        projectId === null ? null : (
          <SwarmReviewList
            environmentId={environmentId}
            projectId={projectId}
            hasSwarm={hasSwarm}
            onSelect={(review) => show(threadRef, { view: "reviews", review })}
          />
        )
      ) : cwd === null ? null : (
        <ChangelistsView
          environmentId={environmentId}
          cwd={cwd}
          workspaceRevision={props.workspaceRevision}
          onReviewRequested={
            hasSwarm ? (review, warnings) => void openRequested(review, warnings) : undefined
          }
        />
      )}
    </div>
  );
}
