import type { LLMProvider } from '@/shared/types';
import ClaudeLogo from '@/shared/ui/ClaudeLogo';
import CodexLogo from '@/shared/ui/CodexLogo';
import CursorLogo from '@/shared/ui/CursorLogo';
import OpenCodeLogo from '@/shared/ui/OpenCodeLogo';
import AntigravityLogo from '@/shared/ui/AntigravityLogo';

type LLMProviderLogoProps = {
  provider?: LLMProvider | string | null;
  className?: string;
};

/** Used by the chat, onboarding, project-workspace, settings and sidebar modules to show which coding agent a session or project belongs to. */
export function LLMProviderLogo({
  provider = 'claude',
  className = 'w-5 h-5',
}: LLMProviderLogoProps) {
  if (provider === 'cursor') {
    return <CursorLogo className={className} />;
  }

  if (provider === 'codex') {
    return <CodexLogo className={className} />;
  }

  if (provider === 'opencode') {
    return <OpenCodeLogo className={className} />;
  }

  if (provider === 'antigravity') {
    return <AntigravityLogo className={className} />;
  }

  // Live-only harnesses (no bundled vendor mark): a lettered badge rather than
  // a misleading Claude logo.
  if (provider === 'kimi' || provider === 'vibe') {
    const badge = {
      kimi: { letter: 'K', label: 'Kimi Code' },
      vibe: { letter: 'V', label: 'Mistral Vibe' },
    }[provider];
    return (
      <span
        className={`${className} inline-flex items-center justify-center rounded-full bg-muted text-[0.6rem] font-semibold text-foreground`}
        aria-label={badge.label}
      >
        {badge.letter}
      </span>
    );
  }

  return <ClaudeLogo className={className} />;
}
