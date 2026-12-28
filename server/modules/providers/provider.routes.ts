import express, { type Request, type Response } from 'express';

import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { liveHarnessService } from '@/modules/providers/services/live-harness.service.js';
import { remoteSessionClearService } from '@/modules/providers/services/remote-session-clear.service.js';
import { sessionActivityService } from '@/modules/providers/services/session-activity.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { providerSkillsService } from '@/modules/providers/services/skills.service.js';
import { sessionConversationsSearchService } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type {
  CustomProviderModelInput,
  LLMProvider,
  McpScope,
  McpTransport,
  ProviderModelsDefinition,
  ProviderSkillCreateFile,
  ProviderSkillCreateInput,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';
// MYMU
import { isLockdownEnabled, effectiveModelDeny, isModelBlocked } from '@/modules/mymu/index.js';
import { listRemoteAgents } from '@/services/rc.service.js';
import { getSessionEventsCached as getRemoteSessionEventsCached } from '@/remote-control/rc-client.js';
import { deriveOpenTurn } from '@/modules/providers/services/sessions.service.js';

const router = express.Router();

const readPathParam = (value: unknown, name: string): string => {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }

  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
};

const normalizeProviderParam = (value: unknown): string =>
  readPathParam(value, 'provider').trim().toLowerCase();

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

const parseSessionId = (value: unknown): string => {
  const sessionId = readPathParam(value, 'sessionId').trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }

  return sessionId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const parseOptionalBooleanQuery = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }

  throw new AppError(`${name} must be "true" or "false".`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
};

const parseMcpScope = (value: unknown): McpScope | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'user' || normalized === 'local' || normalized === 'project') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP scope "${normalized}".`, {
    code: 'INVALID_MCP_SCOPE',
    statusCode: 400,
  });
};

const parseMcpTransport = (value: unknown): McpTransport => {
  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    throw new AppError('transport is required.', {
      code: 'MCP_TRANSPORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalized === 'stdio' || normalized === 'http' || normalized === 'sse') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP transport "${normalized}".`, {
    code: 'INVALID_MCP_TRANSPORT',
    statusCode: 400,
  });
};

