/**
 * claude.ai pages an agent links in its answer — a published artifact, a shared
 * chat or page, a doc — found in the message's markdown so the chat can show
 * each one as a card under the text.
 */
export type ArtifactLinkKind = 'artifact' | 'shared' | 'doc';
export type ArtifactLink = { url: string; kind: ArtifactLinkKind; title: string | null };

const HOSTS = new Set(['claude.ai', 'www.claude.ai']);

/** What kind of claude.ai page a URL is, or null when it is not one of these. */
export function artifactLinkKind(rawUrl: string): ArtifactLinkKind | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split('/').filter(Boolean).map((s) => s.toLowerCase());
  if (segments.length < 2) return null;
  if (segments.includes('artifacts') || segments.includes('artifact')) return 'artifact';
  if (segments[0] === 'share' || segments[0] === 'shared' || segments[0] === 'public') return 'shared';
  if (segments[0] === 'docs' || segments[0] === 'doc') return 'doc';
  return null;
}

const MD_LINK = /\[([^\]\n]{1,200})\]\(\s*<?(https:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const BARE_URL = /https:\/\/(?:www\.)?claude\.ai\/[^\s<>()\[\]"'`]+/g;
const FENCE = /```[\s\S]*?```|`[^`\n]*`/g;

/** Every artifact / shared page / doc link of a message, once each, in order. */
export function extractArtifactLinks(markdown: string): ArtifactLink[] {
  if (!markdown || !markdown.includes('claude.ai/')) return [];
  const text = markdown.replace(FENCE, ' ');
  const found = new Map<string, ArtifactLink>();
  const add = (rawUrl: string, title: string | null) => {
    const url = rawUrl.replace(/[.,;:!?*_]+$/, '');
    const kind = artifactLinkKind(url);
    if (!kind) return;
    const known = found.get(url);
    if (known) {
      if (!known.title && title) known.title = title;
      return;
    }
    found.set(url, { url, kind, title });
  };
  for (const match of text.matchAll(MD_LINK)) {
    const label = match[1].replace(/[*_`]/g, '').trim();
    add(match[2], label && !/^https?:\/\//i.test(label) ? label : null);
  }
  for (const match of text.matchAll(BARE_URL)) add(match[0], null);
  return [...found.values()];
}
