// Shapes of the Flows API (server contract v1). Kept loose where the server may add fields.

export type FlowProjectAgent = { sessionId: string; name: string; provider: string };

/** Where the project's knowledge comes from: PROJECT.md, other files standing in for it, or nothing. */
export type FlowKnowledgeFacts = {
  path?: string;
  exists?: boolean;
  updatedAt?: string | null;
  source?: 'PROJECT.md' | 'derived' | 'none';
  sources?: { name: string; truncated: boolean }[];
};

export type FlowProject = {
  id: string;
  name: string;
  path: string;
  added?: boolean;
  knowledge?: FlowKnowledgeFacts;
  agents: FlowProjectAgent[];
  flowCount: number;
  activeFlowCount?: number;
};

export type FlowKnowledge = FlowKnowledgeFacts & { text: string; derivedText?: string };

/** An agent's proposal for PROJECT.md. */
export type FlowKnowledgeDraft = {
  draftId: string | null;
  state: 'none' | 'working' | 'ready' | 'failed';
  text: string | null;
  error: string | null;
  needs?: FlowNeeds | null;
  sessionId: string | null;
  agent: string | null;
};

/** An ordinary chat session of the project that can go on inside a flow. */
export type FlowSessionOption = { sessionId: string; name: string; provider: string; updatedAt?: string };

export type FlowProviderOption = {
  provider: string;
  label: string;
  available: boolean;
  reason?: string;
  models: { value: string; label: string }[];
  defaultModel?: string | null;
};

export type FlowParticipantInput =
  | { kind: 'agent'; sessionId: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'fresh'; provider: string; model?: string };

export type FlowParticipant = {
  kind: 'agent' | 'fresh' | 'session';
  provider: string;
  model?: string | null;
  name: string;
  sessionId: string | null;
  sameProject?: boolean;
};

export type FlowStepState = 'waiting' | 'working' | 'done' | 'needs_you' | 'failed';
export type FlowNeeds = { kind: string; message: string };

export type FlowStep = {
  id: string;
  role: 'write' | 'review' | 'fix' | 'approve' | 'next';
  round: number;
  title: string;
  who: string;
  state: FlowStepState;
  sessionId: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  note?: string | null;
  needs?: FlowNeeds | null;
};

export type FlowState = 'running' | 'needs_you' | 'awaiting_approval' | 'doing_next' | 'approved' | 'stopped' | 'failed';

export type FlowFinding = {
  id: string;
  round: number;
  text: string;
  by: string;
  fixed: boolean | null;
  note?: string | null;
};

export type FlowDocumentRef = { path: string; name: string; exists?: boolean; updatedAt?: string | null };
export type FlowDocument = FlowDocumentRef & { text: string };

export type FlowSummary = {
  id: string;
  projectId: string;
  title: string;
  state: FlowState;
  round: number;
  /** What the writer does after the approval; null = nothing. */
  afterApproval?: string | null;
  /** The writer's reply once that step is done. */
  nextResult?: string | null;
  writer: FlowParticipant;
  reviewers: FlowParticipant[];
  document?: FlowDocumentRef | null;
  needsYou?: { stepId: string; sessionId: string | null; kind: string; message: string } | null;
  createdAt?: string;
  updatedAt?: string;
  endedAt?: string | null;
};

export type Flow = FlowSummary & {
  task: string;
  steps: FlowStep[];
  findings: FlowFinding[];
  changes: string[];
};
