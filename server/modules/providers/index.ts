export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read.
export { sessionsService } from './services/sessions.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

// resolveCodexCommandLine: used by the websocket module's Shell tab to start
// the same Codex install that chats run.
export { resolveCodexCommandLine } from './list/codex/codex-cli.js';

// resolveAntigravityExecutable: used by the websocket module's Shell tab to
// start the same Antigravity CLI that chats run.
export { resolveAntigravityExecutable } from './list/antigravity/antigravity-cli.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// remoteSessionClearService: used by the websocket chat.send path to run a typed "/clear" on a live agent.
export { remoteSessionClearService } from './services/remote-session-clear.service.js';

// remoteSessionTypedInputService: used by rc-channel to type a live agent's prompts into its terminal (human origin).
export { remoteSessionTypedInputService } from './services/remote-session-typed-input.service.js';
// createRemoteSendProgress: used by rc-channel to tell the sending client where its message to a live agent is (received / held / delivered).
export { createRemoteSendProgress } from './services/remote-send-progress.service.js';

// agentHandoverService: used by server/routes/remote-files.js to authorize delivered-file reads (SendUserFile + agent-named paths).
export { agentHandoverService } from './services/agent-handover.service.js';

// resolveCodexProgram: used by the flows module to ask the Codex that runs local sessions which models it offers.
export { resolveCodexProgram } from './list/codex/codex-program.js';
// askProgram, readCodexCatalog: used by the flows module to read the model lists of a fresh session's program.
export { askProgram, readCodexCatalog } from './list/codex/codex-catalog.js';
// parseCodexCatalog: used by the flows tests.
export { parseCodexCatalog } from './list/codex/codex-catalog.js';

// sessionsService (exported above) is also used by the flows module to create the project session of a fresh flow participant and resolve its provider id.
// providerAuthService: used by the flows module to say which session types can be started fresh on this host.
export { providerAuthService } from './services/provider-auth.service.js';
// sideQuestionsService: used by the websocket module's `chat.side_question` handler and
// the provider routes' side-question endpoints. State is in memory; a new
// service instance starts empty, as after a CloudCLI restart.
export {
  createSideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  MAX_SIDE_QUESTIONS_PER_SESSION,
  sideQuestionsService,
} from './services/side-questions.service.js';
