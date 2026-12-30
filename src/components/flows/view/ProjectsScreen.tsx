import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Plus } from 'lucide-react';

import { Button, Input } from '../../../shared/view/ui';
import { errorText } from '../../../utils/readError';
import { flowsApi } from '../api';
import { plural, shortPath } from '../flowLabels';
import type { FlowProject } from '../types';

import { ErrorNote } from './parts';

export default function ProjectsScreen({ onOpen }: { onOpen: (projectId: string) => void }) {
  const [projects, setProjects] = useState<FlowProject[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [addError, setAddError] = useState('');
  const [saving, setSaving] = useState(false);
  const [folders, setFolders] = useState<{ path: string; name: string }[]>([]);

  const load = useCallback(async () => {
    try {
      setProjects(await flowsApi.projects());
      setError('');
    } catch (failure) {
      setError(errorText(failure));
      setProjects((previous) => previous ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Folders the server knows from its chats: offered where there is no project yet, and while adding one.
  const wantsFolders = adding || projects?.length === 0;
  useEffect(() => {
    if (!wantsFolders) return undefined;
    let cancelled = false;
    flowsApi.suggestions().then(
      (list) => { if (!cancelled) setFolders(list); },
      () => { /* suggestions only; the path can still be typed */ },
    );
    return () => { cancelled = true; };
  }, [wantsFolders]);

  const typed = path.trim().toLowerCase();
  const offered = folders.filter((folder) => !typed || `${folder.path} ${folder.name}`.toLowerCase().includes(typed)).slice(0, 12);

  const add = async (folder = path) => {
    if (!folder.trim() || saving) return;
    setSaving(true);
    setAddError('');
    try {
      const project = await flowsApi.addProject(folder.trim(), name.trim() || undefined);
      setAdding(false);
      setPath('');
      setName('');
      if (project?.id) onOpen(project.id);
      else void load();
    } catch (failure) {
      setAddError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h1 className="text-xl font-semibold text-foreground">Projects</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        A project is a folder, what agents should know about it, and its flows.
      </p>
      <ErrorNote message={error} className="mt-4" />

      <div className="mt-4 space-y-2">
        {projects === null ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-[68px] animate-pulse rounded-xl border border-border bg-muted/40" />
            ))}
          </div>
        ) : projects.length === 0 && !error ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No projects yet. A project appears here for every folder one of your agents works in, or add a folder below.
          </p>
        ) : (
          projects.map((project) => (
            <button
              key={project.id}
              type="button"
              onClick={() => onOpen(project.id)}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left hover:bg-accent/40"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">{project.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{shortPath(project.path)}</span>
                <span className="block text-xs text-muted-foreground">
                  {plural(project.agents?.length ?? 0, 'agent')} · {plural(project.flowCount ?? 0, 'flow')}
                  {project.activeFlowCount ? ` · ${project.activeFlowCount} active` : ''}
                </span>
              </span>
              <ChevronRight className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
            </button>
          ))
        )}
      </div>

      {wantsFolders && offered.length > 0 ? (
        <div className="mt-4">
          <p className="text-xs font-medium text-muted-foreground">Folders from your chats</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {offered.map((folder) => (
              <Button key={folder.path} variant="outline" size="sm" title={folder.path} disabled={saving} onClick={() => void add(folder.path)}>
                <Plus /> {folder.name}
              </Button>
            ))}
          </div>
          {!adding ? <ErrorNote message={addError} className="mt-2" /> : null}
        </div>
      ) : null}

      {adding ? (
        <div className="mt-4 space-y-2 rounded-xl border border-border bg-card p-4">
          <label className="block text-xs font-medium text-muted-foreground" htmlFor="flows-project-path">
            Folder on this host
          </label>
          <Input
            id="flows-project-path"
            value={path}
            autoFocus
            placeholder="/home/you/Projects/app"
            onChange={(event) => setPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void add();
            }}
          />
          <label className="block pt-1 text-xs font-medium text-muted-foreground" htmlFor="flows-project-name">
            Name (optional)
          </label>
          <Input id="flows-project-name" value={name} onChange={(event) => setName(event.target.value)} />
          <ErrorNote message={addError} />
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={() => { setAdding(false); setAddError(''); }}>
              Cancel
            </Button>
            <Button size="sm" disabled={!path.trim() || saving} onClick={() => void add()}>
              {saving ? 'Adding…' : 'Add project'}
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="outline" size="sm" className="mt-4" onClick={() => setAdding(true)}>
          <Plus /> Add project
        </Button>
      )}
    </div>
  );
}
