import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FlowRecord } from '@/shared/types.js';

/**
 * Disk storage for flows and for the projects a person added by hand.
 *
 * One JSON file per flow plus `projects.json`, under `FLOWS_DATA_DIR` (default
 * `~/.cloudcli/flows`). Flows are small and few, and a file per flow keeps a
 * half-written flow from damaging the others. Writes go through a temp file and
 * a rename so a crash never leaves a truncated record.
 */

type AddedProject = { id: string; path: string; name: string | null; userId: string | number | null };

type FlowStore = {
  loadFlows(): FlowRecord[];
  saveFlow(flow: FlowRecord): void;
  deleteFlow(id: string): void;
  loadAddedProjects(): AddedProject[];
  saveAddedProjects(projects: AddedProject[]): void;
};

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Used by the flows barrel (the live store) and by the flow tests (a temp directory). */
export function createFlowStore(directory?: string): FlowStore {
  const dir = directory || process.env.FLOWS_DATA_DIR || path.join(os.homedir(), '.cloudcli', 'flows');
  const flowFile = (id: string) => path.join(dir, `flow-${id.replace(/[^a-z0-9-]/gi, '')}.json`);
  const projectsFile = path.join(dir, 'projects.json');

  return {
    loadFlows() {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return [];
      }
      const flows: FlowRecord[] = [];
      for (const name of names) {
        if (!/^flow-[a-z0-9-]+\.json$/i.test(name)) continue;
        try {
          flows.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as FlowRecord);
        } catch (error) {
          console.warn('[flows] unreadable flow file skipped', { name, error: (error as Error).message });
        }
      }
      return flows;
    },
    saveFlow(flow) {
      writeAtomic(flowFile(flow.id), JSON.stringify(flow, null, 1));
    },
    deleteFlow(id) {
      fs.rmSync(flowFile(id), { force: true });
    },
    loadAddedProjects() {
      try {
        const parsed = JSON.parse(fs.readFileSync(projectsFile, 'utf8')) as unknown;
        return Array.isArray(parsed) ? (parsed as AddedProject[]) : [];
      } catch {
        return [];
      }
    },
    saveAddedProjects(projects) {
      writeAtomic(projectsFile, JSON.stringify(projects, null, 1));
    },
  };
}
