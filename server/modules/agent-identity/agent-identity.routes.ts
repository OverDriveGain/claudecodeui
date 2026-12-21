// Agent identity registry endpoints — machine-to-machine, NOT behind the user
// JWT: publishers are supervisors running as other OS users (same host / mesh)
// with no CCUI login. Authenticated by `Authorization: Bearer <token>` where the
// token is either the shared unrestricted RC_IDENTITY_TOKEN or a scoped
// publisher token from RC_IDENTITY_TOKENS[_FILE] (name globs; see
// identity-tokens.service). No token configured = feature off (503), so a
// deployment that never configures one keeps pure title behaviour.
//
//   POST /api/agent-identity   publish/refresh one binding (name ↔ relay session id)
//   GET  /api/agent-identity   fresh bindings (a scoped token sees only its own)
import express, { type NextFunction, type Request, type Response } from 'express';

import {
  isAgentIdentityApplied,
  listAgentIdentities,
  parseAgentIdentityPayload,
  recordAgentIdentity,
} from '@/modules/agent-identity/services/agent-identity-registry.service.js';
import {
  authenticateIdentityToken,
  identityRegistryEnabled,
  type IdentityPublisher,
} from '@/modules/agent-identity/services/identity-tokens.service.js';
import { isRelaySessionListed } from '@/services/rc.service.js';

const router = express.Router();

/** Bearer-token gate; resolves the publisher into res.locals.identityPublisher. */
function requireIdentityToken(req: Request, res: Response, next: NextFunction): void {
  if (!identityRegistryEnabled()) {
    res.status(503).json({ error: 'Agent identity registry is not enabled on this server (no identity token configured)' });
    return;
  }
  const header = req.headers.authorization || '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  const publisher = authenticateIdentityToken(presented);
  if (!publisher) {
    res.status(401).json({ error: 'Invalid or missing identity token' });
    return;
  }
  res.locals.identityPublisher = publisher;
  next();
}

router.use(requireIdentityToken);

router.post('/', (req: Request, res: Response) => {
  const { publisher } = res.locals.identityPublisher as IdentityPublisher;
  const parsed = parseAgentIdentityPayload(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const result = recordAgentIdentity(parsed.binding, publisher);
  if (!result.ok) {
    res.status(403).json({ error: result.error, reason: result.reason });
    return;
  }
  // `listed` = the session is in this server's relay listing; false = stored but
  // ignored until the session shows up; null = no listing fetched yet.
  // `claimed` = eligible to apply (scoped tokens: the session's relay title has
  // matched this token's globs at least once in this process).
  res.json({
    ok: true,
    name: parsed.binding.name,
    sessionId: parsed.binding.sessionId,
    listed: isRelaySessionListed(parsed.binding.sessionId),
    claimed: result.claimed,
  });
});

router.get('/', (_req: Request, res: Response) => {
  const { publisher } = res.locals.identityPublisher as IdentityPublisher;
  const now = Date.now();
  // Shared token: every binding. Scoped token: only its own.
  res.json({
    bindings: listAgentIdentities(publisher === null ? undefined : publisher, now).map((b) => ({
      name: b.name,
      sessionId: b.sessionId,
      host: b.host,
      user: b.user,
      pid: b.pid,
      publisher: b.publisher,
      ageSeconds: Math.round((now - b.receivedAt) / 1000),
      listed: isRelaySessionListed(b.sessionId),
      applied: isAgentIdentityApplied(b, now),
    })),
  });
});

export default router;
