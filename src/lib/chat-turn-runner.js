/**
 * Runs one claimed assistant turn on the worker (see chat-turns.js).
 *
 * While the agent loop runs, the runner writes:
 *   - progress — the answer so far, finished lookups, the lookup in flight —
 *     onto the ChatTurn every PROGRESS_INTERVAL_MS, for the dashboard to poll.
 *     The same write renews the lease and reads the Stop flag, so Stop aborts
 *     the model call within about a second;
 *   - each drafted change into the thread's answer the moment it is made, so
 *     its card can be applied while the turn runs, and stays if it never ends;
 *   - the finished answer into the thread, before the turn is marked done, so
 *     a poll that sees the turn end always finds its answer.
 *
 * Used by:
 *   - whatsapp-worker.js
 *
 * Keep this file as plain JS so it matches the other shared lib modules.
 */

const { TOOL_SCHEMAS, runTool } = require('./agent-tools.js');
const { runAgentTurn } = require('./agent-complete.js');
const { PROPOSE_TOOL_NAME, PROPOSAL_TOOL_SCHEMAS, createProposalDrafts } = require('./agent-proposals.js');
const { PROGRESS_INTERVAL_MS, WORKER_STOPPED_ERROR, saveProgress, endTurn, recordFailedAnswer } = require('./chat-turns.js');

/**
 * A guard against a runaway turn (a provider stream that never ends), not a
 * working limit: real turns finish long before it.
 */
const MAX_TURN_MS = 15 * 60 * 1000;

/** Provider errors are stored for the user to read; never let a credential echo into them. */
function redactSecrets(message, config) {
  const secrets = [
    process.env.GEMINI_API_KEY,
    process.env.API_KEY,
    process.env.FIREWORKS_API_KEY,
    config && config.apiKey,
    config && config.fireworksApiKey,
    config && config.enterpriseApiKey,
    config && config.enterpriseServiceAccountJson
  ];
  let text = String(message || 'The assistant failed to answer.');
  for (const secret of secrets) {
    if (secret && String(secret).length >= 8) text = text.split(String(secret)).join('[redacted]');
  }
  return text;
}

/**
 * The turn's answer in its thread. It is written when the first change is
 * drafted, or else when the turn ends. Drafts are written once and never
 * rewritten: the user can apply a card while the turn still runs, and the
 * final save must not reset that decision.
 */
function createThreadAnswer(ChatThread, { threadId, turnId }) {
  const thisAnswer = { arrayFilters: [{ 'answer.turnId': turnId }] };
  const message = { role: 'assistant', turnId, content: '', steps: [], proposals: [], error: '', createdAt: new Date() };
  let stored = false;

  const push = async () => {
    message.createdAt = new Date();
    await ChatThread.updateOne({ threadId }, { $push: { messages: message }, $set: { lastMessageAt: new Date() } });
    stored = true;
  };

  return {
    get isStored() {
      return stored;
    },

    /** Stores a draft, with the text shown up to it. */
    async addDraft(proposal, textSoFar) {
      if (!stored) {
        message.content = textSoFar;
        message.proposals = [proposal];
        await push();
        return;
      }
      await ChatThread.updateOne(
        { threadId },
        {
          $push: { 'messages.$[answer].proposals': proposal },
          $set: { 'messages.$[answer].content': textSoFar, lastMessageAt: new Date() }
        },
        thisAnswer
      );
      message.content = textSoFar;
      message.proposals.push(proposal);
    },

    /** Saves how the turn ended. Drafts already stored are left as they are. */
    async finish(fields) {
      Object.assign(message, fields);
      if (!stored) {
        await push();
        return;
      }
      await ChatThread.updateOne(
        { threadId },
        {
          $set: {
            'messages.$[answer].content': message.content,
            'messages.$[answer].steps': message.steps,
            'messages.$[answer].error': message.error,
            lastMessageAt: new Date()
          }
        },
        thisAnswer
      );
    }
  };
}

/**
 * Run a turn claimed with claimNextTurn to its end.
 *
 * @param {object} turn – the claimed turn, with messages, settings, builder and leaseId
 * @param {object} models – { ChatTurn, ChatThread, Config }
 * @param {AbortSignal} [shutdown] – the worker shutting down; the turn ends as
 *   failed, keeping what it drafted, instead of waiting out its lease
 */
