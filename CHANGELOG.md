# Changelog

All notable changes to CloudCLI UI will be documented in this file.

## [1.37.65] — MyMu (2026-12-30)

### Added
- Flows work on a server without live agents: ordinary chat sessions of a project can write or review, and "Add project" suggests folders known from your chats.
- A server without live agents opens on the Projects tab instead of an empty Agents tab.

### Changed
- The folder with a user's Claude sign-in is configuration (`FLOWS_CLAUDE_CONFIG_DIR`) instead of a built-in path. Servers whose users keep it outside `~/.claude` have to set it.
- `agy` is also found on the PATH.

### Fixed
- A circular import between the auth and MyMu modules, which broke the CLI bootstrap tests.
- All server tests pass again, independent of what is installed on the machine.

## [1.37.64] — MyMu (2026-12-30)

### Added
- **A project without a PROJECT.md is no longer "empty".** Its README.md, CLAUDE.md, AGENTS.md and GEMINI.md stand in, read-only and shortened when long, and flows give them to writers and reviewers as background. The project page and the New flow page say "Taken from: …".
- "Use this as a start" copies that text into the editor.
- "Fill from the agent" asks an agent of the project for a PROJECT.md. The answer is a proposal: nothing is written until a person saves it.

### Fixed
- A flow step that waited for a permission could show "Working" when the agent ran other tools at the same time. It now stays on "Needs you" until the permission is answered.

## [1.37.63] — MyMu (2026-12-29)

### Fixed
- **A live agent's turn was declared finished after 5 silent minutes**, also while the agent was waiting on long work. A flow then said the draft was not written, and a "finished" notification was sent too early. The relay is now asked whether the agent is still working before a silent turn is ended.
- A flow step no longer stops after 20 silent minutes while its agent is still working.
- Retrying a draft that was reported missing goes on with the document when it has arrived since, instead of having it written again.

## [1.37.62] — MyMu (2026-12-29)

### Added
- **Flows: fresh Antigravity sessions for accounts with their own Linux user.** On a server shared by several Linux users, Antigravity is offered as writer and reviewer when that user has it installed and signed in; it runs as that user. A reviewer cannot change files or run commands.

### Fixed
- Antigravity was always reported as "not installed for your account" on such a server, also where it was. The reasons now say what is missing: not installed, not signed in, no Linux user for the account, or the server may not start programs as that user.

## [1.37.61] — MyMu (2026-12-29)

### Changed
- **Codex chats offer the models the account can really run**, read from Codex itself, with its newest as the default. The fixed list named models the account no longer has.
- All Codex chats run on the newest installed Codex, the default permission mode included.
- The Codex default mode now says what it does: every command runs without asking, inside the sandbox. The old text said other commands were skipped, which was not true.

### Fixed
- A user blocked from Opus or Fable could still pick Claude's `best` or `opusplan`, which run those models. Both are now hidden and refused with them.

## [1.37.60] — MyMu (2026-12-29)

### Changed
- **Flows: real model lists.** Each fresh type offers the models the account can really run, asked from the program itself as that Linux user, with the strongest one preselected. Without a pick the session runs on that default. A model the account does not have is refused at the start, by name.
- **Fresh Codex flow sessions, and Codex chats that accept edits or bypass permissions, run on the newest installed Codex**, not the one shipped with MyMu. OpenAI offers current models only to current versions. Chats in the default permission mode stay on the shipped version, because current Codex dropped their approval setting.
- A fresh Codex reviewer runs in a read-only sandbox.

### Fixed
- A fresh Codex reviewer started from the web failed because a fixed default model was sent that the account does not have.
- When a Codex turn fails, the real reason is shown instead of the program's startup warnings.

## [1.37.58] — MyMu (2026-12-29)

### Added
- **Flows: what happens after the approval.** A flow can say what the writer does once you approve ("Make the video from this plan"), set when the flow is started or changed at the approval. The writer does it in the same conversation as one more step; the flow then ends as approved and carries the writer's closing reply, with a push when it is done. Stop and Retry work as for the other steps.

## [1.37.57] — MyMu (2026-12-28)

### Flows (MyMu)
- **Projects and flows.** A project is a folder on this host, one knowledge file `PROJECT.md` in it, and its flows. A flow has one writer and one or more reviewers: the writer writes a document into the project folder, all reviewers review it at once, the writer merges the findings and fixes the document, then the flow stops for the person — Approve, Another round (with an optional note), or Stop. Nothing is final without the person.
  - Writer and reviewers can be existing agents (a reviewer also from another project; it then gets the document and `PROJECT.md` inside the prompt) or fresh sessions started in the project folder: Claude Code, Codex, OpenCode and Antigravity. Fresh Kimi and Vibe sessions are not offered yet.
  - A participant that waits on a permission, asks a question, hits a usage limit, fails or ends without a result turns its step into "needs you" with the session to open; push notifications for "needs you" and "ready for your approval".
  - Findings are numbered by the server and answered per number by the writer (fixed / not fixed / same as); what the server read is kept under `<project>/.flows/<flowId>/`.
  - After a server restart a step that was mid-turn waits for a retry; nothing is re-sent on its own.
  - API under `/api/flows` (projects, knowledge, providers, flows, approve / round / stop / retry, document); live `{kind:"flow"}` frame on the chat socket.
  - Web: Projects and flows pages (`/flows`), reachable from the sidebar's folder tab.

## [1.37.56] — MyMu (2026-12-28)

### Added
- **Google Antigravity agents.** The Antigravity CLI (`agy`) is a sixth kind of live agent, next to Claude, OpenCode, Codex, Kimi and Vibe. Session ids are `ags_<agent>_<conversation>`, the provider name is `antigravity`. An agent is started with `scripts/ag-agent-launch.sh <name> <cwd> [mode]`: it runs `scripts/antigravity-agent-broker.mjs`, which holds the CLI's Agent Client Protocol server (`agy acp`) and registers the agent in `~/.cloudcli/antigravity-agents`. The agent's Linux user signs in once with `agy login`; until then the agent is listed with that reason.
  - Send a prompt, see the reply stream, see tool calls with their result, stop a turn, read the history, answer approvals (Allow, Allow & remember, Deny).
  - The end of a turn is reported by the broker, so a turn that finishes while the server restarts is still closed and its reply is kept.
  - Model and thinking level are read from the agent and switched per conversation; the agent's context-token count shows in the agents list and the composer; the agent's plan shows as the task list.
  - The permission mode (default, accept-edits, auto, plan) is a launch setting of the agent, as for Kimi and Vibe.
  - A message sent while a turn is running goes to the agent as steering for that turn; the turn ends once.
- A finished tool call of an Antigravity agent carries its result in the frame, so the web chat shows it as done instead of "Running".

## [1.37.55] — MyMu (2026-12-28)

Web UI brought level with the phone apps.

### Added
- **Agents list.** Each agent shows its context-token count (from the agent list poll, no per-agent request) in a fixed slot, and a small line under its name: "Limit reached · resets …", "N in background", "Wakes …".
- **Artifact cards.** A claude.ai artifact, shared page or doc link in an agent's answer shows as a card under the text and opens the page. The title is the link's own text when it has one.
- **Photos are fitted before sending.** A picture attached in the chat is scaled to at most 2000 px on its long edge and re-encoded as JPEG of at most 3.5 MB when it is larger than that, in the browser, silently. GIF, SVG, images that already fit and all other files go unchanged.
- **Fast-mode switch** in the model menu, shown only where the agent says it can be switched. The effort list's first entry now reads "Model default".
- The scheduled list says that only the agent can cancel its schedules.
- The audio / video / image / PDF preview has a download button.

### Fixed
- **Agents on a second signed-in account.** The model list, the active model, model and effort picks, the fast-mode switch, Stop for a background task and the file card's download button asked the primary account's server, which may not know that agent: the picker showed "Default" and picks failed. They now go to the account that owns the agent. Its activity strip, which never appeared, is read from that account every five seconds.
- **Send progress line.** A long "Still sending: …" line wrapped onto three lines and was clipped; it is now one line cut with an ellipsis, and the elapsed time and Stop keep their width.
- **"Not delivered"** is now also marked when the server's only word is an error beginning "Message not delivered" (OpenCode, Codex, Kimi and Vibe agents say it that way).
- The composer's token count for a live agent showed 0 until a turn ran; it now shows the agent's context size from the agent list poll.

## [1.37.54] — MyMu (2026-12-27)

