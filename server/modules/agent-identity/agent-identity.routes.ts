// Agent identity registry endpoints — machine-to-machine, NOT behind the user
// JWT: publishers are supervisors running as other OS users (same host / mesh)
// with no CCUI login. Authenticated by one shared secret, RC_IDENTITY_TOKEN,
// sent as `Authorization: Bearer <token>`. Unset token = feature off (503), so a
// deployment that never configures it keeps pure title behaviour.
//
//   POST /api/agent-identity   publish/refresh one binding (name ↔ relay session id)
//   GET  /api/agent-identity   the fresh bindings + whether each is in effect
import { createHash, timingSafeEqual } from 'node:crypto';

import express, { type NextFunction, type Request, type Response } from 'express';

import {
  getAgentIdentity,
  listAgentIdentities,
  parseAgentIdentityPayload,
  recordAgentIdentity,
} from '@/modules/agent-identity/services/agent-identity-registry.service.js';
import { isRelaySessionListed } from '@/services/rc.service.js';

const router = express.Router();

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Bearer-token gate; constant-time compare over fixed-length digests. */
function requireIdentityToken(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.RC_IDENTITY_TOKEN?.trim();
  if (!expected) {
    res.status(503).json({ error: 'Agent identity registry is not enabled on this server (RC_IDENTITY_TOKEN unset)' });
    return;
  }
  const header = req.headers.authorization || '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!presented || !timingSafeEqual(digest(presented), digest(expected))) {
    res.status(401).json({ error: 'Invalid or missing identity token' });
    return;
  }
  next();
}

router.use(requireIdentityToken);

router.post('/', (req: Request, res: Response) => {
  const parsed = parseAgentIdentityPayload(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  recordAgentIdentity(parsed.binding);
  // `listed` = the session is in this server's relay listing, i.e. the binding
  // is (or on the next roster refresh will be) in effect. false = stored but
  // ignored until the session shows up; null = no listing fetched yet.
  res.json({
    ok: true,
    name: parsed.binding.name,
    sessionId: parsed.binding.sessionId,
    listed: isRelaySessionListed(parsed.binding.sessionId),
  });
});

router.get('/', (_req: Request, res: Response) => {
  const now = Date.now();
  res.json({
    bindings: listAgentIdentities(now)
      .filter((b) => getAgentIdentity(b.sessionId, now) === b)
      .map((b) => ({
        name: b.name,
        sessionId: b.sessionId,
        host: b.host,
        user: b.user,
        pid: b.pid,
        ageSeconds: Math.round((now - b.receivedAt) / 1000),
        listed: isRelaySessionListed(b.sessionId),
      })),
  });
});

export default router;
