import { useCallback, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import { Button } from '../../../shared/view/ui';
import { errorText } from '../../../utils/readError';
import { flowsApi } from '../api';
import { flowMeta, flowStatus, shortPath } from '../flowLabels';
import type { FlowKnowledge, FlowProject, FlowSummary } from '../types';

import { BackLink, ErrorNote, SectionTitle, StatusText } from './parts';

type Props = {
  projectId: string;
  onBack: () => void;
  onNewFlow: () => void;
  onOpenFlow: (flowId: string) => void;
};

export default function ProjectScreen({ projectId, onBack, onNewFlow, onOpenFlow }: Props) {
  const [project, setProject] = useState<FlowProject | null>(null);
  const [flows, setFlows] = useState<FlowSummary[] | null>(null);
  const [error, setError] = useState('');
  const [knowledge, setKnowledge] = useState<FlowKnowledge | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [knowledgeError, setKnowledgeError] = useState('');
  const [saving, setSaving] = useState(false);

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
      void load();
    } catch (failure) {
      setKnowledgeError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  const knowledgeExists = knowledge?.exists ?? project?.knowledge?.exists;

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
            {knowledgeExists === false && !editing ? (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">Not written yet.</p>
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
