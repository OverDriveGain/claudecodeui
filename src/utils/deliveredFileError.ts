/**
 * Why a delivered file (audio, video, image or file card in the chat) could not
 * be shown, in plain words. The server refuses with JSON `{ error, reason }`
 * (see the delivered-file route); the wording here is the same the MyMu apps
 * use, so one refusal reads the same on every client.
 */

const REASONS: Record<string, string> = {
  gone: "The file no longer exists on the agent's machine.",
  not_handed_over: 'The agent has not handed this file over.',
  sensitive_path: "This file is in a protected place and can't be sent.",
  not_a_file: 'This is a folder, not a file.',
  other_user: 'This file belongs to another user on that machine.',
  unreadable: 'The server is not allowed to read this file.',
  agent_not_found: 'This agent is not reachable from the account you are signed in with.',
};

/** The file is served, but this browser's player rejects it. */
export const UNPLAYABLE_HERE = "This browser can't play this file. Download it instead.";

/** The request never reached the server. */
export const SERVER_UNREACHABLE = "Can't reach the server. Check your connection and try again.";

/** Wording for one refusal: by `reason` first, then by HTTP status. */
export function deliveredFileRefusalText(status: number, reason?: string | null, serverMessage?: string | null): string {
  if (reason && REASONS[reason]) return REASONS[reason];
  if (status === 401) return 'You are signed out. Sign in again to open this file.';
  if (status === 404) return REASONS.gone;
  if (status === 502 || status === 504) return "The machine this agent runs on can't be reached right now.";
  const detail = typeof serverMessage === 'string' && serverMessage.trim() && serverMessage.trim() !== '[object Object]'
    ? serverMessage.trim()
    : '';
  return detail ? `Couldn't open this file: ${detail}` : `Couldn't open this file (HTTP ${status}).`;
}

/** Read a refused Response into its wording (the body is JSON `{ error, reason }` when the server refused). */
export async function readDeliveredFileRefusal(res: Response): Promise<string> {
  let reason: string | null = null;
  let message: string | null = null;
  try {
    const body: unknown = await res.clone().json();
    if (body && typeof body === 'object') {
      const o = body as Record<string, unknown>;
      if (typeof o.reason === 'string') reason = o.reason;
      if (typeof o.error === 'string') message = o.error;
    }
  } catch { /* not JSON: fall back to the status */ }
  return deliveredFileRefusalText(res.status, reason, message);
}