### Added
- **Activity snapshot per session.** `GET /api/providers/:provider/sessions/:sessionId/activity` answers what a live agent is doing besides talking: `limit` (usage limit reached / warning, with reset time), `background` (running background shells, subagents, monitors, workflows), `scheduled` (cron jobs and loop wake-ups with their next fire time), `todos` (the agent's pinned task list), `effort`, `fast`, and `can` (which actions are possible). The same body is pushed on the chat socket as an `activity` frame, whole snapshot each time, on subscribe and whenever anything changes. For a Claude agent all of it is derived from the agent's own events; nothing is polled.
- **Agent list.** Every entry of `GET /api/projects/agent-status` gains `limit`, `background` (count), `nextWakeAt` and `effort`, keys always present.
- **Thinking effort on a running Claude agent.** `POST …/active-model` accepts `{ effort }` (and `{ fast }`) with or without `model`; a live Claude agent takes it at once through a control request, with no turn spent and nothing written to its owner's settings. `GET …/active-model` reports the effort in force (`effort`, `effortSource`, `fast`). OpenCode, Codex, Kimi and Vibe agents take effort per turn: the pick is held by the server and sent with every later turn. `chat.send` `options.effort` is honoured for every kind. `POST …/active-effort` now does the same as `active-model { effort }`.
- **Stop a background task.** `POST …/activity/background/:id/stop` stops one running background task of a live Claude agent.
- **Web chat.** A strip above the composer of a live agent shows the usage-limit notice with its reset time, running background work with a Stop button, scheduled wake-ups and the task list. The model menu's effort picker now also works for live Claude agents.
- Codex plan updates and OpenCode todo lists feed `todos`; a Vibe turn refused for lack of provider credit sets `limit` (`kind: "credit"`) and a `sendState:"failed"` frame with reason `usage_limit`.

### Not available
- Rewind (`can.rewind` is false for every session kind; `…/rewind-points` and `…/rewind` answer 501): the relay does not forward a live agent's rewind request and the CLI does not accept `/rewind` remotely.
- Cancelling a scheduled wake-up or cron job (`can.cancelScheduled` is false): there is no control request for it.

## [1.37.53] — MyMu (2026-12-27)

### Added
- **Context-token count in the agent status poll.** Every entry of `GET /api/projects/agent-status` now carries `usedTokens` and `contextWindow`, always present, `null` when not known. `usedTokens` is the figure history reports as `context.usedTokens`. A client no longer needs one history request per agent to show the context meter. The server keeps the figure in memory per session id and updates it from the live stream, from any history read, and from a background reader (two at a time) that seeds sessions it has not read and re-reads a session when its last-activity time moves. Claude agents report both fields, OpenCode agents `usedTokens` only; Codex, Kimi and Vibe stay `null` (their history carries no context figure).
- **A failed send says so in a machine-readable way.** The `sendState:"failed"` status frame now carries `reason` (`not_allowed`, `roster_unavailable`, `terminal_failed`, `offline`, `auth_expired`, `relay_timeout`, `relay_rejected`) and is also sent when a send is refused, before the `error` and `complete` frames, for all five agent kinds. `terminal_failed` and `relay_timeout` mean the message may have arrived.

### Fixed
- **A send to a live agent could be refused as "not allowed to drive this agent" by the agent's own host.** The capture policy matches session titles, and the check used whatever one relay listing said at that instant. A session now keeps the name that passed the policy for 10 minutes after its relay title changes (Claude Code rewrites titles on its own), unless the new title is explicitly denied; a session missing from one otherwise good listing is kept for 30 seconds; and a listing cut short by a relay error or rate limit no longer replaces the last good one. Each of these cases writes one log line when it happens.
- A server that has not been able to fetch any agent list since it started answers a send with "has not been able to load its agent list yet" (`roster_unavailable`) instead of "not allowed", and still lists its local OpenCode, Codex, Kimi and Vibe agents.
- **Web chat: a refused message no longer leaves two identical bubbles after a resend.** The refused bubble is marked "Not delivered" and the resend gets its own bubble.
- History's `context.usedTokens` for a Claude agent now ignores a subagent's own usage and reads 0 after `/clear` until the next reply, matching the new status field.

## [1.37.52] — MyMu (2026-12-27)

### Fixed
- **A message to a live Claude agent could sit on the server for five minutes.** Before typing a message into the agent's terminal the server refreshed its agent list from the Claude relay, up to three times, with no time limit. The relay sometimes leaves one of several simultaneous list requests unanswered (measured: 1 in 8–10, for 150 s and more), and a send that waited on that request was typed ~300 s late with nothing shown to the sender. Now every relay call has a deadline (15 s, 30 s for posting and history pages), the list is refreshed by one shared request instead of one per caller, and a caller that already has a list waits at most 1.5 s for a newer one.
- **Every finished turn was "finished" a second time five minutes later.** The agent writes a housekeeping `system init` event right after each turn's result; the server counted it as a new turn starting, showed the agent as working, and closed that phantom turn after five minutes with a second `complete`. Housekeeping events (`system …`, `rate_limit_event`) no longer open a turn.
- A relay post that gets no answer in time is no longer retried (it may have arrived); the sender is told to check the agent before resending.

### Added
- **The sender is told where the message is.** On `chat.send` to a live Claude agent the server answers at once with `{kind:"status", sendState:"received"}`, then `sendState:"delivered"` when the terminal or the relay took it, or `"failed"`. If delivery takes more than 2 s it sends `sendState:"held"` with `stage` (`checking`, `files`, `model`, `typing`, `relaying`), a plain-words `message` and `heldMs`. These frames carry no `text`, so older clients ignore them. The web chat shows the held message in the working line.

## [1.37.51] — MyMu (2026-12-26)

### Bug Fixes

* **A client that stays on a new agent's placeholder id keeps working** — an app build that does not follow `session_created` stays on `kms_/cxs_/vbs_<agent>_none` for the life of its chat view. After the first turn its history was empty, its model read "unknown", its delivered files were refused and stop did nothing. The server now resolves the placeholder to the session that first turn created, for history, active-model (read and pick), delivered files, stop and the next message; `/api/projects/agent-status` lists the agent under the placeholder id too. In memory only: after a server restart the client has to reopen the agent.
* **Failed media says why** — an audio, video, image or file card in the web chat whose file is refused now shows the reason in plain words, the same wording as the apps (`gone`, `not_handed_over`, `sensitive_path`, `not_a_file`, `other_user`, `unreadable`, `agent_not_found`, signed out, server unreachable). A file that is served but will not play reads "This browser can't play this file. Download it instead." Before, a refused preview silently collapsed to a download row and a failed download showed one line under the whole card.
* **Byte ranges for files read as another Linux user** — files served through the sudo/su seam (another user's home, an agent's `/tmp/claude-<uid>/…` scratchpad) ignored `Range` and always answered 200 with the whole file, so iPhone audio/video refused them or could not seek. They now answer 206 with `Content-Range` (and 416 for an unsatisfiable range), reading only the requested span. A `Range: bytes=0-0` probe gets the same JSON refusal as a plain request.
* **No timestamp under a thinking block** — a reply that starts with "Thought for…" showed a second time under that line; the time now sits only under the reply text.

## [1.37.50] — MyMu (2026-12-26)

### Features

* **Every chat message shows when it was sent** — same wording as the MyMu apps, absolute so it never goes stale on screen: today `14:32`, then `Yesterday 14:32`, `Mon 09:10`, and date + time after a week (hover shows the full date). The web showed relative buckets ("12 mins ago") and only on the first row of a run of assistant messages; now every user bubble and every assistant text message carries its time.
* **True send times in history** — Kimi and Codex history rows were stamped with the moment the history was read, so a reloaded chat showed the same (wrong) time on every message. Kimi rows now use the item's own `created_at`; Codex rows take their turn's start (prompt) and end (reply).

### Bug Fixes

* **A model pick survives a server restart** — for OpenCode and Codex the pick rides on the next message and was held in memory only: picked, restarted, and the next message silently ran on the old model. Held picks (all four harnesses) are now persisted next to the engine's event cache (`held-model-picks.json`, expires after a week).
* **Kimi / Vibe: a refused model is reported, not "applied"** — the pick was answered `applied: true` before the agent's write resolved and a refusal was only logged. The answer now waits for the agent: an unknown model returns 502 `MODEL_SWITCH_FAILED` with the agent's reason and the picker rolls back; a pick made before the agent has a session is answered `applied: false` (held for the first turn).
* **Vibe: a pick made before the first message was forgotten** on reload (read as "unknown"); it now reads as the pending pick.
* **A new agent's second message started a second conversation** — a Codex / Kimi / Vibe agent with no session is opened under a placeholder id; the first turn created the real session but the chat stayed on the placeholder, so every further message created yet another session and a reload showed an empty chat without a composer. The engines now continue the session the placeholder started, and the web follows the agent to its real session when the turn ends (an old placeholder link resolves too).
* **"Agent not running" in plain words** — switching the model of a Claude agent whose process is gone answered `session_inactive: this session has ended, and the request was not stored`; now `This agent is not running right now, so its model was not changed.`
* **Local Claude sessions showed each prompt twice** — Claude Code 2.1.3xx journals API requests into the transcript (`api-request-blob`), which rendered as a second copy of the user's message stamped with the load time. Journal rows are ignored.
* The model requests for a chat are issued under the harness its id says, not the previously open chat's.

## [1.37.46] — MyMu (2026-12-25)

### Bug Fixes

* **A user with a model block-list could not write to an agent running a blocked model** — clients send the picker's value with every prompt, and for a live agent the picker shows the model the agent already runs. A user blocked from `opus` therefore got `Model "opus" is not available on your account` on every message to an agent that was launched on opus. The model an agent already reports running is no longer treated as the user's pick (the prompt is sent without a model); switching an agent TO a blocked model — from the picker, with a send, or with a typed `/model` — is still refused. The web also stops echoing the shown model on live-agent sends (a pick is applied when it is made).

## [1.37.45] — MyMu (2026-12-25)

### Features

* **Web UI: live agents work like they do in the app** — the web resolved every live agent as a Claude session (the project list reports them all as `provider: claude`), so an OpenCode, Codex, Kimi or Vibe agent opened with Claude's logo, Claude's model list and Claude's API paths. The harness now comes from the session-id prefix (`cse_`/`session_` Claude, `ocs_` OpenCode, `cxs_` Codex, `kms_` Kimi, `vbs_` Vibe) everywhere a session is opened: sidebar, search, direct URL, notification.
* **Web UI: model picker for live agents** — shows the model the agent actually runs, lists that agent's own models, and switches it. The pick is applied at once (optimistic, rolled back with the server's reason on failure) and re-read when the turn ends. The user's local default model is never sent to a live agent, and the reasoning section is hidden for Claude relay agents (they ignore it).
* **Per-agent model catalog** — `GET /api/providers/:provider/models?sessionId=…` answers with what THAT live agent's own server offers (OpenCode `/config/providers`, Codex `model/list`, Kimi, Vibe) with each model's efforts. The host catalog was a different list: an agent logged in to DeepSeek offered models the host had never seen, and a host-only model would fail the agent's turn. Without `sessionId`, for local sessions and when the agent can't answer, the provider catalog is returned as before.
* **Web UI: `/clear` and `/compact` for live agents** — offered in the slash menu and sent to the agent instead of being run locally; the "Conversation cleared" / "Model set to …" notices the server emits are now rendered.
* **Web UI: files an agent hands over** — a file link in a live agent's chat outside its project root (a report in `/tmp`, an export elsewhere) answered 403 in the editor. Text files, images/PDF/media and downloads now fall back to the delivered-file endpoint, binary files get a Download button, and a refusal shows the server's reason.

### Bug Fixes

* **Slash menu ran the wrong command on a fast Enter** — typing `/clear` and Enter quickly executed the previously highlighted entry (`/help`); the command is now resolved from what was typed.
* **Answered questions showed "Skipped"** — a live agent's AskUserQuestion answer lives in the tool result, not the tool input; the card now reads it from there and shows "Waiting for your answer" while it is open.

## [1.37.44] — MyMu (2026-12-24)

### Features

