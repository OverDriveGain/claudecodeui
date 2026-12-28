import type { ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';

import LLMProviderLogo from '../../llm-provider-logo/LLMProviderLogo';
import { cn } from '../../../lib/utils';
import { TONE_TEXT, type Tone } from '../flowLabels';

/** Red box with the server's own words; renders nothing for an empty message. */
export function ErrorNote({ message, className }: { message: string | null | undefined; className?: string }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className={cn(
        'rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300',
        className,
      )}
    >
      {message}
    </div>
  );
}

export function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-ml-1 inline-flex items-center gap-0.5 rounded-md px-1 py-0.5 text-sm text-muted-foreground hover:text-foreground"
    >
      <ChevronLeft className="h-4 w-4" />
      {label}
    </button>
  );
}

export function SectionTitle({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mb-2 mt-6">
      <h2 className="text-sm font-semibold text-foreground">{children}</h2>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function GroupLabel({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mb-1.5 mt-3">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{children}</div>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function StatusText({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={cn('flex-shrink-0 text-xs font-medium', TONE_TEXT[tone])}>{children}</span>;
}

/** One selectable participant row (writer / reviewer pick). */
export function PickRow({
  provider,
  name,
  sub,
  tag,
  selected,
  disabled,
  onPick,
  children,
}: {
  provider: string;
  name: string;
  sub?: string;
  tag?: string;
  selected: boolean;
  disabled?: boolean;
  onPick: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'rounded-xl border bg-card px-3 py-2.5 transition-colors',
        selected ? 'border-violet-500 ring-1 ring-violet-500' : 'border-border',
        disabled ? 'opacity-60' : 'hover:bg-accent/40',
      )}
    >
      <button
        type="button"
        disabled={disabled}
        aria-pressed={selected}
        onClick={onPick}
        className="flex w-full items-center gap-3 text-left disabled:cursor-not-allowed"
      >
        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-muted">
          <LLMProviderLogo provider={provider} className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{name}</span>
          {sub ? <span className="block text-xs text-muted-foreground">{sub}</span> : null}
        </span>
        {tag ? (
          <span className="flex-shrink-0 rounded-full bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-300">
            {tag}
          </span>
        ) : null}
      </button>
      {children}
    </div>
  );
}
