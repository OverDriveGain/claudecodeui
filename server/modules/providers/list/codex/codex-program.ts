import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TTL_MS = 10 * 60 * 1000;

let cached: { at: number; path: string | null } | null = null;

/** Numeric parts of "codex-cli 0.170.0"; null when the program did not answer. */
async function versionOf(program: string): Promise<number[] | null> {
  try {
    const { stdout } = await run(program, ['--version'], { timeout: 10_000 });
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    return match ? match.slice(1).map(Number) : null;
  } catch {
    return null;
  }
}

/** Used by the resolver below and its test. */
export function isNewerVersion(candidate: number[], than: number[]): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (candidate[index] !== than[index]) return candidate[index] > than[index];
  }
  return false;
}

function bundledProgram(): string | null {
  try {
    const manifest = createRequire(import.meta.url).resolve('@openai/codex/package.json');
    const program = path.join(path.dirname(manifest), 'bin', 'codex.js');
    return fs.existsSync(program) ? program : null;
  } catch {
    return null;
  }
}

/**
 * The Codex program local sessions run on (default-mode chats excepted, see the runtime): the newest of the one shipped with
 * the SDK and the ones the server's user installed. It matters because OpenAI
 * offers an account only the models its Codex VERSION supports — an older
 * program is refused the current models. Null = nothing better than the SDK's
 * own lookup. Consumers: the Codex runtime (what a turn runs on) and the flows
 * module (whose model list has to come from that same program).
 */
export async function resolveCodexProgram(): Promise<string | null> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.path;
  const home = os.homedir();
  const onPath = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, 'codex'));
  const candidates = [
    bundledProgram(),
    path.join(home, '.npm-global', 'bin', 'codex'),
    path.join(home, '.local', 'bin', 'codex'),
    ...onPath,
  ].filter((entry): entry is string => Boolean(entry) && fs.existsSync(entry as string));
  let best: { path: string; version: number[] } | null = null;
  for (const candidate of new Set(candidates)) {
    const version = await versionOf(candidate);
    if (version && (!best || isNewerVersion(version, best.version))) best = { path: candidate, version };
  }
  cached = { at: Date.now(), path: best?.path ?? null };
  return cached.path;
}
