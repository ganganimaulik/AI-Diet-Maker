'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  stableStringify,
  BuilderOperation,
  BuilderProposal,
  ChatMessage,
  ChatThreadSummary,
  ChatToolStep,
  ChatTurnProgress,
  ChatTurnStatus
} from '@/lib/types';
import { BuilderLocation, BuilderSnapshot } from '@/lib/builder-history';
import { checkAppAction } from '@/lib/assistant-actions';
import { applyBuilderOperations } from '@/lib/builder-ops';

/** A tool call that has started but not yet returned. */
export interface PendingToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** What the assistant needs from the Diet Builder on the planner page. */
export interface AssistantBuilder {
  /** The builder as it is on screen, sent with each question so answers and drafts match it. */
  snapshot: BuilderSnapshot;
  selectedGenerationDay: string;
  runCommand: (operation: BuilderOperation) => Promise<void>;
  /** Whether the builder differs from the saved config. */
  hasUnsavedChanges: boolean;
  /** Puts an approved change into the builder as one undoable, unsaved edit. */
  apply: (operations: BuilderOperation[]) => void;
  /** Brings the builder up where a change lives. */
  show: (location: BuilderLocation) => void;
}

/** How often an answer in progress is checked; the worker writes progress every 0.8 s. */
const POLL_INTERVAL_MS = 800;

/** Failed checks in a row before giving up on following an answer. */
const MAX_POLL_FAILURES = 10;

const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

/** The builder tab that shows a proposal's first edit. */
function locateProposal(proposal: BuilderProposal): BuilderLocation {
  const created = proposal.operations.find(op => op.action === 'add_configuration');
  if (typeof created?.id === 'string') return { tab: 'daily', day: created.id };
  const first = proposal.operations[0];
  if (!first || first.action === 'update_targets' || first.action === 'remove_meal') return { tab: 'global' };
  if (typeof first.day === 'string') return { tab: 'daily', day: first.day };
  const mealId = first.action === 'add_meal' ? first.id : first.meal;
  return { tab: typeof mealId === 'string' ? mealId : 'global' };
}

/**
 * Drafts as the server last reported them, keeping any decision made here
 * since: a check that left before an Apply landed still says 'pending'.
 */
function keepLocalDecisions(reported: BuilderProposal[], local: BuilderProposal[]): BuilderProposal[] {
  const decided = new Map(local.filter(proposal => proposal.status !== 'pending').map(proposal => [proposal.id, proposal]));
  return reported.map(proposal => (proposal.status === 'pending' && decided.get(proposal.id)) || proposal);
}

/**
 * Chat state against /api/chat.
 *
 * The assistant runs on the worker, not in the request (see chat-turns.js):
 * sending queues a turn, and the answer is followed by polling
 * /api/chat/turn, which reports the text so far, the lookups and any drafted
 * changes. Showing which lookups are running is the difference between
 * "thinking" and "hung". Leaving a conversation stops following its turn,
 * not the turn itself; opening the conversation again picks it back up.
 *
 * Changes the assistant drafts appear the moment they are drafted — the
 * worker has stored them by then, so their cards work while the answer is
 * still being written, or if it never finishes. They reach the Diet Builder
 * only through applyProposal, which runs when the user presses Apply on one.
 */