* **Every agent can hand you a file** — `GET /api/projects/:projectId/delivered-file?path=…` now works for every harness (`cse_`/`session_` Claude, `ocs_` OpenCode, `cxs_` Codex, `kms_` Kimi, `vbs_` Vibe). A path is served when the agent itself handed it over in that session: a `SendUserFile` tool_use (as before) or its own assistant message text — a Markdown link target, a `file://` URL or a bare absolute / `~/` path (relative link targets anchored at the agent's cwd). User-authored text, tool output and reasoning never authorize. Paths named only in text are scoped tighter: regular files only (symlinks judged where they land), no hidden path segment outside the agent's own cwd (`~/.ssh`, `~/.vault`, `~/.config`, `.env`, `.git` …), nothing under `/proc /sys /dev /run /etc /boot /root /var`, no key/secret file names (`*.pem`, `*.key`, `id_rsa*`, `*secret*`, `*credential*` …), and the file must live in the same linux user's territory as the agent. Refusals are JSON `{error, reason}`: 403 `not_handed_over | sensitive_path | not_a_file | other_user`, 404 `gone | agent_not_found`. A Claude agent on another host is answered by the peer that owns it.

### Bug Fixes

* **delivered-file no longer 500s** — the cross-host fallback called `resolveSessionPeer` and `Readable` without importing them, so any request this host could not serve locally answered 500 `resolveSessionPeer is not defined` (every Codex/OpenCode/Kimi/Vibe request, and every cross-host Claude one). Content-Disposition now carries an RFC 5987 UTF-8 filename (a non-latin1 name used to throw).

## [1.37.43] — MyMu (2026-12-21)

### Security

* **Agent identity: per-publisher scoped tokens** — on a multi-tenant host one shared `RC_IDENTITY_TOKEN` let any publisher name any listed session, including another tenant's, and a bound name passes capture and per-user policy under that name. New scoped tokens from `RC_IDENTITY_TOKENS_FILE` (JSON, must be mode 0600) or inline `RC_IDENTITY_TOKENS`: `{"tokens":[{"label","token","names":[globs]}]}`, globs with `RC_AGENT_ALLOW` semantics. A scoped POST for a name outside its globs is refused (403 `name_out_of_scope`) and never stored; a scoped binding only applies to a session the publisher has claimed — the session's own relay title matched its globs at least once in this process — so a later retitle keeps it but another tenant's session can't be renamed or exposed (403 `session_claimed` once claimed by someone else). Bindings are stored per publisher, so a squatter can't displace the rightful one; a shared-token binding outranks scoped ones. `GET` with a scoped token lists only its own bindings; every binding now reports `publisher` and `applied`, POST reports `claimed`. Invalid config disables scoped tokens only (fail closed); config is re-read on change; `RC_IDENTITY_TOKEN` is unchanged and unrestricted.

## [1.37.42] — MyMu (2026-12-21)

### Features

* **Agent identity registry — live Claude agents keep their name** — a relay session used to be identified only by its title, which Claude Code rewrites on its own ("Asking a question" while a question card is open, auto-summaries), so a live agent could vanish or a dead same-titled session could answer for it. New `POST /api/agent-identity` (bearer `RC_IDENTITY_TOKEN`, no user login; unset = off, 503) takes `{name, session_id, …}` from an agent supervisor; while fresh (5 min TTL, `RC_IDENTITY_TTL_MS`, in memory) that session is named by the binding before capture policy, per-user allow/deny and dedup, and it wins its name over every session that merely carries the title (those stay reachable as other sessions). Bindings only apply to sessions in this server's own relay listing; no binding = the old title behaviour. `GET /api/agent-identity` lists fresh bindings with `listed`; agent projects in `/api/projects` carry `remoteNameSource: 'identity' | 'title'`.

## [1.37.41] — MyMu (2026-12-20)

### Bug Fixes

* **Vibe login status is honest** — `/api/providers/vibe/auth/status` reads the agent's `setup/status.hasApiKey`; a keyless agent (which still lists models) now reports `authenticated: false` with a reason.
* **"Needs you" push names Kimi's target** — Kimi approvals carry their file/command in a structured `display`; the push body now reads `Write: /path/file` / `Run: <command>` instead of the action label.
* **Web UI treats Kimi and Vibe agents as themselves** — the sidebar opens `kms_…` / `vbs_…` sessions with provider `kimi` / `vibe` (their own model picker and capabilities, a lettered logo badge instead of Claude's), and the composer's skills / effort calls for those providers answer cleanly (no skills; effort acknowledged and sent with each message) instead of 400.

## [1.37.40] — MyMu (2026-12-20)

### Features

* **Live Kimi Code agents (`kms_…`)** — new engine `server/remote-control/km-client.js` (+ `server/km-channel.js`) attaches to each agent's own `kimi web` server over KAP (REST `/api/v1/*` + `/api/v1/ws`, bearer token). Registration: `~/.cloudcli/kimi-agents/<name>.json` (0600) `{name, port, host, cwd, user, token | tokenFile, startedAt}`. Roster (leaf = newest session in the agent's cwd; running/awaiting), history (cached for offline), streaming, turn-complete push, approvals and questions (AskUserQuestion), abort, `/new` `/clear` `/compact` `/abort` `/help`. Model picks apply to the session at once (`applied: true`); model ids are Kimi's aliases (e.g. `kimi-code/k3`). A session held by the plain `kimi` TUI answers with a plain reason, never a takeover.
* **Live Mistral Vibe agents (`vbs_…`)** — `server/remote-control/vb-client.js` (+ `server/vb-channel.js`) through a new per-agent broker `scripts/vibe-agent-broker.mjs` (built-ins only) that owns `vibe-app-server`'s stdio, outlives MyMu restarts and serves one authenticated NDJSON JSON-RPC client. Registration: `~/.cloudcli/vibe-agents/<name>.json` (0600). Same feature set as Kimi; a keyless agent says so.
* **Provider routes for the live-only harnesses** — `/api/providers/{kimi,vibe}/models`, `/auth/status`, `/capabilities` and `/sessions/:id/active-model` (GET/POST) are served by a new live-harness service (no local Kimi/Vibe sessions yet; other provider routes still answer `UNSUPPORTED_PROVIDER`). `/api/providers/capabilities` lists both, with `permissionModes: ['default']` (a live agent's permission posture is its launch config).
* **"An agent is waiting on you" push (`needs_input`)** — every live agent (Claude relay, OpenCode, Codex, Kimi, Vibe) now pushes when it opens an approval or a question, to every MyMu user who opened or drove that session on this server (presence-suppressed for whoever is watching). Payload `kind: "needs_input"` top-level in APNs and in the UnifiedPush body, `aps.interruption-level: "time-sensitive"`, no collapse id (a later reply doesn't replace it). Body: the question, `Run: <command>`, `<Tool>: <file>`, or the tool. Local Claude approvals carry the same marker and body.

### Bug Fixes

* **Allow from an older app no longer runs a Claude agent's tool with empty input** — an Allow without `updatedInput` used to be answered with `{}`; it now answers with the input the agent asked with.

## [1.37.39] — MyMu (2026-12-19)

### Bug Fixes

* **Live OpenCode and Codex agents report the model they actually run** — `GET /api/providers/:provider/sessions/:id/active-model` on an `ocs_…` / `cxs_…` id no longer falls through to the catalog default (a DeepSeek agent read as `opencode/gpt-5.6-terra`). OpenCode: read from the agent's newest messages (assistant `providerID/modelID` → `model` = `modelId` = `'<providerID>/<modelID>'`, `source: 'agent'`; an unanswered prompt carrying a different model → `source: 'pending'`, `modelId: null`). Codex: the thread's own `model` (`thread/read`). Nothing known (unregistered agent, empty session, hidden from this user) → `model: null`, `modelId: null`, `source: 'unknown'` — never a catalog guess. `requestedModel` is ignored for these ids.
* **Model picks on live OpenCode and Codex agents** — `POST …/active-model` on an `ocs_…` / `cxs_…` id holds the pick for the agent's next turn (neither harness can switch out-of-band) and answers `source: 'pending', applied: false`; GET reports it as pending until the agent's messages/thread show it. The next send that carries no model of its own applies it (prompt_async `model` / turn/start `model` override). `'default'` drops a held pick and answers with what the agent runs. Hidden agents → 403, as for Claude agents.

## [1.37.38] — MyMu (2026-12-19)

### Bug Fixes

* **Push notifications for live OpenCode and Codex agents** — a turn you send to a live OpenCode (`ocs_…`) or Codex (`cxs_…`) agent now sends the same turn-complete push (APNs / UnifiedPush) as a Claude agent: once per driven turn, titled with the agent's roster name, with the reply preview, `provider` `opencode` / `codex`, `projectId` `remote:<session id>`, and the same presence suppression. The completion is observed on the session's frame stream (new `server/remote-control/turn-notify.js`), not the per-request socket, so it still fires after the app backgrounds and its socket is pruned. A failed or aborted turn sends nothing. Logged as `[push] opencode turn complete — notifying driver` / `[push] codex turn complete — notifying driver`.

## [1.37.37] — MyMu (2026-12-11)

### Security

* **Tenant delivery is scoped to the requesting account's own linux user** — the local-command hook now receives `RC_AGENT_LINUX_USER` (the linux user the requesting account maps to; unset for owners/unmapped accounts, and an inherited value is always dropped) for both typed prompts and `/clear`. The reference hook `scripts/local-command-dtach.sh` replaces 1.37.36's group scan: when its own socket is missing it checks ONLY `/run/user/<that user's uid>/<agent>.sock`, and only if the user matches `^[a-z_][a-z0-9_-]{0,31}$`, is not the runner, and is a member of `DTACH_TENANT_GROUP`; delivery runs as that user via `sudo -n -u`. A user whose own agent is down can no longer reach another tenant's same-named terminal. Args, stdin and exit codes unchanged.

## [1.37.36] — MyMu (2026-12-11)

### Bug Fixes

* **Typed delivery reaches agents of other tenants on the same host** — on a shared host (box) the MyMu service user (bti) only found dtach sockets in its own runtime dir, so prompts to agents run by another linux user (e.g. quotomate, uid 1012) fell back to the relay and arrived as "Another Claude session sent a message…", and `/clear` failed. The reference hook `scripts/local-command-dtach.sh` now, when `DTACH_TENANT_GROUP` is set, looks for `/run/user/<uid>/<agent>.sock` under each member of that group via passwordless `sudo -n -u <member>` and delivers as that member (exactly one owned live socket, else exit 3). Hook contract (args, stdin, exit codes) unchanged.
* **Relay fallbacks are logged** — every time a prompt to a live agent is relayed instead of typed, the server logs `[rc-typed] relaying prompt instead of typing it` with the session, agent and reason (hook exit code + its stderr line), so a peer-wrapped delivery no longer looks like success in the logs.

## [1.37.35] — MyMu (2026-11-25)

### Features

* **Prompts to live agents arrive as the person, not a peer** — text-only messages sent from the web/phone to a live (`cse_`) agent are typed into the agent's own terminal through `RC_LOCAL_COMMAND_HOOK <agent> <cwd> --send` (prompt on stdin), so the CLI records them with human origin instead of wrapping them as "Another Claude session sent a message…". The relay is used instead when typing doesn't apply: no hook, hook exit 2/3 or spawn error, an open permission dialog, a prompt over 64 KiB, an offline agent, or image content blocks. Hook exit 4 or a timeout is reported as an error and never relayed on top (no double send). A leading `/` or `!` is defused; `/clear` and `/model x` keep their own routes. Pasted text recorded as `<pasted_content>` is shown as written, and clients match the echo on canonical text (NFC, invisible characters dropped, whitespace collapsed). Reference hook: `scripts/local-command-dtach.sh`.

## [1.37.29] — MyMu (2026-11-04)

### Features

* **Android push via UnifiedPush (no Firebase)** — `POST /api/push/register` with `{ deviceToken: <https endpoint URL>, platform: "android-up", appVersion }` stores the endpoint under a new `unifiedpush` channel in `notification_channel_endpoints` (https only, max 1024 chars). `DELETE /api/push/register` and `GET /api/push/registrations` now cover both APNs and UnifiedPush (registrations carry a `channel` field). Every event that reaches APNs, including live-agent turn completion, is also sent by `POST <endpointUrl>` with JSON `{title, body, sessionId, projectId, collapseId}`, using a 10 s timeout, the same presence suppression, and pruning of the endpoint on 404/410. APNs delivery is unchanged.

## [1.37.23] — MyMu (2026-09-14)

### Features

* **QR-card auto-login deep link** — opening `/#autologin?u=<user>&p=<base64url password>` signs the user straight in, so a non-technical tenant user can be onboarded with a single QR code that carries server + credentials. The credentials travel in the URL fragment only (never sent to the server, never in access logs) and the fragment is scrubbed from the address bar before the login request fires, so it survives in neither browser history nor a copy-pasted URL. A failed attempt falls back to the normal login form with the username prefilled and the standard error shown. Client-side only — no server or API change.

## [1.37.22] — MyMu (2026-09-13)

### Bug Fixes

* **iOS turn-completion push now actually fires for live agents** — the first real-device E2E of 1.37.21 produced no push. Root cause: the completion observer was attached to the driver's per-request websocket writer, but that writer is exactly what dies when the app backgrounds — the one moment a push is wanted. Two failure modes resulted: if the turn completed after the server heartbeat had terminated the (silent, backgrounded) socket, the writer was already pruned from the relay's subscriber set and the observer never saw the terminal `complete`; if the turn completed while the socket was still nominally open, presence-suppression (which also keys off the socket) ate the push. Either way, nothing was delivered.
  * **Completion is now observed at the session level, not on a GUI socket** — the relay engine (`rc-client`) accumulates the assistant reply and fires the turn-completion notify from the session frame stream via a callback supplied by `rc-channel`, so it fires even when no app socket is still attached.
  * **Presence has a liveness bound** — a subscribed socket only suppresses pushes while it shows client activity (message/ping/pong) within `PRESENCE_TTL_MS` (default 60s, 30s floor). A backgrounded/suspended app goes silent and stops suppressing, instead of holding suppression until its TCP connection is finally torn down.
  * **Optional instant release** — clients may send `presence.release` on entering the background to drop their presence immediately (without closing the socket); the TTL and socket-close paths still cover clients that don't.
  * **Diagnostic logging** — every decision point on the push path now logs under a greppable `[push]` prefix: notify invoked, presence-suppressed, event/pref/dedupe drops, APNs channel disabled, no registrations, and Apple's per-token response.

## [1.37.21] — MyMu (2026-09-13)

### Features

* **iOS push notifications when an agent finishes a reply** — the app can now register a device for Apple Push Notifications (`POST /api/push/register`), and when a live agent completes a turn while you are not watching that conversation, the phone receives a WhatsApp-style push with the agent's name as the title and a ~140-character preview of its reply; tapping it deep-links into the conversation (`sessionId`/`projectId` in the payload). Built on the existing channel-based notification stack: device tokens live in `notification_channel_endpoints` under a new `apns` channel, gated by the per-user notification preferences and the standard dedupe window.
  * **No buzz for the chat you already have open** — a push is suppressed while the user holds a live websocket subscribed to that session; it fires only once the app is backgrounded (socket dropped).
  * **Turn-completion pushes are APNs-only** — existing web-push/desktop subscribers see no new behaviour; local (non-relay) runs keep their existing multi-channel `run.stopped` notification.
  * **The push title names the agent** (resolved from the remote-control roster) rather than the generic provider label.
  * **Dependency-free sender** — ES256 provider JWT via `node:crypto`, HTTP/2 delivery via `node:http2`, no third-party libraries. The whole feature is **inert** unless `APNS_KEY_PATH`/`APNS_KEY_ID`/`APNS_TEAM_ID` are all present and the `.p8` is readable, so hosts without a key are unaffected. Dead tokens (Apple `410`/`Unregistered`/`DeviceTokenNotForTopic`) are pruned automatically.
  * **Per-device APNs environment** — production-first (TestFlight), with an automatic one-shot retry against the sandbox gateway when Apple reports `BadDeviceToken` (dev/debug builds), so both build types work against one server without an environment field in the registration.

## [1.37.19] — MyMu (2026-09-05)

### Bug Fixes

* **An expired Claude login now says so, instead of "the relay rejected it — please try again"** — when the host's `~/.claude/.credentials.json` OAuth access token expires, every relay send returns `401 authentication_error: "OAuth access token has expired"`. The send path treated that like any other failure: it burned all `RC_SEND_MAX_PASSES` retries with backoff (which can never succeed — only re-authenticating fixes it) and then told the user to try again, advice guaranteed to fail. An expired token is now recognised as definitive, alongside the existing 409 "not active" case: the retries are skipped and the message names the host and the actual fix ("The Claude login on this host (`<hostname>`) has expired… run `claude` on that machine, then send again — no restart needed"). Credentials are re-read from disk on every send, so a re-auth genuinely does take effect with no restart.
  * Deliberately matched on the **expiry body**, not on the bare status — the relay does hand out transient 401s for tokens it accepts moments later, and those keep their full retry budget.
  * Multi-account (`RC_ACCOUNTS`) deployments are unaffected when only one login is stale: an expired account is skipped and the send still goes out via a healthy one. Only when every account in the try-order is expired is the send reported as definitively blocked.

## [1.37.18] — MyMu (2026-09-02)

### Fixes

* **Long conversations could not be scrolled up** — opening an agent with a long history (most visible on the busiest agents) left the messages pane apparently unscrollable: earlier messages were present but unreachable, revealed only by zooming the browser out. Root cause was **not** the flex/height layout chain (verified bounded end-to-end even at 130k px of content) but `content-visibility: auto` + `contain-intrinsic-size` on `.chat-message` in `src/index.css`. Chat messages vary wildly in height, so the fixed intrinsic-size estimate inflated `scrollHeight` for off-screen messages; as each message rendered on scroll-up, `scrollHeight` collapsed (~37% on a 597-message session, worse the longer the conversation), and scroll anchoring fought the shrink so upward scrolling never made progress. Removed the `content-visibility`/`contain-intrinsic-size` declarations (kept `contain: layout style paint`, which does not add size containment); `scrollHeight` is now stable and scroll-to-top works. The inherited optimization arrived from an upstream commit; message windowing already limits DOM node counts for the common case.

## [1.37.17] — MyMu (2026-09-01)

### New Features

* **Per-user agent block-list (F10)** — a new `users.agent_deny` column names agents an account may **not** see, as comma/space-separated globs (same syntax as `agent_allow`). It is the negative counterpart of the existing allow-list, which is allow-only: expressing "everything except one agent" previously meant enumerating every agent by hand, so each newly created agent silently went invisible until someone edited the DB. With `agent_deny` the account keeps its auto-derived `<user>,<user>-*` scope — new agents keep appearing — and just names the exception.
  * **Deny wins over everything**: the allow-list, the linux-user path-ownership rule, and `account_owner`. The path rule mattered here — an agent's own workspace lives under its owner's home (`/home/bti/…/bti-wael`), so a name-based allow-list could never have hidden it from a user mapped to that linux user.
  * **Enforced server-side, not UI-only**: the block is applied in the remote-agent list (and therefore in `isAgentCaptureAllowed`, which gates drive/subscribe/history/file access for live agents), the local project list, transcript reads, the file browser, the realtime session-push per socket, and the local spawn cwd check. A hand-crafted request for a blocked agent is refused, not merely hidden.
  * Independent of `account_owner`, matching F8's reasoning — a block set on an operator account still applies. Accounts with no `agent_deny` (the common case) are entirely unaffected. Distinct from the existing "hide agent from my view" preference, which is self-service and reversible by the user.

### Bug Fixes

* **Local project file browsing no longer 500s** — `remote-files.js` called `currentAgentAllow()`, `isNameAllowedForUser()`, `currentLinuxUser()` and `isPathOwnedByLinuxUser()` in `resolveProjectRootById()` without importing any of them, so every file-tree / file-read / file-write request for a **local** (non-live-agent) project threw `ReferenceError: currentAgentAllow is not defined` → HTTP 500. Live-agent projects took an earlier return and were unaffected, which is why the 1.37.14 verification (remote file tree) did not catch it. Same class as the two latent import bugs fixed in 1.37.14 — plain `.js`, so `tsc` never saw it. Verified before/after: pre-fix build returns `500 {"error":"currentAgentAllow is not defined"}`, post-fix returns `200`.

## [1.37.16] — MyMu (2026-08-30)

### New Features

* **Composer controls now drive live agents** — the model picker (and reasoning effort where the harness has it) works on live-agent conversations exactly like on normal ones. The frontend is unchanged; the backend translates the pick per harness:
  * **Codex agents** — `model` and `effort` ride the app-server's per-turn overrides (`turn/start`), which persist for subsequent turns.
  * **OpenCode agents** — the pick is split into `model: {providerID, modelID}` and effort maps to the model `variant`, sent in the same `prompt_async` call as the message (schema verified against opencode 1.18).
  * **Claude relay agents** — the relay protocol has no per-message model field, so a changed pick is applied by driving the agent's own `/model <value>` command before the message (deduped per session; a manually typed `/model` updates the memo instead). Approval/permission posture is deliberately NOT remotely overridable — an agent's sandbox belongs to its own launch config.
  * Picking `default` (or nothing) leaves the agent's own setting alone in all three harnesses.
* **Model block-list (F8) now covers live agents** — an explicit composer pick of a denied model on a live-agent conversation is refused server-side (`MODEL_NOT_ALLOWED`) before anything reaches the agent, closing the gap where relay sessions bypassed the per-user block-list.

## [1.37.15] — MyMu (2026-08-30)

### Bug Fixes

* **Wrong password now actually says so** — a failed login answers through the global error handler with the structured body `{ success:false, error:{ code, message } }`, but the login screen's error resolver predated that envelope and returned the inner error **object** instead of its message, so the alert rendered garbage instead of "Invalid username or password". The resolver now routes through the shared `readError` chokepoint (never an object, never blank) and also surfaces the machine code.
* **Login failures are translated** — the locale files always had `invalidCredentials` / `requiredFields` / `networkError` strings in all 11 languages, but the login form never used them: whatever English text the server sent was shown verbatim. Known failure codes (`AUTH_INVALID_CREDENTIALS`, `AUTH_CREDENTIALS_REQUIRED`, `NETWORK_ERROR`, …) now map to the user's language, with the raw server message kept as fallback for unknown codes.
* **Session expiry explains itself** — being bounced back to the login screen now shows a calm amber notice instead of a red error, and distinguishes the two server reasons carried in `X-Auth-Error`: "Your session expired. Please sign in again." (token aged out) vs "You were signed out. Please sign in again." (token invalidated — e.g. secret rotated or user removed). Previously both collapsed into one hard-coded English string styled like a user mistake. New `sessionExpired` / `signedOut` / `statusCheckFailed` strings in all 11 locales.

## [1.37.14] — MyMu (2026-08-29)

### Bug Fixes

* **File tree + delivered files no longer 500 on live-agent (remote) projects** — `remote-files.js` called `outboundFederationEnabled()` without importing it, so `shouldFederateRemote()` threw `ReferenceError: outboundFederationEnabled is not defined` for any `remote:` project on a federation-configured host (repeated `File tree error` / `Error serving delivered file` in the logs). The function was exported from `federation.js` but missing from the import list. These are plain `.js` files that `tsc` does not type-check, so the build never caught it. Now imported.
* **Slash-command menu no longer throws** — `POST /api/commands/list` read `process.env.MYMU_SHOW_BUILTIN_COMMANDS`, but inside `createCommandsRouter` the identifier `process` is deliberately shadowed by an injected runtime adapter (`uptime`/`memoryUsage`/`version`/`platform`/`pid` — no `.env`), so `process.env` was `undefined` → `TypeError: Cannot read properties of undefined`. The file is `@ts-nocheck`, so `tsc` did not catch it. Now reads the real Node global via `globalThis.process.env`.

## [1.37.13] — MyMu (2026-08-29)

### New Features

* **Live Codex agents (F9)** — attach to running Codex agents exactly like Claude relay and OpenCode agents, with the unchanged frontend: agents launched via `scripts/cx-agent-launch.sh` (stock `codex app-server` + a registration file) appear in the live roster with online/running state, stream token deltas in real time, and can be driven from the chat — send, abort, command/file-change approval prompts answered from the UI, file attachments landing as real files on the agent's host, and built-in slash commands (`/new`, `/clear`, `/compact`, `/abort`, `/help`). Offline history is served from a MyMu-side item cache, so dead agents keep their transcripts. Approvals arriving while nobody watches the session are declined, never auto-accepted. Verified on codex-cli 0.144 and 0.146 (both history protocol generations handled).
* **WhatsApp-style chat timestamps** — message times show "Just now" / "N mins ago" / "N hours ago" for today, "Yesterday 14:32", weekday + time within the last week, and full date + time beyond; locale-aware, refreshed by a single shared minute ticker.
* **Per-tenant agent registries** — the live roster also surfaces OpenCode/Codex agents registered under each mapped linux user's own `~/.cloudcli`, not just the service user's.

### Upstream

* Merged upstream v1.37.2: recent-conversation infrastructure, paginated session history with bandwidth fixes, custom provider-model CRUD, file-tree drag-drop upload + error surfacing, Codex SDK 0.146, transcript search by provider session id, and assorted fixes. All MyMu features (F1–F9) re-verified after the merge.

## [1.37.10] — MyMu (2026-08-21)

### New Features

* **Per-user model block-list (F8)** — the operator can bar specific models for a given account. Blocked models disappear from that user's composer model picker and are rejected server-side at send time (before any run starts, so no tokens are spent) — the restriction is never UI-only, and it also catches a session already set to a now-blocked model. Opt-in per account via the `users.model_deny` column (comma/space-separated model values); independent of operator status, so a block set on an `account_owner` still applies. Live relay/OpenCode sessions are unaffected (their model is chosen on the agent's own host).

## [1.37.7] — MyMu (2026-08-15)

### New Features

* **Live OpenCode agents (F7)** — attach to running OpenCode agents exactly like Claude relay agents, with the unchanged frontend: agents launched via `scripts/oc-agent-launch.sh` (stock `opencode serve` + a registration file) appear in the live roster with online/running state, stream their transcripts in real time, and can be driven from the chat — send, abort, tool-permission prompts answered from the UI, file attachments landing as real files on the agent's host, and slash commands (`/new`, `/clear`, `/compact`, `/abort`, `/help`, plus every command registered on the agent's server). Offline history is served from a MyMu-side event cache, so dead agents keep their transcripts. Nothing is added to opencode or the tenant; launch-time registration is the only requirement.

### Bug Fixes

* live-agent streams deduplicate subscriber writers by underlying socket (repeated sends no longer multiply streamed tokens)
* empty live-agent conversations no longer show the provider-selection screen


## [1.37.2](https://github.com/siteboon/claudecodeui/compare/v1.37.1...v1.37.2) (2026-08-18)

### Bug Fixes

* improve chat view and resolve bandwidth issue ([#1153](https://github.com/siteboon/claudecodeui/issues/1153)) ([0a2ad34](https://github.com/siteboon/claudecodeui/commit/0a2ad34365b7f01dcd01b87fe3f856844c0dc531))
* introduce fallback for update build failures ([0d51774](https://github.com/siteboon/claudecodeui/commit/0d5177491215c1c2a53ad23a30f7deec8de2e1af))

## [1.37.1](https://github.com/siteboon/claudecodeui/compare/v1.37.0...v1.37.1) (2026-08-13)

### New Features

* add provider session ID copy actions ([#1040](https://github.com/siteboon/claudecodeui/issues/1040)) ([428b105](https://github.com/siteboon/claudecodeui/commit/428b1052be3bb28611d2ef3fcd29cec5a9ca1397))
* **i18n:** add complete Spanish (es) translation ([#1090](https://github.com/siteboon/claudecodeui/issues/1090)) ([5fa87dd](https://github.com/siteboon/claudecodeui/commit/5fa87ddaf7c1c06c33c34f48a462743aa3877edf))
* **i18n:** complete Korean (ko) translation ([#997](https://github.com/siteboon/claudecodeui/issues/997)) ([59472c0](https://github.com/siteboon/claudecodeui/commit/59472c075eb2f28a48df9d9eff659ad823d31bd2))
* **plugins:** recommend Codex Usage plugin ([#1114](https://github.com/siteboon/claudecodeui/issues/1114)) ([ca92373](https://github.com/siteboon/claudecodeui/commit/ca92373dfead92f7f777093e72e9a118a97ff97a))
* **sidebar:** add recent conversation feed ([#1041](https://github.com/siteboon/claudecodeui/issues/1041)) ([015e892](https://github.com/siteboon/claudecodeui/commit/015e892c75e29b1771399691dbca3c8b466fa0b1))

### Bug Fixes

* **claude:** remove dead CLAUDE_CODE_STREAM_CLOSE_TIMEOUT workaround ([#1115](https://github.com/siteboon/claudecodeui/issues/1115)) ([ef3f798](https://github.com/siteboon/claudecodeui/commit/ef3f7980db15c89761c3a1aad8b608fff33789ad))
* don't recurse into system directories when building file trees ([#1074](https://github.com/siteboon/claudecodeui/issues/1074)) ([753a8c0](https://github.com/siteboon/claudecodeui/commit/753a8c0422685bafd4e878c44726f727357a3fb5))
* resolve @/ path aliases so the server test suite can load ([#1084](https://github.com/siteboon/claudecodeui/issues/1084)) ([74d3f8f](https://github.com/siteboon/claudecodeui/commit/74d3f8ffff6f315d2f2ceb240512aeb2d8b40464))
* **search:** match Claude transcripts by provider_session_id ([#1078](https://github.com/siteboon/claudecodeui/issues/1078)) ([9507694](https://github.com/siteboon/claudecodeui/commit/95076941533dc14f04d83917e1e7c04229e664c1))
* tolerate client clock skew before treating an auth token as expired ([#1085](https://github.com/siteboon/claudecodeui/issues/1085)) ([f0dca2d](https://github.com/siteboon/claudecodeui/commit/f0dca2d5e79c225f599e697bf9b55e839b152b78))
* update stale Sonnet 4.6 labels to Sonnet 5 in the Claude model picker ([#1036](https://github.com/siteboon/claudecodeui/issues/1036)) ([c2408f0](https://github.com/siteboon/claudecodeui/commit/c2408f0fc331fb267fdc9def954e55f71d019302))

## [1.37.0](https://github.com/siteboon/claudecodeui/compare/v1.36.3...v1.37.0) (2026-07-29)

### New Features

* numerous bugfixes and features ([#1037](https://github.com/siteboon/claudecodeui/issues/1037)) ([06e7ee9](https://github.com/siteboon/claudecodeui/commit/06e7ee9fb8c6afd1066566e8dc0e2c0c853a4990))

### Bug Fixes

* check CLAUDE_CODE_OAUTH_TOKEN in checkCredentials() ([#979](https://github.com/siteboon/claudecodeui/issues/979)) ([75ff8a5](https://github.com/siteboon/claudecodeui/commit/75ff8a5dcd0d63dced4c662bbf9433d7515d09da))

## [1.36.3](https://github.com/siteboon/claudecodeui/compare/v1.36.2...v1.36.3) (2026-07-15)

### Bug Fixes

* codex subagents should not appear in the sidebar ([283b558](https://github.com/siteboon/claudecodeui/commit/283b5586d2a6704d93ab7d0627ee947f8fef9809))
* remove node_env from electron ([f2a95d6](https://github.com/siteboon/claudecodeui/commit/f2a95d64982c3372abfb9ff144244c2383476bd3))

### Maintenance

* refresh better-sqlite3 lock ([#1027](https://github.com/siteboon/claudecodeui/issues/1027)) ([31645e3](https://github.com/siteboon/claudecodeui/commit/31645e3fdc63857d9970eae8abef8ecbc5122796))

## [1.36.2](https://github.com/siteboon/claudecodeui/compare/v1.36.1...v1.36.2) (2026-07-14)

### Bug Fixes

* bump @openai/codex-sdk to ^0.144.0 to support newer Codex models ([#1001](https://github.com/siteboon/claudecodeui/issues/1001)) ([038d960](https://github.com/siteboon/claudecodeui/commit/038d960c75b547f111751a39f28689ac66fca76d))
* harden docker cloudcli install ([123d244](https://github.com/siteboon/claudecodeui/commit/123d244a5143c3954d2f1c54240a5e683ca74a4e))
* validate X-Refreshed-Token before storing it as the auth token ([#971](https://github.com/siteboon/claudecodeui/issues/971)) ([5884573](https://github.com/siteboon/claudecodeui/commit/5884573a6975f53381759a28280afd9c8bb332c4))

## [1.36.1](https://github.com/siteboon/claudecodeui/compare/v1.36.0...v1.36.1) (2026-07-08)

### New Features

* **redesign:** skills and MCP action controls in settings ([#942](https://github.com/siteboon/claudecodeui/issues/942)) ([41e0d30](https://github.com/siteboon/claudecodeui/commit/41e0d309e06edda14abc6912ade5c2f9d4a90984))

## [](https://github.com/siteboon/claudecodeui/compare/v1.35.1...vnull) (2026-07-03)

### New Features

* add Claude and Codex effort controls ([#943](https://github.com/siteboon/claudecodeui/issues/943)) ([d272922](https://github.com/siteboon/claudecodeui/commit/d272922d87e4ee74bf8b0fdeac83b2c1e77973f3))

## [1.35.1](https://github.com/siteboon/claudecodeui/compare/v1.35.0...v1.35.1) (2026-07-01)

### Bug Fixes

* preview video on new tab ([#933](https://github.com/siteboon/claudecodeui/issues/933)) ([2ebe64f](https://github.com/siteboon/claudecodeui/commit/2ebe64f21874f45f6c8747310be874ae7342c61c))
* remove obsolete semantic helper release jobs ([1e16f1f](https://github.com/siteboon/claudecodeui/commit/1e16f1f0854e347aa333434638d64f2b167d9a9d))
* resolve mobile shell issues ([#923](https://github.com/siteboon/claudecodeui/issues/923)) ([b6cf333](https://github.com/siteboon/claudecodeui/commit/b6cf33308da996f8169580a4b5b74e3c5f38e447))

### Maintenance

* remove computer use ([6761f31](https://github.com/siteboon/claudecodeui/commit/6761f31a56fe82d82c7e0c079b4891e7d5a81817))

## [1.35.0](https://github.com/siteboon/claudecodeui/compare/v1.34.0...v1.35.0) (2026-06-29)

### New Features

* add Electron desktop app ([97c9b67](https://github.com/siteboon/claudecodeui/commit/97c9b67bfc2d803560cd1559a4e79eea9731c7b5))
* **chat:** derive activity indicator from per-session state and unify provider lifecycle events ([afc717e](https://github.com/siteboon/claudecodeui/commit/afc717e69e67f53173c30d2230722236f9180d39))
* **chat:** unify session gateway with stable IDs and a single WS protocol ([f5eac2e](https://github.com/siteboon/claudecodeui/commit/f5eac2ec12c8575bf80202fafe807d9e04720105))
* **i18n:** add French (fr) locale ([#878](https://github.com/siteboon/claudecodeui/issues/878)) ([f319d2c](https://github.com/siteboon/claudecodeui/commit/f319d2cf8d61452deaf6adf345494dd3e6898284))
* play sound for pending tool requests ([#918](https://github.com/siteboon/claudecodeui/issues/918)) ([c947eaa](https://github.com/siteboon/claudecodeui/commit/c947eaaee5fbc959563efb917f4ec7c88847dd6b))
* render changelog as markdown in version upgrade modal ([6a53c31](https://github.com/siteboon/claudecodeui/commit/6a53c31e907fffa79320997c27f99660c946b4a6))
* **sidebar:** improve running session state tracking ([591b18e](https://github.com/siteboon/claudecodeui/commit/591b18e9e343fda23affe100a53911f76aaa8f57))
* **skills:** add provider skill management ([#909](https://github.com/siteboon/claudecodeui/issues/909)) ([c5fe127](https://github.com/siteboon/claudecodeui/commit/c5fe127958d830eee19d008d8634c0e7d77fe1b9))
* **version:** warn when the server was updated but not restarted ([#898](https://github.com/siteboon/claudecodeui/issues/898)) ([f6326c8](https://github.com/siteboon/claudecodeui/commit/f6326c8082dfbe8a65dcdb836d3e71c635594c26))

### Bug Fixes

* changes provider logos to svg for fast load ([7bed675](https://github.com/siteboon/claudecodeui/commit/7bed675ad5fd1ecf7912d1a04afe9db5b1032823))
* **chat:** prevent chat interface crash on malformed AskUserQuestion payload ([#920](https://github.com/siteboon/claudecodeui/issues/920)) ([ed4ae31](https://github.com/siteboon/claudecodeui/commit/ed4ae3114aafc1d4ecb0b621eaf9d3b26dbca5b1))
* **chat:** prevent normalizeInlineCodeFences from breaking adjacent fenced code blocks ([#903](https://github.com/siteboon/claudecodeui/issues/903)) ([4712431](https://github.com/siteboon/claudecodeui/commit/4712431be81718dfb559ef43d7d7d5315bf4e01a))
* **chat:** sort messages appropriately ([123ae31](https://github.com/siteboon/claudecodeui/commit/123ae310207fe5969c3b313f62b9dee27e5d7489))
* **claude-sync:** skip subagent transcripts to prevent main session corruption ([#854](https://github.com/siteboon/claudecodeui/issues/854)) ([a12ca8e](https://github.com/siteboon/claudecodeui/commit/a12ca8eed373ef56cd37fbdd097845eaab34dee9))
* correct notification session id ([881e72d](https://github.com/siteboon/claudecodeui/commit/881e72d4a00ec9c1a5e1ae4799bffa900f27c1f8))
* create one unified function for frontend session processing ([677d330](https://github.com/siteboon/claudecodeui/commit/677d330981ef29a856f09e62b9f69bac0fa580d4))
* **i18n:** add missing sidebar message keys to all locales ([#896](https://github.com/siteboon/claudecodeui/issues/896)) ([7ca3556](https://github.com/siteboon/claudecodeui/commit/7ca355651f0a805965bc27af3d75def626c5fb96))
* keep running-session polling active ([39b0473](https://github.com/siteboon/claudecodeui/commit/39b0473e38201c29ff1e5388946452d2eed44527))
* normalize project session payloads ([d0adddb](https://github.com/siteboon/claudecodeui/commit/d0adddbbdafecfd5713a8ac5b95c87a8f7fc54f8))
* **opencode:** bind watcher sessions to app rows early ([5b9adbb](https://github.com/siteboon/claudecodeui/commit/5b9adbbdee8561439a27ad90744388225823427b))
* **opencode:** pass workspace dir explicitly ([416a737](https://github.com/siteboon/claudecodeui/commit/416a737d76e654d2fc649206c2b921a7db150775))
* recover pending permission requests ([56b2e14](https://github.com/siteboon/claudecodeui/commit/56b2e1405967c50301d0c773567349763edc8560))
* remove provider specific token usage calculator ([2abb456](https://github.com/siteboon/claudecodeui/commit/2abb45636b5e1109733cfa58c8ab92fd4c812165))
* resolve session provider on backend reads ([9fb2d91](https://github.com/siteboon/claudecodeui/commit/9fb2d91b26bef9579337d953a29718802c466fed))
* **sessions:** canonicalize sidebar ids and timestamps ([3bbb42c](https://github.com/siteboon/claudecodeui/commit/3bbb42c23324c3cbb5587f2bcab09b1dc23086a8))
* **shell:** prioritize user npm binaries ([#913](https://github.com/siteboon/claudecodeui/issues/913)) ([4a503b1](https://github.com/siteboon/claudecodeui/commit/4a503b1dc87ff58821670c8bfb1d8a8c1dab2bcf))
* **shell:** use correct session id ([89f0524](https://github.com/siteboon/claudecodeui/commit/89f05247eddec4fe53bd1616c6a5563e3ae2427a))
* **sidebar:** align session status controls across layouts ([1b336e9](https://github.com/siteboon/claudecodeui/commit/1b336e9aa9d2cccf0676d852815d9ba613ac04d2))
* upgrade gemini logo ([9cb2afd](https://github.com/siteboon/claudecodeui/commit/9cb2afd67eb25a4f869b88abcf86f7748b2b6d71))
* voice tts format settings ([#919](https://github.com/siteboon/claudecodeui/issues/919)) ([591e8e7](https://github.com/siteboon/claudecodeui/commit/591e8e7642589b0584f9b29b46b881aaab54624e))

### Documentation

* update available plugin readmes ([f549bd9](https://github.com/siteboon/claudecodeui/commit/f549bd99e7106362a27cf4ccee6e9d434b8b5363))
* update session activity guard comment ([e23e6af](https://github.com/siteboon/claudecodeui/commit/e23e6af06a44cc4b016df5778984602d49e52629))

### Maintenance

* add github issues board plugin ([21b0f14](https://github.com/siteboon/claudecodeui/commit/21b0f14e7a86f257c65484742c43b9f85152b32c))
* add more plugins list ([bc34085](https://github.com/siteboon/claudecodeui/commit/bc34085af9912da8d8592881a5845cff84a53f7d))
* move tests to appropriate folder ([d7a38a5](https://github.com/siteboon/claudecodeui/commit/d7a38a567a5e9039935353a886310b3c32b25a79))
* move tests to appropriate folder ([c6c153e](https://github.com/siteboon/claudecodeui/commit/c6c153e7f2a60572b08d687b59f010b4ad4f5d72))
* remove a log ([00e526b](https://github.com/siteboon/claudecodeui/commit/00e526b6e90ee0baf09ebf48873bc10824ab80ba))
* remove unused modelConstants from the project ([92de0ed](https://github.com/siteboon/claudecodeui/commit/92de0ed6137bf4571056deb3b930cc9fd22e2a08))
* upgrade gemini models ([3d94821](https://github.com/siteboon/claudecodeui/commit/3d948217ef3084e764171ebc5dda55f663150b2c))

## [](https://github.com/siteboon/claudecodeui/compare/v1.33.3...vnull) (2026-06-09)

### New Features

* adding Fable 5 in claude code ([ce327b6](https://github.com/siteboon/claudecodeui/commit/ce327b6fa9329aa3e9a3a1da7225ca01d3b06ac5))

## [1.33.3](https://github.com/siteboon/claudecodeui/compare/v1.33.2...v1.33.3) (2026-06-09)

### New Features

* add file tree upload progress ([c235b05](https://github.com/siteboon/claudecodeui/commit/c235b05e1d3b626667dba4043b685512e3cd3d5d))
* signal when chat runs complete ([d70dc07](https://github.com/siteboon/claudecodeui/commit/d70dc077bfbbfcf2ff4fa5514fabf7b4485861fa))

### Bug Fixes

* address notification review feedback ([602e6ad](https://github.com/siteboon/claudecodeui/commit/602e6ad4acba612a7ea66fb3bc7485054f5675ee))
* align prism plugin name and id with manifest.json ([ca8fd0e](https://github.com/siteboon/claudecodeui/commit/ca8fd0ee235b6a3210157bd0d9af83024d4a2248))
* **chat:** re-anchor initial scroll across lazy content reflow ([33a4e72](https://github.com/siteboon/claudecodeui/commit/33a4e72ca4f84df60aadfc4ff3f3467d6f5ae948))
* keep editor toolbar in view on long unwrapped lines ([beae8c6](https://github.com/siteboon/claudecodeui/commit/beae8c6513daa7518b9de40d8bfde3bf08e7bc87))
* **sandbox:** prevent server SIGHUP on sbx exec exit ([#792](https://github.com/siteboon/claudecodeui/issues/792)) ([f4a1614](https://github.com/siteboon/claudecodeui/commit/f4a1614a0a4ab4b65e8368d5e4221f015cb7555d)), closes [#791](https://github.com/siteboon/claudecodeui/issues/791)
* slash command suggestions trigger at any / in input, not only at start ([#843](https://github.com/siteboon/claudecodeui/issues/843)) ([f7c0024](https://github.com/siteboon/claudecodeui/commit/f7c0024fe15057ad049c71e15e88adb482a4497f))
* update naming convention ([3cd8995](https://github.com/siteboon/claudecodeui/commit/3cd89956ba06f0fc3e17d349b0c50baab4012658))

### Maintenance

* add prism plugin ([01dbe2a](https://github.com/siteboon/claudecodeui/commit/01dbe2a8bfcb3b265995f01f905b218d5f576f7b))

## [1.33.2](https://github.com/siteboon/claudecodeui/compare/v1.33.1...v1.33.2) (2026-06-08)

### New Features

* **chat:** open cost modal from token usage ([f238050](https://github.com/siteboon/claudecodeui/commit/f238050b85c3b99a702a8635059735e1a3b3a4f4))
* **i18n:** add Traditional Chinese (zh-TW) locale ([#773](https://github.com/siteboon/claudecodeui/issues/773)) ([c21a9f4](https://github.com/siteboon/claudecodeui/commit/c21a9f45610eb1eeb650d8e6cf8650e798f77f6f))

### Bug Fixes

* do not show model description in chat view ([d638a89](https://github.com/siteboon/claudecodeui/commit/d638a8982c7f75b08fc7f65f01d6d54989c790d1))
* include Claude cache tokens in usage ([ed9cdf0](https://github.com/siteboon/claudecodeui/commit/ed9cdf01145fa0d063580bb76d30cfa7ee67af86))

## [1.33.1](https://github.com/siteboon/claudecodeui/compare/v1.33.0...v1.33.1) (2026-06-05)

### New Features

* **chat:** auto-detect text direction for RTL languages ([#729](https://github.com/siteboon/claudecodeui/issues/729)) ([fa9eaf5](https://github.com/siteboon/claudecodeui/commit/fa9eaf5573a6f870a19fb62ab430ffd87c466582))

### Bug Fixes

* file tree concurrency ([#828](https://github.com/siteboon/claudecodeui/issues/828)) ([ebb0e59](https://github.com/siteboon/claudecodeui/commit/ebb0e59e8023c0a8040d168a5adffb7102e80561))
* load claude models directly from provider ([cdcac18](https://github.com/siteboon/claudecodeui/commit/cdcac182d458a24908777568979c8e756f94428c))
* plugin svg icon sanitization ([#817](https://github.com/siteboon/claudecodeui/issues/817)) ([d9e9df1](https://github.com/siteboon/claudecodeui/commit/d9e9df183f462c88c3b60975eb8254faa9168717))
* recognize claude auth token env ([#818](https://github.com/siteboon/claudecodeui/issues/818)) ([43c33d5](https://github.com/siteboon/claudecodeui/commit/43c33d5cb1b41835dfe3bccd450c5a9c2441509b))
* redact websocket auth token in logs ([#827](https://github.com/siteboon/claudecodeui/issues/827)) ([14ddbc7](https://github.com/siteboon/claudecodeui/commit/14ddbc7c57a01da9fb65fd87d8588532b11833fa))
* remove thinking mode ([#835](https://github.com/siteboon/claudecodeui/issues/835)) ([2149b87](https://github.com/siteboon/claudecodeui/commit/2149b8776b7ebfec0eace413f4fc527ccb2324c0))
* **shell:** disconnect and restart buttons ([#831](https://github.com/siteboon/claudecodeui/issues/831)) ([ef2fd48](https://github.com/siteboon/claudecodeui/commit/ef2fd48b46452d4b9e2bf1f5e3c30fafe19f27f2))
* show Claude tool result errors ([bb8db58](https://github.com/siteboon/claudecodeui/commit/bb8db5815c2d20ee4fbfa02d14c886a56ef352e0))
* **vite:** proxy /plugin-ws WebSocket requests to the backend in dev ([#757](https://github.com/siteboon/claudecodeui/issues/757)) ([96b16b4](https://github.com/siteboon/claudecodeui/commit/96b16b42e4f807d04ec743a5a4117a37a3f5e0d9))
* **websocket:** add 30s server-side heartbeat to prevent proxy idle disconnects ([#770](https://github.com/siteboon/claudecodeui/issues/770)) ([2edfef2](https://github.com/siteboon/claudecodeui/commit/2edfef2e3f4271c29ae8670df9dd382a9eef7c3c)), closes [#769](https://github.com/siteboon/claudecodeui/issues/769)
* **websocket:** reset unmountedRef on each effect re-run so token refresh reconnects ([#721](https://github.com/siteboon/claudecodeui/issues/721)) ([f082cdc](https://github.com/siteboon/claudecodeui/commit/f082cdc63bd0de90f8b3da1df6071e91ab545831))

### Documentation

* add nginx subpath deployment template ([#820](https://github.com/siteboon/claudecodeui/issues/820)) ([3ec76b5](https://github.com/siteboon/claudecodeui/commit/3ec76b5bb15a13cec41056f4c9b9c425195022fa))

### Maintenance

* update Claude fallback models ([94785bf](https://github.com/siteboon/claudecodeui/commit/94785bfa579d1f39a2bee0f9dd0f09fd0243bc79))
* update package-lock.json ([c90b341](https://github.com/siteboon/claudecodeui/commit/c90b34108e86a3effdb5c6979ea7b1692d2b9da0))

## [](https://github.com/siteboon/claudecodeui/compare/v1.32.0...vnull) (2026-06-01)

### New Features

* add opencode support ([#762](https://github.com/siteboon/claudecodeui/issues/762)) ([374e9de](https://github.com/siteboon/claudecodeui/commit/374e9de71934c41ce2c19c796e35a19234b240ec))
* **sidebar:** tooltip for the active-session indicator dot ([#782](https://github.com/siteboon/claudecodeui/issues/782)) ([27e509a](https://github.com/siteboon/claudecodeui/commit/27e509a9b8bb25c35ae0abbda44c536e15c332c8))

### Bug Fixes

* **chat:** prevent double send on mobile by removing redundant submit handlers ([#719](https://github.com/siteboon/claudecodeui/issues/719)) ([dbc41dc](https://github.com/siteboon/claudecodeui/commit/dbc41dc91dbf1fb54f92f5536d64646b4e924f31))
* preserve WebSocket frame type in plugin proxy ([#594](https://github.com/siteboon/claudecodeui/issues/594)) ([36b860e](https://github.com/siteboon/claudecodeui/commit/36b860e322454df62ebf5309018590b596e6b913)), closes [CoderLuii/HolyClaude#11](https://github.com/CoderLuii/HolyClaude/issues/11)
* refine token usage reporting ([#807](https://github.com/siteboon/claudecodeui/issues/807)) ([38bf21d](https://github.com/siteboon/claudecodeui/commit/38bf21ddf554ed28676d86b5221c25adf6f07afd))
* refresh Claude auth status after login flow ([#617](https://github.com/siteboon/claudecodeui/issues/617)) ([1e125f3](https://github.com/siteboon/claudecodeui/commit/1e125f3db5248399cd50dc3d40b1f8f44cf7ccb6))
* **sidebar:** keep session rename input visible while editing ([#781](https://github.com/siteboon/claudecodeui/issues/781)) ([951f587](https://github.com/siteboon/claudecodeui/commit/951f58751c152fbbb3f8b3ce3c814c06c061de18))

### Styling

* fix project star button location by replacing folder icon ([#793](https://github.com/siteboon/claudecodeui/issues/793)) ([295bad9](https://github.com/siteboon/claudecodeui/commit/295bad9c006b669878cbf52940794f29f7370178))

## [1.32.0](https://github.com/siteboon/claudecodeui/compare/v1.31.5...v1.32.0) (2026-05-13)

### Bug Fixes

* add clarification on auto mode ([392c73b](https://github.com/siteboon/claudecodeui/commit/392c73b6933600ea8a589c5d4eff5f7b830f99c5))
* enhance regex to correctly parse wrapper file paths for claude.exe ([#741](https://github.com/siteboon/claudecodeui/issues/741)) ([beb0a50](https://github.com/siteboon/claudecodeui/commit/beb0a50413beddfb16f6b49103e1b6b80567cb90))

## [1.31.5](https://github.com/siteboon/claudecodeui/compare/v1.31.4...v1.31.5) (2026-04-30)

### New Features

* add auto mode to claude code ([3f71d49](https://github.com/siteboon/claudecodeui/commit/3f71d4932b05dfedcdf816e2a3d7d0cd69c4f566))

## [1.31.4](https://github.com/siteboon/claudecodeui/compare/v1.31.3...v1.31.4) (2026-04-30)

### Bug Fixes

* bump codex sdk to latest version ([658421c](https://github.com/siteboon/claudecodeui/commit/658421c1c44ec4eb58b69ec7b1844a9fba11a3f3))

## [1.31.3](https://github.com/siteboon/claudecodeui/compare/v1.31.2...v1.31.3) (2026-04-30)

## [1.31.2](https://github.com/siteboon/claudecodeui/compare/v1.31.0...v1.31.2) (2026-04-30)

### Bug Fixes

* migrations for new sqlite schema ([0753c04](https://github.com/siteboon/claudecodeui/commit/0753c047837dab17b86ae4453027e30b465870f8))

## [1.31.0](https://github.com/siteboon/claudecodeui/compare/v1.30.0...v1.31.0) (2026-04-30)

### Bug Fixes

* **/status:** use CLAUDE_MODELS.DEFAULT instead of stale 'claude-sonnet-4.5' fallback ([#723](https://github.com/siteboon/claudecodeui/issues/723)) ([b4a39c7](https://github.com/siteboon/claudecodeui/commit/b4a39c729710a6294c62eb742e99e05f3e3914e9))

## [1.30.0](https://github.com/siteboon/claudecodeui/compare/v1.29.5...v1.30.0) (2026-04-21)

### New Features

* **i18n:** add Italian language support ([#677](https://github.com/siteboon/claudecodeui/issues/677)) ([86b6545](https://github.com/siteboon/claudecodeui/commit/86b6545c3505475ac2de0cec75cc8f86ab22aceb))
* **i18n:** add Turkish (tr) language support ([#678](https://github.com/siteboon/claudecodeui/issues/678)) ([89b754d](https://github.com/siteboon/claudecodeui/commit/89b754d186b68f3df8aa439a2d535644406066f0)), closes [#384](https://github.com/siteboon/claudecodeui/issues/384) [#514](https://github.com/siteboon/claudecodeui/issues/514) [#525](https://github.com/siteboon/claudecodeui/issues/525) [#534](https://github.com/siteboon/claudecodeui/issues/534)
* introduce opus 4.7 ([#682](https://github.com/siteboon/claudecodeui/issues/682)) ([c5e55ad](https://github.com/siteboon/claudecodeui/commit/c5e55adc89d0316675f90a927aa40d115958ae9f))

### Bug Fixes

* iOS scrolling main chat area ([3969135](https://github.com/siteboon/claudecodeui/commit/3969135bd427fbf48f29bb3dbfedb47791ca78dc))
* migrate PlanDisplay raw params from native details to Collapsible primitive ([fc3504e](https://github.com/siteboon/claudecodeui/commit/fc3504eaed8ca7ed9214838d148ea385b8352c31))
* precise Claude SDK denial message detection in deriveToolStatus ([09dcea0](https://github.com/siteboon/claudecodeui/commit/09dcea05fbc8c208d931aa1f08618f0e8087392f))
* reduce size of permission mode button tap target and provider selector on  mobile ([457ca0d](https://github.com/siteboon/claudecodeui/commit/457ca0daabcaa8397f4375ee8aa2671336b648ff))
* small mobile respnosive fixes ([25820ed](https://github.com/siteboon/claudecodeui/commit/25820ed995c1b813b1f9ed073097b08eb1d902ec))
* small mobile respnosive fixes ([c471b5d](https://github.com/siteboon/claudecodeui/commit/c471b5d3fa6ce1968adb4cf87a15ac0e18febd20))

### Refactoring

* add primitives, plan mode display, and new session model selector ([7763e60](https://github.com/siteboon/claudecodeui/commit/7763e60fb32e34742058c055c57664a503a34d1d))
* chat composer new design ([5758bee](https://github.com/siteboon/claudecodeui/commit/5758bee8a038ed50073dba882108617959dda82c))
* queue primitive, tool status badges, and tool display cleanup ([ec0ff97](https://github.com/siteboon/claudecodeui/commit/ec0ff974cba213a1100b2a071b8ba533e812fe82))

### Maintenance

* add docker sandbox action ([fa5a238](https://github.com/siteboon/claudecodeui/commit/fa5a23897c086bcacf1cf5d926c650f98a0f2222))

## [1.29.5](https://github.com/siteboon/claudecodeui/compare/v1.29.4...v1.29.5) (2026-04-16)

### Bug Fixes

* update node-pty to latest version ([6a13e17](https://github.com/siteboon/claudecodeui/commit/6a13e1773b145049ade512aa6e5cac21c2e5c4de))

## [1.29.4](https://github.com/siteboon/claudecodeui/compare/v1.29.3...v1.29.4) (2026-04-16)

### New Features

* deleting from sidebar will now ask whether to remove all data as well ([e9c7a50](https://github.com/siteboon/claudecodeui/commit/e9c7a5041c31a6f7b2032f06abe19c52d3d4cd8c))

### Bug Fixes

* pass pathToClaudeCodeExecutable to SDK when CLAUDE_CLI_PATH is set ([4c106a5](https://github.com/siteboon/claudecodeui/commit/4c106a5083d90989bbeedaefdbb68f5b3fa6fd58)), closes [#468](https://github.com/siteboon/claudecodeui/issues/468)

### Refactoring

* remove the sqlite3 dependency ([2895208](https://github.com/siteboon/claudecodeui/commit/289520814cf3ca36403056739ef22021f78c6033))
* **server:** extract URL detection and color utils from index.js ([#657](https://github.com/siteboon/claudecodeui/issues/657)) ([63e996b](https://github.com/siteboon/claudecodeui/commit/63e996bb77cfa97b1f55f6bdccc50161a75a3eee))

### Maintenance

* upgrade commit lint to 20.5.0 ([0948601](https://github.com/siteboon/claudecodeui/commit/09486016e67d97358c228ebc6eb4502ccb0012e4))

## [1.29.3](https://github.com/siteboon/claudecodeui/compare/v1.29.2...v1.29.3) (2026-04-15)

### Bug Fixes

* **version-upgrade-modal:** implement reload countdown and update UI messages ([#655](https://github.com/siteboon/claudecodeui/issues/655)) ([6413042](https://github.com/siteboon/claudecodeui/commit/641304242d7705b54aab65faa4a7673438c92c60))

### Maintenance

* remove unused route (migrated to providers already) ([31f28a2](https://github.com/siteboon/claudecodeui/commit/31f28a2c183f6ead50941027632d7ab64b7bb2d4))

## [1.29.2](https://github.com/siteboon/claudecodeui/compare/v1.29.1...v1.29.2) (2026-04-14)

### Bug Fixes

* **sandbox:** use backgrounded sbx run to keep sandbox  alive ([9b11c03](https://github.com/siteboon/claudecodeui/commit/9b11c034d9a19710a23b56c62dcf07c21a17bd97))

## [1.29.1](https://github.com/siteboon/claudecodeui/compare/v1.29.0...v1.29.1) (2026-04-14)

### Bug Fixes

* add latest tag to docker npx command and change the detach mode to work without spawn ([4a56972](https://github.com/siteboon/claudecodeui/commit/4a569725dae320a505753359d8edfd8ca79f0fd7))

## [1.29.0](https://github.com/siteboon/claudecodeui/compare/v1.28.1...v1.29.0) (2026-04-14)

### New Features

* adding docker sandbox environments ([13e97e2](https://github.com/siteboon/claudecodeui/commit/13e97e2c71254de7a60afb5495b21064c4bc4241))

### Bug Fixes

* **thinking-mode:** fix dropdown positioning ([#646](https://github.com/siteboon/claudecodeui/issues/646)) ([c7a5baf](https://github.com/siteboon/claudecodeui/commit/c7a5baf1479404bd40e23aa58bd9f677df9a04c6))

### Maintenance

* update release flow node version ([e2459cb](https://github.com/siteboon/claudecodeui/commit/e2459cb0f8b35f54827778a7b444e6c3ca326506))

## [1.28.1](https://github.com/siteboon/claudecodeui/compare/v1.28.0...v1.28.1) (2026-04-10)

### New Features

* add branding, community links, GitHub star badge, and About settings tab ([2207d05](https://github.com/siteboon/claudecodeui/commit/2207d05c1ca229214aa9c2e2c9f4d0827d421574))

### Bug Fixes

* corrupted binary downloads ([#634](https://github.com/siteboon/claudecodeui/issues/634)) ([e61f8a5](https://github.com/siteboon/claudecodeui/commit/e61f8a543d63fe7c24a04b3d2186085a06dcbcdb))
* **ui:** remove mobile bottom nav, unify processing indicator, and improve tooltip behavior on mobile ([#632](https://github.com/siteboon/claudecodeui/issues/632)) ([a8dab0e](https://github.com/siteboon/claudecodeui/commit/a8dab0edcf949ae610820bae9500c433781f7c73))

### Refactoring

* remove unused whispher transcribe logic ([#637](https://github.com/siteboon/claudecodeui/issues/637)) ([590dd42](https://github.com/siteboon/claudecodeui/commit/590dd42649424ab990353fcf59ce0965036d3d25))

## [1.28.0](https://github.com/siteboon/claudecodeui/compare/v1.27.1...v1.28.0) (2026-04-03)

### New Features

* adding session resume in the api ([8f1042c](https://github.com/siteboon/claudecodeui/commit/8f1042cf256be282f009adcceeb55ab2dddf3fba))
* moving new session button higher ([1628868](https://github.com/siteboon/claudecodeui/commit/16288684702dec894cf054291ca3d545ddb8214b))

### Maintenance

* changing package name to @cloudcli-ai/cloudcli ([ef51de2](https://github.com/siteboon/claudecodeui/commit/ef51de259ea2b963bc15f058b084e11220bc216a))

## [1.27.1](https://github.com/siteboon/claudecodeui/compare/v1.26.3...v1.27.1) (2026-03-29)

### Bug Fixes

* prevent split on undefined（[#491](https://github.com/siteboon/claudecodeui/issues/491)） ([#563](https://github.com/siteboon/claudecodeui/issues/563)) ([b54cdf8](https://github.com/siteboon/claudecodeui/commit/b54cdf8168fc224e9907796e4229ae8ed34e6885))

### Maintenance

* add release-it github action ([42a1313](https://github.com/siteboon/claudecodeui/commit/42a131389a6954df0d2c3bedd2cb6d3406c5ebc1))
* add terminal plugin in the plugins list ([004135e](https://github.com/siteboon/claudecodeui/commit/004135ef0187023e1da29c4a7137a28a42ebf9af))
* release tokens ([f1063fd](https://github.com/siteboon/claudecodeui/commit/f1063fd33964ccb517f5ebcdd14526ed162e1138))
* relicense to AGPL-3.0-or-later ([27cd124](https://github.com/siteboon/claudecodeui/commit/27cd12432b7d3237981f86acd9cc99532d843d4a))

## [1.26.3](https://github.com/siteboon/claudecodeui/compare/v1.26.2...v1.26.3) (2026-03-22)

## [1.26.2](https://github.com/siteboon/claudecodeui/compare/v1.26.0...v1.26.2) (2026-03-21)

### Bug Fixes

* change SW cache mechanism ([17d6ec5](https://github.com/siteboon/claudecodeui/commit/17d6ec54af18d333c8b04d2ffc64793e688d996e))
* claude auth changes and adding copy on mobile ([a41d2c7](https://github.com/siteboon/claudecodeui/commit/a41d2c713e87d56f23d5884585b4bb43c43a250a))

## [1.26.0](https://github.com/siteboon/claudecodeui/compare/v1.25.2...v1.26.0) (2026-03-20)

### New Features

* add German (Deutsch) language support ([#525](https://github.com/siteboon/claudecodeui/issues/525)) ([a7299c6](https://github.com/siteboon/claudecodeui/commit/a7299c68237908c752d504c2e8eea91570a30203))
* add WebSocket proxy for plugin backends ([#553](https://github.com/siteboon/claudecodeui/issues/553)) ([88c60b7](https://github.com/siteboon/claudecodeui/commit/88c60b70b031798d51ce26c8f080a0f64d824b05))
* Browser autofill support for login form ([#521](https://github.com/siteboon/claudecodeui/issues/521)) ([72ff134](https://github.com/siteboon/claudecodeui/commit/72ff134b315b7a1d602f3cc7dd60d47c1c1c34af))
* git panel redesign ([#535](https://github.com/siteboon/claudecodeui/issues/535)) ([adb3a06](https://github.com/siteboon/claudecodeui/commit/adb3a06d7e66a6d2dbcdfb501615e617178314af))
* introduce notification system and claude notifications ([#450](https://github.com/siteboon/claudecodeui/issues/450)) ([45e71a0](https://github.com/siteboon/claudecodeui/commit/45e71a0e73b368309544165e4dcf8b7fd014e8dd))
* **refactor:** move plugins to typescript ([#557](https://github.com/siteboon/claudecodeui/issues/557)) ([612390d](https://github.com/siteboon/claudecodeui/commit/612390db536417e2f68c501329bfccf5c6795e45))
* unified message architecture with provider adapters and session store ([#558](https://github.com/siteboon/claudecodeui/issues/558)) ([a4632dc](https://github.com/siteboon/claudecodeui/commit/a4632dc4cec228a8febb7c5bae4807c358963678))

### Bug Fixes

* detect Claude auth from settings env ([#527](https://github.com/siteboon/claudecodeui/issues/527)) ([95bcee0](https://github.com/siteboon/claudecodeui/commit/95bcee0ec459f186d52aeffe100ac1a024e92909))
* remove /exit command from claude login flow during onboarding ([#552](https://github.com/siteboon/claudecodeui/issues/552)) ([4de8b78](https://github.com/siteboon/claudecodeui/commit/4de8b78c6db5d8c2c402afce0f0b4cc16d5b6496))

### Documentation

* add German language link to all README files ([#534](https://github.com/siteboon/claudecodeui/issues/534)) ([1d31c3e](https://github.com/siteboon/claudecodeui/commit/1d31c3ec8309b433a041f3099955addc8c136c35))
* **readme:** hotfix and improve for README.jp.md ([#550](https://github.com/siteboon/claudecodeui/issues/550)) ([7413c2c](https://github.com/siteboon/claudecodeui/commit/7413c2c78422c308ac949e6a83c3e9216b24b649))
* **README:** update translations with CloudCLI branding and feature restructuring ([#544](https://github.com/siteboon/claudecodeui/issues/544)) ([14aef73](https://github.com/siteboon/claudecodeui/commit/14aef73cc6085fbb519fe64aea7cac80b7d51285))

## [1.25.2](https://github.com/siteboon/claudecodeui/compare/v1.25.0...v1.25.2) (2026-03-11)

### New Features

* **i18n:** localize plugin settings for all languages ([#515](https://github.com/siteboon/claudecodeui/issues/515)) ([621853c](https://github.com/siteboon/claudecodeui/commit/621853cbfb4233b34cb8cc2e1ed10917ba424352))

### Bug Fixes

* codeql user value provided path validation ([aaa14b9](https://github.com/siteboon/claudecodeui/commit/aaa14b9fc0b9b51c4fb9d1dba40fada7cbbe0356))
* numerous bugs ([#528](https://github.com/siteboon/claudecodeui/issues/528)) ([a77f213](https://github.com/siteboon/claudecodeui/commit/a77f213dd5d0b2538dea091ab8da6e55d2002f2f))
* **security:** disable executable gray-matter frontmatter in commands ([b9c902b](https://github.com/siteboon/claudecodeui/commit/b9c902b016f411a942c8707dd07d32b60bad087c))
* session reconnect catch-up, always-on input, frozen session recovery ([#524](https://github.com/siteboon/claudecodeui/issues/524)) ([4d8fb6e](https://github.com/siteboon/claudecodeui/commit/4d8fb6e30aa03d7cdb92bd62b7709422f9d08e32))

### Refactoring

* new settings page design and new pill component ([8ddeeb0](https://github.com/siteboon/claudecodeui/commit/8ddeeb0ce8d0642560bd3fa149236011dc6e3707))

## [1.25.0](https://github.com/siteboon/claudecodeui/compare/v1.24.0...v1.25.0) (2026-03-10)

### New Features

* add copy as text or markdown feature for assistant messages ([#519](https://github.com/siteboon/claudecodeui/issues/519)) ([1dc2a20](https://github.com/siteboon/claudecodeui/commit/1dc2a205dc2a3cbf960625d7669c7c63a2b6905f))
* add full Russian language support; update Readme.md files, and .gitignore update ([#514](https://github.com/siteboon/claudecodeui/issues/514)) ([c7dcba8](https://github.com/siteboon/claudecodeui/commit/c7dcba8d9117e84db8aac7d8a7bf6a3aa683e115))
* new plugin system ([#489](https://github.com/siteboon/claudecodeui/issues/489)) ([8afb46a](https://github.com/siteboon/claudecodeui/commit/8afb46af2e5514c9284030367281793fbb014e4f))

### Bug Fixes

* resolve duplicate key issue when rendering model options ([#520](https://github.com/siteboon/claudecodeui/issues/520)) ([9bceab9](https://github.com/siteboon/claudecodeui/commit/9bceab9e1a6e063b0b4f934ed2d9f854fcc9c6a4))

### Maintenance

* add plugins section in readme ([e581a0e](https://github.com/siteboon/claudecodeui/commit/e581a0e1ccd59fd7ec7306ca76a13e73d7c674c1))

## [1.24.0](https://github.com/siteboon/claudecodeui/compare/v1.23.2...v1.24.0) (2026-03-09)

### New Features

* add full-text search across conversations ([#482](https://github.com/siteboon/claudecodeui/issues/482)) ([3950c0e](https://github.com/siteboon/claudecodeui/commit/3950c0e47f41e93227af31494690818d45c8bc7a))

### Bug Fixes

* **git:** prevent shell injection in git routes ([86c33c1](https://github.com/siteboon/claudecodeui/commit/86c33c1c0cb34176725a38f46960213714fc3e04))
* replace getDatabase with better-sqlite3 db in getGithubTokenById ([#501](https://github.com/siteboon/claudecodeui/issues/501)) ([cb4fd79](https://github.com/siteboon/claudecodeui/commit/cb4fd795c938b1cc86d47f401973bfccdd68fdee))

## [1.23.2](https://github.com/siteboon/claudecodeui/compare/v1.22.1...v1.23.2) (2026-03-06)

### New Features

* add clickable overlay buttons for CLI prompts in Shell terminal ([#480](https://github.com/siteboon/claudecodeui/issues/480)) ([2444209](https://github.com/siteboon/claudecodeui/commit/2444209723701dda2b881cea2501b239e64e51c1)), closes [#427](https://github.com/siteboon/claudecodeui/issues/427)
* add terminal shortcuts panel for mobile ([#411](https://github.com/siteboon/claudecodeui/issues/411)) ([b0a3fdf](https://github.com/siteboon/claudecodeui/commit/b0a3fdf95ffdb961261194d10400267251e42f17))
* implement session rename with SQLite storage ([#413](https://github.com/siteboon/claudecodeui/issues/413)) ([198e3da](https://github.com/siteboon/claudecodeui/commit/198e3da89b353780f53a91888384da9118995e81)), closes [#72](https://github.com/siteboon/claudecodeui/issues/72) [#358](https://github.com/siteboon/claudecodeui/issues/358)

### Bug Fixes

* **chat:** finalize terminal lifecycle to prevent stuck processing/thinking UI ([#483](https://github.com/siteboon/claudecodeui/issues/483)) ([0590c5c](https://github.com/siteboon/claudecodeui/commit/0590c5c178f4791e2b039d525ecca4d220c3dcae))
* **codex-history:** prevent AGENTS.md/internal prompt leakage when reloading Codex sessions ([#488](https://github.com/siteboon/claudecodeui/issues/488)) ([64a96b2](https://github.com/siteboon/claudecodeui/commit/64a96b24f853acb802f700810b302f0f5cf00898))
* preserve pending permission requests across WebSocket reconnections ([#462](https://github.com/siteboon/claudecodeui/issues/462)) ([4ee88f0](https://github.com/siteboon/claudecodeui/commit/4ee88f0eb0c648b54b05f006c6796fb7b09b0fae))
* prevent React 18 batching from losing messages during session sync ([#461](https://github.com/siteboon/claudecodeui/issues/461)) ([688d734](https://github.com/siteboon/claudecodeui/commit/688d73477a50773e43c85addc96212aa6290aea5))
* release it script ([dcea8a3](https://github.com/siteboon/claudecodeui/commit/dcea8a329c7d68437e1e72c8c766cf33c74637e9))

### Styling

* improve UI for processing banner ([#477](https://github.com/siteboon/claudecodeui/issues/477)) ([2320e1d](https://github.com/siteboon/claudecodeui/commit/2320e1d74b59c65b5b7fc4fa8b05fd9208f4898c))

### Maintenance

* remove logging of received WebSocket messages in production ([#487](https://github.com/siteboon/claudecodeui/issues/487)) ([9193feb](https://github.com/siteboon/claudecodeui/commit/9193feb6dc83041f3c365204648a88468bdc001b))

## [1.22.0](https://github.com/siteboon/claudecodeui/compare/v1.21.0...v1.22.0) (2026-03-03)

### New Features

* add community button in the app ([84d4634](https://github.com/siteboon/claudecodeui/commit/84d4634735f9ee13ac1c20faa0e7e31f1b77cae8))
* Advanced file editor and file tree improvements ([#444](https://github.com/siteboon/claudecodeui/issues/444)) ([9768958](https://github.com/siteboon/claudecodeui/commit/97689588aa2e8240ba4373da5f42ab444c772e72))
* update document title based on selected project ([#448](https://github.com/siteboon/claudecodeui/issues/448)) ([9e22f42](https://github.com/siteboon/claudecodeui/commit/9e22f42a3d3a781f448ddac9d133292fe103bb8c))

### Bug Fixes

* **claude:** correct project encoded path ([#451](https://github.com/siteboon/claudecodeui/issues/451)) ([9c0e864](https://github.com/siteboon/claudecodeui/commit/9c0e864532dcc5ce7ee890d3b4db722872db2b54)), closes [#447](https://github.com/siteboon/claudecodeui/issues/447)
* **claude:** move model usage log to result message only ([#454](https://github.com/siteboon/claudecodeui/issues/454)) ([506d431](https://github.com/siteboon/claudecodeui/commit/506d43144b3ec3155c3e589e7e803862c4a8f83a))
* missing translation label ([855e22f](https://github.com/siteboon/claudecodeui/commit/855e22f9176a71daa51de716370af7f19d55bfb4))

### Maintenance

* add Gemini-CLI support to README ([#453](https://github.com/siteboon/claudecodeui/issues/453)) ([503c384](https://github.com/siteboon/claudecodeui/commit/503c3846850fb843781979b0c0e10a24b07e1a4b))

## [1.21.0](https://github.com/siteboon/claudecodeui/compare/v1.20.1...v1.21.0) (2026-02-27)

### New Features

* add copy icon for user messages ([#449](https://github.com/siteboon/claudecodeui/issues/449)) ([b359c51](https://github.com/siteboon/claudecodeui/commit/b359c515277b4266fde2fb9a29b5356949c07c4f))
* Google's gemini-cli integration ([#422](https://github.com/siteboon/claudecodeui/issues/422)) ([a367edd](https://github.com/siteboon/claudecodeui/commit/a367edd51578608b3281373cb4a95169dbf17f89))
* persist active tab across reloads via localStorage ([#414](https://github.com/siteboon/claudecodeui/issues/414)) ([e3b6892](https://github.com/siteboon/claudecodeui/commit/e3b689214f11d549ffe1b3a347476d58f25c5aca)), closes [#387](https://github.com/siteboon/claudecodeui/issues/387)

### Bug Fixes

* add support for Codex in the shell ([#424](https://github.com/siteboon/claudecodeui/issues/424)) ([23801e9](https://github.com/siteboon/claudecodeui/commit/23801e9cc15d2b8d1bfc6e39aee2fae93226d1ad))

### Maintenance

* upgrade @anthropic-ai/claude-agent-sdk to version 0.2.59 and add model usage logging ([#446](https://github.com/siteboon/claudecodeui/issues/446)) ([917c353](https://github.com/siteboon/claudecodeui/commit/917c353115653ee288bf97be01f62fad24123cbc))
* upgrade better-sqlite to latest version to support node 25 ([#445](https://github.com/siteboon/claudecodeui/issues/445)) ([4ab94fc](https://github.com/siteboon/claudecodeui/commit/4ab94fce4257e1e20370fa83fa4c0f6fadbb8a2b))

## [1.20.1](https://github.com/siteboon/claudecodeui/compare/v1.19.1...v1.20.1) (2026-02-23)

### New Features

* implement install mode detection and update commands in version upgrade process ([f986004](https://github.com/siteboon/claudecodeui/commit/f986004319207b068431f9f6adf338a8ce8decfc))
* migrate legacy database to new location and improve last login update handling ([50e097d](https://github.com/siteboon/claudecodeui/commit/50e097d4ac498aa9f1803ef3564843721833dc19))

## [1.19.1](https://github.com/siteboon/claudecodeui/compare/v1.19.0...v1.19.1) (2026-02-23)

### Bug Fixes

* add prepublishOnly script to build before publishing ([82efac4](https://github.com/siteboon/claudecodeui/commit/82efac4704cab11ed8d1a05fe84f41312140b223))

## [1.19.0](https://github.com/siteboon/claudecodeui/compare/v1.18.2...v1.19.0) (2026-02-23)

### New Features

* add HOST environment variable for configurable bind address ([#360](https://github.com/siteboon/claudecodeui/issues/360)) ([cccd915](https://github.com/siteboon/claudecodeui/commit/cccd915c336192216b6e6f68e2b5f3ece0ccf966))
* subagent tool grouping ([#398](https://github.com/siteboon/claudecodeui/issues/398)) ([0207a1f](https://github.com/siteboon/claudecodeui/commit/0207a1f3a3c87f1c6c1aee8213be999b23289386))

### Bug Fixes

* **macos:** fix node-pty posix_spawnp error with postinstall script ([#347](https://github.com/siteboon/claudecodeui/issues/347)) ([38a593c](https://github.com/siteboon/claudecodeui/commit/38a593c97fdb2bb7f051e09e8e99c16035448655)), closes [#284](https://github.com/siteboon/claudecodeui/issues/284)
* slash commands with arguments bypass command execution ([#392](https://github.com/siteboon/claudecodeui/issues/392)) ([597e9c5](https://github.com/siteboon/claudecodeui/commit/597e9c54b76e7c6cd1947299c668c78d24019cab))

### Refactoring

* **releases:** Create a contributing guide and proper release notes using a release-it plugin ([fc369d0](https://github.com/siteboon/claudecodeui/commit/fc369d047e13cba9443fe36c0b6bb2ce3beaf61c))

### Maintenance

* update @anthropic-ai/claude-agent-sdk to version 0.1.77 in package-lock.json ([#410](https://github.com/siteboon/claudecodeui/issues/410)) ([7ccbc8d](https://github.com/siteboon/claudecodeui/commit/7ccbc8d92d440e18c157b656c9ea2635044a64f6))
