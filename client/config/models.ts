/**
 * Agentic - Modern chat interface for Claude Agent SDK
 * Copyright (C) 2025 KenKai
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Model Configuration
 *
 * Centralized definitions for all available AI models.
 * Add new models here to make them available in the UI.
 */

export type ProviderType = 'anthropic' | 'codex' | 'gemini';

export const DEFAULT_MODEL_ID = 'opus-5-5';

const LEGACY_MODEL_ALIASES: Record<string, string> = {
  'opus-4-7': 'opus-5',
  'opus-4-8': 'opus-5',
  'fable-5-1': 'fable-5-2',
  'codex-5-6-terra': 'codex-6-sol',
  'codex-5-6-luna': 'codex-6-luna',
};

export interface ModelConfig {
  id: string;
  name: string;
  description: string;
  apiModelId: string;
  provider: ProviderType;
}

/**
 * Available Models
 *
 * Add new models to this array to make them available in the model selector.
 */
export const AVAILABLE_MODELS: ModelConfig[] = [
  {
    id: 'opus-5-5',
    name: 'Claude Opus 5.5',
    description: 'Latest Opus for long-running agentic coding and knowledge work',
    apiModelId: 'claude-opus-5-5',
    provider: 'anthropic',
  },
  {
    id: 'fable-5-2',
    name: 'Claude Fable 5.2',
    description: 'For demanding reasoning and long-horizon agentic work',
    apiModelId: 'claude-fable-5-2',
    provider: 'anthropic',
  },
  {
    id: 'opus-5',
    name: 'Claude Opus 5',
    description: 'Previous Opus model, retained for existing chats',
    apiModelId: 'claude-opus-5',
    provider: 'anthropic',
  },
  {
    id: 'fable-5',
    name: 'Claude Fable 5',
    description: 'Previous Fable model, retained for existing chats',
    apiModelId: 'claude-fable-5',
    provider: 'anthropic',
  },
  {
    id: 'sonnet',
    name: 'Claude Sonnet 5.5',
    description: 'Anthropic\'s newest Sonnet — the best combination of speed and intelligence',
    apiModelId: 'claude-sonnet-5-5',
    provider: 'anthropic',
  },
  {
    id: 'opus',
    name: 'Claude Opus 4.6',
    description: 'Powerful model with enhanced capabilities for advanced tasks',
    apiModelId: 'claude-opus-4-6',
    provider: 'anthropic',
  },
  {
    id: 'hive',
    name: 'Claude HIVE',
    description: 'Opus 5.5 orchestrator with a parallel agent swarm for complex tasks',
    apiModelId: 'claude-opus-5-5',
    provider: 'anthropic',
  },
  {
    id: 'haiku',
    name: 'Claude Haiku 4.5',
    description: 'Fast and efficient model for quick tasks and rapid responses',
    apiModelId: 'claude-haiku-4-5-20251001',
    provider: 'anthropic',
  },
  {
    id: 'codex-6-astra',
    name: 'Codex (GPT-6 Astra)',
    description: 'OpenAI Codex via ChatGPT — GPT-6 Astra for complex reasoning, coding, and computer use',
    apiModelId: 'gpt-6-astra',
    provider: 'codex',
  },
  {
    id: 'codex-6-sol',
    name: 'Codex (GPT-6 Sol)',
    description: 'OpenAI Codex via ChatGPT — built for complex coding and agentic workflows',
    apiModelId: 'gpt-6-sol',
    provider: 'codex',
  },
  {
    id: 'codex-6-luna',
    name: 'Codex (GPT-6 Luna)',
    description: 'OpenAI Codex via ChatGPT — efficient model for focused, high-volume tasks',
    apiModelId: 'gpt-6-luna',
    provider: 'codex',
  },
  {
    id: 'codex-5-6-sol',
    name: 'Codex (GPT-5.6 Sol)',
    description: 'OpenAI Codex via ChatGPT — reliable agentic workhorse for everyday tasks',
    apiModelId: 'gpt-5.6-sol',
    provider: 'codex',
  },
  {
    id: 'codex',
    name: 'Codex (GPT-5.5)',
    description: 'OpenAI Codex via ChatGPT — stable GPT-5.5 coding agent',
    apiModelId: 'gpt-5.5',
    provider: 'codex',
  },
  {
    id: 'codex-5-4',
    name: 'Codex (GPT-5.4)',
    description: 'OpenAI Codex via ChatGPT — stable GPT-5.4 coding agent',
    apiModelId: 'gpt-5.4',
    provider: 'codex',
  },
  {
    id: 'codex-5-4-mini',
    name: 'Codex (GPT-5.4 mini)',
    description: 'OpenAI Codex via ChatGPT — faster, lighter GPT-5.4 mini',
    apiModelId: 'gpt-5.4-mini',
    provider: 'codex',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    description: 'Google Gemini via Antigravity — fast frontier reasoning for coding and agentic work',
    apiModelId: 'gemini-4-neon',
    provider: 'gemini',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    description: 'Google Gemini via Antigravity — most capable, for long-horizon projects',
    apiModelId: 'gemini-4-carbon',
    provider: 'gemini',
  },
];

/**
 * Get model configuration by ID
 */
export function getModelConfig(modelId: string): ModelConfig | undefined {
  return AVAILABLE_MODELS.find(m => m.id === modelId);
}

/**
 * Get the default model
 */
export function getDefaultModel(): ModelConfig {
  return AVAILABLE_MODELS.find(m => m.id === DEFAULT_MODEL_ID) || AVAILABLE_MODELS[0];
}

/**
 * Normalize persisted/requested model IDs to a currently available selector ID.
 */
export function normalizeModelId(modelId?: string | null): string {
  const candidate = modelId ? LEGACY_MODEL_ALIASES[modelId] || modelId : DEFAULT_MODEL_ID;
  return getModelConfig(candidate)?.id || getDefaultModel().id;
}

/**
 * Normalize an optional subagent model ID.
 * Returns null for empty/null inputs or the Anthropic-only 'hive' swarm preset
 * so standard single-model sessions never accidentally default into Orchestrator mode.
 */
export function normalizeOptionalModelId(modelId?: string | null): string | null {
  const trimmed = modelId?.trim();
  if (!trimmed) return null;
  const candidate = LEGACY_MODEL_ALIASES[trimmed] || trimmed;
  if (candidate === 'hive') return null;
  return getModelConfig(candidate)?.id ?? null;
}

/** Upgrade a saved new-chat preference once; persisted session models stay fixed. */
export function migrateModelPreference(modelId?: string | null, alreadyMigrated = false): string {
  if (!alreadyMigrated && modelId === 'opus-5') return 'opus-5-5';
  if (!alreadyMigrated && modelId === 'fable-5') return 'fable-5-2';
  return normalizeModelId(modelId);
}
