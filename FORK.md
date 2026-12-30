# FORK.md — MyMu: the maintained feature set on top of upstream claudecodeui

MyMu = **current upstream claudecodeui + the five feature areas below**. This
file is the maintenance contract: these features are what we defend on every
upstream pull — nothing more. Everything else in the tree is upstream's and
gets replaced wholesale by pulls.

Decided 2026-07-31, after the re-fork onto upstream `c2408f0`
(v1.37.0). Upstream independently converged on most of our old fork's chat
features (standard protocol, asset attachments, activity indicator, token UI,
realtime deltas), so those are **inherited, not maintained** anymore.

## The maintained features

### F1 — Live agents (the relay layer)
Attach to running `claude --remote-control` sessions org-wide via the
Anthropic relay: roster, liveliness, transcripts, drive, files.
- **MyMu-owned files** (merge-clean): `server/remote-control/rc-client.js`,
  `server/rc-channel.js`, `server/services/rc.service.ts`,
  `server/services/local-sessions.ts`, `server/routes/remote-files.js`,
  `server/routes/agent-hosts.js`.
- **Marked touchpoints in upstream files**: chat gateway
  (`chat-websocket.service.ts` — relay branches via `setRelayDependencies`
  injection), `projects.routes.ts` (agent-status, hidden-agents filter),
  `projects-with-sessions-fetch.service.ts` (remote leaves as projects with
  their live session as a session row), `provider.routes.ts` (running feed +
  relay startedAt), `sessions.service.ts` (remote history branch),
  `sessions-watcher.service.ts` (scoped deltas), `server/index.ts` (wiring),
  `shared/types.ts` (fields), `useSessionStore.ts` (realtime upsert-by-id —
  relay re-delivers frames by design).
- Env: `RC_ACCOUNTS`, `RC_AGENT_ALLOW`, `RC_AGENT_DENY`, `RC_IDLE_SYNC_MS`,
  `RC_STALL_QUIET_MS`, `RC_TURNOPEN_TRUST_MAX_MS`.

### F2 — Multi-host accounts
One client logged into several MyMu hosts; every resource served by its
owning host; deployment-global agent→host pinning.
- Server: `server/routes/agent-hosts.js` + `agent_host_assignments` table
  (schema/repository marked in database module).
- Web UI: Hosts dialog (sidebar footer), per-host WebSocket pool with queued
  sends + loud failure (`WebSocketContext` marked hunks, frames tagged
  `__hostUrl` through the dispatch pipeline), multi-host project fetch union +
  cross-account dedupe + host-pin routing (`useProjectsState` marked hunks),
  host-aware api layer (`api.js`).
- Pinned-host failover (1.37.20): a send stranded on a dead peer socket is
  rerouted through the primary host when the session is relay-drivable
  (`cse_`/`session_` — any host with relay credentials can deliver), with a
  note in chat; `ocs_`/`cxs_`/local sessions keep the loud failure (no second
  path exists). Fires on queue-TTL expiry, missing socket entry, and host
  teardown (`failoverToPrimary` in `WebSocketContext`).

### F3 — Multi-user model (linux-user mapping)
Accounts map to linux users; visibility and process identity follow the
mapping; first registered user is the operator (`account_owner`).
- **MyMu-owned**: `server/modules/mymu/user-context.ts`, `user-fs.ts` (+
  forwarding shims in `server/services/`).
- **Marked touchpoints**: auth middleware + `auth.module.ts` (context on every
  request/socket path, owner stamp), `users.ts` repository + migrations +
  `schema.ts` (columns/tables), `project-management.service.ts` (owner-aware),
  `claude-runtime.provider.js` (spawn-as-owner sudo wrapper + scope gate),
  `user.routes.ts` (hidden-agents endpoints).
- Host setup: `mymu-users` group + sudoers (README runbook).

