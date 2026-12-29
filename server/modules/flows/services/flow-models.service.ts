import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import os from 'node:os';

import type { FlowFreshProvider } from '@/shared/types.js';

/**
 * The models a fresh session can really run, asked from the very program that
 * will run it, as the Linux user it will run as. A fixed list is wrong here:
 * what an account may use depends on its plan and on the program's version.
 *
 * Every list is ordered with the vendor's strongest first and names one
 * default. When a list cannot be read, it is empty and the session runs on the
 * program's own default.
 */

type Catalog = Pick<FlowFreshProvider, 'models' | 'defaultModel'>;

/** Starts a program as the user the session will run as. */
export type StartProgram = (argv: string[], env?: Record<string, string>) => ChildProcess;

const EMPTY: Catalog = { models: [], defaultModel: null };
const TTL_MS = 10 * 60 * 1000;
const ANSWER_MS = 20_000;

const cache = new Map<string, { at: number; catalog: Catalog }>();
const pending = new Map<string, Promise<Catalog>>();

/** Used by the flow drivers for sessions of the server's own user. */
export const startLocalProgram: StartProgram = (argv, env = {}) => spawn(argv[0], argv.slice(1), {
  cwd: os.homedir(), env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
});

/** Collects a program's output until it ends or `enough` says the answer is there. */
function ask(child: ChildProcess, input: string | null, enough?: (out: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('no answer in time')); }, ANSWER_MS);
    const done = () => { clearTimeout(timer); resolve(out); };
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
      if (enough?.(out)) { done(); child.kill('SIGTERM'); }
    });
    child.stderr?.on('data', (chunk) => { err = (err + String(chunk)).slice(-300); });
    child.stdin?.on('error', () => {});
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      if (code === 0 || enough?.(out)) done();
      else { clearTimeout(timer); reject(new Error(err.trim() || `ended with code ${code}`)); }
    });
    // A server program ends when its stdin closes, so it stays open while an answer is awaited.
    if (input !== null) child.stdin?.write(input);
    if (!enough) child.stdin?.end();
  });
}

const jsonLines = (out: string): Array<Record<string, unknown>> => out.split('\n').flatMap((line) => {
  if (!line.trim().startsWith('{')) return [];
  try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
});

/** Used by the reader below and the flow tests: Codex's own answer to `model/list`, in its order (strongest first). */
export function parseCodexModels(out: string): Catalog | null {
  const answer = jsonLines(out).find((entry) => entry.id === 2);
  const rows = (answer?.result as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(rows)) return null;
  const listed = (rows as Array<Record<string, unknown>>).filter((row) => row.hidden !== true && typeof (row.model ?? row.id) === 'string');
  const models = listed.map((row) => ({ value: String(row.model ?? row.id), label: String(row.displayName || row.model || row.id) }));
  const own = listed.find((row) => row.isDefault === true);
  return { models, defaultModel: (own ? String(own.model ?? own.id) : models[0]?.value) ?? null };
}

/**
 * Used by the reader below and the flow tests: `opencode models --verbose`.
 * OpenCode ranks nothing, so the list is ordered by price per output token — the
 * vendors' own measure of their strongest model — and then by release date.
 */
export function parseOpencodeModels(out: string): Catalog {
  const rows: Array<{ value: string; label: string; price: number; released: string }> = [];
  for (const match of out.matchAll(/^[ \t]*(\S+\/\S+)[ \t]*\n(\{[\s\S]*?^\})/gm)) {
    try {
      const info = JSON.parse(match[2]) as { name?: string; status?: string; release_date?: string; cost?: { output?: number } };
      if (info.status && info.status !== 'active') continue;
      rows.push({ value: match[1], label: info.name ? `${info.name} (${match[1].split('/')[0]})` : match[1], price: Number(info.cost?.output) || 0, released: info.release_date ?? '' });
    } catch { /* one unreadable entry does not hide the others */ }
  }
  rows.sort((a, b) => b.price - a.price || b.released.localeCompare(a.released));
  return { models: rows.map(({ value, label }) => ({ value, label })), defaultModel: rows[0]?.value ?? null };
}

/**
 * Used by the reader below and the flow tests: `agy models` lists every model
 * once per thinking level; a session takes the model without the level. The
 * first one is Antigravity's own default.
 */
export function parseAntigravityModels(out: string): Catalog {
  const models = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [id, name] = line.split('\t').map((part) => part.trim());
    if (!id || !name) continue;
    const value = id.replace(/-(?:low|medium|high|xhigh)$/, '');
    if (!models.has(value)) models.set(value, name.replace(/\s*\((?:Low|Medium|High|XHigh)\)$/, ''));
  }
  const list = [...models].map(([value, label]) => ({ value, label }));
  return { models: list, defaultModel: list[0]?.value ?? null };
}

/**
 * Claude's picks. These names are Claude Code's own and always mean the latest
 * model of that family; `best` means Fable where the account has it and the
 * latest Opus otherwise. Which of them an account may use is only answered by a
 * running Claude session, and MyMu does not start one just to ask: that could
 * renew the login, which belongs to the CLI alone. A pick the account lacks
 * fails its turn with Claude's own message.
 */
export const CLAUDE_CATALOG: Catalog = {
  models: [
    { value: 'best', label: 'Best available (Fable, else Opus)' },
    { value: 'fable', label: 'Fable' },
    { value: 'opus', label: 'Opus' },
    { value: 'opus[1m]', label: 'Opus (1M context)' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'sonnet[1m]', label: 'Sonnet (1M context)' },
    { value: 'haiku', label: 'Haiku' },
  ],
  defaultModel: 'best',
};

const CODEX_QUESTION = [
  { id: 1, method: 'initialize', params: { clientInfo: { name: 'mymu', title: 'MyMu', version: '1' } } },
  { method: 'initialized' },
  { id: 2, method: 'model/list', params: { limit: 100 } },
].map((message) => `${JSON.stringify(message)}\n`).join('');

async function read(provider: string, program: string, start: StartProgram): Promise<Catalog> {
  if (provider === 'codex') {
    const out = await ask(start([program, 'app-server']), CODEX_QUESTION, (text) => jsonLines(text).some((entry) => entry.id === 2));
    return parseCodexModels(out) ?? EMPTY;
  }
  if (provider === 'opencode') return parseOpencodeModels(await ask(start([program, 'models', '--verbose']), null));
  if (provider === 'antigravity') return parseAntigravityModels(await ask(start([program, 'models']), null));
  return EMPTY;
}

/**
 * The models `program` offers `user`, kept for ten minutes. Never rejects.
 * Consumers: flow drivers (server's own user) and the tenant service.
 */
export async function readModels(provider: string, user: string, program: string | null, start: StartProgram): Promise<Catalog> {
  if (!program) return EMPTY;
  const key = `${user}:${provider}:${program}`;
  const known = cache.get(key);
  if (known && Date.now() - known.at < TTL_MS) return known.catalog;
  const running = pending.get(key);
  if (running) return running;
  const question = read(provider, program, start).then((catalog) => {
    if (catalog.models.length > 0) cache.set(key, { at: Date.now(), catalog });
    return catalog;
  }).catch((error: unknown) => {
    console.warn('[flows] could not read the model list', { provider, user, error: (error as Error).message });
    // An older answer is better than none.
    return known?.catalog ?? EMPTY;
  }).finally(() => { pending.delete(key); });
  pending.set(key, question);
  return question;
}
