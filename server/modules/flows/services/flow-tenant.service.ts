import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';

import { mappedForeignUsers, resolvePathAsUser, SERVICE_USER, spawnAsUser } from '@/services/user-fs.js';
import { CLAUDE_CATALOG, readModels } from '@/modules/flows/services/flow-models.service.js';
import type { StartProgram } from '@/modules/flows/services/flow-models.service.js';
import { plainError } from '@/modules/flows/services/flow-text.service.js';
import type {
  FlowFreshProvider,
  FlowParticipant,
  FlowRecord,
  FlowTurnHooks,
  FlowTurnOutcome,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * Fresh flow sessions for an account that maps to ANOTHER Linux user.
 *
 * On a host that serves several users from one service, a fresh session must
 * run as the account's own Linux user: in that user's folder, on that user's
 * sign-ins and subscription. The server's in-process runtimes would run as the
 * service user, so here the real `claude` / `codex` / `agy` program is started as the
 * tenant, headless, one process per turn, and its JSON output is read.
 *
 * Safety rules, all enforced here:
 *  - the target user comes only from the flow owner's stored account mapping;
 *  - the project folder must resolve (as that user) inside that user's home;
 *  - there is no fallback to the service user: if anything is off, the turn fails.
 *
 * Headless means no permission prompts: a writer may edit files of the project
 * folder, a reviewer has no way to change anything.
 */

const PROBE_TTL_MS = 60_000;
const NO_ACTIVITY_MS = 20 * 60 * 1000;
// `agy` keeps its sign-in in a file only when it believes it runs over SSH;
// otherwise it asks the desktop keyring, which a headless user does not have.
const AGY_ENV = { SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22' };
const TENANT_ID = /^tenant:(claude|codex|antigravity):(.+)$/;

/**
 * Session-only settings of an Antigravity reviewer. Headless, `agy` writes files
 * without asking in its default mode, so a reviewer gets every way to change
 * something denied (`write_file` covers all of its edit tools, also in subagents).
 */
const ANTIGRAVITY_READ_ONLY = JSON.stringify({ permissions: { deny: ['write_file(*)', 'edit_file(*)', 'command(*)', 'mcp(*)'] } });

type TenantProbe = {
  claude: string | null;
  claudeConfigDir: string | null;
  claudeSignedIn: boolean;
  codex: string | null;
  codexSignedIn: boolean;
  opencode: string | null;
  antigravity: string | null;
  antigravitySignedIn: boolean;
};

// Fixed text, no interpolation. A login shell, so the user's own PATH applies.
// Claude's sign-in is looked for in FLOWS_CLAUDE_CONFIG_DIR (a folder inside each
// user's home, for deployments that keep it elsewhere), then where the user's own
// CLAUDE_CONFIG_DIR points, then in ~/.claude.
const PROBE_SCRIPT = `
c=$(command -v claude 2>/dev/null); echo "claude=$c"
x=$(command -v codex 2>/dev/null); [ -z "$x" ] && [ -x "$HOME/.npm-global/bin/codex" ] && x="$HOME/.npm-global/bin/codex"; echo "codex=$x"
if [ -n "$FLOWS_CLAUDE_DIR" ] && [ -f "$HOME/$FLOWS_CLAUDE_DIR/.credentials.json" ]; then echo "claude_cfg=$HOME/$FLOWS_CLAUDE_DIR"; echo "claude_cred=1";
elif [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then echo "claude_cfg=$CLAUDE_CONFIG_DIR"; echo "claude_cred=1";
elif [ -f "$HOME/.claude/.credentials.json" ]; then echo "claude_cfg="; echo "claude_cred=1"; else echo "claude_cfg="; echo "claude_cred=0"; fi
[ -f "$HOME/.codex/auth.json" ] && echo "codex_auth=1" || echo "codex_auth=0"
o=$(command -v opencode 2>/dev/null); [ -z "$o" ] && [ -x "$HOME/.opencode/bin/opencode" ] && o="$HOME/.opencode/bin/opencode"; echo "opencode=$o"
g=$(command -v agy 2>/dev/null); [ -z "$g" ] && [ -x "$HOME/.local/bin/agy" ] && g="$HOME/.local/bin/agy"; echo "agy=$g"
[ -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified" ] && echo "agy_auth=1" || echo "agy_auth=0"
echo "probe=done"
`;

/** The configured folder, relative to a home; anything that could leave the home is ignored. */
function configuredClaudeDir(): string {
  const value = (process.env.FLOWS_CLAUDE_CONFIG_DIR ?? '').trim();
  return /^[\w.-]+(?:\/[\w.-]+)*$/.test(value) && !value.split('/').includes('..') ? value : '';
}

const probes = new Map<string, { at: number; probe: TenantProbe }>();
const running = new Map<string, ChildProcess>();

/**
 * The Linux user a flow's fresh sessions must run as, or null when the flow
 * belongs to an account of the service user itself (the normal runtimes apply).
 * Consumer: flow drivers.
 */
export function tenantOf(flow: Pick<FlowRecord, 'owner'>): string | null {
  const user = flow.owner.linuxUser;
  return user && user !== SERVICE_USER ? user : null;
}

/** True for the session id of a fresh session that runs as a tenant; such ids are internal and never shown to clients. Consumer: flow engine. */
export function isTenantSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && TENANT_ID.test(sessionId);
}

function collect(child: ChildProcess, input: string | null): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.stderr?.on('data', (chunk) => { err += String(chunk); });
    child.on('error', (error) => resolve({ code: 1, out, err: err + error.message }));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin?.end(input ?? '');
  });
}