### F4 — File flows
Agents deliver files to users (SendUserFile), cross-host federation for
remote agents' files, sudo-aware cross-user reads, 200MB attachment caps.
- **MyMu-owned**: `server/routes/remote-files.js`,
  `server/services/federation.ts`, `server/services/incoming-files.ts`.
- **Marked touchpoints**: `assets.routes.ts` (cap override via
  `MYMU_MAX_ASSET_MB`), `rc-channel.js` (attachment landing + token frames).
- Web delivered-file renderer: `FileDeliveryContent` wired via ToolRenderer.
- File-tree binary layer (MyMu): download buttons + PDF open + `VideoViewer`/
  `AudioViewer` (ours-only files) + binary/Range reads; remote agents' files
  serve through the stock file-tree paths via gated aliases in
  `server/routes/remote-files.js` (tree, file, files/content).

### F5 — Operations & identity
- Deployment lockdown (`CCUI_LOCKDOWN`) — `server/modules/mymu/
  deployment-policy.ts` + marked call sites in projects/provider routes.
- `/api/version` (name MyMu, builtAt, bundle) — `server/modules/mymu/`.
- **Branding**: `public/` + `index.html` are wholesale MyMu-owned (icons,
  manifest, shapes, loaders, title); pitch-black dark theme block in
  `src/index.css`; all user-visible strings renamed by
  `scripts/mymu-rebrand.mjs` (idempotent — see runbook).

### F6 — Error feedback (cross-cutting)
Every MyMu feature surfaces a specific failure reason — never "[object Object]",
never a blank, never a silent drop. Decided 2026-08-12.
- **MyMu-owned** (merge-clean): `src/utils/readError.ts` (`errorText` /
  `pickErrorMessage` / `readErrorResponse` — normalize ANY backend shape, the
  structured envelope `{ error:{ message } }` OR flat `{ error }` OR a dead
  network, into a guaranteed non-empty string) + `src/utils/readError.test.ts`;
  `src/shared/view/ui/ErrorText.tsx` (render chokepoint that cannot print an
  object). New client failure paths route through these two.
- **Marked touchpoints (`MYMU:`)**: `remoteHosts.ts` (connect surfaces the real
  login error + dead-host reason — fixes the `[object Object]` on a
  not-configured user), `HostsDialog.tsx` (renders via `ErrorText`),
  `useChatComposerState.ts` (upload + command errors via `pickErrorMessage`),
  `FileDeliveryContent.tsx` (surfaces the host's real reason on a failed fetch),
  `rc-channel.js` (LOUD error when stored-asset attachments can't land on a
  cross-host agent — they used to vanish while the loader showed success),
  `assets.routes.ts` (`uploadErrorMessage` — names the MB cap on oversize).

### F7 — Live OpenCode agents (added 2026-08-15, shipped in 1.37.7)
The second live harness beside the claude relay: attach to registered
tenant-local `opencode serve` servers with the SAME frontend contract —
stream, send, abort, permission prompts, slash commands, attachments,
offline history. Zero changes inside the tenant or opencode itself; the only
requirement is launch-time registration (analog of `--remote-control`).
- **MyMu-owned files** (merge-clean): `server/remote-control/oc-client.js`
  (engine: registry, SSE attach + reconnect, prompt_async send, abort,
  permission reply, slash commands via `POST /session/:id/command`,
  MyMu-side offline event cache `~/.cache/ccui-oc-events`, replay buffer,
  fan-out deduped by underlying socket), `server/oc-channel.js` (adapter),
  `scripts/oc-agent-launch.sh` (launch + registration).
- **Marked touchpoints in upstream files**: `server/index.ts` (relay-deps mux
  on the `ocs_` prefix), `chat-websocket.service.ts` (`ocs_` in
  isRelaySession), `rc.service.ts` (roster/capture/cwd merge),
  `sessions.service.ts` (ocs history branch),
  `opencode-sessions.provider.ts` (`normalizeApiMessages` — API-row
  normalizer shared by live + history), `provider.routes.ts` (running feed),
  `incoming-files.ts` (ocs attachment landing from the registration file),
  `remote-files.js` (delivered-path guard), `ChatMessagesPane.tsx` (no
  provider picker on empty live-agent chats).
- **Registration**: `OC_REGISTRY_DIR` (default `~/.cloudcli/opencode-agents`),
  one JSON per agent `{name, port, host, cwd, user}`; session ids
  `ocs_<agent>_<ses_…>`. Env: `OC_REGISTRY_DIR`, `OC_EVENTS_CACHE_DIR`.

### F8 — Per-user model block-list (added 2026-08-21, shipped in 1.37.10)
A named-per-user deny-list of models. Blocked models are hidden from that
user's composer picker AND rejected at send time (before any run — no token
spend), so the restriction is never UI-only. Opt-in per account via a single
DB column; independent of `account_owner` (model cost-control is a separate
axis from agent visibility — a block set on an operator still applies).
- **MyMu-owned file** (merge-clean): `server/modules/mymu/model-policy.ts`
  (pure: `parseModelDeny`, `effectiveModelDeny`, `isModelBlocked`).
