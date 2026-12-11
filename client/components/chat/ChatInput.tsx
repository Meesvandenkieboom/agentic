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

import React, { useRef, useState, useEffect } from 'react';
import { Send, Plus, Square, Palette, List, FileUp, Github, ChevronDown, GitBranch, Loader2 } from 'lucide-react';
import type { FileAttachment } from '../message/types';
import { filesToAttachments, isCommandDraft } from '../../utils/attachments';
import { AttachmentChips } from './AttachmentChips';
import type { BackgroundProcess } from '../process/BackgroundProcessMonitor';
import { ModeIndicator } from './ModeIndicator';
import type { SlashCommand } from '../../hooks/useWebSocket';
import { CommandTextRenderer } from '../message/CommandTextRenderer';
import { StyleConfigModal } from './StyleConfigModal';
import { FeaturesModal } from './FeaturesModal';
import { GitHubRepoSelector } from './GitHubRepoSelector';
import { ReasoningEffortSelector, type ReasoningEffort } from './ReasoningEffortSelector';
import { getModelConfig } from '../../config/models';
import { QueuedMessages } from './QueuedMessages';
import type { QueuedInput } from '../../hooks/useQueuedInputs';
import { toast } from '../../utils/toast';

interface ChatInputProps {
  /** Returns true if the message was sent, so the input can clear its draft. */
  onSubmit: (text: string, files?: FileAttachment[], mode?: 'general' | 'coder' | 'intense-research' | 'spark' | 'hive') => Promise<boolean> | boolean;
  onStop?: () => void;
  disabled?: boolean;
  isGenerating?: boolean;
  allowSteering?: boolean;
  /** True while a GitHub repo is being cloned during chat creation. Shows spinner on send button. */
  isCloning?: boolean;
  placeholder?: string;
  isPlanMode?: boolean;
  onTogglePlanMode?: () => void;
  backgroundProcesses?: BackgroundProcess[];
  onKillProcess?: (bashId: string) => void;
  mode?: 'general' | 'coder' | 'intense-research' | 'spark' | 'hive';
  availableCommands?: SlashCommand[];
  selectedModel?: string;
  subagentModel?: string | null;
  sessionId?: string | null;
  onRepoSelected?: (repoUrl: string, repoName: string) => void;
  selectedRepo?: { url: string; name: string } | null;
  /** Name of already-connected GitHub repo for this session */
  connectedRepo?: string | null;
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  subagentEffort?: ReasoningEffort;
  onSubagentEffortChange?: (effort: ReasoningEffort) => void;
  /** Follow-ups sent mid-turn that Claude hasn't read yet. */
  queuedMessages?: QueuedInput[];
  /** Undelivered follow-ups to put back into the draft. */
  restoredDraft?: QueuedInput[];
  onDraftRestored?: () => void;
}

