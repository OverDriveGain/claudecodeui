// Agent identity registry: external publishers bind a relay session id to an
// agent name so the roster stops depending on Claude Code's self-rewritten titles.

// getAgentIdentity: rc.service names relay sessions by their fresh binding before
// capture policy, per-user filters and dedup.
export { getAgentIdentity } from '@/modules/agent-identity/services/agent-identity-registry.service.js';
// Router: mounted by the server entrypoint at /api/agent-identity (token-gated, no JWT).
export { default as agentIdentityRoutes } from '@/modules/agent-identity/agent-identity.routes.js';
