import type { ChildProcess } from 'node:child_process';

import type { ProviderModelsDefinition } from '@/shared/types.js';

const ANSWER_MS = 20_000;

/**
 * Collects a program's output until it ends or `enough` says the answer is
 * there. Consumers: the Codex reader below and the flows module's model lists.
 */
export function askProgram(child: ChildProcess, input: string | null, enough?: (out: string) => boolean): Promise<string> {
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
export function parseCodexCatalog(out: string): ProviderModelsDefinition | null {
  const answer = jsonLines(out).find((entry) => entry.id === 2);
  const rows = (answer?.result as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(rows)) return null;
  const listed = (rows as Array<Record<string, unknown>>).filter((row) => row.hidden !== true && typeof (row.model ?? row.id) === 'string');
  if (listed.length === 0) return null;
  const idOf = (row: Record<string, unknown>) => String(row.model ?? row.id);
  return {
    OPTIONS: listed.map((row) => {
      const efforts = (Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : [])
        .map((entry: unknown) => (typeof entry === 'string' ? entry : (entry as { reasoningEffort?: unknown } | null)?.reasoningEffort))
        .filter((value): value is string => typeof value === 'string' && value !== '');
      return {
        value: idOf(row),
        label: String(row.displayName || idOf(row)),
        ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
        ...(efforts.length > 0 ? {
          effort: {
            ...(typeof row.defaultReasoningEffort === 'string' ? { default: row.defaultReasoningEffort } : {}),
            values: efforts.map((value) => ({ value })),
          },
        } : {}),
      };
    }),
    DEFAULT: idOf(listed.find((row) => row.isDefault === true) ?? listed[0]),
  };
}

const QUESTION = [
  { id: 1, method: 'initialize', params: { clientInfo: { name: 'mymu', title: 'MyMu', version: '1' } } },
  { method: 'initialized' },
  { id: 2, method: 'model/list', params: { limit: 100 } },
].map((message) => `${JSON.stringify(message)}\n`).join('');

/**
 * What a started `codex app-server` offers the account it runs as; null when it
 * gave no usable list. Consumers: the Codex model adapter and the flows module.
 */
export async function readCodexCatalog(appServer: ChildProcess): Promise<ProviderModelsDefinition | null> {
  return parseCodexCatalog(await askProgram(appServer, QUESTION, (text) => jsonLines(text).some((entry) => entry.id === 2)));
}
