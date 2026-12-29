import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { readCodexCatalog } from '@/modules/providers/list/codex/codex-catalog.js';
import { resolveCodexProgram } from '@/modules/providers/list/codex/codex-program.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * Stands in only while Codex's own list cannot be read: the one model every
 * Codex version and account seen so far accepts.
 */
const CODEX_FALLBACK_MODELS: ProviderModelsDefinition = {
  OPTIONS: [{
    value: 'gpt-5.6-luna',
    label: 'GPT-5.6-Luna',
    description: 'Fast and affordable agentic coding model.',
    effort: {
      default: 'medium',
      values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }],
    },
  }],
  DEFAULT: 'gpt-5.6-luna',
};

const LIST_TTL_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;

const CODEX_CONFIG_PATH = path.join(os.homedir(), '.codex', 'config.toml');

/** Provider registry model adapter for Codex's own model list and active config. */
export class CodexProviderModels implements IProviderModels {
  private known: { until: number; models: ProviderModelsDefinition } | null = null;

  private asking: Promise<ProviderModelsDefinition> | null = null;

  /** What the account may use, asked from the program the chats run on. */
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (this.known && Date.now() < this.known.until) return this.known.models;
    this.asking ??= this.readModels().finally(() => { this.asking = null; });
    return this.asking;
  }

  private async readModels(): Promise<ProviderModelsDefinition> {
    let models: ProviderModelsDefinition | null = null;
    try {
      const program = await resolveCodexProgram();
      if (program) {
        models = await readCodexCatalog(spawn(program, ['app-server'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'] }));
      }
    } catch (error) {
      console.warn('[codex] could not read the model list', { error: (error as Error).message });
    }
    // An unread list is asked for again soon; meanwhile an older answer is better than the stand-in.
    this.known = models
      ? { until: Date.now() + LIST_TTL_MS, models }
      : { until: Date.now() + RETRY_MS, models: this.known?.models ?? CODEX_FALLBACK_MODELS };
    return this.known.models;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    try {
      const raw = await readFile(CODEX_CONFIG_PATH, 'utf8');
      const parsed = readObjectRecord(TOML.parse(raw));
      const model = readOptionalString(parsed?.model);
      const models = await this.getSupportedModels();
      // A config written for an older plan or version can name a model that is gone.
      return model && models.OPTIONS.some((option) => option.value === model)
        ? { model }
        : buildDefaultProviderCurrentActiveModel(models);
    } catch {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }
  }
}
