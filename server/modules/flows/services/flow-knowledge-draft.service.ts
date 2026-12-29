import { randomBytes } from 'node:crypto';

import { buildKnowledgeDraftPrompt, parseKnowledgeDraft } from '@/modules/flows/services/flow-text.service.js';
import type { FlowKnowledgeDraft, FlowRecord, FlowStepNeeds, FlowTurnHooks, FlowTurnOutcome } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * "Fill from the agent": one turn in the normal chat of a project's own agent
 * that answers with a proposal for PROJECT.md.
 *
 * The proposal is only ever handed to a person. Nothing here writes a file:
 * saving is the ordinary PUT of the knowledge text, so no flow reads a text
 * nobody looked at and an existing PROJECT.md is never replaced by an agent.
 * Proposals live in memory; after a server restart the text is still in the
 * agent's chat.
 */

type DraftAgent = { sessionId: string; name: string; provider: string };
type DraftDependencies = {
  runTurn(owner: FlowRecord['owner'], sessionId: string, prompt: string, hooks: FlowTurnHooks): Promise<FlowTurnOutcome>;
  agentStates(): Promise<Array<{ id: string; connected: boolean; running: boolean }>>;
  /** Agents taking part in a flow that has not ended. */
  busyAgentSessions(): Set<string>;
};
type StoredDraft = Omit<FlowKnowledgeDraft, 'state'> & { state: 'working' | 'ready' | 'failed' };

const NO_DRAFT: FlowKnowledgeDraft = {
  draftId: null, state: 'none', text: null, error: null, needs: null, sessionId: null, agent: null, startedAt: null, endedAt: null,
};

/** Used by the flows service (real agents) and the draft tests (stand-ins). */
export function createKnowledgeDrafts(dependencies: DraftDependencies) {
  const drafts = new Map<string, StoredDraft>();
  // Kept apart from the drafts: a dismissed draft's turn still occupies the agent.
  const occupied = new Set<string>();
  const keyOf = (userId: string | number | null, projectId: string) => `${userId ?? ''}:${projectId}`;

  function pickAgent(agents: DraftAgent[], rawSessionId: unknown): DraftAgent {
    if (agents.length === 0) {
      throw new AppError('No agent works in this project, so there is nobody to ask.', { code: 'NO_AGENT', statusCode: 409 });
    }
    if (typeof rawSessionId === 'string' && rawSessionId) {
      const chosen = agents.find((agent) => agent.sessionId === rawSessionId);
      if (!chosen) throw new AppError('This agent does not work in this project any more.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
      return chosen;
    }
    if (agents.length > 1) {
      throw new AppError('Several agents work in this project. Choose which one to ask.', {
        code: 'CHOOSE_AGENT', statusCode: 409, details: { agents },
      });
    }
    return agents[0];
  }

  async function requireFree(agent: DraftAgent): Promise<void> {
    const details = { agent: agent.name, sessionId: agent.sessionId };
    const state = (await dependencies.agentStates()).find((entry) => entry.id === agent.sessionId);
    if (!state?.connected) {
      throw new AppError(`${agent.name} is not connected right now.`, { code: 'AGENT_OFFLINE', statusCode: 409, details });
    }
    if (dependencies.busyAgentSessions().has(agent.sessionId)) {
      throw new AppError(`${agent.name} takes part in a flow that has not ended.`, { code: 'AGENT_BUSY', statusCode: 409, details });
    }
    if (state.running || occupied.has(agent.sessionId)) {
      throw new AppError(`${agent.name} is busy. Try again when it has finished.`, { code: 'AGENT_BUSY', statusCode: 409, details });
    }
  }

  return {
    async start(
      owner: FlowRecord['owner'],
      project: { id: string; name: string; path: string; agents: DraftAgent[] },
      rawSessionId: unknown,
    ): Promise<FlowKnowledgeDraft> {
      const agent = pickAgent(project.agents, rawSessionId);
      await requireFree(agent);
      // Checked again after the wait above: two taps must not start two turns.
      if (occupied.has(agent.sessionId)) {
        throw new AppError(`${agent.name} is busy. Try again when it has finished.`, {
          code: 'AGENT_BUSY', statusCode: 409, details: { agent: agent.name, sessionId: agent.sessionId },
        });
      }
      const draft: StoredDraft = {
        draftId: randomBytes(4).toString('hex'),
        state: 'working',
        text: null,
        error: null,
        needs: null,
        sessionId: agent.sessionId,
        agent: agent.name,
        startedAt: new Date().toISOString(),
        endedAt: null,
      };
      drafts.set(keyOf(owner.userId, project.id), draft);
      occupied.add(agent.sessionId);
      const end = (result: Partial<StoredDraft>) => Object.assign(draft, { needs: null, endedAt: new Date().toISOString() }, result);
      void dependencies.runTurn(owner, agent.sessionId, buildKnowledgeDraftPrompt(project.name, project.path), {
        onNeeds: (needs: FlowStepNeeds) => { draft.needs = needs; },
        onCleared: () => { draft.needs = null; },
      }).then((outcome) => {
        if (!outcome.ok) {
          end({ state: 'failed', error: outcome.needs?.message || 'The agent could not finish its answer.' });
          return;
        }
        const text = parseKnowledgeDraft(outcome.finalText ?? '') ?? parseKnowledgeDraft(outcome.text);
        end(text
          ? { state: 'ready', text }
          : { state: 'failed', error: `${agent.name} answered without a text for PROJECT.md. Open its chat to see what it said.` });
      }).catch((error: unknown) => {
        end({ state: 'failed', error: (error as Error).message || 'The agent could not be asked.' });
      }).finally(() => { occupied.delete(agent.sessionId); });
      return { ...draft };
    },

    get(userId: string | number | null, projectId: string): FlowKnowledgeDraft {
      return { ...(drafts.get(keyOf(userId, projectId)) ?? NO_DRAFT) };
    },

    /** Forgets the proposal. A turn still under way ends by itself in the agent's chat. */
    dismiss(userId: string | number | null, projectId: string): void {
      drafts.delete(keyOf(userId, projectId));
    },
  };
}
