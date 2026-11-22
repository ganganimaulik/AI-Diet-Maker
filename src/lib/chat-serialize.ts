/**
 * Stored chat documents as the browser receives them. Shared by the chat
 * routes (route files may only export HTTP handlers).
 */

import type { IChatMessage, IChatProposal, IChatToolStep, IChatTurn } from '@/lib/db';
import type { BuilderProposal, ChatMessage, ChatToolStep, ChatTurnProgress } from '@/lib/types';

export function serializeProposal(proposal: IChatProposal): BuilderProposal {
  return {
    id: proposal.id,
    title: proposal.title || '',
    reason: proposal.reason || '',
    operations: proposal.operations || [],
    changes: (proposal.changes || []).map((change) => ({
      kind: change.kind || 'change',
      where: change.where || '',
      field: change.field || '',
      before: change.before || '',
      after: change.after || ''
    })),
    status: proposal.status || 'pending',
    decidedAt: proposal.decidedAt ? new Date(proposal.decidedAt).toISOString() : null
  };
}

const serializeSteps = (steps: IChatToolStep[] | undefined): ChatToolStep[] =>
  (steps || []).map((step) => ({
    name: step.name,
    args: step.args ?? null,
    ok: step.ok !== false,
    error: step.error || '',
    ms: step.ms || 0
  }));

export function serializeMessage(message: IChatMessage): ChatMessage {
  return {
    role: message.role,
    turnId: message.turnId || '',
    content: message.content || '',
    steps: serializeSteps(message.steps),
    proposals: (message.proposals || []).map(serializeProposal),
    error: message.error || '',
    createdAt: message.createdAt ? new Date(message.createdAt).toISOString() : new Date().toISOString()
  };
}

/** A turn's progress for polling, with the drafts its answer holds so far. */
export function serializeTurn(turn: IChatTurn, answer: IChatMessage | null, now = Date.now()): ChatTurnProgress {
  return {
    turnId: turn.turnId,
    threadId: turn.threadId,
    status: turn.status,
    text: turn.text || '',
    steps: serializeSteps(turn.steps),
    activeTool: turn.activeTool
      ? { id: turn.activeTool.id, name: turn.activeTool.name, args: (turn.activeTool.args as Record<string, unknown>) || {} }
      : null,
    proposals: (answer?.proposals || []).map(serializeProposal),
    error: turn.error || '',
    waitingMs: turn.status === 'queued' ? Math.max(0, now - new Date(turn.requestedAt).getTime()) : 0
  };
}
