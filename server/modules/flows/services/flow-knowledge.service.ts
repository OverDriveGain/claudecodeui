import path from 'node:path';

import { flowFiles } from '@/modules/flows/services/flow-files.service.js';
import type { FlowKnowledgeSource } from '@/shared/types.js';

/**
 * What a project says about itself. `PROJECT.md` is the text a person wrote
 * for this purpose. Without it, a fixed set of well-known files of the same
 * folder stands in, read-only and marked as derived.
 *
 * The set is closed on purpose: a project folder can be an agent's home base,
 * where notes, memory and credential files lie next to the README, and this
 * text is sent to reviewers of other companies' models.
 */

export const KNOWLEDGE_FILE = 'PROJECT.md';
/** README first: it describes the project, the others mostly instruct an agent. */
const FALLBACK_FILES = ['README.md', 'CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];
const MAX_FILE_BYTES = 20 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024;

type ProjectKnowledge = {
  path: string;
  /** Whether PROJECT.md itself is there; the stand-in files never make this true. */
  exists: boolean;
  /** PROJECT.md's own text; empty when it is missing or blank. */
  text: string;
  source: 'PROJECT.md' | 'derived' | 'none';
  derivedText: string;
  sources: FlowKnowledgeSource[];
};

function decode(bytes: Buffer, limit: number): { text: string; truncated: boolean } {
  const truncated = bytes.length > limit;
  const text = bytes.subarray(0, limit).toString('utf8');
  // A cut can fall inside a character; its broken rest is not part of the text.
  return { text: (truncated ? text.replace(/\uFFFD+$/, '') : text).trim(), truncated };
}

/** Used by the flow projects service (list, project page) and the flow engine (prompts). */
export async function readProjectKnowledge(projectPath: string, files: typeof flowFiles = flowFiles): Promise<ProjectKnowledge> {
  const file = path.join(projectPath, KNOWLEDGE_FILE);
  const own = await files.read(file);
  const base = { path: file, exists: own !== null, text: own ?? '', derivedText: '', sources: [] };
  if (own?.trim()) return { ...base, source: 'PROJECT.md' };

  const parts: string[] = [];
  const sources: FlowKnowledgeSource[] = [];
  const seen = new Set<string>();
  let left = MAX_TOTAL_BYTES;
  for (const { name, bytes } of await files.readRegular(projectPath, FALLBACK_FILES, MAX_FILE_BYTES + 1)) {
    if (bytes.includes(0)) continue;
    const whole = decode(bytes, MAX_FILE_BYTES);
    if (!whole.text || seen.has(whole.text)) continue;
    seen.add(whole.text);
    if (left <= 0) {
      parts.push(`[${name} was left out: the limit of ${MAX_TOTAL_BYTES / 1024} KB is reached]`);
      continue;
    }
    const taken = left < MAX_FILE_BYTES ? decode(bytes, left) : whole;
    left -= Math.min(bytes.length, MAX_FILE_BYTES, left);
    parts.push(`## From ${name}\n\n${taken.text}${taken.truncated ? `\n\n[… ${name} was cut here, it is longer]` : ''}`);
    sources.push({ name, truncated: taken.truncated });
  }
  return { ...base, source: sources.length > 0 ? 'derived' : 'none', derivedText: parts.join('\n\n'), sources };
}
