import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";

import type { DraftId } from "~/composerDraftStore";
import { type RightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ChangelistsView } from "./ChangelistsView";
import { SwarmReviewList } from "./SwarmReviewList";
import { SwarmReviewPanel } from "./SwarmReviewPanel";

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
            onSelect={(review) => show(threadRef, { view: "reviews", review })}
          />
        )
      ) : cwd === null ? null : (
        <ChangelistsView
          environmentId={environmentId}
          cwd={cwd}
          workspaceRevision={props.workspaceRevision}
        />
      )}
    </div>
  );
}
