import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronRight, Workflow } from 'lucide-react';

import { errorText } from '../../utils/readError';

import { flowsApi } from './api';
import { plural } from './flowLabels';
import type { FlowProject } from './types';

/**
 * Top of the sidebar's Projects tab: the Flows projects (folder + PROJECT.md +
 * flows). The session tree stays underneath, under "Sessions".
 */
export default function SidebarFlowsProjects() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [projects, setProjects] = useState<FlowProject[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const list = await flowsApi.projects();
        if (!cancelled) {
          setProjects(list);
          setError('');
        }
      } catch (failure) {
        if (!cancelled) setError(errorText(failure));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  return (
    <div className="mb-2 px-2">
      <button
        type="button"
        onClick={() => navigate('/flows')}
        className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
      >
        <Workflow className="h-3.5 w-3.5" />
        <span className="flex-1">Projects</span>
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
      {error ? <p className="px-1 py-1 text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      <div className="mt-1 space-y-1">
        {(projects ?? []).map((project) => {
          const active = pathname === `/flows/p/${encodeURIComponent(project.id)}` || pathname.startsWith(`/flows/p/${encodeURIComponent(project.id)}/`);
          return (
            <button
              key={project.id}
              type="button"
              onClick={() => navigate(`/flows/p/${encodeURIComponent(project.id)}`)}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent/60 ${active ? 'bg-accent' : ''}`}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-foreground">{project.name}</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {plural(project.agents?.length ?? 0, 'agent')} · {plural(project.flowCount ?? 0, 'flow')}
                </span>
              </span>
              {project.activeFlowCount ? (
                <span className="flex-shrink-0 rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                  {project.activeFlowCount}
                </span>
              ) : null}
            </button>
          );
        })}
        {projects !== null && projects.length === 0 && !error ? (
          <p className="px-1 py-1 text-xs text-muted-foreground">No projects yet.</p>
        ) : null}
      </div>
      <div className="mt-3 px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Sessions</div>
    </div>
  );
}
