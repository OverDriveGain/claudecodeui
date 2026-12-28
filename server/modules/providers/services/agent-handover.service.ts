// Which files a live agent has handed over to its user — the authorization for
// GET /api/projects/:projectId/delivered-file and its federation peer twin.
//
// A file counts as handed over when the AGENT itself named it in this session:
//   (i)  a SendUserFile tool_use (Claude only), or
//   (ii) its own assistant message text — a Markdown link target, a file:// URL
//        or a bare absolute (or ~/) path; relative link targets are anchored at
//        the agent's cwd.
// The agent's own act of naming the file is the allowlist. User-authored text,
// tool output and reasoning never authorize anything.
//
// Text hand-overs (ii) are scoped tighter than SendUserFile, because a model can
// be talked into echoing a path: only regular files, no hidden path segment
// outside the agent's own cwd (~/.ssh, ~/.config, .env, .git), no system trees
// (/proc /sys /dev /run /etc /boot /root /var), no key/secret file names, and
// the file must belong to the same linux user that runs the agent.
//
// Disk access goes AS the agent's linux user where the service user cannot see
// (its /home, and Claude Code's 0700 per-user temp tree /tmp/claude-<uid>/ with
// the session scratchpad); `readAs` in an ok verdict tells the byte server who.
// Permission denied is reported as `unreadable`, never as `gone`.
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ownerForPath, readerForAgentPath, resolvePathAsUser, statKindAsUser } from '@/modules/mymu/index.js';
import { getSessionEventsCached } from '@/remote-control/rc-client.js';
import { resolveLocalSession } from '@/services/local-sessions.js';
import { getRemoteAgentCwd } from '@/services/rc.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { sessionsService } from './sessions.service.js';

const LIVE_HARNESS_PREFIXES = ['ocs_', 'cxs_', 'kms_', 'vbs_', 'ags_'];
// A miss re-reads the session at most this often (a 403 loop must not hammer the agent).
const MIN_REFRESH_MS = 2000;
const MAX_CACHED_SESSIONS = 500;

const SYSTEM_TREES = ['/proc', '/sys', '/dev', '/run', '/etc', '/boot', '/root', '/var'];
const SECRET_NAME_RE = /(\.(pem|key|p12|pfx|kdbx|keystore|jks|gpg|asc)$)|(^id_(rsa|dsa|ecdsa|ed25519))|secret|credential/i;

type HandoverRefusal = 'not_handed_over' | 'sensitive_path' | 'not_a_file' | 'other_user' | 'unreadable' | 'gone';

type HandoverVerdict =
  | { ok: true; resolved: string; via: 'tool' | 'text'; readAs: string | null }
  | { ok: false; status: 403 | 404; reason: HandoverRefusal; error: string; resolved: string };

type NamedPaths = { tool: Set<string>; text: Set<string> };

type CacheEntry = NamedPaths & { at: number; cwd: string | null };

type AgentHandoverDeps = {
  sessionCwd: (sessionId: string) => Promise<string | null>;
  claudeEvents: (sessionId: string, opts: { topUp: boolean }) => Promise<unknown[]>;
  harnessMessages: (sessionId: string) => Promise<NormalizedMessage[]>;
  now: () => number;
};

const REFUSAL_TEXT: Record<HandoverRefusal, string> = {
  not_handed_over: 'This file was not handed over by the agent',
  sensitive_path: 'This file is in a protected location (hidden, system or key/secret file) and cannot be shared from chat text',
  not_a_file: 'Only regular files can be shared',
  other_user: 'This file belongs to a different user than the agent',
  unreadable: 'The file exists but cannot be read (permission denied)',
  gone: 'File no longer on disk',
};

const refuse = (reason: HandoverRefusal, resolved: string): HandoverVerdict => ({
  ok: false,
  status: reason === 'gone' ? 404 : 403,
  reason,
  error: REFUSAL_TEXT[reason],
  resolved,
});

