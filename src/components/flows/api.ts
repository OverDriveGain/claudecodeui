import { authenticatedFetch } from '../../utils/api';
import { errorText, readErrorResponse } from '../../utils/readError';

import type {
  Flow,
  FlowDocument,
  FlowKnowledge,
  FlowKnowledgeDraft,
  FlowParticipantInput,
  FlowProject,
  FlowProviderOption,
  FlowSessionOption,
  FlowSummary,
} from './types';

/**
 * One Flows API call. Resolves with the envelope's `data`; rejects with an
 * Error whose message is the server's own `error.message` (never blank).
 */
async function call<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await authenticatedFetch(url, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new Error(errorText(error, 'The server could not be reached.'));
  }
  if (!response.ok) {
    throw new Error(await readErrorResponse(response, `Request failed (${response.status}).`));
  }
  const payload = (await response.json().catch(() => null)) as { success?: boolean; data?: T } | null;
  if (!payload || payload.success === false) {
    throw new Error(errorText(payload, 'The server sent an answer that could not be read.'));
  }
  return payload.data as T;
}

const enc = encodeURIComponent;

export const flowsApi = {
  projects: () => call<{ projects: FlowProject[] }>('/api/flows/projects').then((d) => d?.projects ?? []),
  suggestions: () =>
    call<{ folders: { path: string; name: string }[] }>('/api/flows/projects/suggestions').then((d) => d?.folders ?? []),
  sessions: (id: string) =>
    call<{ sessions: FlowSessionOption[] }>(`/api/flows/projects/${enc(id)}/sessions`).then((d) => d?.sessions ?? []),
  addProject: (path: string, name?: string) =>
    call<FlowProject>('/api/flows/projects', 'POST', { path, ...(name ? { name } : {}) }),
  removeProject: (id: string) => call<unknown>(`/api/flows/projects/${enc(id)}`, 'DELETE'),
  knowledge: (id: string) => call<FlowKnowledge>(`/api/flows/projects/${enc(id)}/knowledge`),
  saveKnowledge: (id: string, text: string) =>
    call<FlowKnowledge>(`/api/flows/projects/${enc(id)}/knowledge`, 'PUT', { text }),
  /** Asks an agent of the project for a PROJECT.md proposal; nothing is saved by it. */
  startDraft: (id: string, sessionId: string) =>
    call<FlowKnowledgeDraft>(`/api/flows/projects/${enc(id)}/knowledge/draft`, 'POST', { sessionId }),
  draft: (id: string) => call<FlowKnowledgeDraft>(`/api/flows/projects/${enc(id)}/knowledge/draft`),
  dismissDraft: (id: string) => call<unknown>(`/api/flows/projects/${enc(id)}/knowledge/draft`, 'DELETE'),
  providers: (projectId: string) =>
    call<{ providers: FlowProviderOption[] }>(`/api/flows/providers?projectId=${enc(projectId)}`).then(
      (d) => d?.providers ?? [],
    ),
  list: (projectId?: string) =>
    call<{ flows: FlowSummary[] }>(`/api/flows${projectId ? `?projectId=${enc(projectId)}` : ''}`).then(
      (d) => d?.flows ?? [],
    ),
  create: (input: {
    projectId: string;
    title?: string;
    task: string;
    afterApproval?: string;
    writer: FlowParticipantInput;
    reviewers: FlowParticipantInput[];
  }) => call<Flow>('/api/flows', 'POST', input),
  get: (id: string) => call<Flow>(`/api/flows/${enc(id)}`),
  document: (id: string) => call<FlowDocument>(`/api/flows/${enc(id)}/document`),
  /** `afterApproval` replaces the flow's own text; '' = nothing happens after the approval. */
  approve: (id: string, afterApproval: string) =>
    call<Flow>(`/api/flows/${enc(id)}/approve`, 'POST', { afterApproval: afterApproval.trim() }),
  round: (id: string, note?: string) =>
    call<Flow>(`/api/flows/${enc(id)}/round`, 'POST', note?.trim() ? { note: note.trim() } : {}),
  stop: (id: string) => call<Flow>(`/api/flows/${enc(id)}/stop`, 'POST', {}),
  retry: (id: string, stepId?: string) =>
    call<Flow>(`/api/flows/${enc(id)}/retry`, 'POST', stepId ? { stepId } : {}),
  remove: (id: string) => call<unknown>(`/api/flows/${enc(id)}`, 'DELETE'),
};
