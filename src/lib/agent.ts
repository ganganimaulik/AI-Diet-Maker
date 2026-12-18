/**
 * TypeScript wrapper around the shared assistant modules, for what the chat
 * route needs to queue a turn: the system prompt, how drafts are worded on
 * replay, and checking the builder state the browser sends.
 *
 * The turn itself runs on the worker (chat-turn-runner.js), which requires
 * the tool layer, provider loop and drafting tool directly — they stay plain
 * JS so whatsapp-worker.js can require() them without a build step.
 */

import type { BuilderSnapshot } from './builder-history';
import type { BuilderChange } from './types';

/* eslint-disable @typescript-eslint/no-require-imports */
const agentPrompt = require('./agent-prompt.js');
const builderOps = require('./builder-ops.js');
/* eslint-enable @typescript-eslint/no-require-imports */

/** One message in the neutral conversation format the agent loop consumes. */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  toolCallId?: string;
  name?: string;
}

/** The Diet Builder as it is on the user's screen, sent with each question. */
export interface OnScreenBuilder {
  snapshot: BuilderSnapshot;
  selectedGenerationDay?: string;
  hasUnsavedChanges: boolean;
}

/** Whether builder state sent by the browser has the builder's shape. */
export const isBuilderSnapshot: (value: unknown) => value is BuilderSnapshot = builderOps.isBuilderSnapshot;

/** A proposal change as one line of text, for the model. */
export const formatChange: (change: BuilderChange) => string = builderOps.formatChange;

export const buildSystemPrompt: (options?: { now?: Date; timezone?: string }) => string = agentPrompt.buildSystemPrompt;
