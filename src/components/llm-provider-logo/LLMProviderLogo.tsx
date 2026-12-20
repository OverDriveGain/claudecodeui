import type { LLMProvider } from '../../types/app';
import ClaudeLogo from './ClaudeLogo';
import CodexLogo from './CodexLogo';
import CursorLogo from './CursorLogo';
import OpenCodeLogo from './OpenCodeLogo';

type LLMProviderLogoProps = {
  provider?: LLMProvider | string | null;
  className?: string;
};

export default function LLMProviderLogo({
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

  // Live-only harnesses (no bundled vendor mark): a lettered badge rather than
  // a misleading Claude logo.
  if (provider === 'kimi' || provider === 'vibe') {
    return (
      <span
        className={`${className} inline-flex items-center justify-center rounded-full bg-muted text-[0.6rem] font-semibold text-foreground`}
        aria-label={provider === 'kimi' ? 'Kimi Code' : 'Mistral Vibe'}
      >
        {provider === 'kimi' ? 'K' : 'V'}
      </span>
    );
  }

  return <ClaudeLogo className={className} />;
}
