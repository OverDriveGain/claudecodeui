// What a live agent is doing besides talking: usage limit, background tasks,
// scheduled wake-ups, pinned task list, effort / fast mode (in memory). See the
// service file for semantics. Like agent-tokens this module imports nothing
// from the rest of the server, so every layer can depend on it without a cycle.
export {
  getAgentActivity,
  getAgentActivitySummary,
  getHeldEffort,
  hasBackgroundTask,
  noteAgentConnection,
  noteRelayFlags,
  observeRelayActivityEvent,
  recordAgentLimit,
  recordAgentTodos,
  recordRelayActivity,
  // Test hook for other modules' tests (providers).
  resetAgentActivity,
  resolveTurnEffort,
  setHeldEffort,
  watchAgentActivity,
} from './services/agent-activity.service.js';
export type { AgentActivitySnapshot, AgentActivitySummary } from './services/agent-activity.service.js';
