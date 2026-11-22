/**
 * Assistant turns as durable jobs.
 *
 * A turn can take minutes — a reasoning model thinks between every lookup —
 * and no serverless request survives that: Vercel killed the chat route at
 * 300 s, answer and drafted changes with it. So /api/chat only queues the
 * question as a ChatTurn, and whatsapp-worker.js, a long-lived process with no
 * request time limit, claims and runs it (chat-turn-runner.js). The worker
 * writes the turn's progress onto the ChatTurn as it goes, for the dashboard
 * to poll, and the answer into the ChatThread.
 *
 * Same claim and lease shape as generation-runner.js, with one difference: a
 * turn whose worker died is failed, not requeued. Running it again would
 * draft its changes a second time, after the user may have applied the first.
 *
 * Used by:
 *   - src/app/api/chat/route.ts and src/app/api/chat/turn/route.ts (via chat-turns.ts)
 *   - src/lib/chat-turn-runner.js and whatsapp-worker.js (the worker side)
 *
 * Plain CommonJS so whatsapp-worker.js can require() it without a build step.
 */

const { randomUUID } = require('node:crypto');

/** How often a running turn writes its progress, which also renews its lease and reads Stop. */
const PROGRESS_INTERVAL_MS = 800;

/** A turn whose worker has not written for this long is taken to be dead. */
const LEASE_DURATION_MS = 30_000;

const ACTIVE_STATUSES = ['queued', 'running'];

/** Recorded on a turn whose worker stopped mid-answer (crash, restart, redeploy). */
const WORKER_STOPPED_ERROR = 'The assistant stopped mid-answer because its worker restarted. Ask again.';

const isActiveStatus = (status) => ACTIVE_STATUSES.includes(status);

/**
 * Queue a question for the worker. `messages` is the conversation as the
 * model reads it, `settings` the model settings without credentials, and
 * `builder` the Diet Builder as it is on screen ({ snapshot, hasUnsavedChanges })
 * or null. Returns the new turn's id.
 */
async function queueTurn(ChatTurn, { threadId, messages, settings, builder = null }) {
  const turnId = randomUUID();
  await ChatTurn.create({ turnId, threadId, messages, settings, builder, status: 'queued', requestedAt: new Date() });
  return turnId;
}

/**
 * Atomically claim the oldest queued turn, with what it needs to run. Returns
 * a plain object, or null when nothing is queued. The status change is the
 * election: two pollers cannot both claim a turn.
 */
async function claimNextTurn(ChatTurn) {
  const now = new Date();
  return ChatTurn.findOneAndUpdate(
    { status: 'queued', cancelRequested: { $ne: true } },
    {
      $set: {
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(now.getTime() + LEASE_DURATION_MS),
        heartbeatAt: now,
        startedAt: now
      }
    },
    { new: true, sort: { requestedAt: 1 } }
  ).select('+messages +settings +builder +leaseId').lean();
}

/** The progress fields of a turn, from what the runner has so far. */
const progressFields = (progress) => ({
  text: progress.text,
  steps: progress.steps,
  activeTool: progress.activeTool
});

/**
 * Renew a running turn's lease, writing its progress when given. Resolves to
 * { lost } — the turn is no longer this runner's (it was failed as stale) —
 * and { stopRequested } — the user pressed Stop.
 */
async function saveProgress(ChatTurn, turn, progress = null) {
  const now = new Date();
  const doc = await ChatTurn.findOneAndUpdate(
    { turnId: turn.turnId, status: 'running', leaseId: turn.leaseId },
    {
      $set: {
        ...(progress ? progressFields(progress) : {}),
        heartbeatAt: now,
        leaseExpiresAt: new Date(now.getTime() + LEASE_DURATION_MS)
      }
    },
    { projection: { cancelRequested: 1 } }
  ).lean();
  return { lost: !doc, stopRequested: !!(doc && doc.cancelRequested) };
}

/** End a running turn as 'completed', 'failed' or 'cancelled', with its final progress. */
async function endTurn(ChatTurn, turn, status, progress, error = '') {
  const now = new Date();
  await ChatTurn.updateOne(
    { turnId: turn.turnId, status: 'running', leaseId: turn.leaseId },
    {
      $set: {
        status,
        ...progressFields({ ...progress, activeTool: null }),
        error,
        completedAt: now,
        heartbeatAt: now,
        leaseId: '',
        leaseExpiresAt: null
      }
    }
  );
}

/**
 * Stop a turn. A queued one is cancelled outright (the claim skips flagged
 * turns, so a lost race still never runs it); a running one is flagged, and
 * its worker aborts it at the next progress write. Returns the turn, or null
 * when it is not active.
 */
async function requestCancelTurn(ChatTurn, turnId) {
  const now = new Date();
  const queued = await ChatTurn.findOneAndUpdate(
    { turnId, status: 'queued' },
    { $set: { status: 'cancelled', cancelRequested: true, completedAt: now } },
    { new: true }
  ).lean();
  if (queued) return queued;
  return ChatTurn.findOneAndUpdate(
    { turnId, status: 'running' },
    { $set: { cancelRequested: true } },
    { new: true }
  ).lean();
}

/** The thread's turn that is still queued or running, if any. */
async function findActiveTurn(ChatTurn, threadId) {
  return ChatTurn.findOne({ threadId, status: { $in: ACTIVE_STATUSES } }).sort({ requestedAt: -1 }).lean();
}

/**
 * Record a turn's failure in its thread, so the transcript shows what
 * happened: on the answer it already stored (keeping the changes it drafted),
 * or as a new answer.
 */
async function recordFailedAnswer(ChatThread, { threadId, turnId }, error) {
  const now = new Date();
  const updated = await ChatThread.updateOne(
    { threadId, 'messages.turnId': turnId },
    { $set: { 'messages.$[answer].error': error, lastMessageAt: now } },
    { arrayFilters: [{ 'answer.turnId': turnId }] }
  );
  if (updated.matchedCount > 0) return;
  await ChatThread.updateOne(
    { threadId },
    {
      $push: { messages: { role: 'assistant', turnId, content: '', steps: [], proposals: [], error, createdAt: now } },
      $set: { lastMessageAt: now }
    }
  );
}

/**
 * Fail the turns whose worker stopped renewing its lease: it crashed or was
 * redeployed mid-answer. Called when the worker starts and by the routes that
 * report on turns, so a dead turn never looks like one still thinking.
 * Returns how many it failed.
 */
async function failStaleTurns(ChatTurn, ChatThread, now = new Date()) {
  const stale = await ChatTurn.find(
    { status: 'running', leaseExpiresAt: { $lte: now } },
    { turnId: 1, threadId: 1 }
  ).lean();

  let failed = 0;
  for (const turn of stale) {
    const result = await ChatTurn.updateOne(
      { turnId: turn.turnId, status: 'running', leaseExpiresAt: { $lte: now } },
      {
        $set: {
          status: 'failed',
          error: WORKER_STOPPED_ERROR,
          activeTool: null,
          completedAt: now,
          leaseId: '',
          leaseExpiresAt: null
        }
      }
    );
    if (result.modifiedCount === 0) continue;
    failed += 1;
    await recordFailedAnswer(ChatThread, turn, WORKER_STOPPED_ERROR);
  }
  return failed;
}

module.exports = {
  PROGRESS_INTERVAL_MS,
  LEASE_DURATION_MS,
  WORKER_STOPPED_ERROR,
  isActiveStatus,
  queueTurn,
  claimNextTurn,
  saveProgress,
  endTurn,
  requestCancelTurn,
  findActiveTurn,
  recordFailedAnswer,
  failStaleTurns
};
