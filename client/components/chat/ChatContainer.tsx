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

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { MessageList } from './MessageList';
import { ChatInput } from './ChatInput';
import { NewChatWelcome } from './NewChatWelcome';
import { Sidebar } from '../sidebar/Sidebar';
import { ChatHeader } from '../header/ChatHeader';
import { PlanApprovalModal } from '../plan/PlanApprovalModal';
import { BuildWizard } from '../build-wizard/BuildWizard';
import { ScrollButton } from './ScrollButton';
import { SearchContext } from './SearchContext';
import { BranchDialog } from './BranchDialog';
import { useWebSocket } from '../../hooks/useWebSocket';
import { useBranching } from '../../hooks/useBranching';
import { useChatSearch } from '../../hooks/useChatSearch';
import { useChatMessages, generateMessageId } from '../../hooks/useChatMessages';
import { useChatSessions } from '../../hooks/useChatSessions';
import { useQueuedInputs } from '../../hooks/useQueuedInputs';
import type { Message, FileAttachment } from '../message/types';
import { toast } from '../../utils/toast';
import { showError } from '../../utils/errorMessages';
import { handleWebSocketMessage } from './websocketHandler';
import { dispatchQuestionAnswer, QUESTION_ANSWER_EVENT, type QuestionAnswerDetail } from '../../utils/questionEvents';
import { encodeUserMessage } from '../../../shared/storedMessage';
import { BRANCH_MESSAGE_EVENT, type BranchMessageDetail } from '../../utils/branchEvents';
import { resolveBranchPointId } from '../../utils/branchPoint';
import { QuestionInput, type PendingQuestionData } from '../question/QuestionInput';
import { restoreMessage } from '../../utils/storedMessages';
import type { ReasoningEffort } from './ReasoningEffortSelector';
import { DEFAULT_EFFORT, ALL_EFFORTS, normalizeEffort } from './ReasoningEffortSelector';
import { ArtifactPanel } from '../artifact/ArtifactPanel';
import { ResizableDivider } from '../artifact/ResizableDivider';
import { useArtifactPanel } from '../../hooks/useArtifactPanel';
import { normalizeModelId, getModelConfig, migrateModelPreference } from '../../config/models';

