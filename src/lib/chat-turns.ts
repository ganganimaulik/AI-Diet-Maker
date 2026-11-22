/**
 * TypeScript wrapper around the shared chat-turns.js module.
 * The job lifecycle lives in chat-turns.js so whatsapp-worker.js can use it
 * too, via CommonJS require().
 */

import type { Model } from 'mongoose';
import type { IChatThread, IChatTurn, IChatTurnSettings, ChatTurnStatus } from '@/lib/db';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const turns = require('./chat-turns.js');

export const PROGRESS_INTERVAL_MS: number = turns.PROGRESS_INTERVAL_MS;

export const isActiveStatus: (status: ChatTurnStatus) => boolean = turns.isActiveStatus;

/** Queues a question for the worker; resolves to the new turn's id. */
export const queueTurn: (
  model: Model<IChatTurn>,
  turn: {
    threadId: string;
    messages: Array<{ role: string; content: string }>;
    settings: IChatTurnSettings;
    builder?: { snapshot: unknown; hasUnsavedChanges: boolean } | null;
  }
) => Promise<string> = turns.queueTurn;

/** Stops a turn: cancels it if queued, flags it if running. Null when it was not active. */
export const requestCancelTurn: (model: Model<IChatTurn>, turnId: string) => Promise<IChatTurn | null> =
  turns.requestCancelTurn;

/** The thread's turn that is still queued or running, if any. */
export const findActiveTurn: (model: Model<IChatTurn>, threadId: string) => Promise<IChatTurn | null> =
  turns.findActiveTurn;

/** Fails turns whose worker died mid-answer; resolves to how many. */
export const failStaleTurns: (
  turnModel: Model<IChatTurn>,
  threadModel: Model<IChatThread>,
  now?: Date
) => Promise<number> = turns.failStaleTurns;