export function useAssistant(isAuthenticated: boolean | null, builder: AssistantBuilder) {
  const [threads, setThreads] = useState<ChatThreadSummary[]>([]);
  const [threadId, setThreadId] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  /** True while a question is being sent or its answer followed. */
  const [isSending, setIsSending] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isLoadingThread, setIsLoadingThread] = useState(false);
  const [error, setError] = useState('');

  /** The answer in progress, before it becomes a stored message. */
  const [streamingText, setStreamingText] = useState('');
  const [streamingProposals, setStreamingProposals] = useState<BuilderProposal[]>([]);
  const [activeTool, setActiveTool] = useState<PendingToolCall | null>(null);
  const [completedSteps, setCompletedSteps] = useState<ChatToolStep[]>([]);
  /** 'queued' until the worker picks the turn up, then 'running'. */
  const [turnStatus, setTurnStatus] = useState<ChatTurnStatus | null>(null);
  const [waitingMs, setWaitingMs] = useState(0);

  /** The turn being followed. Clearing `active` stops following it. */
  const followRef = useRef<{ turnId: string; active: boolean } | null>(null);
  /** Mirror streamingText and streamingProposals so the end of a turn can
      read them without nesting a state update inside another updater
      (double-invoked in StrictMode, which would append the answer twice). */
  const streamingTextRef = useRef('');
  const streamingProposalsRef = useRef<BuilderProposal[]>([]);
  /** The latest builder, for callbacks that run long after the render that made them. */
  const builderRef = useRef(builder);
  useEffect(() => {
    builderRef.current = builder;
  });

  // These helpers touch only refs and state setters, which keeps them stable
  // enough to leave out of the useCallback dependency lists below.
  const stopFollowing = () => {
    if (followRef.current) followRef.current.active = false;
    followRef.current = null;
  };

  const resetInFlight = () => {
    streamingTextRef.current = '';
    setStreamingText('');
    streamingProposalsRef.current = [];
    setStreamingProposals([]);
    setActiveTool(null);
    setCompletedSteps([]);
    setTurnStatus(null);
    setWaitingMs(0);
  };

  const showProgress = (turn: ChatTurnProgress) => {
    streamingTextRef.current = turn.text;
    setStreamingText(turn.text);
    streamingProposalsRef.current = keepLocalDecisions(turn.proposals, streamingProposalsRef.current);
    setStreamingProposals(streamingProposalsRef.current);
    setActiveTool(turn.activeTool);
    setCompletedSteps(turn.steps);
    setTurnStatus(turn.status);
    setWaitingMs(turn.waitingMs);
  };

  /**
   * For an answer that ended with nothing stored (stopped before it drafted
   * anything): keeps what was written on screen as a message. Returns false
   * when there was nothing to keep.
   */
  const keepPartialAnswer = (error = ''): boolean => {
    const content = streamingTextRef.current;
    const proposals = streamingProposalsRef.current;
    if (!content && proposals.length === 0) return false;
    setMessages(prev => [
      ...prev,
      { role: 'assistant', content, steps: [], proposals, error, createdAt: new Date().toISOString() }
    ]);
    return true;
  };

  const fetchThreads = useCallback(async () => {
    try {
      const res = await fetch('/api/chat');
      if (!res.ok) return;
      const data = await res.json();
      setThreads(Array.isArray(data.threads) ? data.threads : []);
    } catch (e) {
      console.error('Error loading chat threads:', e);
    }
  }, []);

  useEffect(() => {
    if (isAuthenticated !== true) return;
    // The state update happens after the fetch resolves, not in the effect body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchThreads();
  }, [isAuthenticated, fetchThreads]);

  /** Stop following when the view unmounts; the turn itself carries on. */
  useEffect(() => () => stopFollowing(), []);

  /** Follows a turn on the worker until it ends, showing its progress. */
  const followTurn = useCallback(async (turnId: string) => {
    if (followRef.current) followRef.current.active = false;
    const follow = { turnId, active: true };
    followRef.current = follow;
    setIsSending(true);

    let failures = 0;
    try {
      for (;;) {
        let report: { turn: ChatTurnProgress; message: ChatMessage | null } | null = null;
        try {
          const res = await fetch(`/api/chat/turn?turnId=${encodeURIComponent(turnId)}`, { cache: 'no-store' });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.turn) throw new Error(data?.error || `Could not check on the answer (${res.status}).`);
          report = data;
          failures = 0;
        } catch (e) {
          failures += 1;
          if (failures >= MAX_POLL_FAILURES) {
            if (follow.active) {
              setError(`${e instanceof Error ? e.message : 'Lost touch with the assistant.'} Open the conversation again to see its answer.`);
            }
            return;
          }
        }
        if (!follow.active) return;

        if (report) {
          const { turn, message } = report;
          if (turn.status === 'queued' || turn.status === 'running') {
            showProgress(turn);
          } else {
            if (message) {
              // A card decided while the answer was still being written keeps that decision.
              const answer = { ...message, proposals: keepLocalDecisions(message.proposals || [], streamingProposalsRef.current) };
              setMessages(prev => [...prev, answer]);
            } else {
              showProgress(turn);
              const failure = turn.status === 'failed' ? turn.error || 'The assistant failed to answer.' : '';
              if (!keepPartialAnswer(failure) && failure) setError(failure);
            }
            resetInFlight();
            return;
          }
        }

        await sleep(POLL_INTERVAL_MS);
        if (!follow.active) return;
      }
    } finally {
      if (followRef.current === follow) {
        followRef.current = null;
        setIsSending(false);
        setIsStopping(false);
        fetchThreads();
      }
    }
  }, [fetchThreads]);

  const openThread = useCallback(async (id: string) => {
    stopFollowing();
    setIsSending(false);
    setIsStopping(false);
    setIsLoadingThread(true);
    setError('');
    resetInFlight();
    try {
      const res = await fetch(`/api/chat?threadId=${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not open that conversation.');
        return;
      }
      const active: { turnId: string } | null = data.thread.activeTurn || null;
      setThreadId(data.thread.threadId);
      // An answer still being written shows as in progress, not as a stored message.
      setMessages(((data.thread.messages || []) as ChatMessage[]).filter(message => !active || message.turnId !== active.turnId));
      if (active) followTurn(active.turnId);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open that conversation.');
    } finally {
      setIsLoadingThread(false);
    }
  }, [followTurn]);

  const startNewThread = useCallback(() => {
    stopFollowing();
    setIsSending(false);
    setIsStopping(false);
    setThreadId('');
    setMessages([]);
    setError('');
    resetInFlight();
  }, []);

  const deleteThread = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/chat?threadId=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) return;
      setThreads(prev => prev.filter(thread => thread.threadId !== id));
      if (id === threadId) startNewThread();
    } catch (e) {
      console.error('Error deleting chat thread:', e);
    }
  }, [threadId, startNewThread]);

  /** Stop the answer being followed. The question stays in the thread; keep following to see it end. */
  const stop = useCallback(async () => {
    const follow = followRef.current;
    if (!follow || !follow.turnId) return;
    setIsStopping(true);
    try {
      await fetch(`/api/chat/turn?turnId=${encodeURIComponent(follow.turnId)}`, { method: 'DELETE' });
    } catch (e) {
      console.error('Error stopping the answer:', e);
    }
  }, []);

  const sendMessage = useCallback(async (text: string) => {
    const question = text.trim();
    if (!question || isSending) return;

    // Holds the place of the turn until the server names it, so leaving the
    // conversation meanwhile is noticed.
    if (followRef.current) followRef.current.active = false;
    const sending = { turnId: '', active: true };
    followRef.current = sending;

    setError('');
    resetInFlight();
    setIsSending(true);
    setMessages(prev => [
      ...prev,
      { role: 'user', content: question, steps: [], proposals: [], error: '', createdAt: new Date().toISOString() }
    ]);

    try {
      const { snapshot, hasUnsavedChanges, selectedGenerationDay } = builderRef.current;
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: threadId || undefined,
          message: question,
          builder: { snapshot, hasUnsavedChanges, selectedGenerationDay }
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.turnId) throw new Error((data && data.error) || 'The assistant could not be reached.');

      // A new conversation exists from here on: list it now, so it can be
      // reopened even if the user moves on before the answer is done.
      fetchThreads();
      // Moved on while sending: the turn runs regardless, and its answer is
      // there when the conversation is opened again.
      if (!sending.active) return;
      setThreadId(String(data.threadId || ''));
      followTurn(String(data.turnId));
    } catch (e) {
      if (!sending.active) return;
      followRef.current = null;
      setError(e instanceof Error ? e.message : 'The assistant could not be reached.');
      setIsSending(false);
      fetchThreads();
    }
  }, [isSending, threadId, fetchThreads, followTurn]);

  /** Mirrors a recorded decision into the open conversation, and the answer still being written. */
  const markProposal = (id: string, decision: Pick<BuilderProposal, 'status' | 'decidedAt'>) => {
    const mark = (proposals: BuilderProposal[]) =>
      proposals.map(proposal => (proposal.id === id ? { ...proposal, ...decision } : proposal));
    setMessages(prev => prev.map(message => (
      message.proposals?.some(proposal => proposal.id === id) ? { ...message, proposals: mark(message.proposals) } : message
    )));
    if (streamingProposalsRef.current.some(proposal => proposal.id === id)) {
      streamingProposalsRef.current = mark(streamingProposalsRef.current);
      setStreamingProposals(streamingProposalsRef.current);
    }
  };

  /**
   * Stores the user's decision on a draft. Resolves '' once it is recorded,
   * else the reason it was not; a draft already decided in another tab shows
   * that decision instead.
   */
  const recordDecision = useCallback(async (proposal: BuilderProposal, status: 'applied' | 'rejected'): Promise<string> => {
    try {
      const res = await fetch('/api/chat', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId, proposalId: proposal.id, status })
      });
      const data = await res.json().catch(() => null);
      if (data?.proposal) markProposal(proposal.id, { status: data.proposal.status, decidedAt: data.proposal.decidedAt });
      if (!res.ok) return (data && data.error) || 'Could not record your decision. Try again.';
      return '';
    } catch (e) {
      return e instanceof Error ? e.message : 'Could not record your decision. Try again.';
    }
  }, [threadId]);

  /**
   * The human-in-the-loop step, run only by the user's Apply click: puts a
   * drafted change into the Diet Builder as one undoable, unsaved edit. The
   * draft is first checked against the builder as it is now, so a change
   * that no longer fits is refused before the go-ahead is recorded, never
   * applied halfway. Resolves '' on success, else the reason.
   */
  const applyProposal = useCallback(async (proposal: BuilderProposal): Promise<string> => {
    let approved: BuilderOperation[];
    const command = proposal.operations[0]?.action === 'app_action';
    try {
      const check = command ? checkAppAction : applyBuilderOperations;
      const result = check(builderRef.current.snapshot, proposal.operations);
      approved = result.operations;
      if (stableStringify(result.changes) !== stableStringify(proposal.changes)) {
        return 'The details have changed since this was drafted. Ask for a fresh proposal.';
      }
    } catch (e) {
      return `Can't apply this to the Diet Builder as it is now. ${e instanceof Error ? e.message : ''}`.trim();
    }
    const problem = await recordDecision(proposal, 'applied');
    if (problem) return problem;
    try {
      if (command) await builderRef.current.runCommand(approved[0]);
      else builderRef.current.apply(approved);
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not run the approved action.';
    }
    return '';
  }, [recordDecision]);

  const rejectProposal = useCallback(
    (proposal: BuilderProposal) => recordDecision(proposal, 'rejected'),
    [recordDecision]
  );

  const showProposal = useCallback((proposal: BuilderProposal) => {
    builderRef.current.show(locateProposal(proposal));
  }, []);

  return {
    threads,
    threadId,
    messages,
    isSending,
    isStopping,
    isLoadingThread,
    error,
    streamingText,
    streamingProposals,
    activeTool,
    completedSteps,
    turnStatus,
    waitingMs,
    sendMessage,
    openThread,
    startNewThread,
    deleteThread,
    stop,
    setError,
    applyProposal,
    rejectProposal,
    showProposal,
    builderHasUnsavedChanges: builder.hasUnsavedChanges
  };
}
