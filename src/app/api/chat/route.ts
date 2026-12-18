import { dayKeys } from '@/lib/configurations';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { isAuthenticated } from '@/lib/auth';
import { dbConnect, ChatThread, ChatTurn, Config, type IChatMessage, type IChatTurnSettings, type IConfig } from '@/lib/db';
import { buildSystemPrompt, formatChange, isBuilderSnapshot, type AgentMessage, type OnScreenBuilder } from '@/lib/agent';
import { queueTurn, findActiveTurn, requestCancelTurn, failStaleTurns } from '@/lib/chat-turns';
import { serializeMessage } from '@/lib/chat-serialize';

// The assistant itself runs on the worker (see chat-turns.js): a turn can take
// minutes, and a serverless request is killed at its time limit. Every
// handler here is a quick database read or write.

/** Prior turns replayed into the model. Older ones fall out of context. */
const HISTORY_TURNS = 20;

/** Longest question accepted, so one paste cannot blow out the context. */
const MAX_MESSAGE_CHARS = 8000;

const TITLE_CHARS = 60;

/** Longest builder state accepted with a question; a real one is about 10 KB. */
const MAX_BUILDER_CHARS = 200_000;

/** Change lines replayed per earlier draft, so a sweeping one cannot crowd out the conversation. */
const MAX_REPLAYED_CHANGES = 12;

/**
 * A stored message as the model reads it on later turns. Each draft carries
 * the user's decision, so the model knows which changes are in the builder
 * and which were turned down.
 */
function replayContent(message: IChatMessage): string {
  const decisions = (message.proposals || []).map((proposal) => {
    const outcome = proposal.status === 'applied'
      ? (proposal.operations?.[0]?.action === 'app_action' ? 'user approved the command, check its outcome' : 'the user applied it to the Diet Builder')
      : proposal.status === 'rejected'
        ? 'the user rejected it'
        : 'still waiting for the user to apply or reject it';
    const changes = (proposal.changes || [])
      .slice(0, MAX_REPLAYED_CHANGES)
      .map((change) => `- ${formatChange(change)}`);
    return [`[Drafted change "${proposal.title}": ${outcome}]`, ...changes].join('\n');
  });
  return [message.content, ...decisions].filter(Boolean).join('\n\n');
}

/** The Diet Builder as the browser sent it, or null to fall back to the saved config. */
function readOnScreenBuilder(value: unknown): OnScreenBuilder | null {
  if (!value || typeof value !== 'object') return null;
  const { snapshot, hasUnsavedChanges, selectedGenerationDay } = value as { selectedGenerationDay?: unknown; snapshot?: unknown; hasUnsavedChanges?: unknown };
  if (!isBuilderSnapshot(snapshot) || JSON.stringify(snapshot).length > MAX_BUILDER_CHARS) return null;
  return {
    snapshot, hasUnsavedChanges: hasUnsavedChanges === true,
    selectedGenerationDay: typeof selectedGenerationDay === 'string' && dayKeys(snapshot).includes(selectedGenerationDay)
      ? selectedGenerationDay : undefined
  };
}

/** First line of the opening question, as the thread's name in the sidebar. */
function deriveTitle(message: string): string {
  const firstLine = message.trim().split('\n')[0].trim();
  if (!firstLine) return 'New chat';
  return firstLine.length > TITLE_CHARS ? `${firstLine.slice(0, TITLE_CHARS - 1)}…` : firstLine;
}

/**
 * The model settings a turn runs with. The assistant reuses the generation
 * provider/model unless it has been given its own, mirroring how the
 * verification settings inherit. Credentials stay out of the queued turn:
 * the worker reads them from the config when it runs it.
 */