/** Home directory `~/` expands to for an agent working in `cwd`. */
function agentHome(cwd: string | null): string {
  const m = cwd ? /^\/home\/[^/]+/.exec(cwd) : null;
  return m ? m[0] : os.homedir();
}

/**
 * Turn one path as written (absolute, ~/, file:// URL, or cwd-relative when
 * `allowRelative`) into absolute candidates. Returns [] for URLs/anchors.
 */
function candidatePaths(raw: string, cwd: string | null, allowRelative: boolean): string[] {
  let p = raw.trim();
  if (p.startsWith('<') && p.endsWith('>')) p = p.slice(1, -1).trim();
  if (!p || p.startsWith('#')) return [];
  let fromUrl = false;
  if (/^file:/i.test(p)) {
    p = p.replace(/^file:(\/\/(localhost)?)?/i, '');
    fromUrl = true;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
    return []; // http:, mailto:, … — not a host path
  }
  const variants = new Set<string>();
  const add = (v: string) => {
    if (!v) return;
    variants.add(v);
    // "/x/y.ts:42" / "/x/y.ts:42:7" — editor-style line suffix.
    const noLine = v.replace(/:\d+(:\d+)?$/, '');
    if (noLine !== v) variants.add(noLine);
  };
  const base = p.replace(/[.,;:!?]+$/, '');
  for (const v of [p, base]) {
    add(v);
    if (fromUrl || allowRelative) {
      const noFrag = v.replace(/[?#].*$/, '');
      add(noFrag);
      try { add(decodeURIComponent(noFrag)); } catch { /* not percent-encoded */ }
    }
  }
  const out: string[] = [];
  for (const v of variants) {
    if (v.startsWith('~/')) out.push(path.resolve(agentHome(cwd), v.slice(2)));
    else if (path.isAbsolute(v)) out.push(path.resolve(v));
    else if (allowRelative && cwd) out.push(path.resolve(cwd, v));
  }
  return out;
}

const LINK_TARGET_RE = /\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const FILE_URL_RE = /file:\/\/[^\s)<>"'`\]]+/gi;
const BARE_PATH_RE = /(?:^|[\s(<[`'"*|>=])((?:~\/|\/)[^\s`'"<>()[\]{}|*]+)/g;

/**
 * Every host path an agent's message text names: Markdown link targets
 * (relative ones anchored at `cwd`), file:// URLs and bare absolute/~ paths.
 * Consumed in this file only; exported for its unit tests.
 */
export function extractNamedPathsFromText(text: string, cwd: string | null): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const m of text.matchAll(LINK_TARGET_RE)) {
    for (const c of candidatePaths(m[1], cwd, true)) out.add(c);
  }
  for (const m of text.matchAll(FILE_URL_RE)) {
    for (const c of candidatePaths(m[0], cwd, false)) out.add(c);
  }
  for (const m of text.matchAll(BARE_PATH_RE)) {
    if (m[1] === '/' || m[1].startsWith('//')) continue;
    for (const c of candidatePaths(m[1], cwd, false)) out.add(c);
  }
  return out;
}

/** SendUserFile deliveries + assistant-text mentions in a Claude relay event list. */
function namedPathsFromClaudeEvents(events: unknown[], cwd: string | null): NamedPaths {
  const tool = new Set<string>();
  const text = new Set<string>();
  const anchor = (p: string) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd ?? process.cwd(), p));
  for (const e of events || []) {
    const ev = e as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
    const content = ev?.message?.content;
    const isAssistant = ev?.type === 'assistant' || ev?.message?.role === 'assistant';
    if (!isAssistant) continue;
    if (typeof content === 'string') {
      for (const p of extractNamedPathsFromText(content, cwd)) text.add(p);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type === 'tool_use' && block?.name === 'SendUserFile') {
        const files = (block.input as { files?: unknown } | undefined)?.files;
        if (Array.isArray(files)) for (const f of files) if (typeof f === 'string') tool.add(anchor(f));
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        for (const p of extractNamedPathsFromText(block.text, cwd)) text.add(p);
      }
    }
  }
  return { tool, text };
}

/** Assistant-text mentions in a live harness (ocs_/cxs_/kms_/vbs_/ags_) history. */
function namedPathsFromMessages(messages: NormalizedMessage[], cwd: string | null): NamedPaths {
  const text = new Set<string>();
  for (const m of messages || []) {
    if (m?.kind !== 'text' || m?.role !== 'assistant' || typeof m.content !== 'string') continue;
    for (const p of extractNamedPathsFromText(m.content, cwd)) text.add(p);
  }
  return { tool: new Set(), text };
}

function hasHiddenSegment(p: string): boolean {
  return p.split(path.sep).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Static path rules for a text hand-over (no disk access). */
function sensitiveReason(p: string, cwd: string | null): HandoverRefusal | null {
  if (SYSTEM_TREES.some((t) => inside(p, t))) return 'sensitive_path';
  if (SECRET_NAME_RE.test(path.basename(p))) return 'sensitive_path';
  // Hidden segments are fine only where the agent itself lives (agent home
  // bases are often dot-dirs like .environment-codex-agent).
  const tail = cwd && inside(p, cwd) ? path.relative(cwd, p) : p;
  if (hasHiddenSegment(tail)) return 'sensitive_path';
  const agentUser = ownerForPath(cwd);
  if (readerForAgentPath(p, agentUser) !== agentUser) return 'other_user';
  return null;
}

/** Disk verdict for `p`, stat-ed as `reader` (null = the service user): null when it is a regular file. */
async function diskRefusal(p: string, reader: string | null, requireFile: boolean): Promise<HandoverRefusal | null> {
  let kind: 'file' | 'dir' | 'other' | 'missing' | 'denied';
  if (reader) {
    kind = await statKindAsUser(reader, p);
  } else {
    try {
      const st = await fsPromises.stat(p);
      kind = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      kind = code === 'EACCES' || code === 'EPERM' ? 'denied' : 'missing';
    }
  }
  if (kind === 'missing') return 'gone';
  if (kind === 'denied') return 'unreadable';
  if (requireFile && kind !== 'file') return 'not_a_file';
  return null;
}

/** Full text hand-over check: static rules, existence, regular file, and the same rules after symlinks. */
async function checkTextHandover(resolved: string, cwd: string | null): Promise<HandoverVerdict> {
  const pre = sensitiveReason(resolved, cwd);
  if (pre) return refuse(pre, resolved);
  const agentUser = ownerForPath(cwd);
  const reader = readerForAgentPath(resolved, agentUser);
  const disk = await diskRefusal(resolved, reader, true);
  if (disk) return refuse(disk, resolved);
  let real: string;
  let realCwd = cwd;
  if (reader) {
    try { real = await resolvePathAsUser(reader, resolved); } catch { return refuse('unreadable', resolved); }
    if (cwd) realCwd = await resolvePathAsUser(reader, cwd).catch(() => cwd);
  } else {
    try { real = await fsPromises.realpath(resolved); } catch { return refuse('gone', resolved); }
    if (cwd) realCwd = await fsPromises.realpath(cwd).catch(() => cwd);
  }
  // A symlink may point anywhere: re-apply the rules to where it lands.
  const post = real === resolved ? null : sensitiveReason(real, realCwd);
  if (post) return refuse(post, resolved);
  return { ok: true, resolved: real, via: 'text', readAs: readerForAgentPath(real, agentUser) };
}

async function defaultSessionCwd(sessionId: string): Promise<string | null> {
  const local = resolveLocalSession(sessionId);
  if (local?.cwd) return local.cwd;
  try { return await getRemoteAgentCwd(sessionId); } catch { return null; }
}

async function defaultHarnessMessages(sessionId: string): Promise<NormalizedMessage[]> {
  const history = await sessionsService.fetchHistory(sessionId, { limit: null });
  return history.messages;
}

/** True for live OpenCode/Codex/Kimi/Vibe sessions (always owned by this host). */
function isLiveHarnessSession(sessionId: string): boolean {
  return LIVE_HARNESS_PREFIXES.some((p) => sessionId.startsWith(p));
}

/**
 * Factory (tests inject deps). Consumed by remote-files.js (delivered-file
 * routes) through the providers barrel as `agentHandoverService`.
 */
export function createAgentHandoverService(overrides: Partial<AgentHandoverDeps> = {}) {
  const deps: AgentHandoverDeps = {
    sessionCwd: defaultSessionCwd,
    claudeEvents: (id, opts) => getSessionEventsCached(id, opts),
    harnessMessages: defaultHarnessMessages,
    now: () => Date.now(),
    ...overrides,
  };
  const cache = new Map<string, CacheEntry>();

  async function build(sessionId: string, cwd: string | null, topUp: boolean): Promise<CacheEntry> {
    let named: NamedPaths;
    if (isLiveHarnessSession(sessionId)) {
      named = namedPathsFromMessages(await deps.harnessMessages(sessionId).catch(() => []), cwd);
    } else {
      named = namedPathsFromClaudeEvents(await deps.claudeEvents(sessionId, { topUp }).catch(() => []), cwd);
    }
    const entry: CacheEntry = { ...named, cwd, at: deps.now() };
    cache.delete(sessionId);
    cache.set(sessionId, entry);
    if (cache.size > MAX_CACHED_SESSIONS) cache.delete(cache.keys().next().value as string);
    return entry;
  }

  function resolveRequested(requested: string, cwd: string | null): string {
    let p = requested.trim();
    if (/^file:/i.test(p)) {
      p = p.replace(/^file:(\/\/(localhost)?)?/i, '');
      try { p = decodeURIComponent(p); } catch { /* keep as-is */ }
    }
    if (p.startsWith('~/')) return path.resolve(agentHome(cwd), p.slice(2));
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd ?? process.cwd(), p);
  }

  return {
    isLiveHarnessSession,

    /**
     * Decide whether `requestedPath` (absolute, ~/, file:// or cwd-relative) was
     * handed over by the agent in `sessionId`, and whether it can be served.
     * Serves from a warm per-session cache first: a playing <video> fires many
     * Range requests and must not re-read the session on each one.
     */
    async resolveHandover(sessionId: string, requestedPath: string): Promise<HandoverVerdict> {
      let entry = cache.get(sessionId);
      const cwd = entry ? entry.cwd : await deps.sessionCwd(sessionId);
      const resolved = resolveRequested(requestedPath, cwd);
      const hit = (e: CacheEntry | undefined) => (e ? (e.tool.has(resolved) ? 'tool' : e.text.has(resolved) ? 'text' : null) : null);

      let via = hit(entry);
      if (!via) {
        const firstLook = !entry;
        if (!entry) {
          // Claude: warm relay cache only (no round-trip). Harness: full read.
          entry = await build(sessionId, cwd, false);
          via = hit(entry);
        }
        // Still a miss: re-read once to catch a just-sent message — at once after
        // a warm Claude read, otherwise at most every MIN_REFRESH_MS.
        const refresh = firstLook ? !isLiveHarnessSession(sessionId) : deps.now() - entry.at >= MIN_REFRESH_MS;
        if (!via && refresh) {
          entry = await build(sessionId, firstLook ? cwd : await deps.sessionCwd(sessionId), true);
          via = hit(entry);
        }
      }
      if (!via) return refuse('not_handed_over', resolved);
      if (via === 'tool') {
        const readAs = readerForAgentPath(resolved, ownerForPath(entry!.cwd));
        const disk = await diskRefusal(resolved, readAs, false);
        return disk ? refuse(disk, resolved) : { ok: true, resolved, via, readAs };
      }
      return checkTextHandover(resolved, entry!.cwd);
    },
  };
}

/** Process-wide instance; consumed by server/routes/remote-files.js. */
export const agentHandoverService = createAgentHandoverService();