async function runChatTurn(turn, { ChatTurn, ChatThread, Config }, shutdown) {
  const startedAt = Date.now();
  const progress = { text: '', steps: [], activeTool: null };
  let changed = true;
  let lost = false;

  const stop = new AbortController();
  const signal = shutdown ? AbortSignal.any([stop.signal, shutdown]) : stop.signal;
  const answer = createThreadAnswer(ChatThread, turn);
  const builder = turn.builder && turn.builder.snapshot ? turn.builder : null;

  // One write per interval at most: progress when it changed, else just the
  // lease. A slow write skips ticks rather than piling them up.
  let writing = false;
  const timer = setInterval(async () => {
    if (writing || lost) return;
    writing = true;
    try {
      const write = changed ? { ...progress, steps: [...progress.steps] } : null;
      changed = false;
      const state = await saveProgress(ChatTurn, turn, write);
      if (state.lost) {
        lost = true;
        stop.abort();
      } else if (state.stopRequested) {
        stop.abort();
      }
    } catch (error) {
      changed = true;
      console.error(`Progress write failed for chat turn ${turn.turnId}:`, error);
    } finally {
      writing = false;
    }
  }, PROGRESS_INTERVAL_MS);

  let config = null;
  try {
    config = await Config.findOne().lean();
    if (!config) throw new Error('No configuration saved yet. Open Settings first.');

    const drafts = createProposalDrafts(
      builder ? builder.snapshot : { global: config.global, meals: config.meals, dayNames: config.dayNames, deletedWeekdays: config.deletedWeekdays, dailyVariables: config.dailyVariables },
      { onDraft: (proposal) => answer.addDraft(proposal, progress.text.trim()) }
    );
    const argsByCall = new Map();

    const result = await runAgentTurn({
      ...turn.settings,
      credentials: {
        apiKey: config.apiKey,
        fireworksApiKey: config.fireworksApiKey,
        enterpriseApiKey: config.enterpriseApiKey,
        enterpriseServiceAccountJson: config.enterpriseServiceAccountJson
      },
      messages: turn.messages,
      tools: [...TOOL_SCHEMAS, ...PROPOSAL_TOOL_SCHEMAS],
      runTool: (name, args) => (name === PROPOSE_TOOL_NAME ? drafts.run(args) : runTool(name, args, { builder })),
      signal,
      deadline: startedAt + MAX_TURN_MS,
      onEvent: (event) => {
        if (event.type === 'text') {
          progress.text += event.delta;
        } else if (event.type === 'tool_call') {
          argsByCall.set(event.id, event.args);
          progress.activeTool = { id: event.id, name: event.name, args: event.args };
        } else if (event.type === 'tool_result') {
          progress.steps.push({ name: event.name, args: argsByCall.get(event.id) ?? null, ok: event.ok, error: event.error, ms: event.ms });
          progress.activeTool = null;
        } else {
          return; // Thinking is not surfaced in chat.
        }
        changed = true;
      }
    });

    clearInterval(timer);
    // Failed as stale meanwhile: whoever did that has recorded it.
    if (lost) return;

    const steps = result.steps.map((step) => ({ name: step.name, args: step.args, ok: step.ok, error: step.error, ms: step.ms }));
    const final = { text: result.text, steps, activeTool: null };
    // runAgentTurn reports any abort of its signal as 'user'; the shutdown is one of them.
    const outcome = result.stoppedBy === 'user' && shutdown && shutdown.aborted ? 'shutdown' : result.stoppedBy || 'answered';

    if (outcome === 'shutdown') {
      await answer.finish({ content: result.text, steps, error: WORKER_STOPPED_ERROR });
      await endTurn(ChatTurn, turn, 'failed', final, WORKER_STOPPED_ERROR);
    } else if (outcome === 'user') {
      // As before the move to the worker, a stopped answer is not recorded —
      // unless it drafted a change, which stays on offer with what was said.
      if (answer.isStored) await answer.finish({ content: result.text, steps });
      await endTurn(ChatTurn, turn, 'cancelled', final);
    } else {
      await answer.finish({ content: result.text, steps });
      await endTurn(ChatTurn, turn, 'completed', final);
    }
    const labels = { answered: 'answered', deadline: 'ran out of time', user: 'stopped by the user', shutdown: 'ended by the worker shutting down' };
    console.log(`Chat turn ${turn.turnId} ${labels[outcome]} after ${Math.round((Date.now() - startedAt) / 1000)}s.`);
  } catch (error) {
    clearInterval(timer);
    if (lost) return;
    const detail = redactSecrets(error instanceof Error ? error.message : error, config);
    console.error(`Chat turn ${turn.turnId} failed:`, detail);
    if (answer.isStored) await answer.finish({ error: detail }).catch(() => {});
    else await recordFailedAnswer(ChatThread, turn, detail).catch(() => {});
    await endTurn(ChatTurn, turn, 'failed', progress, detail).catch(() => {});
  }
}

module.exports = { MAX_TURN_MS, runChatTurn };
