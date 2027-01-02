// @ts-nocheck -- JWT request augmentation is narrowed by Auth route contracts.
import jwt from 'jsonwebtoken';

import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { userDb, appConfigDb } from '../database/index.js';
// MYMU: per-user agent visibility + linux-user mapping (FORK.md S2)
// MYMU: Idempotency-Key for creating POSTs (direct and relay clients)
import { idempotent } from '@/modules/relay/index.js';
import { runWithUserContext, effectiveAgentAllowRaw, effectiveAgentDenyRaw, effectiveLinuxUser } from '@/modules/mymu/index.js';

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey = (req, res, next) => {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    return next();
  }
  
  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
};

// JWT authentication middleware
const authenticateToken = async (req, res, next) => {
  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        return res.status(500).json({ error: 'Platform mode: No user found in database' });
      }
      req.user = user;
      // MYMU: visibility context on the platform path too
      return runWithUserContext(
        effectiveAgentAllowRaw(user),
        next,
        effectiveLinuxUser(user),
        effectiveAgentDenyRaw(user),
      );
    } catch (error) {
      console.error('Platform mode error:', error);
      return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
    }
  }

  // MYMU relay: the request came through an end-to-end session whose device key
  // and device token were already checked by the connector. `req.relay` is set
  // only by the in-process dispatcher, never from the network.
  if (req.relay) {
    const user = userDb.getUserById(req.relay.userId);
    if (!user) {
      return res.status(401).json({ error: 'Invalid token. User not found.', code: 'AUTH_TOKEN_INVALID' });
    }
    req.user = user;
    return runWithUserContext(
      effectiveAgentAllowRaw(user),
      () => idempotent(req, res, next),
      effectiveLinuxUser(user),
      effectiveAgentDenyRaw(user),
    );
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  // Also check query param for SSE endpoints (EventSource can't set headers)
  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    // Verify user still exists and is active
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        const newToken = generateToken(user);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    // MYMU: carry per-agent visibility (account_owner → unrestricted; explicit
    // agent_allow → as set; else derived from the mapped linux user), plus the
    // agent_deny block-list that overrides all three.
    return runWithUserContext(
      effectiveAgentAllowRaw(user),
      () => idempotent(req, res, next),
      effectiveLinuxUser(user),
      effectiveAgentDenyRaw(user),
    );
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      return res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token
const generateToken = (user) => {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
};

// WebSocket authentication function
const authenticateWebSocket = (token) => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        // MYMU: full visibility fields — omitting them silently demotes an
        // owner to derived scope and every send drops as out-of-scope.
        return {
          id: user.id,
          userId: user.id,
          username: user.username,
          agent_allow: user.agent_allow,
          agent_deny: user.agent_deny,
          linux_user: user.linux_user,
          account_owner: user.account_owner,
          model_deny: user.model_deny,
        };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      return null;
    }
    // MYMU: full visibility fields (see platform-path note)
    return {
      userId: user.id,
      username: user.username,
      agent_allow: user.agent_allow,
      agent_deny: user.agent_deny,
      linux_user: user.linux_user,
      account_owner: user.account_owner,
      model_deny: user.model_deny,
    };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};

export {
  validateApiKey,
  authenticateToken,
  generateToken,
  authenticateWebSocket,
  JWT_SECRET
};
