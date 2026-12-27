import { useMemo } from 'react';
import { ExternalLink, FileText, LayoutPanelTop, Share2 } from 'lucide-react';

import { extractArtifactLinks } from '../../../../utils/artifactLinks';
import type { ArtifactLinkKind } from '../../../../utils/artifactLinks';

const KIND_LABEL: Record<ArtifactLinkKind, string> = {
  artifact: 'Artifact',
  shared: 'Shared page',
  doc: 'Doc',
};

const KIND_ICON = { artifact: LayoutPanelTop, shared: Share2, doc: FileText } as const;

/** Cards under an assistant message for the claude.ai pages it links. */
export default function ArtifactLinkCards({ text }: { text: string }) {
  const links = useMemo(() => extractArtifactLinks(text), [text]);
  if (links.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5" data-testid="artifact-link-cards">
      {links.map((link) => {
        const Icon = KIND_ICON[link.kind];
        return (
          <a
            key={link.url}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="artifact-link-card"
            className="flex max-w-md items-center gap-3 rounded-xl border border-border/70 bg-background/70 px-3 py-2 font-sans no-underline shadow-sm transition-colors hover:border-primary/30 hover:bg-accent/40"
          >
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
              <Icon className="h-4 w-4" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{link.title || KIND_LABEL[link.kind]}</span>
              <span className="block truncate text-xs text-muted-foreground">{KIND_LABEL[link.kind]} · claude.ai</span>
            </span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </a>
        );
      })}
    </div>
  );
}
