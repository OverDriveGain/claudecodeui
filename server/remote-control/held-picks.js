// @ts-check
// MYMU: model picks a user made for a live agent that the agent has not taken
// yet. OpenCode and Codex have no out-of-band model switch (the model rides on
// the next prompt), and Kimi/Vibe hold a pick for a session that isn't started
// or attached yet. Such a pick used to live in a plain in-memory Map, so a
// server restart between "picked" and "sent" silently dropped it: the picker
// fell back to the agent's old model and the next turn ran on it.
//
// One small JSON file per engine, next to that engine's event cache. Same
// Map surface the engines already used (get / set / delete), written through
// on every change. Stale picks expire: a pick nobody sent for a week is noise.
import fs from 'fs';
import path from 'path';

const FILE_NAME = 'held-model-picks.json';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @typedef {{ model: string, at: number }} HeldPick
 * @param {() => string} dirOf   the engine's cache dir (read lazily: env-driven)
 * @param {{ now?: () => number }} [options]
 */
export function createHeldPicks(dirOf, options = {}) {
  const now = options.now || Date.now;
  /** @type {Map<string, HeldPick> | null} */
  let picks = null;

  const file = () => path.join(dirOf(), FILE_NAME);

  const load = () => {
    if (picks) return picks;
    picks = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [sessionId, pick] of Object.entries(raw)) {
          if (!pick || typeof pick.model !== 'string' || !pick.model) continue;
          const at = Number(pick.at) || 0;
          if (now() - at > MAX_AGE_MS) continue;
          picks.set(sessionId, { model: pick.model, at });
        }
      }
    } catch { /* no file yet, or unreadable: start empty */ }
    return picks;
  };

  const save = () => {
    try {
      const target = file();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(load())), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (err) {
      // The pick still holds for this process; only restart-survival is lost.
      console.warn('[held-picks] could not persist', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  return {
    /** @param {string} sessionId @returns {HeldPick | undefined} */
    get(sessionId) {
      return load().get(sessionId);
    },
    /** @param {string} sessionId @param {HeldPick} pick */
    set(sessionId, pick) {
      load().set(sessionId, pick);
      save();
    },
    /** @param {string} sessionId */
    delete(sessionId) {
      const had = load().delete(sessionId);
      if (had) save();
      return had;
    },
  };
}