/** What the user has installed and signed in; null when nothing could be started as that user at all. */
async function probe(user: string): Promise<TenantProbe | null> {
  const cached = probes.get(user);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.probe;
  const result = await collect(spawnAsUser(user, `/home/${user}`, ['bash', '-lc', PROBE_SCRIPT], { FLOWS_CLAUDE_DIR: configuredClaudeDir() }), null);
  const value = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(result.out)?.[1]?.trim() ?? '';
  const found: TenantProbe = {
    claude: value('claude') || null,
    claudeConfigDir: value('claude_cfg') || null,
    claudeSignedIn: value('claude_cred') === '1',
    codex: value('codex') || null,
    codexSignedIn: value('codex_auth') === '1',
    opencode: value('opencode') || null,
    antigravity: value('agy') || null,
    antigravitySignedIn: value('agy_auth') === '1',
  };
  // A failed probe (sudo refused, user gone) says nothing about what is installed; it is not cached and asked again.
  if (result.code !== 0 || value('probe') !== 'done') {
    console.warn('[flows] could not check fresh sessions as another user', { user, code: result.code, error: result.err.trim().slice(-300) });
    return null;
  }
  probes.set(user, { at: Date.now(), probe: found });
  return found;
}

/**
 * Which fresh session types the given tenant can start, each with the plain
 * reason when it cannot. Consumer: flow drivers (`GET /api/flows/providers`).
 */
