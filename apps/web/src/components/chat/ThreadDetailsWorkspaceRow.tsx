import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsWorkspaceProblem } from "@t3tools/contracts/git";
import { msg, T, useGT, useMessages } from "gt-react";
import { FileDiffIcon, ListChecksIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChangelistsDialog } from "./ChangelistsDialog";
import { useDiffTotalFormat } from "./DiffStatLabel";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const PROBLEMS: Readonly<Record<VcsWorkspaceProblem, string>> = {
  "signed-out": msg("Signed out of Perforce. Run p4 login on this machine."),
  "untrusted-server": msg("Perforce server not trusted. Run p4 trust on this machine."),
  unreachable: msg("The Perforce server did not answer."),
  "no-workspace": msg("Not in a Perforce workspace. Check P4CLIENT and P4CONFIG."),
  "missing-client": msg("The p4 command was not found on this machine."),
  failed: msg("Could not read the Perforce workspace."),
};

/** The open files of a checkout that is not Git's, such as a Perforce workspace. */
export function ThreadDetailsWorkspaceRow(props: {
  environmentId: EnvironmentId;
  cwd: string;
  onOpenChanges?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formatTotal = useDiffTotalFormat();
  const [isChangelistsOpen, setIsChangelistsOpen] = useState(false);
  const { data: status } = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId: props.environmentId, input: { cwd: props.cwd } }),
  );
  const workspace = status?.workspace;
  if (!status || !workspace) return null;

  if (workspace.problem !== undefined) {
    return (
      <p className="flex min-h-8 items-start gap-1.5 px-1.5 py-1.5 text-xs text-warning">
        <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden />
        {messages(PROBLEMS[workspace.problem as VcsWorkspaceProblem] ?? PROBLEMS.failed)}
      </p>
    );
  }
  const { insertions, deletions } = status.workingTree;
  const line = workspace.stream ?? workspace.name;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              type="button"
              variant="ghost"
              size="sm"
              part="row"
              disabled={!props.onOpenChanges}
              onClick={props.onOpenChanges}
            />
          }
        >
          <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="shrink-0">
              <T>Opened files</T>
            </span>
            <span dir="ltr" className="min-w-0 truncate font-normal text-muted-foreground">
              {line}
            </span>
            <span
              role="group"
              aria-label={gt`${{ additions: insertions }} additions, ${{ deletions }} deletions`}
              className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums"
            >
              <span
                aria-hidden="true"
                className={insertions ? "text-diff-addition-foreground" : "text-muted-foreground"}
              >
                +{formatTotal(insertions)}
              </span>
              <span
                aria-hidden="true"
                className={deletions ? "text-diff-deletion-foreground" : "text-muted-foreground"}
              >
                -{formatTotal(deletions)}
              </span>
            </span>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="bottom" dir="ltr" className="max-w-96 break-words">
          {[workspace.name, workspace.stream, workspace.server].filter(Boolean).join(" · ")}
        </TooltipPopup>
      </Tooltip>
      <ThreadDetailsControl
        type="button"
        variant="ghost"
        size="sm"
        part="row"
        onClick={() => setIsChangelistsOpen(true)}
      >
        <ListChecksIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <T>Changelists</T>
      </ThreadDetailsControl>
      <ChangelistsDialog
        environmentId={props.environmentId}
        cwd={props.cwd}
        open={isChangelistsOpen}
        onOpenChange={setIsChangelistsOpen}
      />
    </>
  );
}
