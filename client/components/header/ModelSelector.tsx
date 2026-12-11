/**
 * Agentic - Modern chat interface for Claude Agent SDK
 * Copyright (C) 2025 KenKai
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check, Lock } from 'lucide-react';
import { AVAILABLE_MODELS, type ModelConfig } from '../../config/models';

function shortModelName(model: ModelConfig): string {
  return model.name
    .replace(/^Claude\s+/i, '')
    .replace(/^Codex\s*\(([^)]+)\)$/i, '$1');
}

interface ModelSelectorProps {
  selectedModel: string;
  onModelChange: (modelId: string) => void;
  subagentModel: string | null;
  onSubagentModelChange: (modelId: string | null) => void;
  disabled?: boolean;
  hasMessages?: boolean;
}

export function ModelSelector({
  selectedModel,
  onModelChange,
  subagentModel,
  onSubagentModelChange,
  disabled = false,
  hasMessages = false,
}: ModelSelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [tab, setTab] = useState<'single' | 'orchestrator'>(subagentModel ? 'orchestrator' : 'single');
  const menuRef = useRef<HTMLDivElement>(null);

  const currentModel = AVAILABLE_MODELS.find(m => m.id === selectedModel) || AVAILABLE_MODELS[0];
  const currentSubagent = subagentModel
    ? AVAILABLE_MODELS.find(m => m.id === subagentModel) || null
    : null;

  useEffect(() => {
    setTab(subagentModel ? 'orchestrator' : 'single');
  }, [subagentModel, isOpen]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isOpen]);

  const selectableModels = AVAILABLE_MODELS.filter(m => m.id !== 'hive');
  const triggerDisabled = disabled && !subagentModel;

  const handleTabSwitch = (nextTab: 'single' | 'orchestrator') => {
    if (hasMessages) return;
    setTab(nextTab);
    if (nextTab === 'single') {
      onSubagentModelChange(null);
    } else if (!subagentModel) {
      if (selectedModel === 'hive') onModelChange('opus-5-5');
      onSubagentModelChange(currentModel.provider === 'gemini' ? 'opus-5-5' : 'gemini-4-neon');
    }
  };

  const handleSingleModelSelect = (modelId: string) => {
    onModelChange(modelId);
    onSubagentModelChange(null);
    setIsOpen(false);
  };

  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        onClick={() => !triggerDisabled && setIsOpen(v => !v)}
        disabled={triggerDisabled}
        className="flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg transition-colors"
        style={{
          color: triggerDisabled ? 'rgb(var(--text-secondary))' : 'rgb(var(--text-primary))',
          cursor: triggerDisabled ? 'not-allowed' : 'pointer',
          opacity: triggerDisabled ? 0.5 : 1,
        }}
        title={hasMessages && !currentSubagent ? 'Model locked for this conversation. Branch to change.' : undefined}
      >
        <span className="font-heading text-sm whitespace-nowrap">
          {currentSubagent
            ? `${shortModelName(currentModel)} → ${shortModelName(currentSubagent)}`
            : currentModel.name}
        </span>
        <ChevronDown
          size={16}
          style={{
            transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 0.2s',
          }}
        />
      </button>

      {isOpen && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: '100%',
            marginTop: '0.5rem',
            background: 'rgb(var(--bg-input))',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            borderRadius: '0.75rem',
            width: tab === 'orchestrator' ? '22rem' : '32rem',
            maxWidth: 'calc(100vw - 1rem)',
            zIndex: 9999,
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.4)',
          }}
        >
          <div className="p-2.5 border-b border-white/10">
            <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-black/25">
              <button
                type="button"
                disabled={hasMessages}
                onClick={() => handleTabSwitch('single')}
                className={`py-1.5 rounded-md text-xs font-medium transition-colors ${
                  tab === 'single'
                    ? 'bg-white/10 text-white'
                    : 'text-gray-400 hover:text-gray-200 disabled:opacity-40 disabled:cursor-not-allowed'
                }`}
              >
                Single
              </button>
              <button
                type="button"
                disabled={hasMessages && !subagentModel}
                onClick={() => handleTabSwitch('orchestrator')}
                className={`py-1.5 rounded-md text-xs font-medium transition-colors ${
                  tab === 'orchestrator'
                    ? 'bg-white/10 text-white'
                    : 'text-gray-400 hover:text-gray-200 disabled:opacity-40 disabled:cursor-not-allowed'
                }`}
              >
                Orchestrator
              </button>
            </div>
          </div>

          {tab === 'single' ? (
            <div style={{ padding: '0.5rem 1rem 1rem', maxHeight: '20rem', overflowY: 'auto' }}>
              {AVAILABLE_MODELS.map((model) => {
                const isSelected = !subagentModel && selectedModel === model.id;
                return (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => handleSingleModelSelect(model.id)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.75rem',
                      padding: '0.75rem',
                      marginBottom: '0.25rem',
                      background: isSelected ? 'rgba(255, 255, 255, 0.1)' : 'transparent',
                      border: 'none',
                      borderRadius: '0.5rem',
                      cursor: 'pointer',
                      transition: 'background 0.075s',
                      textAlign: 'left',
                    }}
                    onMouseEnter={(e) => {
                      if (!isSelected) e.currentTarget.style.background = 'rgba(244, 246, 248, 0.05)';
                    }}
                    onMouseLeave={(e) => {
                      if (!isSelected) e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                      <div className="font-medium text-sm" style={{ color: 'rgb(var(--text-primary))', lineHeight: 1.2 }}>
                        {model.name}
                      </div>
                      <div style={{ color: 'rgb(var(--text-secondary))', fontSize: '0.75rem', lineHeight: 1.3 }}>
                        {model.description}
                      </div>
                    </div>
                    {isSelected && (
                      <div style={{ paddingRight: '0.5rem' }}>
                        <Check size={16} strokeWidth={1.5} />
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="p-3.5 space-y-3">
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs text-gray-400">
                  <span>Orchestrator</span>
                  {hasMessages && <Lock size={11} className="text-gray-500" />}
                </div>
                <select
                  value={selectedModel === 'hive' ? 'opus-5-5' : selectedModel}
                  disabled={hasMessages}
                  onChange={(e) => onModelChange(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-black/30 border border-white/10 text-sm text-gray-100 focus:outline-none focus:border-white/25 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {selectableModels.map(m => (
                    <option key={m.id} value={m.id} className="bg-[#1a1c1e]">
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <div className="text-xs text-gray-400">Subagent</div>
                <select
                  value={subagentModel || 'gemini-4-neon'}
                  onChange={(e) => onSubagentModelChange(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-black/30 border border-white/10 text-sm text-gray-100 focus:outline-none focus:border-white/25"
                >
                  {selectableModels.map(m => (
                    <option key={m.id} value={m.id} className="bg-[#1a1c1e]">
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
