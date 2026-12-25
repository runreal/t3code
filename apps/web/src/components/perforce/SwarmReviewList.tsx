import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry, PullRequestListState } from "@t3tools/contracts/pullRequest";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { MessageSquareDiffIcon } from "lucide-react";
import { useState } from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import {
  PullRequestCheckStatusIcon,
  PullRequestMetaLine,
  pullRequestCheckStatusLabel,
} from "../pullRequest/pullRequestPresentation";
import { RelativeTime } from "../RelativeTime";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { swarmReviewState } from "./swarmReview.logic";

type Scope = "authored" | "vote" | "all";

const SCOPES: ReadonlyArray<{ readonly value: Scope; readonly label: string | Msg }> = [
  { value: "all", label: msg("All reviews") },
  { value: "authored", label: msg("My reviews") },
  { value: "vote", label: msg("Needs my vote") },
];
const STATES: ReadonlyArray<{
  readonly value: PullRequestListState;
  readonly label: string | Msg;
}> = [
  { value: "open", label: msg({ context: "review state" })`Open` },
  { value: "merged", label: msg({ context: "review state" })`Submitted` },
  { value: "closed", label: msg({ context: "review state" })`Rejected or archived` },
  { value: "all", label: msg({ context: "review state" })`Any state` },
];
const CHECKS = { passing: "success", failing: "failure", pending: "pending" } as const;
const PAGE = 50;
const MAX = 500;

function Choice<Value extends string>(props: {
  label: string;
  options: ReadonlyArray<{ readonly value: Value; readonly label: string | Msg }>;
  value: Value;
  onChange: (value: Value) => void;
}) {
  const messages = useMessages();
  const selected = props.options.find(({ value }) => value === props.value);
  return (
    <Select
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={props.label}>
        {selected ? messages(selected.label) : null}
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.options.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {messages(label)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ReviewRow(props: { entry: PullRequestListEntry; onSelect: () => void }) {
  const { entry } = props;
  const messages = useMessages();
  const state = swarmReviewState(entry);
  return (
    <li>
      <button
        type="button"
        onClick={props.onSelect}
        className="flex w-full flex-col gap-1 px-4 py-2.5 text-left hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm" dir={textDirection(entry.title)}>
            {entry.title}
          </span>
          {entry.checksState ? (
            <>
              <PullRequestCheckStatusIcon status={CHECKS[entry.checksState]} />
              <span className="sr-only">
                {pullRequestCheckStatusLabel(
                  { status: CHECKS[entry.checksState], url: null },
                  messages,
                )}
              </span>
            </>
          ) : null}
          <Badge size="sm" variant={state.variant}>
            {messages(state.label)}
          </Badge>
        </span>
        <PullRequestMetaLine className="text-xs text-muted-foreground">
          <span className="tabular-nums">{entry.number}</span>
          <span>{entry.author?.login}</span>
          <RelativeTime timestamp={entry.updatedAt} />
          {entry.viewerReviewRequested && entry.state === "open" ? (
            <span className="text-info-foreground">
              <T>Needs your vote</T>
            </span>
          ) : null}
        </PullRequestMetaLine>
      </button>
    </li>
  );
}

/** The reviews of the Swarm server that a project's Perforce server names. */
export function SwarmReviewList(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  /** The project's Perforce server names a Swarm server. */
  hasSwarm: boolean;
  onSelect: (review: number) => void;
}) {
  const { environmentId, projectId, hasSwarm } = props;
  const gt = useGT();
  const [scope, setScope] = useState<Scope>("all");
  const [state, setState] = useState<PullRequestListState>("open");
  const [limit, setLimit] = useState(PAGE);
  const query = useEnvironmentQuery(
    hasSwarm
      ? pullRequestEnvironment.list({
          environmentId,
          input: {
            state,
            involvement: scope === "authored" ? "authored" : scope === "vote" ? "reviewing" : "all",
            projectId,
            includeReviewServers: true,
            limit,
          },
        })
      : null,
  );
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const refresh = () => {
    void invalidate({ environmentId, input: {} }).then(() => query.refresh());
  };
  useLiveRefresh(query.refresh, {
    enabled: hasSwarm,
    key: `swarm-reviews:${environmentId}:${projectId}`,
    // Coming back from a review that was requested or voted on.
    refreshOnShow: true,
  });

  if (!hasSwarm) {
    return (
      <Empty>
        <EmptyMedia variant="icon">
          <MessageSquareDiffIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>No Swarm server</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              Reviews appear here when the Perforce server names a Swarm server in its{" "}
              <Var>
                <code>P4.Swarm.URL</code>
              </Var>{" "}
              property.
            </T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const data = query.data;
  const failure = query.error ?? data?.errors[0]?.message ?? null;
  const entries = (data?.entries ?? []).filter(
    (entry) => scope !== "vote" || entry.viewerReviewRequested,
  );
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2">
        <Choice
          label={gt`Which reviews`}
          options={SCOPES}
          value={scope}
          onChange={(next) => {
            setScope(next);
            setLimit(PAGE);
          }}
        />
        <Choice
          label={gt`Review state`}
          options={STATES}
          value={state}
          onChange={(next) => {
            setState(next);
            setLimit(PAGE);
          }}
        />
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          aria-label={gt`Refresh reviews`}
          disabled={query.isPending}
          onClick={refresh}
        >
          <RefreshIcon size="sm" refreshing={query.isPending} />
        </Button>
      </div>
      <div
        tabIndex={-1}
        data-workspace-focus-default
        className="min-h-0 flex-1 overflow-y-auto pb-3 outline-none"
      >
        {failure === null ? null : (
          <div className="px-4 py-2">
            <Alert variant="error">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          </div>
        )}
        {data === null ? (
          failure === null ? (
            <div className="flex justify-center p-6">
              <Spinner size="sm" />
            </div>
          ) : null
        ) : entries.length === 0 && failure === null ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            <T>No reviews match.</T>
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {entries.map((entry) => (
              <ReviewRow
                key={entry.number}
                entry={entry}
                onSelect={() => props.onSelect(entry.number)}
              />
            ))}
          </ul>
        )}
        {data?.truncated && limit < MAX ? (
          <div className="px-4 pt-3">
            <Button
              size="sm"
              variant="outline"
              className="w-full"
              disabled={query.isPending}
              onClick={() => setLimit(Math.min(MAX, limit + PAGE))}
            >
              <T>Show more reviews</T>
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}