- **Marked touchpoints in upstream files**: `migrations.ts` + `users.ts`
  (the `users.model_deny` column + `updateModelDeny`), `provider.routes.ts`
  (`/:provider/models` trims the catalog per-user; DEFAULT falls back if
  blocked), `chat-websocket.service.ts` (send-time reject → `MODEL_NOT_ALLOWED`
  protocol error, surfaced via F6), `auth.middleware.ts` (WS auth carries
  `model_deny`).
- **Config**: `model_deny` = comma/space-separated model VALUES the account may
  not use (`default,fable,sonnet,sonnet[1m],opus,opus[1m],haiku`); NULL/empty =
  no restriction. Set by the operator directly (no client-facing editor — a
  self-editable restriction is not a restriction). Relay/opencode live sessions
  are not gated here (their model is chosen on the agent's own host).

### F9 — Live Codex agents (added 2026-08-25)
The third live harness: attach to registered tenant-local
`codex app-server --listen ws://127.0.0.1:PORT` servers (JSON-RPC 2.0 over
ws; protocol self-documented by `codex app-server generate-json-schema`)
with the SAME frontend contract — stream (token deltas), send, abort,
approval prompts, slash commands, attachments, offline history. Zero changes
inside the tenant or codex itself; launch-time registration only.
- **MyMu-owned files** (merge-clean): `server/remote-control/cx-client.js`
  (engine: registry, ws JSON-RPC conn per agent + reconnect,
  thread/resume + turn/start send, turn/interrupt abort, server→client
  approval REQUESTS answered on the rpc id — declined when no client is
  attached, ThreadItem→frame translator shared by live + history, MyMu-side
  offline item cache `~/.cache/ccui-cx-events`, replay buffer, fan-out
  deduped by underlying socket), `server/cx-channel.js` (adapter),
  `scripts/cx-agent-launch.sh` (launch + registration; probes /readyz).
- **Marked touchpoints in upstream files**: `server/index.ts` (relay-deps mux
  on the `cxs_` prefix), `chat-websocket.service.ts` (`cxs_` in
  isRelaySession), `rc.service.ts` (roster/capture/cwd merge — oc+cx share
  one mapLocal), `sessions.service.ts` (cxs history branch via
  `normalizeCxItems`), `provider.routes.ts` (running feed),
  `incoming-files.ts` (cxs attachment landing), `remote-files.js`
  (delivered-path guard), `ChatMessagesPane.tsx` (no provider picker),
  `AgentsList.tsx` (provider derived from id prefix).
- **Registration**: `CX_REGISTRY_DIR` (default `~/.cloudcli/codex-agents`),
  one JSON per agent `{name, port, host, cwd, user}`; session ids
  `cxs_<agent>_<threadId>` (thread ids are UUIDs — the LAST underscore
  splits agent from thread). Env: `CX_REGISTRY_DIR`, `CX_EVENTS_CACHE_DIR`.
- **Caveat**: `app-server` is flagged experimental by codex-cli; the protocol
  shifts between releases. Verified on 0.144.1 AND 0.146.0 — 0.146 moved
  threads to "paginated" history where `thread/read(includeTurns)` is refused
  and turns come from `thread/resume` instead; getCxSessionRows handles both
  generations. Re-verify F9 e2e on every codex SDK bump.

### F10 — Per-user agent block-list (added 2026-09-01, shipped in 1.37.17)
The negative counterpart of F3's `agent_allow`. `agent_allow` is allow-only
globs, so "everything except X" could only be written by enumerating every
agent — which silently hides each NEW agent until someone edits the DB — and
it could not hide a LOCAL project at all, because F3's path-ownership rule
shows every project under `/home/<linux_user>/` regardless of name, and an
agent's own workspace lives exactly there. `agent_deny` is therefore evaluated
LAST and unconditionally: it overrides the allow-list, the path rule, and
`account_owner`. Opt-in per account via a single DB column; a user with no
`agent_deny` (the common case) is completely unaffected.
- **MyMu-owned file** (merge-clean): `server/modules/mymu/user-context.ts`
  (pure: `parseAgentDeny`, `isNameDeniedFor`, `isNameDeniedForUser`,
  `effectiveAgentDenyRaw`, `currentAgentDeny`; `UserContext.agentDeny`).
- **Marked touchpoints in upstream files**: `migrations.ts` + `users.ts`
  (the `users.agent_deny` column + `updateAgentDeny`), `auth.middleware.ts`
  (context + WS auth carry `agent_deny`), `rc.service.ts` (`filterByUser` —
  and thus `isAgentCaptureAllowed`, so drive/subscribe/history/files for
  remote agents inherit it), `projects-with-sessions-fetch.service.ts`
  (`filterProjectsForUser` — deny beats the path rule),
  `sessions.service.ts` (history read), `remote-files.js` (file browse),
  `sessions-watcher.service.ts` (per-client realtime push),
  `chat-websocket.service.ts` (socket-stamped deny + message context),
  `claude-runtime.provider.js` (spawn-cwd gate).
- **Config**: `agent_deny` = comma/space-separated name globs (same
  case-insensitive `*` syntax as `agent_allow`) the account may NOT see;
  NULL/empty = nothing blocked. Set by the operator directly — no client-facing
  editor, same reasoning as F8. Distinct from the `user_hidden_agents` table,
  which is a self-service DISPLAY preference the user can undo.

### F11 — Web UI parity for live agents (added 2026-12-25, shipped in 1.37.45)
The web chat treats a live agent as what it is, not as a Claude session.
- **MyMu-owned** (merge-clean): `src/utils/liveAgents.ts` (session-id prefix →
  harness; the single place the web decides a session's provider).
- **Marked touchpoints / edited upstream files**: `src/types/app.ts`
  (`LLMProvider` = `CliProvider` + `kimi`/`vibe`; settings, MCP, skills, auth
  and onboarding stay on `CliProvider`), `useChatProviderState.ts` (live-agent
  model/effort rules, per-agent catalog, optimistic pick),
  `useProjectsState.ts`, sidebar utils/`Sidebar.tsx`/`AgentsList.tsx`,
  `useSlashCommands.ts` + `useChatComposerState.ts` + `CommandMenu.tsx` (agent
  commands, typed-token resolve), `useSessionStore.ts` + `useChatMessages.ts`
  (`system` notices), `QuestionAnswerContent.tsx` + `ToolRenderer.tsx`
  (answers from the tool result), `src/utils/api.js` + code-editor
  document/media/binary views (delivered-file fallback, Download).
- **Server**: `provider-models.service.ts` `getSessionProviderModels` +
  `/:provider/models?sessionId=`; `listOcModels` (oc-client), `listCxModels`
  (cx-client); `live-harness.service.ts` `getModels(harness, sessionId)`.
- **Rule**: `/api/projects` keeps reporting live-agent rows as
  `provider: claude` (the app relies on it); clients resolve by id prefix.

### F12 — Live Antigravity agents (added 2026-12-28, shipped in 1.37.56)
Sixth live harness: Google's `agy acp` behind a small broker, same contract as
F7/F9. **MyMu-owned**: `server/remote-control/ag-client.js`,
`scripts/antigravity-agent-broker.mjs`, `scripts/ag-agent-launch.sh`.
Env: `AG_REGISTRY_DIR` (default `~/.cloudcli/antigravity-agents`),
`AG_EVENTS_CACHE_DIR`, `AG_BROKER_SCRIPT`, `AGY_BIN` (default
`~/.local/bin/agy`, then PATH). Without `agy` nothing changes.

### F13 — Flows (added 2026-12-28, shipped in 1.37.57)
A project is a folder with a `PROJECT.md`; a flow has one writer and several
reviewers and stops for a person's approval.
- **MyMu-owned**: `server/modules/flows/`, `src/components/flows/`; touchpoints:
  `server/index.ts` (mount), `App.tsx`/`AppContent.tsx` (route),
  `SidebarContent.tsx` (list on top of the Projects tab).
- **Needs no live agents.** Participants are fresh sessions, ordinary chat
  sessions of the project, or live agents where a server has them. Projects are
  added by hand (the page suggests folders known from chats) and, with live
  agents, also come from their working folders.
- **Who a fresh session runs as**: the server's own user. Only an account that
  maps to another Linux user (F3) gets sessions as that user, through the F3
  sudo rule; if that is not possible it is refused, never run as the server.
- Env, all optional: `FLOWS_DATA_DIR` (default `~/.cloudcli/flows`);
  `FLOWS_CLAUDE_CONFIG_DIR`, for F3 servers whose users keep Claude's sign-in
  elsewhere: a folder inside each user's home, tried before the user's
  `CLAUDE_CONFIG_DIR` and `~/.claude`.

## Conversation send/receive: what we touch (and nothing else)
1. Relay detour in the chat gateway for `cse_` sessions (F1).
2. Transcript normalizer merge in `claude-sessions.provider.ts` (injected/
   command/stdout classification + windowed tail reads + telemetry fields).
3. Realtime upsert-by-id in `useSessionStore.ts` (F1 re-delivery).
Everything else in the chat pipeline is upstream's, untouched.

## Deviation policy
- Additive code lives in MyMu-owned files/modules; upstream never touches
  them, so they merge clean.
- Edits inside upstream files are minimal and carry a `MYMU:` marker (hunk
  comment, or a file-header marker for patch-applied files).
- Behavioral switches are env-driven, never deleted upstream code paths.
- Every deviation is listed in this file; a change without a FORK.md entry is
  incomplete.

## Upstream pull runbook
1. `git fetch origin && git merge origin/main` on the MyMu branch.
2. Conflicts concentrate in the marked touchpoint files listed per feature
   above; MyMu-owned files merge clean. Resolve keeping both sides' intent —
   the marker comments say what each MyMu hunk does.
3. `node scripts/mymu-rebrand.mjs` (re-applies branding; idempotent).
4. `npm run typecheck && npx eslint server/ src/ && npm run build`.
5. `bash scripts/mymu-smoke.sh` against a dev instance (see script header for
   env) — verifies version, lockdown, chat E2E, agents roster, running feed,
   hidden-agents, assets caps.
6. Update this file if the pull moved any touchpoint.

## Open items (not yet on this branch)
- "Show online" reveal toggle UI for hidden agents (server supports
  includeHidden=1); relay statusText into the activity indicator.
- `ios-native/` + `tools/demo-server/` live on the old branch until the swap.
- Full parity pass, then the three live hosts swap to this lineage.