const parseMcpUpsertPayload = (payload: unknown): UpsertProviderMcpServerInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const name = readOptionalQueryString(body.name);
  if (!name) {
    throw new AppError('name is required.', {
      code: 'MCP_NAME_REQUIRED',
      statusCode: 400,
    });
  }

  const transport = parseMcpTransport(body.transport);
  const scope = parseMcpScope(body.scope);
  const workspacePath = readOptionalQueryString(body.workspacePath);

  return {
    name,
    transport,
    scope,
    workspacePath,
    command: readOptionalQueryString(body.command),
    args: Array.isArray(body.args) ? body.args.filter((entry): entry is string => typeof entry === 'string') : undefined,
    env: typeof body.env === 'object' && body.env !== null
      ? Object.fromEntries(
        Object.entries(body.env as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    cwd: readOptionalQueryString(body.cwd),
    url: readOptionalQueryString(body.url),
    headers: typeof body.headers === 'object' && body.headers !== null
      ? Object.fromEntries(
        Object.entries(body.headers as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    envVars: Array.isArray(body.envVars)
      ? body.envVars.filter((entry): entry is string => typeof entry === 'string')
      : undefined,
    bearerTokenEnvVar: readOptionalQueryString(body.bearerTokenEnvVar),
    envHttpHeaders: typeof body.envHttpHeaders === 'object' && body.envHttpHeaders !== null
      ? Object.fromEntries(
        Object.entries(body.envHttpHeaders as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
  };
};

const parseProviderSkillCreatePayload = (payload: unknown): ProviderSkillCreateInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const rawEntries = Array.isArray(body.entries)
    ? body.entries
    : typeof body.content === 'string'
      ? [{
          content: body.content,
          directoryName: body.directoryName,
          fileName: body.fileName,
          files: body.files,
        }]
      : null;

  if (!rawEntries || rawEntries.length === 0) {
    throw new AppError('At least one skill entry is required.', {
      code: 'PROVIDER_SKILLS_REQUIRED',
      statusCode: 400,
    });
  }

  const entries = rawEntries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new AppError(`Skill entry ${index + 1} must be an object.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const record = entry as Record<string, unknown>;
    const content = typeof record.content === 'string' ? record.content : '';
    const directoryName = readOptionalQueryString(record.directoryName);
    const fileName = readOptionalQueryString(record.fileName);
    const rawFiles = record.files;

    if (!content.trim()) {
      throw new AppError(`Skill entry ${index + 1} must include markdown content.`, {
        code: 'PROVIDER_SKILL_CONTENT_REQUIRED',
        statusCode: 400,
      });
    }

    if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
      throw new AppError(`Skill entry ${index + 1} files must be an array.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const files: ProviderSkillCreateFile[] | undefined = rawFiles?.map((file, fileIndex) => {
      if (!file || typeof file !== 'object') {
        throw new AppError(`Skill entry ${index + 1} file ${fileIndex + 1} must be an object.`, {
          code: 'INVALID_REQUEST_BODY',
          statusCode: 400,
        });
      }

      const fileRecord = file as Record<string, unknown>;
      const relativePath = readOptionalQueryString(fileRecord.relativePath);
      const fileContent = typeof fileRecord.content === 'string' ? fileRecord.content : null;
      const encoding = fileRecord.encoding === 'utf8' || fileRecord.encoding === 'base64'
        ? fileRecord.encoding
        : null;

      if (!relativePath || fileContent === null || !encoding) {
        throw new AppError(
          `Skill entry ${index + 1} file ${fileIndex + 1} requires relativePath, content, and encoding.`,
          {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
          },
        );
      }

      return {
        relativePath,
        content: fileContent,
        encoding,
      };
    });

    return {
      content,
      directoryName,
      fileName,
      files,
    };
  });

  return { entries };
};

const parseProvider = (value: unknown): LLMProvider => {
  const normalized = normalizeProviderParam(value);
  if (
    normalized === 'claude'
    || normalized === 'codex'
    || normalized === 'cursor'
    || normalized === 'opencode'
  ) {
    return normalized;
  }

  throw new AppError(`Unsupported provider "${normalized}".`, {
    code: 'UNSUPPORTED_PROVIDER',
    statusCode: 400,
  });
};

const parseSessionRenameSummary = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!summary) {
    throw new AppError('Summary is required.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  if (summary.length > 500) {
    throw new AppError('Summary must not exceed 500 characters.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  return summary;
};

const parseSessionSearchQuery = (value: unknown): string => {
  const query = readOptionalQueryString(value) ?? '';
  if (query.length < 2) {
    throw new AppError('Query must be at least 2 characters', {
      code: 'INVALID_SEARCH_QUERY',
      statusCode: 400,
    });
  }

  return query;
};

const parseSessionSearchLimit = (value: unknown): number => {
  const raw = readOptionalQueryString(value);
  if (!raw) {
    return 50;
  }

  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new AppError('limit must be a valid integer.', {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return Math.max(1, Math.min(parsed, 100));
};

const parseBoundedIntegerQuery = <T extends number | null>(
  value: unknown,
  name: string,
  fallback: T,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | T => {
  const raw = readOptionalQueryString(value);
  if (raw === undefined) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new AppError(`${name} must be an integer between ${minimum} and ${maximum}.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return parsed;
};

/**
 * Body of POST active-model: any non-empty subset of { model, effort, fast }.
 * `model` alone is the original contract; effort / fast were added in 1.37.54.
 */
const parseSessionModelPayload = (payload: unknown): { model?: string; effort?: string; fast?: boolean } => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  const effort = readOptionalQueryString(body.effort);
  const fast = typeof body.fast === 'boolean' ? body.fast : undefined;
  if (!model && !effort && fast === undefined) {
    throw new AppError('model is required (or effort / fast).', {
      code: 'MODEL_REQUIRED',
      statusCode: 400,
    });
  }
  if (effort && effort.length > 32) {
    throw new AppError('effort must be 32 characters or fewer.', {
      code: 'INVALID_EFFORT',
      statusCode: 400,
    });
  }

  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(fast !== undefined ? { fast } : {}) };
};

const parseSessionEffortPayload = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const effort = readOptionalQueryString(body.effort);
  if (!effort) {
    throw new AppError('effort is required.', {
      code: 'EFFORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (effort.length > 32) {
    throw new AppError('effort must be 32 characters or fewer.', {
      code: 'INVALID_EFFORT',
      statusCode: 400,
    });
  }

  return effort;
};

const parseModelRecordId = (value: unknown): number => {
  const rawRecordId = readPathParam(value, 'recordId').trim();
  if (!/^\d+$/.test(rawRecordId)) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  const recordId = Number.parseInt(rawRecordId, 10);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  return recordId;
};

const parseCustomProviderModelPayload = (payload: unknown): CustomProviderModelInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  const id = readOptionalQueryString(body.id);
  if (!model) {
    throw new AppError('model is required.', {
      code: 'MODEL_NAME_REQUIRED',
      statusCode: 400,
    });
  }
  if (!id) {
    throw new AppError('id is required.', {
      code: 'MODEL_ID_REQUIRED',
      statusCode: 400,
    });
  }
  if (model.length > 80) {
    throw new AppError('model must be 80 characters or fewer.', {
      code: 'MODEL_NAME_TOO_LONG',
      statusCode: 400,
    });
  }
  if (id.length > 200 || /\s/.test(id)) {
    throw new AppError('id must be 200 characters or fewer and cannot contain whitespace.', {
      code: 'INVALID_MODEL_ID',
      statusCode: 400,
    });
  }

  return { model, id };
};

router.get(
  '/:provider/auth/status',
  asyncHandler(async (req: Request, res: Response) => {
    const harness = liveHarnessService.parseHarness(req.params.provider);
    if (harness) {
      res.json(createApiSuccessResponse(await liveHarnessService.getAuthStatus(harness)));
      return;
    }
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.getProviderAuthStatus(provider);
    res.json(createApiSuccessResponse(status));
  }),
);

/**
 * Removes the requesting user's blocked models from the catalog so they never
 * appear in the picker. Pure catalog trim — the shared model service keeps the
 * full list for resolution/validation; only this client-facing response is
 * filtered. If the DEFAULT itself is blocked, it falls back to the first model
 * left standing.
 */
const applyUserModelDeny = (
  models: ProviderModelsDefinition,
  deny: string[],
): ProviderModelsDefinition => {
  if (deny.length === 0) {
    return models;
  }

  const allowedOptions = models.OPTIONS.filter((option) => !isModelBlocked(option.value, deny));
  if (allowedOptions.length === models.OPTIONS.length) {
    return models;
  }

  const defaultStillAllowed = allowedOptions.some((option) => option.value === models.DEFAULT);
  return {
    ...models,
    OPTIONS: allowedOptions,
    DEFAULT: defaultStillAllowed
      ? models.DEFAULT
      : (allowedOptions[0]?.value ?? models.DEFAULT),
  };
};

router.get(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    // MYMU (F8): trim the requesting user's blocked models from the response.
    const authedUser = (req as Request & {
      user?: { model_deny?: string | null };
    }).user;
    const harness = liveHarnessService.parseHarness(req.params.provider);
    if (harness) {
      // `?sessionId=` narrows the list to that agent's own server.
      const agentSessionId = readOptionalQueryString(req.query.sessionId);
      const models = applyUserModelDeny(
        await liveHarnessService.getModels(harness, agentSessionId),
        effectiveModelDeny(authedUser),
      );
      res.json(createApiSuccessResponse({ provider: harness, models }));
      return;
    }
    const provider = parseProvider(req.params.provider);
    // `?sessionId=` asks for THAT session's catalog: a live OpenCode/Codex
    // agent lists what its own server offers, anything else the provider's.
    const sessionId = readOptionalQueryString(req.query.sessionId);
    const catalog = sessionId
      ? await providerModelsService.getSessionProviderModels(provider, sessionId)
      : await providerModelsService.getProviderModels(provider);
    const models = applyUserModelDeny(catalog, effectiveModelDeny(authedUser));
    res.json(createApiSuccessResponse({ provider, models }));
  }),
);

router.post(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.createCustomModel(provider, input);
    res.status(201).json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.patch(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.updateCustomModel(provider, recordId, input);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.delete(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const result = await providerModelsService.deleteCustomModel(provider, recordId);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

/**
 * Reports which model one session is using. `requestedModel` lets the client
 * pass the default it would otherwise send, so a session that has not been
 * sent on yet resolves to that instead of the catalog default.
 */
router.get(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const harness = liveHarnessService.parseHarness(req.params.provider);
    if (harness) {
      const sessionId = parseSessionId(req.params.sessionId);
      res.json(createApiSuccessResponse({
        ...(await liveHarnessService.resolveSessionModel(harness, sessionId)),
        ...(await sessionActivityService.getEffortFields(sessionId)),
      }));
      return;
    }
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const requestedModel = readOptionalQueryString(req.query.requestedModel);
    const result = await providerModelsService.resolveSessionModel(provider, {
      sessionId,
      requestedModel,
    });
    // A live agent also says which effort / fast mode is in force.
    res.json(createApiSuccessResponse(sessionActivityService.isLiveSession(sessionId)
      ? { ...result, ...(await sessionActivityService.getEffortFields(sessionId)) }
      : result));
  }),
);

/**
 * Applies a model pick to one session. Local sessions record it on the row (the
 * SDK reads it per message); remote-control agents (cse_ ids) are switched NOW
 * and answer `source: 'pending', applied: true` until the agent reports it.
 */
router.post(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const harness = liveHarnessService.parseHarness(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const { model, effort, fast } = parseSessionModelPayload(req.body);
    // MYMU F8: a pick now takes effect without a send, so the block-list the
    // send path enforces must hold here too.
    const authedUser = (req as Request & { user?: { model_deny?: string | null } }).user;
    if (model && model !== 'default' && isModelBlocked(model, effectiveModelDeny(authedUser))) {
      throw new AppError(`Model "${model}" is not available on your account.`, {
        code: 'MODEL_NOT_ALLOWED',
        statusCode: 403,
      });
    }
    const provider = harness ?? parseProvider(req.params.provider);
    const live = Boolean(harness) || sessionActivityService.isLiveSession(sessionId);

    // 1. The model, exactly as before.
    let answer: Record<string, unknown> | null = null;
    if (model) {
      if (harness) {
        answer = await liveHarnessService.applySessionModel(harness, sessionId, model);
      } else if (providerModelsService.isRemoteAgentSession(provider as LLMProvider, sessionId)) {
        answer = await providerModelsService.applyRemoteSessionModel(provider as LLMProvider, sessionId, model);
      } else {
        // A session row only exists once the gateway has allocated one. Report the
        // selection back either way so the client can hold it until the first send.
        answer = providerModelsService.setSessionModel(provider as LLMProvider, sessionId, model)
          ?? { provider, sessionId, model, effort: null, source: 'session' as const };
      }
    }

    // 2. Effort / fast mode. A live agent takes them now (relay) or with its
    // next turn (per-turn kinds); an app session records the effort on its row.
    if (effort || fast !== undefined) {
      if (live) {
        const flags = await sessionActivityService.applyFlags(sessionId, { effort, fast });
        answer ??= harness
          ? await liveHarnessService.resolveSessionModel(harness, sessionId)
          : await providerModelsService.resolveSessionModel(provider as LLMProvider, { sessionId });
        // `applied` speaks for the model when one was sent, else for effort / fast.
        answer = { ...answer, ...flags, applied: model ? answer.applied : flags.applied };
      } else {
        if (fast !== undefined) {
          throw new AppError('This session has no fast mode.', { code: 'NOT_SUPPORTED', statusCode: 501 });
        }
        const stored = providerModelsService.setSessionEffort(provider as LLMProvider, sessionId, effort as string);
        answer = { ...(answer ?? { provider, sessionId, source: 'session' as const }), ...(stored ?? {}), effort };
      }
    } else if (live && answer) {
      answer = { ...answer, ...(await sessionActivityService.getEffortFields(sessionId)) };
    }
    res.json(createApiSuccessResponse(answer));
  }),
);

/**
 * Clears a live agent's conversation (cse_ ids): the server's local-command
 * hook types "/clear" into the agent's terminal and this answers once the relay
 * records the new conversation — `{ ok: true, conversationId }` — or a readable
 * error (400/403/409/501/502/504, see remoteSessionClearService.clearSession).
 */
router.post(
  '/:provider/sessions/:sessionId/clear',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    res.json(createApiSuccessResponse(await remoteSessionClearService.clearSession(provider, sessionId)));
  }),
);

/**
 * What a session is doing besides talking: usage limit, background tasks,
 * scheduled wake-ups, pinned task list, effort / fast mode, and which actions
 * are possible (`can`). Answers from memory; the first request for a live
 * Claude agent waits up to 1.5 s for its log and otherwise says `known: false`.
 * The same body is pushed as an `activity` frame on the chat socket.
 */
router.get(
  '/:provider/sessions/:sessionId/activity',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = liveHarnessService.parseHarness(req.params.provider) ?? parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    res.json(createApiSuccessResponse(await sessionActivityService.getActivity(provider, sessionId)));
  }),
);

/** Stops one running background task of a live Claude agent; the list updates through the activity frame. */
router.post(
  '/:provider/sessions/:sessionId/activity/background/:taskId/stop',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const taskId = readOptionalQueryString(req.params.taskId);
    if (!taskId || taskId.length > 128) {
      throw new AppError('taskId is required.', { code: 'INVALID_TASK_ID', statusCode: 400 });
    }
    res.json(createApiSuccessResponse(await sessionActivityService.stopBackgroundTask(sessionId, taskId)));
  }),
);

/**
 * Rewind is not available for any session kind yet (`can.rewind` is false in
 * the activity snapshot): the relay does not forward a live agent's rewind
 * request. The routes exist so clients get a clear answer instead of a 404.
 */
const rewindNotSupported = asyncHandler(async () => {
  throw new AppError('Rewind is not available for this session.', { code: 'NOT_SUPPORTED', statusCode: 501 });
});
router.get('/:provider/sessions/:sessionId/rewind-points', rewindNotSupported);
router.post('/:provider/sessions/:sessionId/rewind', rewindNotSupported);

/** Records the reasoning-effort choice for one session (alias of POST active-model { effort }). */
router.post(
  '/:provider/sessions/:sessionId/active-effort',
  asyncHandler(async (req: Request, res: Response) => {
    const harness = liveHarnessService.parseHarness(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const effort = parseSessionEffortPayload(req.body);
    if (harness || sessionActivityService.isLiveSession(sessionId)) {
      // A live agent: the same as POST active-model { effort } — applied to a
      // running Claude agent at once, held for the next turn of the others.
      const flags = await sessionActivityService.applyFlags(sessionId, { effort });
      res.json(createApiSuccessResponse({
        provider: harness ?? parseProvider(req.params.provider), sessionId, source: 'session' as const, ...flags,
        effort: flags.effort ?? effort,
      }));
      return;
    }
    const provider = parseProvider(req.params.provider);
    const stored = providerModelsService.setSessionEffort(provider, sessionId, effort);
    // Mirror active-model behavior for a composer that picked an effort just
    // before the session gateway created its row.
    res.json(createApiSuccessResponse(
      stored ?? { provider, sessionId, effort, source: 'session' as const },
    ));
  }),
);

// ----------------- Skills routes -----------------
router.get(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    // Live-only harnesses have no MyMu-side skill store: the agent's own
    // server owns its skills, so the composer simply offers none.
    const harness = liveHarnessService.parseHarness(req.params.provider);
    if (harness) {
      res.json(createApiSuccessResponse({ provider: harness, skills: [] }));
      return;
    }
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.post(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const input = parseProviderSkillCreatePayload(req.body);
    const skills = await providerSkillsService.addProviderSkills(provider, input);
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.delete(
  '/:provider/skills/:directoryName',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerSkillsService.removeProviderSkill(provider, {
      directoryName: readPathParam(req.params.directoryName, 'directoryName'),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

// ----------------- MCP routes -----------------
router.get(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const scope = parseMcpScope(req.query.scope);

    if (scope) {
      const servers = await providerMcpService.listProviderMcpServersForScope(provider, scope, { workspacePath });
      res.json(createApiSuccessResponse({ provider, scope, servers }));
      return;
    }

    const groupedServers = await providerMcpService.listProviderMcpServers(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, scopes: groupedServers }));
  }),
);

router.post(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const payload = parseMcpUpsertPayload(req.body);
    const server = await providerMcpService.upsertProviderMcpServer(provider, payload);
    res.status(201).json(createApiSuccessResponse({ server }));
  }),
);

router.delete(
  '/:provider/mcp/servers/:name',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const scope = parseMcpScope(req.query.scope);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const result = await providerMcpService.removeProviderMcpServer(provider, {
      name: readPathParam(req.params.name, 'name'),
      scope,
      workspacePath,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/mcp/servers/global',
  asyncHandler(async (req: Request, res: Response) => {
    const payload = parseMcpUpsertPayload(req.body);
    if (payload.scope === 'local') {
      throw new AppError('Global MCP add supports only "user" or "project" scopes.', {
        code: 'INVALID_GLOBAL_MCP_SCOPE',
        statusCode: 400,
      });
    }

    const results = await providerMcpService.addMcpServerToAllProviders({
      ...payload,
      scope: payload.scope === 'user' ? 'user' : 'project',
    });
    res.status(201).json(createApiSuccessResponse({ results }));
  }),
);

router.get(
  '/capabilities',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse({
      providers: [
        ...providerCapabilitiesService.listAllProviderCapabilities(),
        ...liveHarnessService.listCapabilities(),
      ],
    }));
  }),
);

router.get(
  '/:provider/capabilities',
  asyncHandler(async (req: Request, res: Response) => {
    const harness = liveHarnessService.parseHarness(req.params.provider);
    if (harness) {
      res.json(createApiSuccessResponse(liveHarnessService.getCapabilities(harness)));
      return;
    }
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(
      providerCapabilitiesService.getProviderCapabilities(provider),
    ));
  }),
);

// ----------------- Session routes -----------------
/**
 * Session gateway entry point: allocates the stable app-facing session id for
 * a brand-new chat. The frontend must call this before the first `chat.send`
 * so the session id in the URL, the store, and the websocket all agree from
 * the very first message — there is no client-visible session-id handoff.
 */
router.post(
  '/sessions',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = parseProvider(body.provider);
    const projectPath = typeof body.projectPath === 'string' ? body.projectPath : '';
    const initialMessage = typeof body.initialMessage === 'string' ? body.initialMessage : '';
    const result = sessionsService.createAppSession(provider, projectPath, initialMessage);
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/running',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions: Array<Record<string, unknown>> = [...sessionsService.listRunningSessions()];
    // MYMU: relay agents mid-turn join the running list so the stock UI's
    // spinners/indicators cover them too (listRemoteAgents is per-user scoped
    // via the request context; startedAt omitted — the registry only knows
    // turns this server started). FORK.md S7.
    try {
      const agents = await listRemoteAgents();
      for (const agent of agents) {
        if (agent.running) {
          // OpenCode agents have no relay event cache — running state alone
          // drives the spinner (no startedAt).
          if (agent.id.startsWith('ocs_')) {
            sessions.push({ sessionId: agent.id, provider: 'opencode' });
            continue;
          }
          // Codex / Kimi / Vibe agents likewise — no relay event cache.
          if (agent.id.startsWith('cxs_')) {
            sessions.push({ sessionId: agent.id, provider: 'codex' });
            continue;
          }
          if (agent.id.startsWith('kms_')) {
            sessions.push({ sessionId: agent.id, provider: 'kimi' });
            continue;
          }
          if (agent.id.startsWith('vbs_')) {
            sessions.push({ sessionId: agent.id, provider: 'vibe' });
            continue;
          }
          if (agent.id.startsWith('ags_')) {
            sessions.push({ sessionId: agent.id, provider: 'antigravity' });
            continue;
          }
          // True turn start from the warm event cache (no relay round-trip) so
          // the activity indicator shows real elapsed time for agents.
          let startedAt: number | undefined;
          try {
            const events = await getRemoteSessionEventsCached(agent.id, { topUp: false });
            const openTurn = deriveOpenTurn(events ?? []);
            if (openTurn?.turnStartedAt) {
              const parsed = Date.parse(openTurn.turnStartedAt.replace(/\.\d+(?=Z|[+-])/, ''));
              if (Number.isFinite(parsed)) startedAt = parsed;
            }
          } catch { /* cold cache → spinner without elapsed */ }
          sessions.push({ sessionId: agent.id, provider: 'claude', startedAt });
        }
      }
    } catch { /* relay down → local list only */ }
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/recent',
  asyncHandler(async (req: Request, res: Response) => {
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', 40, 1, 100);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    const page = sessionsService.listRecentSessions(limit, offset);
    res.json(createApiSuccessResponse(page));
  }),
);

router.get(
  '/sessions/archived',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions = sessionsService.listArchivedSessions();
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/:sessionId/provider-id',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const providerSessionId = sessionsService.getProviderSessionId(sessionId);
    res.json(createApiSuccessResponse({ sessionId: providerSessionId }));
  }),
);

router.get(
  '/sessions/:sessionId/token-usage',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

// Must stay registered after the static and session-specific routes so their
// literals never match the generic `:sessionId` parameter.
router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.getSessionDetailsById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    // MYMU: lockdown downgrades permanent deletion to archive (FORK.md S6)
    const locked = isLockdownEnabled();
    const force = locked ? false : (parseOptionalBooleanQuery(req.query.force, 'force') ?? false);
    const deletedFromDisk = locked ? false : (parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force);
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
      force,
      deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/restore',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.put(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/:sessionId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', null, 0);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);

    const result = await sessionsService.fetchHistory(sessionId, {
      limit,
      offset,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.get('/search/sessions', asyncHandler(async (req: Request, res: Response) => {
  const query = parseSessionSearchQuery(req.query.q);
  const limit = parseSessionSearchLimit(req.query.limit);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const abortController = new AbortController();
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  try {
    await sessionConversationsSearchService.search({
      query,
      limit,
      signal: abortController.signal,
      onTitleResults: (titleResults) => {
        if (!closed) {
          res.write(`event: title-results\ndata: ${JSON.stringify({ titleResults })}\n\n`);
        }
      },
      onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
        if (closed) {
          return;
        }

        if (projectResult) {
          res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
          return;
        }

        res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
      },
    });

    if (!closed) {
      res.write('event: done\ndata: {}\n\n');
    }
  } catch (error) {
    console.error('Error searching conversations:', error);
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
    }
  } finally {
    if (!closed) {
      res.end();
    }
  }
}));

export default router;
