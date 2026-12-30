// Agent identity publisher tokens — who may publish bindings, and which agent
// names each may bind.
//
// Two sources, both optional (neither configured = registry off, 503):
//
//   RC_IDENTITY_TOKEN        one shared secret, UNRESTRICTED (any name, any
//                            listed session). Unchanged from 1.37.42.
//   RC_IDENTITY_TOKENS_FILE  path to a JSON file of SCOPED publisher tokens;
//   RC_IDENTITY_TOKENS       or the same JSON inline (file wins when both set).
//
// File/inline format (a bare array of the same entries is also accepted):
//
//   { "tokens": [
//       { "label": "acme2",      "token": "<>=32 chars>", "names": ["acme2-*"] },
//       { "label": "omantech", "token": "<>=32 chars>", "names": ["omantech-*"] }
//   ] }
//
// `names` are globs with RC_AGENT_ALLOW semantics (case-insensitive, `*` =
// any run of characters, matched against the whole name). The file must not be
// group/world accessible (mode & 0o077 == 0, i.e. 0600/0400) or it is refused.
// Any invalid file/inline config disables ALL scoped tokens (fail closed, error
// logged once per change); RC_IDENTITY_TOKEN keeps working regardless.
//
// Read lazily and re-read when the env value or the file's mtime/size changes,
// so a re-rendered file takes effect without a restart.
import { createHash, timingSafeEqual } from 'node:crypto';
import { statSync, readFileSync } from 'node:fs';

/**
 * The authenticated publisher of a request. `publisher` is null for the
 * unrestricted RC_IDENTITY_TOKEN, else the scoped token's label.
 * Consumers: agent-identity routes (auth gate → POST/GET scoping).
 */
export type IdentityPublisher = { publisher: string | null };

type ScopedToken = { label: string; digest: Buffer; patterns: RegExp[] };

const MIN_TOKEN_LENGTH = 32;
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;

let cache: { key: string; tokens: ScopedToken[] } | null = null;
let lastLoggedError = '';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** RC_AGENT_ALLOW glob semantics: case-insensitive, `*` wildcard, whole-string match. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function parseScopedTokens(text: string): ScopedToken[] {
  const parsed: unknown = JSON.parse(text);
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { tokens?: unknown }).tokens)
      ? (parsed as { tokens: unknown[] }).tokens
      : null;
  if (!entries) throw new Error('expected {"tokens": [...]} or a JSON array');
  const labels = new Set<string>();
  const secrets = new Set<string>();
  return entries.map((entry, i) => {
    if (!entry || typeof entry !== 'object') throw new Error(`entry ${i} is not an object`);
    const { label, token, names } = entry as Record<string, unknown>;
    if (typeof label !== 'string' || !LABEL_RE.test(label)) throw new Error(`entry ${i}: label must match ${LABEL_RE}`);
    if (labels.has(label)) throw new Error(`entry ${i}: duplicate label "${label}"`);
    if (typeof token !== 'string' || token.trim().length < MIN_TOKEN_LENGTH) {
      throw new Error(`entry "${label}": token must be a string of at least ${MIN_TOKEN_LENGTH} characters`);
    }
    if (secrets.has(token.trim())) throw new Error(`entry "${label}": token reused by another entry`);
    if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === 'string' && n.trim())) {
      throw new Error(`entry "${label}": names must be a non-empty array of glob strings`);
    }
    labels.add(label);
    secrets.add(token.trim());
    return { label, digest: digest(token.trim()), patterns: (names as string[]).map(globToRegExp) };
  });
}

function logConfigError(message: string): void {
  if (message === lastLoggedError) return;
  lastLoggedError = message;
  console.error(`[agent-identity] scoped tokens disabled: ${message}`);
}

/** Current scoped tokens (cached; reloaded when the env/file changes). Invalid config → []. */
function scopedTokens(): ScopedToken[] {
  const file = process.env.RC_IDENTITY_TOKENS_FILE?.trim() || '';
  const inline = file ? '' : process.env.RC_IDENTITY_TOKENS?.trim() || '';
  let key = `inline:${inline}`;
  let stat: ReturnType<typeof statSync> | null = null;
  if (file) {
    try {
      stat = statSync(file);
    } catch (err) {
      cache = { key: `missing:${file}`, tokens: [] };
      logConfigError(`RC_IDENTITY_TOKENS_FILE ${file} unreadable (${(err as NodeJS.ErrnoException).code ?? err})`);
      return [];
    }
    key = `file:${file}:${stat.mtimeMs}:${stat.size}:${stat.mode}`;
  }
  if (cache?.key === key) return cache.tokens;
  let tokens: ScopedToken[] = [];
  try {
    if (file && stat) {
      if ((Number(stat.mode) & 0o077) !== 0) {
        throw new Error(`${file} is group/world accessible (mode ${(Number(stat.mode) & 0o777).toString(8)}); chmod 600 it`);
      }
      tokens = parseScopedTokens(readFileSync(file, 'utf8'));
    } else if (inline) {
      tokens = parseScopedTokens(inline);
    }
    lastLoggedError = '';
  } catch (err) {
    tokens = [];
    logConfigError(err instanceof Error ? err.message : String(err));
  }
  cache = { key, tokens };
  return tokens;
}

/**
 * Whether any publisher token is configured (shared or scoped). false → the
 * registry is off and its routes answer 503. Consumer: agent-identity routes.
 */
export function identityRegistryEnabled(): boolean {
  return Boolean(process.env.RC_IDENTITY_TOKEN?.trim()) || scopedTokens().length > 0;
}

/**
 * Resolve a presented bearer token to its publisher, or null if it matches no
 * configured token. Compares against EVERY token in constant time per token
 * (fixed-length digests, no early exit). Consumer: agent-identity routes.
 */
export function authenticateIdentityToken(presented: string): IdentityPublisher | null {
  if (!presented) return null;
  const presentedDigest = digest(presented);
  let match: IdentityPublisher | null = null;
  const shared = process.env.RC_IDENTITY_TOKEN?.trim();
  if (shared && timingSafeEqual(presentedDigest, digest(shared))) match = { publisher: null };
  for (const token of scopedTokens()) {
    if (timingSafeEqual(presentedDigest, token.digest) && !match) match = { publisher: token.label };
  }
  return match;
}

/**
 * Whether `publisher` may bind (or claim a session titled) `name` under the
 * CURRENT config. null publisher (shared token) → always true; a label no
 * longer configured → false, so revoking a token disables its bindings at once.
 * Consumer: agent-identity registry (POST check, claim + apply checks).
 */
export function publisherAllowsName(publisher: string | null, name: string): boolean {
  if (publisher === null) return true;
  const token = scopedTokens().find((t) => t.label === publisher);
  return Boolean(token && token.patterns.some((re) => re.test(name)));
}
