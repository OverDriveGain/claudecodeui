import { useCallback, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import { Button } from '../../../shared/view/ui';
import { errorText } from '../../../utils/readError';
import { flowsApi } from '../api';
import { flowMeta, flowStatus, knowledgeOrigin, shortPath } from '../flowLabels';
import type { FlowKnowledge, FlowKnowledgeDraft, FlowProject, FlowSummary } from '../types';

import { BackLink, ErrorNote, SectionTitle, StatusText } from './parts';

type Props = {
  projectId: string;
  onBack: () => void;
  onNewFlow: () => void;
  onOpenFlow: (flowId: string) => void;
  onOpenSession: (sessionId: string) => void;
};

export default function ProjectScreen({ projectId, onBack, onNewFlow, onOpenFlow, onOpenSession }: Props) {
  const [project, setProject] = useState<FlowProject | null>(null);
  const [flows, setFlows] = useState<FlowSummary[] | null>(null);
  const [error, setError] = useState('');
  const [knowledge, setKnowledge] = useState<FlowKnowledge | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [knowledgeError, setKnowledgeError] = useState('');
  const [saving, setSaving] = useState(false);
  const [proposal, setProposal] = useState<FlowKnowledgeDraft | null>(null);
  const [askWhom, setAskWhom] = useState('');
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    try {
      const [projects, list] = await Promise.all([flowsApi.projects(), flowsApi.list(projectId)]);
      const found = projects.find((candidate) => candidate.id === projectId) ?? null;
      setProject(found);
      setFlows(list);
      setError(found ? '' : 'This project is not in your list any more.');
    } catch (failure) {
      setError(errorText(failure));
      setFlows((previous) => previous ?? []);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => window.clearInterval(timer);
  }, [load]);

  // The proposal of an agent, also one asked for on another device.
  const proposalState = proposal?.state;
  useEffect(() => {
    let cancelled = false;
    const read = () =>
      flowsApi.draft(projectId).then(
        (next) => { if (!cancelled) setProposal(next); },
        () => { /* the next tick asks again; the project itself reports a lost server */ },
      );
    if (proposalState === undefined) void read();
    const timer = proposalState === 'working' ? window.setInterval(() => void read(), 3000) : undefined;
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, proposalState]);

  const agents = project?.agents ?? [];
  const agentToAsk = agents.find((agent) => agent.sessionId === askWhom) ?? agents[0];

  const askAgent = async () => {
    if (asking || !agentToAsk) return;
    setAsking(true);
    setKnowledgeError('');
    try {
      setProposal(await flowsApi.startDraft(projectId, agentToAsk.sessionId));
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    } finally {
      setAsking(false);
    }
  };

  const dismissProposal = async () => {
    setKnowledgeError('');
    try {
      await flowsApi.dismissDraft(projectId);
      setProposal(null);
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    }
  };

  const editText = (text: string) => {
    setKnowledgeError('');
    setDraft(text);
    setEditing(true);
  };

  const startFromFiles = async () => {
    setKnowledgeError('');
    try {
      editText((await flowsApi.knowledge(projectId)).derivedText ?? '');
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    }
  };

  const openEditor = async () => {
    setKnowledgeError('');
    try {
      const current = await flowsApi.knowledge(projectId);
      setKnowledge(current);
      setDraft(current?.text ?? '');
      setEditing(true);
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    }
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setKnowledgeError('');
    try {
      setKnowledge(await flowsApi.saveKnowledge(projectId, draft));
      setEditing(false);
      setProposal(null);
      void load();
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  const facts = project?.knowledge ?? knowledge;
  const origin = knowledgeOrigin(facts);
  const proposalSession = proposal?.sessionId;
  const openChatButton = proposalSession ? (
    <Button variant="outline" size="sm" onClick={() => onOpenSession(proposalSession)}>
      Open chat
    </Button>
  ) : null;

  return (
    <div>
      <BackLink label="Projects" onClick={onBack} />
      <h1 className="mt-2 text-xl font-semibold text-foreground">{project?.name ?? 'Project'}</h1>
      {project ? <p className="mt-1 break-all text-sm text-muted-foreground">Folder: {shortPath(project.path)}</p> : null}
      <ErrorNote message={error} className="mt-4" />

      <SectionTitle>What agents should know</SectionTitle>
      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">PROJECT.md</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              What the product is, the rules, what good looks like. Every writer and reviewer reads it first.
            </p>
            {facts?.source !== 'PROJECT.md' && origin && !editing ? (
              <p className={`mt-1 text-xs ${facts?.source === 'derived' ? 'text-foreground' : 'text-amber-600 dark:text-amber-400'}`}>
                {facts?.source === 'derived' ? `Not written yet. ${origin}` : origin}
              </p>
            ) : null}
          </div>
          {!editing ? (
            <Button variant="outline" size="sm" onClick={() => void openEditor()}>
              Edit
            </Button>
          ) : null}
        </div>
        {editing ? (
          <div className="mt-3 space-y-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={14}
              spellCheck={false}
              className="w-full resize-y rounded-md border border-input bg-background p-3 font-mono text-[13px] leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              placeholder="# What this project is&#10;&#10;Rules, what good looks like, where things are."
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => { setEditing(false); setKnowledgeError(''); }}>
                Cancel
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void save()}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        ) : null}
        {!editing && proposal?.state === 'working' ? (
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-live="polite">
            <p className={`min-w-0 flex-1 break-words text-xs ${proposal.needs ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
              {proposal.needs?.message || `${proposal.agent ?? 'The agent'} is writing a proposal. You can leave this page.`}
            </p>
            {openChatButton}
          </div>
        ) : null}
        {!editing && proposal?.state === 'ready' ? (
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-live="polite">
            <p className="min-w-0 flex-1 text-xs text-foreground">
              {proposal.agent ?? 'The agent'} wrote a proposal. Nothing is saved until you save it.
            </p>
            <Button variant="ghost" size="sm" onClick={() => void dismissProposal()}>
              Discard
            </Button>
            <Button size="sm" onClick={() => editText(proposal.text ?? '')}>
              Review proposal
            </Button>
          </div>
        ) : null}
        {!editing && proposal?.state === 'failed' ? (
          <>
            <ErrorNote message={proposal.error || 'The agent could not write a proposal.'} className="mt-3" />
            <div className="mt-2">{openChatButton}</div>
          </>
        ) : null}
        {!editing && project && proposal?.state !== 'working' && proposal?.state !== 'ready' ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {facts?.source === 'derived' ? (
              <Button variant="outline" size="sm" onClick={() => void startFromFiles()}>
                Use this as a start
              </Button>
            ) : null}
            {agentToAsk ? (
              <Button variant="outline" size="sm" disabled={asking} onClick={() => void askAgent()}>
                {asking ? 'Asking…' : agents.length > 1 ? 'Fill from the agent' : `Fill from ${agentToAsk.name}`}
              </Button>
            ) : null}
            {agents.length > 1 ? (
              <select
                aria-label="Agent to ask"
                value={agentToAsk?.sessionId ?? ''}
                onChange={(event) => setAskWhom(event.target.value)}
                className="h-8 min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {agents.map((agent) => (
                  <option key={agent.sessionId} value={agent.sessionId}>
                    {agent.name}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        ) : null}
        <ErrorNote message={knowledgeError} className="mt-3" />
      </div>

      <SectionTitle>Flows</SectionTitle>
      <div className="space-y-2">
        {flows === null ? (
          <div className="h-[60px] animate-pulse rounded-xl border border-border bg-muted/40" aria-busy="true" />
        ) : flows.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">
            No flows in this project yet.
          </p>
        ) : (
          flows.map((flow) => {
            const status = flowStatus(flow);
            return (
              <button
                key={flow.id}
                type="button"
                onClick={() => onOpenFlow(flow.id)}
                className="flex w-full items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left hover:bg-accent/40"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">{flow.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{flowMeta(flow)}</span>
                </span>
                <StatusText tone={status.tone}>{status.label}</StatusText>
                <ChevronRight className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
              </button>
            );
          })
        )}
      </div>
      <Button className="mt-4 w-full sm:w-auto" disabled={!project} onClick={onNewFlow}>
        New flow
      </Button>
    </div>
  );
}
