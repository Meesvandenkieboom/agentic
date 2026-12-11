/**
 * Agentic - Modern chat interface for Claude Agent SDK
 * Copyright (C) 2025 KenKai
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import React, { useState } from 'react';
import { GitBranch, X, Loader2 } from 'lucide-react';
import { AVAILABLE_MODELS, getModelConfig } from '../../config/models';
import {
  effortOptionsFor,
  normalizeEffort,
  DEFAULT_EFFORT,
  type ReasoningEffort,
} from './ReasoningEffortSelector';

interface BranchDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (config: {
    model?: string;
    subagentModel?: string | null;
    effort?: ReasoningEffort;
    subagentEffort?: ReasoningEffort;
    title?: string;
  }) => Promise<void>;
  parentSessionTitle: string;
  messagePreview?: string;
  messageIndex?: number;
  currentModel: string;
  currentSubagentModel?: string | null;
  currentEffort?: ReasoningEffort;
  currentSubagentEffort?: ReasoningEffort;
  workspaceOrigin?: 'managed' | 'external' | 'legacy';
}

export function BranchDialog({
  isOpen,
  onClose,
  onConfirm,
  parentSessionTitle,
  messagePreview,
  messageIndex,
  currentModel,
  currentSubagentModel = null,
  currentEffort = DEFAULT_EFFORT,
  currentSubagentEffort = DEFAULT_EFFORT,
  workspaceOrigin,
}: BranchDialogProps) {
  const [branchMode, setBranchMode] = useState<'single' | 'orchestrator'>(
    currentSubagentModel ? 'orchestrator' : 'single'
  );
  const [selectedModel, setSelectedModel] = useState(currentModel);
  const [selectedSubagentModel, setSelectedSubagentModel] = useState<string>(
    currentSubagentModel || (getModelConfig(currentModel)?.provider === 'gemini' ? 'opus-5-5' : 'gemini-4-neon')
  );
  const [selectedEffort, setSelectedEffort] = useState<ReasoningEffort>(currentEffort);
  const [selectedSubagentEffort, setSelectedSubagentEffort] = useState<ReasoningEffort>(currentSubagentEffort);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const isOrch = branchMode === 'orchestrator';
  const effectiveOrchModel = isOrch && selectedModel === 'hive' ? 'opus-5-5' : selectedModel;
  const orchProvider = getModelConfig(effectiveOrchModel)?.provider ?? 'anthropic';
  const effectiveOrchEffort = normalizeEffort(selectedEffort, orchProvider);
  const orchEffortOptions = effortOptionsFor(orchProvider);

  const subProvider = isOrch ? (getModelConfig(selectedSubagentModel)?.provider ?? 'anthropic') : null;
  const effectiveSubEffort = subProvider ? normalizeEffort(selectedSubagentEffort, subProvider) : DEFAULT_EFFORT;
  const subEffortOptions = subProvider ? effortOptionsFor(subProvider) : [];

  const selectableModels = AVAILABLE_MODELS.filter(m => m.id !== 'hive');

  const handleSubmit = async () => {
    setIsCreating(true);
    setError(null);

    try {
      await onConfirm({
        model: effectiveOrchModel,
        subagentModel: isOrch ? selectedSubagentModel : null,
        effort: effectiveOrchEffort,
        subagentEffort: isOrch ? effectiveSubEffort : undefined,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create branch');
    } finally {
      setIsCreating(false);
    }
  };

  const selectClass =
    'w-full px-3 py-2 bg-[rgb(38,40,42)] border border-[rgba(255,255,255,0.1)] rounded-lg text-sm text-[rgb(243,244,246)] focus:border-[rgb(165,180,252)] focus:outline-none cursor-pointer';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />

      <div className="relative z-10 w-full max-w-md mx-4 bg-[rgb(31,41,55)] border border-[rgba(255,255,255,0.1)] rounded-xl shadow-2xl">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[rgba(255,255,255,0.1)]">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-[rgba(99,102,241,0.2)]">
              <GitBranch size={20} className="text-[rgb(165,180,252)]" />
            </div>
            <h2 className="text-lg font-semibold text-[rgb(243,244,246)]">
              Branch Conversation
            </h2>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-[rgba(255,255,255,0.1)] transition-colors"
            disabled={isCreating}
          >
            <X size={20} className="text-[rgb(156,163,175)]" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">
          <div className="px-4 py-3 bg-[rgb(20,22,24)] rounded-lg border border-[rgba(255,255,255,0.05)]">
            <div className="text-xs text-[rgb(156,163,175)] mb-1">
              Branching from:{' '}
              <span className="font-medium text-[rgb(165,180,252)]">{parentSessionTitle}</span>
              {messageIndex !== undefined && (
                <span className="ml-1 opacity-70">at message #{messageIndex + 1}</span>
              )}
            </div>
            {messagePreview && (
              <div className="text-sm text-[rgb(156,163,175)] line-clamp-2 italic mt-1">
                &ldquo;{messagePreview.slice(0, 100)}{messagePreview.length > 100 ? '...' : ''}&rdquo;
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-black/25 border border-white/10">
            <button
              type="button"
              onClick={() => setBranchMode('single')}
              disabled={isCreating}
              className={`py-1.5 rounded-md text-xs font-medium transition-colors ${
                !isOrch ? 'bg-white/10 text-white' : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              Single
            </button>
            <button
              type="button"
              onClick={() => setBranchMode('orchestrator')}
              disabled={isCreating}
              className={`py-1.5 rounded-md text-xs font-medium transition-colors ${
                isOrch ? 'bg-white/10 text-white' : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              Orchestrator
            </button>
          </div>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-gray-300">
                {isOrch ? 'Orchestrator' : 'Model'}
              </label>
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={effectiveOrchModel}
                  onChange={(e) => setSelectedModel(e.target.value)}
                  className={`${selectClass} col-span-2`}
                  disabled={isCreating}
                >
                  {(isOrch ? selectableModels : AVAILABLE_MODELS).map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name} {model.id === currentModel ? '(current)' : ''}
                    </option>
                  ))}
                </select>
                <select
                  value={effectiveOrchEffort}
                  onChange={(e) => setSelectedEffort(e.target.value as ReasoningEffort)}
                  className={selectClass}
                  disabled={isCreating}
                >
                  {orchEffortOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {isOrch && (
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-gray-300">Subagent</label>
                <div className="grid grid-cols-3 gap-2">
                  <select
                    value={selectedSubagentModel}
                    onChange={(e) => setSelectedSubagentModel(e.target.value)}
                    className={`${selectClass} col-span-2`}
                    disabled={isCreating}
                  >
                    {selectableModels.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.name} {model.id === currentSubagentModel ? '(current)' : ''}
                      </option>
                    ))}
                  </select>
                  <select
                    value={effectiveSubEffort}
                    onChange={(e) => setSelectedSubagentEffort(e.target.value as ReasoningEffort)}
                    className={selectClass}
                    disabled={isCreating}
                  >
                    {subEffortOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>

          <p className="text-xs text-[rgb(156,163,175)]">
            {workspaceOrigin === 'managed'
              ? 'Portable handoff. Managed workspace will be copied in the background.'
              : 'Portable handoff. Branch shares the selected working directory.'}
          </p>

          {error && (
            <div className="px-4 py-3 bg-[rgba(239,68,68,0.1)] border border-[rgba(239,68,68,0.3)] rounded-lg">
              <p className="text-sm text-[rgb(252,165,165)]">{error}</p>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-3 px-6 py-4 border-t border-[rgba(255,255,255,0.1)]">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-[rgb(156,163,175)] hover:text-[rgb(243,244,246)] hover:bg-[rgba(255,255,255,0.1)] rounded-lg transition-all"
            disabled={isCreating}
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={isCreating}
            className="px-5 py-2 text-sm font-medium text-[rgb(17,24,39)] bg-gradient-to-r from-[rgb(165,180,252)] to-[rgb(196,181,253)] hover:from-[rgb(139,156,246)] hover:to-[rgb(180,165,247)] rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {isCreating ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                Creating...
              </>
            ) : (
              <>
                <GitBranch size={16} />
                Create Branch
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
