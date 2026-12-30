import { useEffect, useMemo, useState } from 'react';

import { Button, Input } from '../../../shared/view/ui';
import { providerDisplayName } from '../../../utils/liveAgents';
import { errorText } from '../../../utils/readError';
import { flowsApi } from '../api';
import { knowledgeOrigin, reviewerHint, startHint } from '../flowLabels';
import type { FlowParticipantInput, FlowProject, FlowProviderOption, FlowSessionOption } from '../types';

import { BackLink, ErrorNote, GroupLabel, PickRow, SectionTitle } from './parts';

type Props = {
  projectId: string;
  onBack: () => void;
  onStarted: (flowId: string) => void;
};

type AgentOption = { sessionId: string; name: string; provider: string; projectId: string; projectName: string };

const agentKey = (sessionId: string) => `a:${sessionId}`;
const freshKey = (provider: string) => `f:${provider}`;
const sessionKey = (sessionId: string) => `s:${sessionId}`;

function ModelSelect({
  option,
  value,
  onChange,
}: {
  option: FlowProviderOption;
  value: string;
  onChange: (model: string) => void;
}) {
  if (!option.models || option.models.length === 0) return null;
  return (
    <label className="mt-2 flex items-center gap-2 pl-11 text-xs text-muted-foreground">
      Model
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground sm:max-w-xs"
      >
        {value === '' ? <option value="">Its own default</option> : null}
        {option.models.map((model) => (
          <option key={model.value} value={model.value}>
            {model.label || model.value}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function NewFlowScreen({ projectId, onBack, onStarted }: Props) {
  const [projects, setProjects] = useState<FlowProject[] | null>(null);
  const [providers, setProviders] = useState<FlowProviderOption[]>([]);
  const [sessions, setSessions] = useState<FlowSessionOption[]>([]);
  const [loadError, setLoadError] = useState('');
  const [writer, setWriter] = useState('');
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [writerModels, setWriterModels] = useState<Record<string, string>>({});
  const [reviewerModels, setReviewerModels] = useState<Record<string, string>>({});
  const [title, setTitle] = useState('');
  const [task, setTask] = useState('');
  const [afterApproval, setAfterApproval] = useState('');
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [projectsResult, providersResult, sessionsResult] = await Promise.allSettled([
        flowsApi.projects(),
        flowsApi.providers(projectId),
        flowsApi.sessions(projectId),
      ]);
      if (cancelled) return;
      const problems: string[] = [];
      if (projectsResult.status === 'fulfilled') {
        setProjects(projectsResult.value);
        const own = projectsResult.value.find((candidate) => candidate.id === projectId);
        if (!own) problems.push('This project is not in your list any more.');
        else if (own.agents?.[0]) setWriter((current) => current || agentKey(own.agents[0].sessionId));
      } else {
        setProjects([]);
        problems.push(errorText(projectsResult.reason));
      }
      if (providersResult.status === 'fulfilled') setProviders(providersResult.value);
      else problems.push(errorText(providersResult.reason));
      if (sessionsResult.status === 'fulfilled') setSessions(sessionsResult.value);
      else problems.push(errorText(sessionsResult.reason));
      setLoadError(problems.join(' '));
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const project = projects?.find((candidate) => candidate.id === projectId) ?? null;

  const allAgents = useMemo<AgentOption[]>(() => {
    const seen = new Set<string>();
    const list: AgentOption[] = [];
    // This project's agents first, then the others.
    const ordered = [...(projects ?? [])].sort((a, b) => Number(b.id === projectId) - Number(a.id === projectId));
    for (const candidate of ordered) {
      for (const agent of candidate.agents ?? []) {
        if (seen.has(agent.sessionId)) continue;
        seen.add(agent.sessionId);
        list.push({ ...agent, projectId: candidate.id, projectName: candidate.name });
      }
    }
    return list;
  }, [projects, projectId]);

  const ownAgents = allAgents.filter((agent) => agent.projectId === projectId);
  // Where live agents work in the project, those are the ones to pick.
  const ownSessions = ownAgents.length === 0 ? sessions : [];
  const modelFor = (models: Record<string, string>, option: FlowProviderOption) =>
    models[option.provider] ?? option.defaultModel ?? '';

  const pickWriter = (key: string) => {
    setWriter(key);
    // An agent cannot review its own draft.
    if (!key.startsWith('f:')) setReviewers((current) => current.filter((reviewer) => reviewer !== key));
  };
  const toggleReviewer = (key: string) =>
    setReviewers((current) => (current.includes(key) ? current.filter((reviewer) => reviewer !== key) : [...current, key]));
  const tagOf = (key: string) => {
    const index = reviewers.indexOf(key);
    return index >= 0 ? `Reviewer ${index + 1}` : '';
  };

  const toInput = (key: string, models: Record<string, string>): FlowParticipantInput | null => {
    if (key.startsWith('a:')) return { kind: 'agent', sessionId: key.slice(2) };
    if (key.startsWith('s:')) return { kind: 'session', sessionId: key.slice(2) };
    const option = providers.find((candidate) => candidate.provider === key.slice(2));
    if (!option) return null;
    const model = modelFor(models, option);
    return { kind: 'fresh', provider: option.provider, ...(model ? { model } : {}) };
  };

  const hint = startHint(reviewers.length, task, Boolean(writer));
  const canStart = !hint && !starting && Boolean(project);

  const start = async () => {
    if (!canStart) return;
    const writerInput = toInput(writer, writerModels);
    const reviewerInputs = reviewers
      .map((key) => toInput(key, reviewerModels))
      .filter((input): input is FlowParticipantInput => input !== null);
    if (!writerInput || reviewerInputs.length === 0) {
      setStartError('Pick a writer and at least one reviewer.');
      return;
    }
    setStarting(true);
    setStartError('');
    try {
      const flow = await flowsApi.create({
        projectId,
        ...(title.trim() ? { title: title.trim() } : {}),
        task: task.trim(),
        ...(afterApproval.trim() ? { afterApproval: afterApproval.trim() } : {}),
        writer: writerInput,
        reviewers: reviewerInputs,
      });
      if (flow?.id) onStarted(flow.id);
      else setStartError('The server started the flow but did not say which one.');
    } catch (failure) {
      setStartError(errorText(failure));
    } finally {
      setStarting(false);
    }
  };

  const freshSub = (option: FlowProviderOption, models: Record<string, string>) => {
    if (!option.available) return option.reason || 'Cannot be started on this host.';
    const model = modelFor(models, option);
    const label = option.models?.find((candidate) => candidate.value === model)?.label || model;
    return label || 'default model';
  };

  return (
    <div>
      <BackLink label={project?.name ?? 'Project'} onClick={onBack} />
      <h1 className="mt-2 text-xl font-semibold text-foreground">New flow</h1>
      <p className="mt-1 text-sm text-muted-foreground">in {project?.name ?? '…'}</p>
      {knowledgeOrigin(project?.knowledge) ? (
        <p className="mt-1 text-xs text-muted-foreground">
          What writers and reviewers read about the project: {knowledgeOrigin(project?.knowledge)}
        </p>
      ) : null}
      <ErrorNote message={loadError} className="mt-4" />

      <SectionTitle hint="The only one that changes the document. Any type: Claude, Codex, Antigravity, Kimi.">
        1 · Writer
      </SectionTitle>
      <GroupLabel>Agents of this project</GroupLabel>
      <div className="space-y-2">
        {projects === null ? (
          <div className="h-[56px] animate-pulse rounded-xl border border-border bg-muted/40" aria-busy="true" />
        ) : ownAgents.length === 0 ? (
          <p className="text-xs text-muted-foreground">No agent works in this folder. {ownSessions.length > 0 ? 'Pick a session or start a fresh one below.' : 'Start a fresh session below.'}</p>
        ) : (
          ownAgents.map((agent) => {
            const key = agentKey(agent.sessionId);
            return (
              <PickRow
                key={key}
                provider={agent.provider}
                name={agent.name}
                sub={providerDisplayName(agent.provider)}
                tag={writer === key ? 'Writer' : ''}
                selected={writer === key}
                onPick={() => pickWriter(key)}
              />
            );
          })
        )}
      </div>
      {ownSessions.length > 0 ? (
        <>
          <GroupLabel hint="It goes on in the same conversation and brings what it already knows.">
            Sessions of this project
          </GroupLabel>
          <div className="space-y-2">
            {ownSessions.map((session) => {
              const key = sessionKey(session.sessionId);
              return (
                <PickRow
                  key={key}
                  provider={session.provider}
                  name={session.name}
                  sub={providerDisplayName(session.provider)}
                  tag={writer === key ? 'Writer' : ''}
                  selected={writer === key}
                  onPick={() => pickWriter(key)}
                />
              );
            })}
          </div>
        </>
      ) : null}
      <GroupLabel hint="A new session of any type. It reads the project's background and the code, and stays open until you approve.">
        Start fresh in this project
      </GroupLabel>
      <div className="space-y-2">
        {providers.map((option) => {
          const key = freshKey(option.provider);
          const selected = writer === key;
          return (
            <PickRow
              key={key}
              provider={option.provider}
              name={option.label}
              sub={freshSub(option, writerModels)}
              tag={selected ? 'Writer' : ''}
              selected={selected}
              disabled={!option.available}
              onPick={() => pickWriter(key)}
            >
              {selected ? (
                <ModelSelect
                  option={option}
                  value={modelFor(writerModels, option)}
                  onChange={(model) => setWriterModels((current) => ({ ...current, [option.provider]: model }))}
                />
              ) : null}
            </PickRow>
          );
        })}
      </div>

      <SectionTitle hint={reviewerHint(reviewers.length)}>2 · Reviewers</SectionTitle>
      <GroupLabel hint="A new session in the project folder. Knows the project, not the writer's assumptions. Closed afterwards.">
        Start fresh in this project
      </GroupLabel>
      <div className="space-y-2">
        {providers.map((option) => {
          const key = freshKey(option.provider);
          const selected = reviewers.includes(key);
          return (
            <PickRow
              key={key}
              provider={option.provider}
              name={option.label}
              sub={freshSub(option, reviewerModels)}
              tag={tagOf(key)}
              selected={selected}
              disabled={!option.available}
              onPick={() => toggleReviewer(key)}
            >
              {selected ? (
                <ModelSelect
                  option={option}
                  value={modelFor(reviewerModels, option)}
                  onChange={(model) => setReviewerModels((current) => ({ ...current, [option.provider]: model }))}
                />
              ) : null}
            </PickRow>
          );
        })}
      </div>
      {ownSessions.some((session) => sessionKey(session.sessionId) !== writer) ? (
        <>
          <GroupLabel hint="It goes on in the same conversation and brings what it already knows.">
            Sessions of this project
          </GroupLabel>
          <div className="space-y-2">
            {ownSessions.filter((session) => sessionKey(session.sessionId) !== writer).map((session) => {
              const key = sessionKey(session.sessionId);
              return (
                <PickRow
                  key={key}
                  provider={session.provider}
                  name={session.name}
                  sub={providerDisplayName(session.provider)}
                  tag={tagOf(key)}
                  selected={reviewers.includes(key)}
                  onPick={() => toggleReviewer(key)}
                />
              );
            })}
          </div>
        </>
      ) : null}
      <GroupLabel hint="Any agent from your list, also from another project. It brings what it already knows.">
        Your agents
      </GroupLabel>
      <div className="space-y-2">
        {allAgents.filter((agent) => agentKey(agent.sessionId) !== writer).length === 0 ? (
          <p className="text-xs text-muted-foreground">No other agent in your list.</p>
        ) : (
          allAgents
            .filter((agent) => agentKey(agent.sessionId) !== writer)
            .map((agent) => {
              const key = agentKey(agent.sessionId);
              return (
                <PickRow
                  key={key}
                  provider={agent.provider}
                  name={agent.name}
                  sub={`${providerDisplayName(agent.provider)}${
                    agent.projectId === projectId ? ' · this project' : ` · from ${agent.projectName}`
                  }`}
                  tag={tagOf(key)}
                  selected={reviewers.includes(key)}
                  onPick={() => toggleReviewer(key)}
                />
              );
            })
        )}
      </div>

      <SectionTitle hint="The flow stops and asks you before anything is final.">
        3 · What should the writer write?
      </SectionTitle>
      <Input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder="Title (optional), e.g. QR pairing requirements"
        className="mb-2 h-10"
      />
      <textarea
        value={task}
        onChange={(event) => setTask(event.target.value)}
        rows={5}
        className="w-full resize-y rounded-md border border-input bg-background p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        placeholder="Write the requirements for …"
      />
      <SectionTitle hint="Once you approve, the writer does this in the same conversation. You can still change it then.">
        After approval (optional)
      </SectionTitle>
      <textarea
        aria-label="After approval (optional)"
        value={afterApproval}
        onChange={(event) => setAfterApproval(event.target.value)}
        rows={2}
        maxLength={4000}
        className="w-full resize-y rounded-md border border-input bg-background p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        placeholder="e.g. Make the video from this plan"
      />
      <ErrorNote message={startError} className="mt-3" />
      <div className="mt-4 flex flex-wrap items-center gap-3 pb-6">
        <Button disabled={!canStart} onClick={() => void start()}>
          {starting ? 'Starting…' : 'Start flow'}
        </Button>
        {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      </div>
    </div>
  );
}