export function ChatContainer() {
  // --- Extracted hooks for message + session state ---
  const msgHook = useChatMessages();
  const { messages, setMessages, switchMessages, mergeDbMessages, clearCache, createMessageUpdater } = msgHook;

  const sessionHook = useChatSessions();
  const {
    sessions, setSessions, currentSessionId, setCurrentSessionId, currentSessionIdRef,
    currentSessionMode, setCurrentSessionMode,
    availableCommands, setAvailableCommands: _setAvailableCommands,
    contextUsage, setContextUsage,
    backgroundProcesses, setBackgroundProcesses,
    isPlanMode, setIsPlanMode,
    pendingPlan, setPendingPlan,
    loadingSessions, setLoadingSessions,
    isSubmittingRef,
    sessionAPI,
    setSessionLoading, isSessionLoading,
    isAnySessionLoading, isCurrentSessionLoading,
    loadSessions, loadSlashCommands,
    handleChatDelete: baseHandleChatDelete,
    handleChatRename, handleChatPin,
    persistSessionId,
  } = sessionHook;

  // --- Local UI state ---
  // Prompt text lives inside the input components (ChatInput/NewChatWelcome) so typing
  // doesn't re-render this container. Bumping this nonce remounts the input to clear a draft.
  const [newChatNonce, setNewChatNonce] = useState(0);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; messageId: string } | null>(null);
  const [liveTokenCount, setLiveTokenCount] = useState(0);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const stored = localStorage.getItem('agentic-model');
    const migrationKey = 'agentic-model-upgrade-2026-09';
    const normalized = migrateModelPreference(stored, localStorage.getItem(migrationKey) === '1');
    localStorage.setItem(migrationKey, '1');
    if (stored !== normalized) {
      localStorage.setItem('agentic-model', normalized);
    }
    return normalized;
  });
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => {
    const stored = localStorage.getItem('agentic-effort');
    return (ALL_EFFORTS as string[]).includes(stored || '') ? (stored as ReasoningEffort) : DEFAULT_EFFORT;
  });
  // Draft-only orchestration state used strictly for new chats (currentSessionId === null).
  // Standard default is always Single mode (null); active chats derive directly from `currentSession`.
  const [draftSubagentModel, setDraftSubagentModel] = useState<string | null>(null);
  const [draftSubagentEffort, setDraftSubagentEffort] = useState<ReasoningEffort>(DEFAULT_EFFORT);
  const [isBuildWizardOpen, setIsBuildWizardOpen] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState<{ url: string; name: string } | null>(null);
  const [selectedDirectory, setSelectedDirectory] = useState<string | null>(null);
  // True while a GitHub repo is being cloned during chat creation.
  // Drives the send-button loading state so users know the UI isn't frozen.
  const [isCloning, setIsCloning] = useState(false);
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [branchingSessionId, setBranchingSessionId] = useState<string | null>(null);
  // Set when branching from a specific message (per-message button); null = branch whole chat
  const [branchFromMessage, setBranchFromMessage] = useState<{ id: string; index: number; preview: string } | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchFocusKey, setSearchFocusKey] = useState(0);
  const [activeCodexTurns, setActiveCodexTurns] = useState<Record<string, string>>({});
  const [answeringQuestion, setAnsweringQuestion] = useState(false);
  const answeringQuestionRef = useRef(false);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestionData | null>(null);

  // --- Artifact panel state (zustand selectors) ---
  const artifactPanelOpen = useArtifactPanel(s => s.isOpen);
  const artifactPanelMaximized = useArtifactPanel(s => s.isMaximized);
  const artifactPanelWidth = useArtifactPanel(s => s.width);
  const artifactsMap = useArtifactPanel(s => s.artifacts);
  const setArtifactPanelWidth = useArtifactPanel(s => s.setWidth);
  const toggleArtifactPanel = useArtifactPanel(s => s.toggle);
  const closeArtifactPanel = useArtifactPanel(s => s.close);
  const listArtifactsForSession = useArtifactPanel(s => s.listForSession);
  const visibleArtifactCount = useMemo(
    () => listArtifactsForSession(currentSessionId).length,
    [artifactsMap, currentSessionId, listArtifactsForSession],
  );
  const shouldShowArtifactPanel = artifactPanelOpen && visibleArtifactCount > 0;
  const shouldMaximizeArtifactPanel = shouldShowArtifactPanel && artifactPanelMaximized;

  const scrollContainerRef = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;
  const activeLongRunningCommandRef = useRef<string | null>(null);
  const lastAssistantContentRef = useRef<string>('');

  const isLoading = isAnySessionLoading;
  const currentSession = sessions.find(session => session.id === currentSessionId);

  // Active session is the single source of truth once a chat exists; draft state applies only to New Chat.
  const activeSubagentModel = currentSessionId
    ? (currentSession?.subagent_model ?? null)
    : draftSubagentModel;
  const activeRawEffort: ReasoningEffort =
    currentSessionId && currentSession?.orchestrator_effort && (ALL_EFFORTS as string[]).includes(currentSession.orchestrator_effort)
      ? (currentSession.orchestrator_effort as ReasoningEffort)
      : reasoningEffort;
  const activeRawSubagentEffort: ReasoningEffort =
    currentSessionId && currentSession?.subagent_effort && (ALL_EFFORTS as string[]).includes(currentSession.subagent_effort)
      ? (currentSession.subagent_effort as ReasoningEffort)
      : draftSubagentEffort;

  const modelProvider = getModelConfig(selectedModel)?.provider ?? 'anthropic';
  const effectiveEffort = normalizeEffort(activeRawEffort, modelProvider);
  const subagentProvider = activeSubagentModel ? (getModelConfig(activeSubagentModel)?.provider ?? 'anthropic') : 'anthropic';
  const effectiveSubagentEffort = normalizeEffort(activeRawSubagentEffort, subagentProvider);

  const patchSessionOrchestration = async (
    sessionId: string,
    patch: { subagentModel?: string | null; effort?: ReasoningEffort; subagentEffort?: ReasoningEffort }
  ) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/orchestration`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json() as { success?: boolean; session?: typeof currentSession; error?: string };
      if (!res.ok || !data.success) {
        toast.error('Could not update orchestration', { description: data.error || 'Request failed' });
        return;
      }
      if (data.session) {
        const updated = data.session;
        setSessions(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s));
      }
    } catch {
      toast.error('Could not update orchestration');
    }
  };

  const handleEffortChange = (effort: ReasoningEffort) => {
    if (currentSessionId) {
      setSessions(prev => prev.map(s => s.id === currentSessionId ? { ...s, orchestrator_effort: effort } : s));
      void patchSessionOrchestration(currentSessionId, { effort });
    } else {
      setReasoningEffort(effort);
      localStorage.setItem('agentic-effort', effort);
    }
  };

  const handleSubagentModelChange = (modelId: string | null) => {
    if (currentSessionId) {
      setSessions(prev => prev.map(s => s.id === currentSessionId ? { ...s, subagent_model: modelId } : s));
      void patchSessionOrchestration(currentSessionId, { subagentModel: modelId });
    } else {
      setDraftSubagentModel(modelId);
    }
  };

  const handleSubagentEffortChange = (effort: ReasoningEffort) => {
    if (currentSessionId) {
      setSessions(prev => prev.map(s => s.id === currentSessionId ? { ...s, subagent_effort: effort } : s));
      void patchSessionOrchestration(currentSessionId, { subagentEffort: effort });
    } else {
      setDraftSubagentEffort(effort);
    }
  };
  const activeCodexTurn = currentSessionId ? activeCodexTurns[currentSessionId] : undefined;
  const queuedInputs = useQueuedInputs();
  const allowSteering = modelProvider === 'codex' || modelProvider === 'gemini'
    ? !!activeCodexTurn
    : !!currentSessionId && isCurrentSessionLoading && !!queuedInputs.running[currentSessionId];
  const currentQueuedInputs = currentSessionId ? queuedInputs.bySession[currentSessionId] : undefined;
  const visibleQuestion = pendingQuestion?.sessionId === currentSessionId ? pendingQuestion : null;
  const isWorkspacePreparing = currentSession?.workspace_status === 'preparing';
  const isWorkspaceFailed = currentSession?.workspace_status === 'failed';
  const { createBranch } = useBranching();
  const chatSearch = useChatSearch(messages);
  const allMatchesInfo = useMemo(() =>
    chatSearch.matches.map(m => ({ messageId: m.messageId, messageIndex: m.messageIndex, matchStart: m.matchStart })),
    [chatSearch.matches],
  );
  const searchContextValue = useMemo(() => ({
    query: isSearchOpen ? chatSearch.query : '',
    currentMatchMessageIndex: chatSearch.currentMatch?.messageIndex ?? null,
    currentMatchIndex: chatSearch.currentMatchIndex,
    currentMatch: chatSearch.currentMatch ? {
      messageId: chatSearch.currentMatch.messageId,
      messageIndex: chatSearch.currentMatch.messageIndex,
      matchStart: chatSearch.currentMatch.matchStart,
    } : null,
    allMatches: isSearchOpen ? allMatchesInfo : [],
  }), [isSearchOpen, chatSearch.query, chatSearch.currentMatch, chatSearch.currentMatchIndex, allMatchesInfo]);

  // --- Ctrl+F / Cmd+F keyboard shortcut for search ---
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        if (messages.length > 0) {
          e.preventDefault();
          if (isSearchOpen) {
            setSearchFocusKey(k => k + 1);
          } else {
            setIsSearchOpen(true);
          }
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [messages.length, isSearchOpen]);

  // --- Cmd/Ctrl + Shift + A toggles the artifact panel ---
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        toggleArtifactPanel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toggleArtifactPanel]);

  // --- Persist session ID to localStorage ---
  useEffect(() => {
    persistSessionId(currentSessionId);
  }, [currentSessionId, persistSessionId]);

  // --- Load sessions on mount ---
  useEffect(() => {
    const init = async () => {
      const loaded = await loadSessions();
      const initialSessionId = currentSessionIdRef.current;
      if (initialSessionId && loaded.some(s => s.id === initialSessionId)) {
        handleSessionSelect(initialSessionId);
      } else if (initialSessionId) {
        setCurrentSessionId(null);
      }
    };
    init();
  }, []);

  // Managed branch copies happen off the request path. Poll only while one is
  // preparing so the input unlocks as soon as the workspace is ready.
  useEffect(() => {
    if (!sessions.some(session => session.workspace_status === 'preparing')) return;
    const timer = window.setInterval(() => { void loadSessions(); }, 1000);
    return () => window.clearInterval(timer);
  }, [sessions, loadSessions]);

  // Auto-switch to hive mode if HIVE model is already selected
  useEffect(() => {
    if (selectedModel === 'hive') {
      setCurrentSessionMode('hive');
    }
  }, []);

  // --- Model selection ---
  const handleModelChange = (modelId: string) => {
    setSelectedModel(modelId);
    localStorage.setItem('agentic-model', modelId);
    if (modelId === 'hive') {
      setCurrentSessionMode('hive');
    } else if (currentSessionMode === 'hive') {
      setCurrentSessionMode('general');
    }
  };

  // --- Session switching (CRITICAL: atomic state transitions) ---
  const handleSessionSelect = async (sessionId: string, messageId?: string) => {
    setSearchTarget(messageId ? { sessionId, messageId } : null);
    if (messageId) {
      setIsSearchOpen(false);
      chatSearch.clearSearch();
    }
    const storedUsage = contextUsage.get(sessionId);
    const cachedMessages = switchMessages(
      currentSessionId,
      sessionId,
      messages,
      storedUsage?.outputTokens || 0,
      setLiveTokenCount,
    );

    setCurrentSessionId(sessionId);

    // Sync immediately from already-loaded sessions to avoid any flash on switch
    const localSession = sessions.find(s => s.id === sessionId);
    if (localSession) {
      const sessionModel = normalizeModelId(localSession.model);
      setSelectedModel(sessionModel);
      setIsPlanMode(localSession.permission_mode === 'plan');
      setCurrentSessionMode(sessionModel === 'hive' && !localSession.subagent_model ? 'hive' : localSession.mode);
    }

    const fetchedSessions = await sessionAPI.fetchSessions();
    setSessions(fetchedSessions);
    // Guard against rapid switching overwriting the newly selected chat
    if (currentSessionIdRef.current !== sessionId) return;
    const session = fetchedSessions.find(s => s.id === sessionId);
    if (session) {
      const sessionModel = normalizeModelId(session.model);
      setSelectedModel(sessionModel);
      setIsPlanMode(session.permission_mode === 'plan');
      setCurrentSessionMode(sessionModel === 'hive' && !session.subagent_model ? 'hive' : session.mode);
    }

    await loadSlashCommands(sessionId);

    if (cachedMessages) return;

    const sessionMessages = await sessionAPI.fetchSessionMessages(sessionId);
    const convertedMessages = sessionMessages.map(restoreMessage);

    // Rehydrate any artifact blocks found in restored messages into the artifact store.
    // This makes previously-generated artifacts available in the panel tabs when the
    // session is reopened. Runs inline (synchronously) to avoid racing with user input.
    const hydrate = useArtifactPanel.getState().hydrateArtifact;
    for (const msg of convertedMessages) {
      if (msg.type !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block && typeof block === 'object' && 'type' in block && block.type === 'artifact') {
          const ab = block as { type: 'artifact'; artifactId: string; artifactType: string; title?: string; language?: string; content: string };
          const createdAt = new Date(msg.timestamp).getTime() || Date.now();
          hydrate({
            id: ab.artifactId,
            // Cast is safe: server only emits valid types; invalid ones were filtered on the wire.
            artifactType: ab.artifactType as Parameters<typeof hydrate>[0]['artifactType'],
            title: ab.title,
            language: ab.language,
            content: ab.content,
            status: 'complete',
            sessionId,
            createdAt,
            updatedAt: createdAt,
          });
        }
      }
    }

    mergeDbMessages(convertedMessages, sessionId, currentSessionIdRef);
  };

  // --- New chat ---
  const handleNewChat = () => {
    setCurrentSessionId(null);
    setCurrentSessionMode('general');
    setDraftSubagentModel(null);
    setDraftSubagentEffort(DEFAULT_EFFORT);
    setMessages([]);
    setNewChatNonce(n => n + 1);
    setSelectedRepo(null);
    setSelectedDirectory(null);
    closeArtifactPanel();
  };

  // --- Chat deletion with cache + map cleanup ---
  const handleChatDelete = async (chatId: string) => {
    clearCache(chatId);
    if (chatId === currentSessionId) {
      setDraftSubagentModel(null);
      setDraftSubagentEffort(DEFAULT_EFFORT);
      setMessages([]);
      closeArtifactPanel();
    }
    await baseHandleChatDelete(chatId);
  };

  // --- Working directory change ---
  const handleChangeDirectory = async (sessionId: string, newDirectory: string) => {
    const result = await sessionAPI.updateWorkingDirectory(sessionId, newDirectory);
    if (result.success) {
      await loadSessions();
      await loadSlashCommands(sessionId);
      toast.success('Directory changed', { description: 'Context reset - conversation starts fresh' });
    } else {
      toast.error('Error', { description: result.error || 'Failed to change working directory' });
    }
  };

  // --- Plan mode ---
  const handleTogglePlanMode = async () => {
    const newPlanMode = !isPlanMode;
    const mode = newPlanMode ? 'plan' : 'bypassPermissions';
    setIsPlanMode(newPlanMode);
    if (currentSessionId) {
      const result = await sessionAPI.updatePermissionMode(currentSessionId, mode);
      if (result.success && isSessionLoading(currentSessionId)) {
        sendMessage({ type: 'set_permission_mode', sessionId: currentSessionId, mode });
      }
    }
  };

  const handleApprovePlan = () => {
    if (!currentSessionId) return;
    sendMessage({ type: 'approve_plan', sessionId: currentSessionId });
    setPendingPlan(null);
  };

  const handleRejectPlan = () => {
    setPendingPlan(null);
    if (currentSessionId) setSessionLoading(currentSessionId, false);
  };

  // --- Pre-chat selections ---
  const handleRepoSelected = (repoUrl: string, repoName: string) => {
    setSelectedRepo({ url: repoUrl, name: repoName });
    toast.success(`Selected ${repoName}`, { description: 'Repository will be cloned when chat starts' });
  };

  const handleDirectorySelected = (path: string) => {
    setSelectedDirectory(path);
    toast.success('Directory selected', { description: path.split('/').filter(Boolean).pop() || path });
  };

  // --- WebSocket ---
  const { isConnected, sendMessage, stopGeneration } = useWebSocket({
    url: `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`,
    onConnect: async () => {
      const tabSessionId = currentSessionIdRef.current;

      try {
        const res = await fetch('/api/sessions/active-streams');
        const data = await res.json();
        const activeIds: string[] = data.sessionIds || [];
        const reconnectIds = new Set(activeIds);
        if (tabSessionId) reconnectIds.add(tabSessionId);

        for (const sid of reconnectIds) {
          sendMessage({ type: 'reconnect', sessionId: sid });
        }
        setLoadingSessions(new Set(activeIds));
        queuedInputs.restoreInactive(new Set(activeIds));
      } catch {
        if (tabSessionId) {
          sendMessage({ type: 'reconnect', sessionId: tabSessionId });
        }
      }
    },
    onDisconnect: () => {
      console.log('🔌 WebSocket disconnected — will auto-reconnect');
    },
    onMessage: (message) => {
      handleWebSocketMessage(message, {
        currentSessionIdRef,
        createMessageUpdater,
        setMessages,
        setSessions,
        setSessionLoading,
        setLiveTokenCount,
        setContextUsage,
        setIsPlanMode,
        setPendingPlan,
        setPendingQuestion,
        setActiveCodexTurn: (id, turnId) => setActiveCodexTurns(prev => {
          const next = { ...prev };
          if (turnId) next[id] = turnId; else delete next[id];
          return next;
        }),
        setSessionRunning: queuedInputs.setRunning,
        onQueuedInputDelivered: queuedInputs.remove,
        onQueuedInputsCleared: queuedInputs.clearQueued,
        onQueuedInputsDropped: queuedInputs.restore,
        setBackgroundProcesses,
        clearCache,
        lastAssistantContentRef,
        activeLongRunningCommandRef,
      });
    },
  });

  useEffect(() => {
    setPendingQuestion(prev => prev?.sessionId === currentSessionId ? prev : null);
  }, [currentSessionId]);

  // Restore question state and missed snapshots whenever the visible chat changes.
  useEffect(() => {
    if (currentSessionId && isConnected) sendMessage({ type: 'reconnect', sessionId: currentSessionId });
  }, [currentSessionId, isConnected, sendMessage]);

  const answerQuestion = async (question: PendingQuestionData, answers: Record<string, string>) => {
    if (answeringQuestionRef.current || !question.sessionId) return;
    answeringQuestionRef.current = true;
    setAnsweringQuestion(true);
    try {
      if (modelProvider === 'codex') {
        const response = await fetch(`/api/sessions/${question.sessionId}/question`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ toolId: question.toolId, answers }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not send your answer.');
      } else {
        dispatchQuestionAnswer(question.toolId, answers);
      }
      setPendingQuestion(prev => prev?.toolId === question.toolId && prev.sessionId === question.sessionId ? null : prev);
    } catch (error) {
      toast.error('Answer was not confirmed', { description: error instanceof Error ? error.message : 'Try again when connected.' });
    } finally { answeringQuestionRef.current = false; setAnsweringQuestion(false); }
  };

  // --- Listen for AskUserQuestion answers from inline components ---
  useEffect(() => {
    const handler = (e: Event) => {
      const { toolId, answers } = (e as CustomEvent<QuestionAnswerDetail>).detail;
      if (currentSessionId) {
        sendMessage({ type: 'answer_question', sessionId: currentSessionId, toolId, answers });
      }
    };
    window.addEventListener(QUESTION_ANSWER_EVENT, handler);
    return () => window.removeEventListener(QUESTION_ANSWER_EVENT, handler);
  }, [currentSessionId, sendMessage]);

  // --- Background process management ---
  const handleKillProcess = (bashId: string) => {
    if (!currentSessionId) return;
    sendMessage({ type: 'kill_background_process', bashId });
    setBackgroundProcesses(prev => {
      const newMap = new Map(prev);
      const processes = newMap.get(currentSessionId) || [];
      newMap.set(currentSessionId, processes.filter(p => p.bashId !== bashId));
      return newMap;
    });
  };

  // --- Submit with double-submit guard ---
  // Returns true when the message was accepted for sending, so the caller can clear its draft.
  const handleSubmit = async (text: string, files?: FileAttachment[], mode?: 'general' | 'coder' | 'intense-research' | 'spark' | 'hive'): Promise<boolean> => {
    const messageText = text;
    if ((!messageText.trim() && !files?.length) || !isConnected) return false;

    if (isWorkspacePreparing) {
      toast.info('This branch workspace is still being prepared.');
      return false;
    }
    if (isWorkspaceFailed) {
      toast.error('Branch workspace is unavailable', {
        description: currentSession?.workspace_error || 'Workspace preparation failed.',
      });
      return false;
    }

    if (isSubmittingRef.current) return false;
    if (currentSessionId && isSessionLoading(currentSessionId)) {
      if (!allowSteering) return false;
      isSubmittingRef.current = true;
      // Claude can read a follow-up before this request resolves, so show it first.
      const queued = modelProvider === 'codex' ? null : { id: generateMessageId(), text: messageText, files };
      if (queued) queuedInputs.add(currentSessionId, queued);
      try {
        const response = await fetch(`/api/sessions/${currentSessionId}/steer`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: encodeUserMessage(messageText, files), turnId: activeCodexTurn, clientMessageId: queued?.id }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not send your follow-up.');
        return true;
      } catch (error) {
        if (queued) queuedInputs.remove(currentSessionId, queued.id);
        toast.error('Follow-up was not confirmed', { description: error instanceof Error ? error.message : 'Your draft has been kept. Check the conversation before retrying.' });
        return false;
      } finally { isSubmittingRef.current = false; }
    }

    isSubmittingRef.current = true;
    const tempSessionId = currentSessionId || `temp-${Date.now()}`;
    setSessionLoading(tempSessionId, true);

    try {
      let sessionId = currentSessionId;
      if (!sessionId) {
        const newSession = await sessionAPI.createSession(
          undefined,
          mode || 'general',
          selectedRepo?.name,
          selectedDirectory || undefined,
          selectedModel,
          {
            subagentModel: activeSubagentModel,
            effort: effectiveEffort,
            subagentEffort: activeSubagentModel ? effectiveSubagentEffort : null,
          },
        );
        if (!newSession) {
          setSessionLoading(tempSessionId, false);
          return false;
        }
        sessionId = newSession.id;
        setCurrentSessionMode(newSession.mode);
        await loadSlashCommands(sessionId);

        const permissionMode = isPlanMode ? 'plan' : 'bypassPermissions';
        await sessionAPI.updatePermissionMode(sessionId, permissionMode);

        if (selectedRepo) {
          setIsCloning(true);
          try {
            const cloneResponse = await fetch('/api/github/clone', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ repoUrl: selectedRepo.url, sessionId }),
            });
            const cloneData = await cloneResponse.json();
            if (cloneData.success) {
              toast.success(`Cloned ${selectedRepo.name}`, { description: `Repository ready in ${cloneData.path}` });
            } else {
              toast.error('Failed to clone repository', { description: cloneData.error });
            }
          } catch (error) {
            console.error('Clone error:', error);
            toast.error('Failed to clone repository');
          } finally {
            setIsCloning(false);
          }
          setSelectedRepo(null);
        }

        if (selectedDirectory) setSelectedDirectory(null);
        setCurrentSessionId(sessionId);
        await loadSessions();
        setSessionLoading(tempSessionId, false);
        setSessionLoading(sessionId, true);
      }

      const userMessage: Message = {
        id: generateMessageId(),
        type: 'user',
        content: messageText,
        timestamp: new Date().toISOString(),
        attachments: files,
      };

      setMessages(prev => [...prev, userMessage]);
      if (currentSessionId) setSessionLoading(sessionId, true);

      const messageContent = encodeUserMessage(messageText, files);

      sendMessage({
        type: 'chat',
        clientMessageId: userMessage.id,
        content: messageContent,
        sessionId,
        model: selectedModel,
        effort: effectiveEffort,
        subagentModel: activeSubagentModel,
        subagentEffort: activeSubagentModel ? effectiveSubagentEffort : undefined,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      return true;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      showError('SEND_MESSAGE', errorMsg);
      setSessionLoading(tempSessionId, false);
      if (currentSessionId) setSessionLoading(currentSessionId, false);
      return false;
    } finally {
      isSubmittingRef.current = false;
    }
  };

  const handleStop = () => {
    if (currentSessionId && isSessionLoading(currentSessionId)) {
      stopGeneration(currentSessionId);
      // Native runtimes report their own result once the stop lands.
      if (modelProvider !== 'codex' && modelProvider !== 'gemini') setSessionLoading(currentSessionId, false);
    }
  };

  // --- Build wizard ---
  const handleBuildComplete = (prompt: string) => {
    setIsBuildWizardOpen(false);
    setCurrentSessionId(null);
    setCurrentSessionMode('coder');
    setDraftSubagentModel(null);
    setDraftSubagentEffort(DEFAULT_EFFORT);
    setMessages([]);
    setTimeout(() => handleSubmit(prompt, undefined, 'coder'), 100);
  };

  // --- Branching ---
  const handleChatBranch = (chatId: string) => {
    setBranchFromMessage(null);
    setBranchingSessionId(chatId);
    setBranchDialogOpen(true);
  };

  // Per-message "branch from here" buttons dispatch this event
  useEffect(() => {
    const handler = (e: Event) => {
      const { messageId } = (e as CustomEvent<BranchMessageDetail>).detail;
      if (!currentSessionId) return;
      const index = messages.findIndex(m => m.id === messageId);
      if (index === -1) return;
      const msg = messages[index];
      let preview = '';
      if (typeof msg.content === 'string') {
        preview = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textBlock = msg.content.find(b => b.type === 'text');
        preview = textBlock && 'text' in textBlock ? textBlock.text : '';
      }
      setBranchFromMessage({ id: messageId, index, preview });
      setBranchingSessionId(currentSessionId);
      setBranchDialogOpen(true);
    };
    window.addEventListener(BRANCH_MESSAGE_EVENT, handler);
    return () => window.removeEventListener(BRANCH_MESSAGE_EVENT, handler);
  }, [currentSessionId, messages]);

  const handleBranchConfirm = async (config: {
    model?: string;
    subagentModel?: string | null;
    effort?: ReasoningEffort;
    subagentEffort?: ReasoningEffort;
    title?: string;
  }) => {
    if (!branchingSessionId) return;
    let messageId: string | undefined;
    if (branchFromMessage) {
      // Restored messages already carry stable database UUIDs. Only live
      // messages use temporary `msg-*` IDs and require a server-row lookup.
      if (!branchFromMessage.id.startsWith('msg-')) {
        messageId = branchFromMessage.id;
      } else {
        const sessionMessages = await sessionAPI.fetchSessionMessages(branchingSessionId);
        const resolved = resolveBranchPointId(messages, sessionMessages, branchFromMessage.id);
        if (!resolved) {
          toast.error('Could not locate message', { description: 'Try branching from a different message.' });
          return;
        }
        messageId = resolved;
      }
    }

    const branchedSession = await createBranch(branchingSessionId, {
      messageId,
      model: config.model,
      subagentModel: config.subagentModel,
      effort: config.effort,
      subagentEffort: config.subagentEffort,
      title: config.title,
    });
    if (branchedSession) {
      await loadSessions();
      handleSessionSelect(branchedSession.id);
      setBranchDialogOpen(false);
      setBranchingSessionId(null);
      setBranchFromMessage(null);
    }
  };

  // --- Import chat from exported file ---
  const handleChatImport = async (file: File) => {
    try {
      const text = await file.text();
      const response = await fetch('/api/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      });
      const result = await response.json() as { success: boolean; session?: { id: string; title: string }; error?: string };
      if (!response.ok || !result.success || !result.session) {
        toast.error('Failed to import chat', { description: result.error || 'Unknown error' });
        return;
      }
      await loadSessions();
      handleSessionSelect(result.session.id);
      toast.success('Chat imported', { description: result.session.title });
    } catch (error) {
      toast.error('Failed to import chat', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  };

  // --- Search helpers ---
  const handleToggleSearch = () => {
    if (isSearchOpen) {
      setSearchFocusKey(k => k + 1);
    } else {
      setIsSearchOpen(true);
    }
  };

  const handleCloseSearch = () => {
    setIsSearchOpen(false);
    chatSearch.clearSearch();
  };

  // --- Render ---
  return (
    <div className="flex h-screen">
      <Sidebar
        isOpen={isSidebarOpen}
        onToggle={() => setIsSidebarOpen(!isSidebarOpen)}
        chats={sessions.map(session => {
          const branchCount = sessions.filter(s => s.parent_session_id === session.id).length;
          return {
            id: session.id,
            title: session.title && session.title !== 'New Chat' ? session.title : 'New Chat',
            timestamp: new Date(session.updated_at),
            isActive: session.id === currentSessionId,
            isLoading: loadingSessions.has(session.id),
            parentSessionId: session.parent_session_id,
            pinnedAt: session.pinned_at,
            branchCount,
          };
        })}
        onNewChat={handleNewChat}
        onChatSelect={handleSessionSelect}
        onChatDelete={handleChatDelete}
        onChatRename={handleChatRename}
        onChatPin={handleChatPin}
        onChatBranch={handleChatBranch}
        onChatImport={handleChatImport}
        currentSessionId={currentSessionId}
      />

      <div className="flex flex-row flex-1 h-screen min-w-0" style={{ marginLeft: isSidebarOpen ? '260px' : '0', transition: 'margin-left 0.2s ease-in-out' }}>
        {!shouldMaximizeArtifactPanel && (
        <div className="flex flex-col flex-1 min-w-0 h-screen">
        <ChatHeader
          isSidebarOpen={isSidebarOpen}
          onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
          onNewChat={handleNewChat}
          selectedModel={selectedModel}
          onModelChange={handleModelChange}
          subagentModel={activeSubagentModel}
          onSubagentModelChange={handleSubagentModelChange}
          hasMessages={messages.length > 0}
          currentSessionId={currentSessionId}
          sessions={sessions}
          onSessionSelect={handleSessionSelect}
          onChangeDirectory={handleChangeDirectory}
          isSearchOpen={isSearchOpen}
          onToggleSearch={handleToggleSearch}
          searchFocusKey={searchFocusKey}
          chatSearch={chatSearch}
          onCloseSearch={handleCloseSearch}
        />

        {messages.length === 0 ? (
          <NewChatWelcome
            key={currentSessionId || `new-${newChatNonce}`}
            onSubmit={handleSubmit}
            onStop={handleStop}
            disabled={!isConnected || isCloning || isWorkspacePreparing || isWorkspaceFailed}
            isGenerating={isCurrentSessionLoading}
            isCloning={isCloning || isWorkspacePreparing}
            isPlanMode={isPlanMode}
            onTogglePlanMode={handleTogglePlanMode}
            availableCommands={availableCommands}
            onOpenBuildWizard={() => setIsBuildWizardOpen(true)}
            mode={currentSessionMode}
            onRepoSelected={handleRepoSelected}
            selectedRepo={selectedRepo}
            selectedModel={selectedModel}
            subagentModel={activeSubagentModel}
            onDirectorySelected={handleDirectorySelected}
            selectedDirectory={selectedDirectory}
            reasoningEffort={effectiveEffort}
            onReasoningEffortChange={handleEffortChange}
            subagentEffort={effectiveSubagentEffort}
            onSubagentEffortChange={handleSubagentEffortChange}
          />
        ) : (
          <>
            <SearchContext.Provider value={searchContextValue}>
              <MessageList
                searchTarget={searchTarget}
                messages={messages}
                isLoading={isCurrentSessionLoading}
                liveTokenCount={liveTokenCount}
                scrollContainerRef={scrollContainerRef}
                sessionId={currentSessionId}
              />
            </SearchContext.Provider>
            {visibleQuestion && (
              <QuestionInput
                key={visibleQuestion.toolId}
                question={visibleQuestion}
                disabled={answeringQuestion || !isConnected}
                onAnswer={(answers) => void answerQuestion(visibleQuestion, answers)}
                onSkip={() => void answerQuestion(visibleQuestion, Object.fromEntries(
                  visibleQuestion.questions.map((q, i) => [q.id || q.header || `question_${i}`, 'Skipped']),
                ))}
              />
            )}
            {(!visibleQuestion || modelProvider === 'codex') && (
              <ChatInput
                key={currentSessionId || `new-${newChatNonce}`}
                onSubmit={handleSubmit}
                onStop={handleStop}
                disabled={!isConnected || (isCurrentSessionLoading && !allowSteering) || !!visibleQuestion?.isBlocking || isCloning || isWorkspacePreparing || isWorkspaceFailed}
                isGenerating={isCurrentSessionLoading}
                allowSteering={allowSteering}
                placeholder={allowSteering ? `Send a follow-up while ${modelProvider === 'codex' ? 'Codex' : 'Claude'} works…` : undefined}
                queuedMessages={currentQueuedInputs?.queued}
                restoredDraft={currentQueuedInputs?.restored}
                onDraftRestored={currentSessionId ? () => queuedInputs.clearRestored(currentSessionId) : undefined}
                isCloning={isCloning || isWorkspacePreparing}
                isPlanMode={isPlanMode}
                onTogglePlanMode={handleTogglePlanMode}
                backgroundProcesses={backgroundProcesses.get(currentSessionId || '') || []}
                onKillProcess={handleKillProcess}
                mode={currentSessionId ? currentSessionMode : undefined}
                availableCommands={availableCommands}
                selectedModel={selectedModel}
                subagentModel={activeSubagentModel}
                sessionId={currentSessionId}
                onRepoSelected={handleRepoSelected}
                selectedRepo={selectedRepo}
                connectedRepo={currentSessionId ? sessions.find(s => s.id === currentSessionId)?.github_repo : null}
                reasoningEffort={effectiveEffort}
                onReasoningEffortChange={handleEffortChange}
                subagentEffort={effectiveSubagentEffort}
                onSubagentEffortChange={handleSubagentEffortChange}
              />
            )}
          </>
        )}
        </div>
        )}

        {shouldShowArtifactPanel && (
          <>
            {!shouldMaximizeArtifactPanel && (
              <ResizableDivider
                width={artifactPanelWidth}
                onResize={setArtifactPanelWidth}
              />
            )}
            <div
              className="h-screen shrink-0"
              style={{ width: shouldMaximizeArtifactPanel ? '100%' : `${artifactPanelWidth}px` }}
            >
              <ArtifactPanel sessionId={currentSessionId} />
            </div>
          </>
        )}
      </div>

      {pendingPlan && (
        <PlanApprovalModal
          plan={pendingPlan}
          onApprove={handleApprovePlan}
          onReject={handleRejectPlan}
          isResponseInProgress={isLoading}
        />
      )}

      {isBuildWizardOpen && (
        <BuildWizard onComplete={handleBuildComplete} onClose={() => setIsBuildWizardOpen(false)} />
      )}

      {branchDialogOpen && branchingSessionId && (() => {
        const target = sessions.find(s => s.id === branchingSessionId);
        return (
          <BranchDialog
            key={`${branchingSessionId}-${branchFromMessage?.id || 'tip'}`}
            isOpen={branchDialogOpen}
            onClose={() => { setBranchDialogOpen(false); setBranchingSessionId(null); setBranchFromMessage(null); }}
            onConfirm={handleBranchConfirm}
            parentSessionTitle={target?.title || 'Chat'}
            messagePreview={branchFromMessage?.preview || undefined}
            messageIndex={branchFromMessage?.index}
            currentModel={normalizeModelId(target?.model)}
            currentSubagentModel={target?.subagent_model ?? null}
            currentEffort={(target?.orchestrator_effort as ReasoningEffort) || effectiveEffort}
            currentSubagentEffort={(target?.subagent_effort as ReasoningEffort) || effectiveSubagentEffort}
            workspaceOrigin={target?.workspace_origin}
          />
        );
      })()}

      {messages.length > 0 && <ScrollButton scrollContainerRef={scrollContainerRef} />}
    </div>
  );
}