export function ChatInput({ onSubmit, onStop, disabled, isGenerating, allowSteering, isCloning, placeholder, isPlanMode, onTogglePlanMode, backgroundProcesses: _backgroundProcesses = [], onKillProcess: _onKillProcess, mode, availableCommands = [], selectedModel, subagentModel, sessionId, onRepoSelected, selectedRepo, connectedRepo, reasoningEffort, onReasoningEffortChange, subagentEffort, onSubagentEffortChange, queuedMessages = [], restoredDraft, onDraftRestored }: ChatInputProps) {
  const [value, setValue] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const [attachedFiles, setAttachedFiles] = useState<FileAttachment[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [modeIndicatorWidth, setModeIndicatorWidth] = useState(80);
  const [isStyleConfigOpen, setIsStyleConfigOpen] = useState(false);
  const [isFeaturesModalOpen, setIsFeaturesModalOpen] = useState(false);
  const [isPlusMenuOpen, setIsPlusMenuOpen] = useState(false);
  const [isRepoSelectorOpen, setIsRepoSelectorOpen] = useState(false);

  // Slash command autocomplete state
  const [showCommandMenu, setShowCommandMenu] = useState(false);
  const [filteredCommands, setFilteredCommands] = useState<SlashCommand[]>([]);
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);

  // Detect "/" at start of input for command autocomplete
  useEffect(() => {
    if (value.startsWith('/') && availableCommands.length > 0) {
      const searchTerm = value.slice(1).toLowerCase();
      const filtered = availableCommands.filter(cmd =>
        cmd.name.toLowerCase().includes(searchTerm)
      );
      setFilteredCommands(filtered);
      setShowCommandMenu(filtered.length > 0);
      setSelectedCommandIndex(0);
    } else {
      setShowCommandMenu(false);
    }
  }, [value, availableCommands]);

  useEffect(() => {
    if (!restoredDraft?.length) return;
    setValue(current => [...restoredDraft.map(d => d.text), current].filter(t => t.trim()).join('\n\n'));
    setAttachedFiles(current => [...restoredDraft.flatMap(d => d.files ?? []), ...current]);
    toast.info('Follow-up returned to the input', { description: "Claude stopped before reading it, so it wasn't sent." });
    onDraftRestored?.();
  }, [restoredDraft, onDraftRestored]);

  // Auto-focus on mount with slight delay to ensure DOM is ready
  useEffect(() => {
    const timer = setTimeout(() => {
      textareaRef.current?.focus();
    }, 100);
    return () => clearTimeout(timer);
  }, []);

  // Auto-resize textarea based on content
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // Reset height to recalculate
    textarea.style.height = '72px';

    // Set height based on scrollHeight, capped at max
    const newHeight = Math.min(textarea.scrollHeight, 360);
    textarea.style.height = `${newHeight}px`;
  }, [value]);

  // Prevent browser default drag behavior (allows drop zones to work)
  useEffect(() => {
    const preventDragDefaults = (e: DragEvent) => {
      e.preventDefault();
    };

    // Only prevent dragover globally (allows custom drop handlers to work)
    window.addEventListener('dragover', preventDragDefaults);

    return () => {
      window.removeEventListener('dragover', preventDragDefaults);
    };
  }, []);

  // Close plus menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
        setIsPlusMenuOpen(false);
      }
    };

    if (isPlusMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isPlusMenuOpen]);

  // Handle paste events for files (screenshots, copied files) — plain text falls through
  const handlePaste = async (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0) return;

    e.preventDefault();

    const attachments = await filesToAttachments(files);
    setAttachedFiles((prev) => [...prev, ...attachments]);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Handle command menu navigation
    if (showCommandMenu) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedCommandIndex(prev =>
          prev < filteredCommands.length - 1 ? prev + 1 : prev
        );
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedCommandIndex(prev => (prev > 0 ? prev - 1 : prev));
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const selectedCommand = filteredCommands[selectedCommandIndex];
        if (selectedCommand) {
          const commandWithSlash = `/${selectedCommand.name} `;
          setValue(commandWithSlash);
          setShowCommandMenu(false);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowCommandMenu(false);
        return;
      }
    }

    // Normal submit handling
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if ((value.trim() || attachedFiles.length > 0) && !disabled) {
        void handleSubmit();
      }
    }
  };

  const handleSubmit = async () => {
    const sent = await onSubmit(value, attachedFiles.length > 0 ? attachedFiles : undefined, mode);
    if (sent) {
      setValue(current => current === value ? '' : current);
      const submittedIds = new Set(attachedFiles.map(file => file.id));
      setAttachedFiles(current => current.filter(file => !submittedIds.has(file.id)));
    }
    // Refocus input after submit
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleFileClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    const attachments = await filesToAttachments(files);
    setAttachedFiles((prev) => [...prev, ...attachments]);

    // Reset file input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleRemoveFile = (id: string) => {
    setAttachedFiles((prev) => prev.filter((f) => f.id !== id));
  };

  // Drag and drop handlers
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);

    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    const attachments = await filesToAttachments(files);
    setAttachedFiles((prev) => [...prev, ...attachments]);
  };

  // Only real slash-command drafts get the pill overlay (see isCommandDraft)
  const commandDraft = isCommandDraft(value, availableCommands);

  return (
    <div
      className="input-container"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="input-wrapper flex-col">
        <QueuedMessages items={queuedMessages} />
        {/* Slash Command Autocomplete Menu - Above input */}
        {showCommandMenu && filteredCommands.length > 0 && (
          <div className="mb-2 w-full bg-gray-800 border border-gray-700 rounded-lg shadow-lg overflow-hidden">
            <div className="max-h-[240px] overflow-y-auto scrollbar-hidden py-2">
              {filteredCommands.map((cmd, index) => (
                <button
                  key={cmd.name}
                  type="button"
                  onMouseDown={(e) => {
                    // Prevent button from stealing focus from textarea
                    e.preventDefault();
                  }}
                  onClick={() => {
                    setValue(`/${cmd.name} `);
                    setShowCommandMenu(false);
                    // Textarea maintains focus - no need to refocus
                  }}
                  onMouseEnter={() => setSelectedCommandIndex(index)}
                  className={`w-full text-left px-4 py-5 transition-colors cursor-pointer ${
                    index < filteredCommands.length - 1 ? 'border-b border-gray-700' : ''
                  } ${index === selectedCommandIndex ? 'bg-gray-700' : 'hover:bg-gray-700/50'}`}
                >
                  <div className="font-mono text-sm text-blue-400">/{cmd.name}</div>
                  <div className="text-xs text-gray-400 mt-1">{cmd.description}</div>
                  {cmd.argumentHint && (
                    <div className="text-xs text-gray-500 mt-1 font-mono">{cmd.argumentHint}</div>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex gap-1.5 w-full">
        {/* Main input container with rounded border */}
        <div className={`input-field-wrapper ${isDraggingOver ? 'ring-2 ring-blue-500 ring-opacity-50' : ''}`}>
          {/* File attachments preview */}
          <AttachmentChips files={attachedFiles} onRemove={handleRemoveFile} />

          {/* Textarea */}
          <div className="overflow-hidden relative px-2.5">
            {/* Mode Indicator — only show for non-default modes (e.g. hive, legacy sessions) */}
            {mode && mode !== 'general' && <ModeIndicator mode={mode} onWidthChange={setModeIndicatorWidth} />}

            {/* Command Pill Overlay */}
            {commandDraft && (
              <div
                className="absolute px-1 pt-3 w-full text-sm pointer-events-none z-10 text-gray-100"
                style={{
                  minHeight: '72px',
                  maxHeight: '360px',
                  overflowY: 'auto',
                  textIndent: (mode && mode !== 'general') ? `${modeIndicatorWidth}px` : '0px',
                  whiteSpace: 'pre-wrap',
                  wordWrap: 'break-word',
                }}
              >
                <CommandTextRenderer content={value} />
              </div>
            )}

            <textarea
              ref={textareaRef}
              id="chat-input"
              dir="auto"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={placeholder || "Send a Message"}
              className="px-1 pt-3 w-full text-sm bg-transparent resize-none scrollbar-hidden outline-hidden placeholder:text-white/40"
              style={{
                minHeight: '72px',
                maxHeight: '360px',
                overflowY: 'auto',
                textIndent: (mode && mode !== 'general') ? `${modeIndicatorWidth}px` : '0px',
                color: commandDraft ? 'transparent' : 'rgb(243, 244, 246)',
                caretColor: 'rgb(243, 244, 246)',
                position: 'relative',
                zIndex: 20,
              }}
            />
          </div>

          {/* Bottom controls */}
          <div className="input-controls">
            {/* Left side */}
            <div className="input-controls-left">
              {/* Plus button with dropdown menu */}
              <div className="flex gap-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  onChange={handleFileChange}
                  style={{ display: 'none' }}
                />

                {/* Plus button dropdown */}
                <div className="relative" ref={plusMenuRef}>
                  <button
                    onClick={() => setIsPlusMenuOpen(!isPlusMenuOpen)}
                    className="btn-icon flex items-center gap-0.5"
                    title="Add files or repository"
                    type="button"
                  >
                    <Plus size={18} />
                    <ChevronDown size={12} className={`transition-transform ${isPlusMenuOpen ? 'rotate-180' : ''}`} />
                  </button>

                  {/* Dropdown menu */}
                  {isPlusMenuOpen && (
                    <div className="absolute bottom-full left-0 mb-2 w-48 bg-[#1a1c1e] border border-white/10 rounded-lg shadow-lg overflow-hidden z-50">
                      <button
                        onClick={() => {
                          handleFileClick();
                          setIsPlusMenuOpen(false);
                        }}
                        className="w-full flex items-center gap-3 px-4 py-3 text-sm text-gray-200 hover:bg-white/5 transition-colors"
                        type="button"
                      >
                        <FileUp size={18} className="text-gray-400" />
                        <span>Add Files</span>
                      </button>
                      <button
                        onClick={() => {
                          if (!connectedRepo) {
                            setIsRepoSelectorOpen(true);
                            setIsPlusMenuOpen(false);
                          }
                        }}
                        disabled={!!connectedRepo}
                        className={`w-full flex items-center gap-3 px-4 py-3 text-sm border-t border-white/5 transition-colors ${
                          connectedRepo
                            ? 'text-gray-500 cursor-not-allowed opacity-50'
                            : 'text-gray-200 hover:bg-white/5'
                        }`}
                        type="button"
                        title={connectedRepo ? `Already connected to ${connectedRepo}` : 'Select GitHub Repository'}
                      >
                        <Github size={18} className={connectedRepo ? 'text-gray-600' : 'text-gray-400'} />
                        <span>{connectedRepo ? 'Repo Connected' : 'GitHub Repository'}</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Repository indicator - show connected or pending selection */}
                {(connectedRepo || selectedRepo) && (
                  <div
                    className={`flex items-center gap-1.5 px-2 py-1 rounded-md border text-xs ${
                      connectedRepo
                        ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                        : 'bg-white/5 border-white/10 text-gray-400'
                    }`}
                    title={connectedRepo || selectedRepo?.name}
                  >
                    <GitBranch size={12} className={connectedRepo ? 'text-emerald-500' : 'text-gray-500'} />
                    <span className="max-w-[100px] truncate">
                      {connectedRepo
                        ? connectedRepo.split('/')[1] || connectedRepo
                        : selectedRepo?.name.split('/')[1] || selectedRepo?.name}
                    </span>
                  </div>
                )}

                {/* Plan Mode toggle button */}
                {onTogglePlanMode && (
                  <button
                    onClick={onTogglePlanMode}
                    className={`${isPlanMode ? 'send-button-active' : 'btn-icon'} rounded-lg`}
                    title={isPlanMode ? "Plan Mode Active - Click to deactivate" : "Activate Plan Mode"}
                    type="button"
                    style={{
                      fontSize: '0.75rem',
                      fontWeight: 500,
                      padding: '0.375rem 0.75rem',
                    }}
                  >
                    Plan Mode
                  </button>
                )}

                {/* Reasoning Effort selector(s) */}
                {reasoningEffort && onReasoningEffortChange && (
                  <ReasoningEffortSelector
                    effort={reasoningEffort}
                    onChange={onReasoningEffortChange}
                    provider={getModelConfig(selectedModel || '')?.provider}
                    labelPrefix={subagentModel ? 'Orch' : undefined}
                    modelLabel={getModelConfig(selectedModel || '')?.name}
                  />
                )}
                {subagentModel && subagentEffort && onSubagentEffortChange && (
                  <ReasoningEffortSelector
                    effort={subagentEffort}
                    onChange={onSubagentEffortChange}
                    provider={getModelConfig(subagentModel)?.provider}
                    labelPrefix="Sub"
                    icon="bot"
                    modelLabel={getModelConfig(subagentModel)?.name}
                  />
                )}

                {/* Style Configuration button - only in Coder mode */}
                {mode === 'coder' && (
                  <button
                    onClick={() => setIsStyleConfigOpen(true)}
                    className="btn-icon rounded-lg"
                    title="Configure styling & design system"
                    type="button"
                  >
                    <Palette size={20} />
                  </button>
                )}

                {/* Features button - only in Coder mode */}
                {mode === 'coder' && (
                  <button
                    onClick={() => setIsFeaturesModalOpen(true)}
                    className="btn-icon rounded-lg"
                    title="Define features to build"
                    type="button"
                  >
                    <List size={20} />
                  </button>
                )}

                {/* Background Process Monitor */}
                {/* TODO: Fix background process display - temporarily disabled */}
                {/* {onKillProcess && (
                  <BackgroundProcessMonitor
                    processes={backgroundProcesses}
                    onKillProcess={onKillProcess}
                  />
                )} */}
              </div>
            </div>

            {/* Right side - Send/Stop button */}
            <div className="input-controls-right">
              {isGenerating && (
                <button
                  onClick={onStop}
                  className="send-button stop-button-active"
                  title="Stop generating"
                  type="button"
                >
                  <Square size={17} fill="currentColor" />
                </button>
              )}
              {isCloning ? (
                <button
                  disabled
                  className="send-button"
                  title="Cloning repository…"
                  type="button"
                  aria-busy="true"
                  aria-label="Cloning repository"
                >
                  <Loader2 size={17} className="animate-spin" />
                </button>
              ) : (!isGenerating || allowSteering) && (
                <button
                  onClick={handleSubmit}
                  disabled={disabled || (!value.trim() && attachedFiles.length === 0)}
                  className={`send-button ${!disabled && (value.trim() || attachedFiles.length > 0) ? 'send-button-active' : ''}`}
                  title="Send message"
                  type="submit"
                >
                  <Send size={17} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      </div>

      {/* Style Configuration Modal */}
      {isStyleConfigOpen && (
        <StyleConfigModal
          onComplete={(prompt) => {
            setIsStyleConfigOpen(false);
            setValue(prompt);
            // Focus textarea after modal closes
            setTimeout(() => {
              textareaRef.current?.focus();
            }, 100);
          }}
          onClose={() => setIsStyleConfigOpen(false)}
        />
      )}

      {/* Features Modal */}
      {isFeaturesModalOpen && (
        <FeaturesModal
          onComplete={(prompt) => {
            setIsFeaturesModalOpen(false);
            setValue(prompt);
            // Focus textarea after modal closes
            setTimeout(() => {
              textareaRef.current?.focus();
            }, 100);
          }}
          onClose={() => setIsFeaturesModalOpen(false)}
        />
      )}

      {/* GitHub Repository Selector Modal */}
      {isRepoSelectorOpen && (
        <GitHubRepoSelector
          sessionId={sessionId}
          onSelect={(repoUrl, repoName) => {
            setIsRepoSelectorOpen(false);
            onRepoSelected?.(repoUrl, repoName);
            // Focus textarea after modal closes
            setTimeout(() => {
              textareaRef.current?.focus();
            }, 100);
          }}
          onClose={() => setIsRepoSelectorOpen(false)}
        />
      )}
    </div>
  );
}
