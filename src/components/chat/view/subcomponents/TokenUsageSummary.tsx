import { ActivityIcon } from 'lucide-react';

import { formatTokenCount, useAgentStatusFiguresAnyHost } from '../../../../stores/agentStatusStore';

type TokenUsageSummaryProps = {
  usage: Record<string, unknown> | null;
  onClick?: () => void;
  /** A live agent's session id: its context size then comes from the agent list poll. */
  agentSessionId?: string | null;
};

const readUsageNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export default function TokenUsageSummary({ usage, onClick, agentSessionId }: TokenUsageSummaryProps) {
  const agentFigures = useAgentStatusFiguresAnyHost(agentSessionId);
  const breakdown =
    usage?.breakdown && typeof usage.breakdown === 'object'
      ? usage.breakdown as Record<string, unknown>
      : null;
  const inputTokens = readUsageNumber(usage?.inputTokens ?? breakdown?.input);
  const outputTokens = readUsageNumber(usage?.outputTokens ?? breakdown?.output);
  // For a live agent the server's own figure wins: it is the agent's context
  // right now, the same number the agents list shows.
  const usedTokens = typeof agentFigures?.usedTokens === 'number'
    ? agentFigures.usedTokens
    : readUsageNumber(usage?.used) || inputTokens + outputTokens;

  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:gap-2 sm:px-2.5"
      title={`${usedTokens.toLocaleString()} tokens used`}
      aria-label="Show token usage"
    >
      <span className="grid h-5 w-5 place-items-center rounded-md bg-primary/10 text-primary">
        <ActivityIcon className="h-3.5 w-3.5" />
      </span>
      <span className="font-medium text-foreground">{formatTokenCount(usedTokens)}</span>
      <span className="hidden text-muted-foreground/70 sm:inline">tokens</span>
    </button>
  );
}