export async function listTenantFreshProviders(user: string): Promise<FlowFreshProvider[]> {
  const allOff = (reason: string): FlowFreshProvider[] => ([
    ['claude', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'],
    ['antigravity', 'Antigravity'], ['kimi', 'Kimi Code'], ['vibe', 'Mistral Vibe'],
  ].map(([provider, label]) => ({ provider, label, available: false, reason, models: [], defaultModel: null })));
  if (!mappedForeignUsers().includes(user)) {
    return allOff(`Your account has no Linux user on this server (there is no "${user}"), so no fresh session can be started for it.`);
  }
  const found = await probe(user);
  if (!found) return allOff(`This server could not start anything as the Linux user ${user}, so fresh sessions are off for your account.`);
  const entry = (provider: string, label: string, available: boolean, reason: string | null, catalog?: Pick<FlowFreshProvider, 'models' | 'defaultModel'>): FlowFreshProvider => ({
    provider,
    label,
    available,
    ...(reason ? { reason } : {}),
    models: (available && catalog?.models) || [],
    defaultModel: (available && catalog?.defaultModel) || null,
  });
  const start: StartProgram = (argv, env) => spawnAsUser(user, `/home/${user}`, argv, env);
  const [codexModels, antigravityModels] = await Promise.all([
    readModels('codex', user, found.codexSignedIn ? found.codex : null, start),
    readModels('antigravity', user, found.antigravitySignedIn ? found.antigravity : null, (argv) => start(argv, AGY_ENV)),
  ]);
  return [
    entry('claude', 'Claude Code', Boolean(found.claude && found.claudeSignedIn),
      !found.claude ? `Claude Code is not installed for ${user} on this server.`
        : !found.claudeSignedIn ? `Claude Code is not signed in for ${user} on this server.` : null,
      CLAUDE_CATALOG),
    entry('codex', 'Codex', Boolean(found.codex && found.codexSignedIn),
      !found.codex ? `Codex is not installed for ${user} on this server.`
        : !found.codexSignedIn ? `Codex is not signed in for ${user} on this server.` : null,
      codexModels),
    entry('opencode', 'OpenCode', false, found.opencode
      ? 'A fresh OpenCode session cannot be started for your account by the server yet. Pick an existing OpenCode agent instead.'
      : `OpenCode is not installed for ${user} on this server.`),
    entry('antigravity', 'Antigravity', Boolean(found.antigravity && found.antigravitySignedIn),
      !found.antigravity ? `Antigravity is not installed for ${user} on this server.`
        : !found.antigravitySignedIn ? `Antigravity is not signed in for ${user} on this server.` : null,
      antigravityModels),
    entry('kimi', 'Kimi Code', false, 'A fresh Kimi Code session cannot be started by the server yet. Pick an existing Kimi Code agent instead.'),
    entry('vibe', 'Mistral Vibe', false, 'A fresh Mistral Vibe session cannot be started by the server yet. Pick an existing Mistral Vibe agent instead.'),
  ];
}

/** Refuses anything but a folder that resolves, as the tenant, inside the tenant's own home. */
async function assertOwnFolder(user: string, projectPath: string): Promise<string> {
  if (!mappedForeignUsers().includes(user)) {
    throw new AppError(`Fresh sessions cannot be started for ${user} on this server.`, { code: 'PROVIDER_NOT_AVAILABLE', statusCode: 409 });
  }
  const resolved = await resolvePathAsUser(user, projectPath).catch(() => '');
  const home = `/home/${user}`;
  if (!resolved || !(resolved === home || resolved.startsWith(`${home}/`))) {
    throw new AppError('A fresh session can only be started in a folder of your own home on this server.', { code: 'PATH_NOT_ALLOWED', statusCode: 403 });
  }
  return resolved;
}

/**
 * Checks that a fresh session of this type may start for the flow's tenant and
 * returns its internal session id. Nothing is started yet: the program runs per
 * turn. Consumer: flow drivers (`openFresh`).
 */
export async function openTenantSession(flow: FlowRecord, participant: FlowParticipant): Promise<string> {
  const user = tenantOf(flow);
  if (!user) throw new Error('This flow does not belong to a tenant account.');
  await assertOwnFolder(user, flow.projectPath);
  const offered = (await listTenantFreshProviders(user)).find((entry) => entry.provider === participant.provider);
  if (!offered?.available) {
    throw new AppError(offered?.reason || `A fresh ${participant.provider} session cannot be started for your account on this server.`, { code: 'PROVIDER_NOT_AVAILABLE', statusCode: 409 });
  }
  // Claude takes the conversation id up front; Codex and Antigravity name their own on the first turn.
  return participant.provider === 'claude' ? `tenant:claude:new-${randomUUID()}` : `tenant:${participant.provider}:new`;
}

function parseLines(buffer: { text: string }, chunk: string, onObject: (value: Record<string, unknown>) => void): void {
  buffer.text += chunk;
  let index = buffer.text.indexOf('\n');
  while (index >= 0) {
    const line = buffer.text.slice(0, index).trim();
    buffer.text = buffer.text.slice(index + 1);
    if (line.startsWith('{')) {
      try {
        onObject(JSON.parse(line) as Record<string, unknown>);
      } catch { /* not a JSON line: a warning the program printed */ }
    }
    index = buffer.text.indexOf('\n');
  }
}

const limitOrError = (message: string) => (/usage limit|rate limit|quota/i.test(message) ? 'limit' as const : 'error' as const);

/**
 * Runs one turn of a tenant's fresh session and resolves with its reply.
 * Consumer: flow drivers (`runTurn`).
 */
export async function runTenantTurn(
  flow: FlowRecord,
  participant: FlowParticipant,
  role: 'writer' | 'reviewer',
  prompt: string,
  _hooks: FlowTurnHooks,
): Promise<FlowTurnOutcome> {
  const fail = (message: string): FlowTurnOutcome => ({ ok: false, text: '', needs: { kind: limitOrError(message), message: message.slice(0, 500) } });
  const user = tenantOf(flow);
  const match = TENANT_ID.exec(participant.sessionId ?? '');
  if (!user || !match) return fail('This session cannot be run for your account.');
  let cwd = '';
  let found: TenantProbe | null;
  try {
    cwd = await assertOwnFolder(user, flow.projectPath);
    found = await probe(user);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!found) return fail(`This server could not start anything as the Linux user ${user}.`);
  const provider = match[1];
  const stored = match[2];

  let argv: string[] = [];
  let input = prompt;
  const env: Record<string, string> = {};
  if (provider === 'claude') {
    if (!found.claude || !found.claudeSignedIn) return fail(`Claude Code is not signed in for ${user} on this server.`);
    if (found.claudeConfigDir) env.CLAUDE_CONFIG_DIR = found.claudeConfigDir;
    const first = stored.startsWith('new-');
    const conversation = first ? stored.slice(4) : stored;
    argv = [
      found.claude, '-p', '--output-format', 'stream-json', '--verbose',
      ...(first ? ['--session-id', conversation] : ['--resume', conversation]),
      ...(participant.model ? ['--model', participant.model] : []),
      ...(role === 'writer'
        ? ['--permission-mode', 'acceptEdits']
        : ['--permission-mode', 'default', '--disallowedTools', 'Edit', 'Write', 'NotebookEdit']),
    ];
    // From the second turn on the conversation is resumed.
    if (first) participant.sessionId = `tenant:claude:${conversation}`;
  } else if (provider === 'antigravity') {
    if (!found.antigravity || !found.antigravitySignedIn) return fail(`Antigravity is not signed in for ${user} on this server.`);
    Object.assign(env, AGY_ENV);
    input = `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;
    argv = [
      found.antigravity, '--input-format', 'stream-json', '--output-format', 'stream-json',
      ...(stored === 'new' ? [] : ['--conversation', stored]),
      ...(participant.model ? ['--model', participant.model] : []),
      ...(role === 'writer' ? ['--mode', 'accept-edits'] : ['--settings', ANTIGRAVITY_READ_ONLY]),
      '--print=',
    ];
  } else {
    if (!found.codex || !found.codexSignedIn) return fail(`Codex is not signed in for ${user} on this server.`);
    const sandbox = role === 'writer' ? 'workspace-write' : 'read-only';
    argv = stored === 'new'
      ? [found.codex, 'exec', '--json', '--skip-git-repo-check', '-s', sandbox, ...(participant.model ? ['-m', participant.model] : []), '-']
      : [found.codex, 'exec', 'resume', '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`, ...(participant.model ? ['-m', participant.model] : []), stored, '-'];
  }

  let child: ChildProcess;
  try {
    child = spawnAsUser(user, cwd, argv, env);
  } catch (error) {
    return fail((error as Error).message);
  }
  const key = `${flow.id}:${participant.name}`;
  running.set(key, child);

  return new Promise<FlowTurnOutcome>((resolve) => {
    const texts: string[] = [];
    let failure = '';
    let finished = false;
    let stderrTail = '';
    const buffer = { text: '' };
    let idle: NodeJS.Timeout | null = null;
    const arm = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        failure = 'No activity for 20 minutes.';
        child.kill('SIGTERM');
      }, NO_ACTIVITY_MS);
      idle.unref?.();
    };
    arm();

    const onObject = (event: Record<string, unknown>) => {
      arm();
      const type = String(event.type ?? '');
      if (provider === 'claude') {
        if (type === 'assistant') {
          const content = (event.message as { content?: unknown } | undefined)?.content;
          for (const block of Array.isArray(content) ? content : []) {
            if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
              texts.push(String((block as { text?: unknown }).text ?? ''));
            }
          }
        } else if (type === 'result') {
          finished = true;
          if (event.is_error) failure = String(event.result ?? event.subtype ?? 'The turn ended with an error.');
        }
        return;
      }
      if (provider === 'antigravity') {
        const result = event.result as { status?: unknown; response?: unknown; error?: unknown } | undefined;
        if (event.event === 'init' && typeof event.conversation_id === 'string') {
          participant.sessionId = `tenant:antigravity:${event.conversation_id}`;
        } else if (event.event === 'result' && result) {
          finished = true;
          if (typeof result.response === 'string' && result.response) texts.push(result.response);
          if (result.status !== 'SUCCESS') failure = String(result.error || 'The turn ended with an error.');
        }
        return;
      }
      if (type === 'thread.started' && typeof event.thread_id === 'string') {
        participant.sessionId = `tenant:codex:${event.thread_id}`;
      } else if (type === 'item.completed') {
        const item = (event.item ?? {}) as { type?: unknown; text?: unknown };
        if (item.type === 'agent_message' && typeof item.text === 'string') texts.push(item.text);
      } else if (type === 'turn.completed') {
        finished = true;
      } else if (type === 'turn.failed' || type === 'error') {
        const error = event.error as { message?: unknown } | undefined;
        failure = String(error?.message ?? event.message ?? 'The turn failed.');
      }
    };

    child.stdout?.on('data', (chunk) => parseLines(buffer, String(chunk), onObject));
    child.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-600); });
    child.on('error', (error) => { failure = failure || error.message; });
    child.on('close', (code, signal) => {
      if (idle) clearTimeout(idle);
      if (running.get(key) === child) running.delete(key);
      const text = texts.join('\n\n');
      if (signal && !failure) {
        resolve({ ok: false, text, needs: { kind: 'error', message: 'The turn was stopped before it finished.' } });
      } else if (failure || !finished) {
        const message = plainError(failure) || stderrTail.trim() || `The program ended with code ${code} and no result.`;
        resolve({ ok: false, text, needs: { kind: limitOrError(message), message: message.slice(0, 500) } });
      } else {
        resolve({ ok: true, text, finalText: texts.filter((entry) => entry.trim()).at(-1) ?? text, needs: null });
      }
    });
    child.stdin?.end(input);
  });
}

/** Stops a tenant session's running turn, if any. Consumer: flow drivers (`abortTurn`, `closeFresh`). */
export function stopTenantTurn(flow: FlowRecord, participant: FlowParticipant): void {
  running.get(`${flow.id}:${participant.name}`)?.kill('SIGTERM');
}
