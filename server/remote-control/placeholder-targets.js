// @ts-check
// MYMU: a harness agent with no session yet is listed under a placeholder id
// (`kms_<agent>_none`, `cxs_<agent>_none`, `vbs_<agent>_none`, `ags_<agent>_none`). Its first turn
// creates the real session and tells the client (`session_created` with a
// different `newSessionId`). A client that does not follow that frame (an older
// app build) keeps using the placeholder for the life of its chat view, so
// every request it makes afterwards — history, model, delivered files, status,
// the next message — must land on the session its first message created.
//
// One process-wide map, placeholder id → real id, written by the engines when
// they create the session. In memory only: after a server restart a client
// still on a placeholder reads an empty chat until it reopens the agent (the
// roster then lists the real id).

const MAX_TARGETS = 500;

/** @type {Map<string, string>} */
const targets = new Map();

/**
 * Engines (km/cx/vb/ag-client) call this when a placeholder's first turn created `realId`.
 * @param {string} placeholderId
 * @param {string} realId
 */
export function rememberPlaceholderTarget(placeholderId, realId) {
  if (typeof placeholderId !== 'string' || typeof realId !== 'string' || placeholderId === realId) return;
  targets.delete(placeholderId);
  targets.set(placeholderId, realId);
  if (targets.size > MAX_TARGETS) targets.delete(/** @type {string} */ (targets.keys().next().value));
}

/**
 * Drop one mapping, so the placeholder starts a fresh session again.
 * @param {string} placeholderId
 */
export function forgetPlaceholderTarget(placeholderId) {
  targets.delete(placeholderId);
}

/**
 * The real session id a placeholder now stands for; any other id is returned unchanged.
 * @param {string} sessionId
 * @returns {string}
 */
export function resolvePlaceholderId(sessionId) {
  return (typeof sessionId === 'string' && targets.get(sessionId)) || sessionId;
}

/**
 * Status rows plus one alias row per known placeholder whose real session is in
 * `rows`, so a client polling status under the placeholder id still finds its
 * agent. Used by the agent-status route only (never the roster: an alias there
 * would list the agent twice).
 * @template {{ id: string }} T
 * @param {T[]} rows
 * @returns {T[]}
 */
export function withPlaceholderAliases(rows) {
  if (targets.size === 0 || !Array.isArray(rows)) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out = [...rows];
  for (const [placeholderId, realId] of targets) {
    const real = byId.get(realId);
    if (real && !byId.has(placeholderId)) out.push({ ...real, id: placeholderId });
  }
  return out;
}

/** Tests only. */
export function clearPlaceholderTargets() {
  targets.clear();
}