function resolveAgentSettings(config: IConfig): IChatTurnSettings {
  const provider = config.agentProvider || config.provider || 'google-ai-studio';
  const inheritsProvider = !config.agentProvider || config.agentProvider === config.provider;

  let model = config.agentModel || '';
  if (model === 'custom') model = config.agentCustomModel || '';
  if (!model && inheritsProvider) {
    model = config.model === 'custom' ? config.customModel : config.model;
  }

  return {
    provider,
    model,
    thinkingLevel: config.agentThinkingLevel || 'default',
    reasoningEffort: config.agentReasoningEffort || 'default',
    maxTokens: Number(config.agentMaxTokens) > 0 ? Number(config.agentMaxTokens) : 8192,
    enterpriseAuthMethod: config.enterpriseAuthMethod || 'api-key',
    enterpriseProjectId: config.enterpriseProjectId || '',
    enterpriseLocation: config.enterpriseLocation || 'global'
  };
}

/** A turn whose worker died must not look like one still thinking. */
const settleStaleTurns = () =>
  failStaleTurns(ChatTurn, ChatThread).catch((error: unknown) => {
    console.error('Error failing stale chat turns:', error);
  });

/**
 * GET /api/chat            – thread list, newest first
 * GET /api/chat?threadId=x – one thread with its messages, and the turn still
 *                            running in it (follow that on /api/chat/turn)
 */
export async function GET(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await dbConnect();
    const threadId = new URL(req.url).searchParams.get('threadId');

    if (threadId) {
      // Before reading the thread: failing a stale turn writes its answer.
      await settleStaleTurns();
      const thread = await ChatThread.findOne({ threadId }).lean();
      if (!thread) return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
      const activeTurn = await findActiveTurn(ChatTurn, threadId);
      return NextResponse.json({
        thread: {
          threadId: thread.threadId,
          title: thread.title,
          lastMessageAt: new Date(thread.lastMessageAt).toISOString(),
          messages: (thread.messages || []).map(serializeMessage),
          activeTurn: activeTurn ? { turnId: activeTurn.turnId, status: activeTurn.status } : null
        }
      });
    }

    const threads = await ChatThread.find({}, { threadId: 1, title: 1, lastMessageAt: 1, messages: 1 })
      .sort({ lastMessageAt: -1 })
      .limit(50)
      .lean();

    return NextResponse.json({
      threads: threads.map((thread) => ({
        threadId: thread.threadId,
        title: thread.title,
        lastMessageAt: new Date(thread.lastMessageAt).toISOString(),
        messageCount: (thread.messages || []).length
      }))
    });
  } catch (error) {
    console.error('Error loading chat threads:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/chat  { threadId?, message, builder?: { snapshot, hasUnsavedChanges } }
 * Appends the question to the thread and queues it as a turn for the worker,
 * which runs the assistant with no request time limit. Replies at once with
 * 202 { threadId, title, turnId }; the browser follows the turn on
 * /api/chat/turn.
 *
 * `builder` is the Diet Builder as it is on screen. The assistant reads it as
 * the current setup and checks its drafts against it, so both match what the
 * user is looking at even before they save.
 */
export async function POST(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      return NextResponse.json({ error: 'A message is required.' }, { status: 400 });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `Message is too long (${message.length} characters, limit ${MAX_MESSAGE_CHARS}).` },
        { status: 400 }
      );
    }

    await dbConnect();

    const config = await Config.findOne().lean();
    if (!config) {
      return NextResponse.json({ error: 'No configuration saved yet. Open Settings first.' }, { status: 400 });
    }

    const settings = resolveAgentSettings(config);
    if (!settings.model) {
      return NextResponse.json(
        { error: 'No assistant model is configured. Pick one under Settings → Chat Assistant.' },
        { status: 400 }
      );
    }

    const requestedThreadId = typeof body.threadId === 'string' ? body.threadId : '';
    const thread = requestedThreadId ? await ChatThread.findOne({ threadId: requestedThreadId }) : null;

    // One turn at a time per thread: the next question replays this answer.
    if (thread) {
      await settleStaleTurns();
      if (await findActiveTurn(ChatTurn, thread.threadId)) {
        return NextResponse.json(
          { error: 'The assistant is still answering in this conversation. Wait for it, or press Stop.' },
          { status: 409 }
        );
      }
    }

    const builder = readOnScreenBuilder(body.builder);

    const now = new Date();
    const userMessage = { role: 'user' as const, content: message, steps: [], proposals: [], error: '', createdAt: now };

    let threadId: string;
    let title: string;
    let history: IChatMessage[];

    if (thread) {
      threadId = thread.threadId;
      title = thread.title;
      history = [...thread.messages];
      thread.messages.push(userMessage);
      thread.lastMessageAt = now;
      await thread.save();
    } else {
      threadId = randomUUID();
      title = deriveTitle(message);
      history = [];
      await ChatThread.create({ threadId, title, messages: [userMessage], lastMessageAt: now });
    }

    const conversation: AgentMessage[] = [
      { role: 'system', content: buildSystemPrompt({ timezone: 'Asia/Kolkata' }) },
      ...history
        .slice(-HISTORY_TURNS)
        .map((entry) => ({ role: entry.role, content: replayContent(entry) }) as AgentMessage)
        .filter((entry) => entry.content),
      { role: 'user', content: message }
    ];

    const turnId = await queueTurn(ChatTurn, { threadId, messages: conversation, settings, builder });

    return NextResponse.json({ threadId, title, turnId }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Error queueing a chat turn:', error);
    return NextResponse.json({ error: 'Could not send that to the assistant. Try again.' }, { status: 500 });
  }
}

