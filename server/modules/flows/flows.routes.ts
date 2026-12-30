import express, { type Request, type Response } from 'express';

import { flowsService } from '@/modules/flows/services/flows.service.js';
import { effectiveAgentAllowRaw, effectiveAgentDenyRaw, effectiveLinuxUser } from '@/services/user-context.js';
import type { FlowRecord } from '@/shared/types.js';
import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

/**
 * `/api/flows` — projects, their PROJECT.md, and writer/reviewer flows.
 * Mounted behind the login check; every operation is scoped to the caller.
 */
const router = express.Router();

type AuthedRequest = Request & { user?: Record<string, unknown> };

const userIdOf = (req: Request): string | number | null => {
  const user = (req as AuthedRequest).user;
  const id = user?.id ?? user?.userId;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
};

/** The caller's visibility, stored with a flow so its background turns see exactly what the caller may see. */
const ownerOf = (req: Request): FlowRecord['owner'] => {
  const user = (req as AuthedRequest).user ?? null;
  return {
    userId: userIdOf(req),
    agentAllowRaw: effectiveAgentAllowRaw(user as never),
    agentDenyRaw: effectiveAgentDenyRaw(user as never),
    linuxUser: effectiveLinuxUser(user as never),
  };
};

const bodyOf = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
const param = (req: Request, name: string): string => String(req.params[name] ?? '');

router.get('/projects', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ projects: await flowsService.listProjects(userIdOf(req)) }));
}));

router.post('/projects', asyncHandler(async (req: Request, res: Response) => {
  const body = bodyOf(req);
  res.status(201).json(createApiSuccessResponse(await flowsService.addProject(userIdOf(req), body.path, body.name)));
}));

router.get('/projects/suggestions', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ folders: await flowsService.suggestProjects(userIdOf(req)) }));
}));

router.get('/projects/:id/sessions', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ sessions: await flowsService.listProjectSessions(userIdOf(req), param(req, 'id')) }));
}));

router.get('/projects/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.getProject(userIdOf(req), param(req, 'id'))));
}));

router.delete('/projects/:id', asyncHandler(async (req: Request, res: Response) => {
  flowsService.removeProject(userIdOf(req), param(req, 'id'));
  res.json(createApiSuccessResponse({ removed: true }));
}));

router.get('/projects/:id/knowledge', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.readKnowledge(userIdOf(req), param(req, 'id'))));
}));

router.put('/projects/:id/knowledge', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.writeKnowledge(userIdOf(req), param(req, 'id'), bodyOf(req).text)));
}));

router.post('/projects/:id/knowledge/draft', asyncHandler(async (req: Request, res: Response) => {
  res.status(202).json(createApiSuccessResponse(await flowsService.startKnowledgeDraft(ownerOf(req), param(req, 'id'), bodyOf(req).sessionId)));
}));

router.get('/projects/:id/knowledge/draft', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.getKnowledgeDraft(userIdOf(req), param(req, 'id'))));
}));

router.delete('/projects/:id/knowledge/draft', asyncHandler(async (req: Request, res: Response) => {
  flowsService.dismissKnowledgeDraft(userIdOf(req), param(req, 'id'));
  res.json(createApiSuccessResponse({ removed: true }));
}));

router.get('/providers', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse({ providers: await flowsService.listFreshProviders(userIdOf(req)) }));
}));

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : null;
  res.json(createApiSuccessResponse({ flows: flowsService.listFlows(userIdOf(req), projectId) }));
}));

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(createApiSuccessResponse(await flowsService.createFlow(ownerOf(req), bodyOf(req))));
}));

router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(flowsService.getFlow(userIdOf(req), param(req, 'id'))));
}));

router.get('/:id/document', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.readDocument(userIdOf(req), param(req, 'id'))));
}));

router.post('/:id/approve', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(flowsService.approve(userIdOf(req), param(req, 'id'), bodyOf(req).afterApproval)));
}));

router.post('/:id/round', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(flowsService.anotherRound(userIdOf(req), param(req, 'id'), bodyOf(req).note)));
}));

router.post('/:id/stop', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await flowsService.stop(userIdOf(req), param(req, 'id'))));
}));

router.post('/:id/retry', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(flowsService.retry(userIdOf(req), param(req, 'id'), bodyOf(req).stepId)));
}));

router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  flowsService.remove(userIdOf(req), param(req, 'id'));
  res.json(createApiSuccessResponse({ removed: true }));
}));

export default router;