/**
 * PATCH /api/chat  { threadId, proposalId, status: 'applied' | 'rejected' }
 * Records the user's decision on a drafted change. The browser puts an applied
 * change into the builder itself, and only after this succeeds. A proposal is
 * decided once, so a second tab cannot apply it again.
 */
export async function PATCH(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const threadId = typeof body.threadId === 'string' ? body.threadId : '';
    const proposalId = typeof body.proposalId === 'string' ? body.proposalId : '';
    const status = body.status === 'applied' || body.status === 'rejected' ? body.status : '';
    if (!threadId || !proposalId || !status) {
      return NextResponse.json(
        { error: 'threadId, proposalId and a status of applied or rejected are required.' },
        { status: 400 }
      );
    }

    await dbConnect();
    const decidedAt = new Date();
    const result = await ChatThread.updateOne(
      { threadId, messages: { $elemMatch: { proposals: { $elemMatch: { id: proposalId, status: 'pending' } } } } },
      {
        $set: {
          'messages.$[message].proposals.$[proposal].status': status,
          'messages.$[message].proposals.$[proposal].decidedAt': decidedAt
        }
      },
      { arrayFilters: [{ 'message.proposals.id': proposalId }, { 'proposal.id': proposalId }] }
    );

    if (result.modifiedCount === 0) {
      const thread = await ChatThread.findOne({ threadId }, { messages: 1 }).lean();
      const existing = (thread?.messages || [])
        .flatMap((entry) => entry.proposals || [])
        .find((proposal) => proposal.id === proposalId);
      if (!existing) return NextResponse.json({ error: 'That change no longer exists.' }, { status: 404 });
      return NextResponse.json(
        {
          error: `This change was already ${existing.status}.`,
          proposal: {
            id: existing.id,
            status: existing.status,
            decidedAt: existing.decidedAt ? new Date(existing.decidedAt).toISOString() : null
          }
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ proposal: { id: proposalId, status, decidedAt: decidedAt.toISOString() } });
  } catch (error) {
    console.error('Error recording a proposal decision:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** DELETE /api/chat?threadId=x */
export async function DELETE(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const threadId = new URL(req.url).searchParams.get('threadId');
    if (!threadId) return NextResponse.json({ error: 'threadId is required.' }, { status: 400 });

    await dbConnect();
    // Don't let the worker keep spending tokens on a conversation that is gone.
    const active = await findActiveTurn(ChatTurn, threadId);
    if (active) await requestCancelTurn(ChatTurn, active.turnId);

    const result = await ChatThread.deleteOne({ threadId });
    return NextResponse.json({ success: true, deleted: result.deletedCount || 0 });
  } catch (error) {
    console.error('Error deleting chat thread:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
