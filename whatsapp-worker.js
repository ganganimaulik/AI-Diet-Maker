const { Client, RemoteAuth } = require('whatsapp-web.js');
const { createPairingPoll } = require('./src/lib/whatsapp-pairing.js');
const mongoose = require('mongoose');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { configurationNames, labelPlan } = require('./src/lib/configurations.js');
const { spaceCookMealBlocks } = require('./src/lib/compile-prompt.js');
const { deliveryDay, scheduledDiet } = require('./src/lib/weekly-plan.js');
const { deliverMessages } = require('./src/lib/scheduled-delivery.js');
const { generationInput } = require('./src/lib/generation-input.js');
const { loadIngredientLibrary } = require('./src/lib/ingredient-store.js');
const { resolveCurrentPlan, storeCurrentPlan } = require('./src/lib/plan-cache.js');
const {
  assertGeminiFinishReason,
  extractPartsText,
  extractResponseText,
  buildGenerationPayload,
  normalizeThinkingLevel,
  buildStudioEndpoint,
  buildEnterpriseEndpoint,
  parseGeminiErrorText
} = require('./src/lib/gemini.js');
const {
  FIREWORKS_API_URL,
  buildFireworksPayload,
  createFireworksStreamExtractor,
  extractFireworksResponse,
  parseFireworksErrorText
} = require('./src/lib/fireworks.js');
const {
  HEARTBEAT_INTERVAL_MS,
  GenerationCancelledError,
  isGenerationCancelledError,
  claimNextQueuedJob,
  requeueStaleJobs,
  heartbeatJob,
  startGenerationAttempt,
  startVerificationPhase,
  recordVerificationAttempt,
  completeJob,
  failJob,
  isCancelRequested,
  cancelJob
} = require('./src/lib/generation-runner.js');
const {
  runPlanVerification,
  buildRetryFeedback
} = require('./src/lib/verification-runner.js');
const { claimNextTurn, failStaleTurns } = require('./src/lib/chat-turns.js');
const { runChatTurn } = require('./src/lib/chat-turn-runner.js');

// RemoteAuth.disconnect() normally DELETES the session from the remote store,
// and whatsapp-web.js calls it internally on any non-accepted connection state
// (and on logout navigation via authStrategy.logout()). Those states occur
// routinely while the old and new containers overlap during a redeploy, which
// permanently logged us out on every deploy. Override it to clean up the local
// profile only and leave MongoDB untouched — the worker decides explicitly
// (consecutive-failure counter or manual reset) when the session is truly dead.
class PreservingRemoteAuth extends RemoteAuth {
  async disconnect() {
    const pathExists = await this.isValidPath(this.userDataDir);
    if (pathExists) {
      await fs.promises.rm(this.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: this.rmMaxRetries
      }).catch(() => {});
    }
    clearInterval(this.backupSync);
  }
}

class CustomMongoStore {
  constructor({ mongoose, dataPath } = {}) {
    if (!mongoose) throw new Error('A valid Mongoose instance is required for CustomMongoStore.');
    this.mongoose = mongoose;
    this.dataPath = path.resolve(dataPath || './.wwebjs_auth');
    if (!fs.existsSync(this.dataPath)) {
      fs.mkdirSync(this.dataPath, { recursive: true });
    }
  }

  async sessionExists(options) {
    let multiDeviceCollection = this.mongoose.connection.db.collection(`whatsapp-${options.session}.files`);
    let hasExistingSession = await multiDeviceCollection.countDocuments();
    return !!hasExistingSession;   
  }
  
  async save(options) {
    var bucket = new this.mongoose.mongo.GridFSBucket(this.mongoose.connection.db, {
      bucketName: `whatsapp-${options.session}`
    });
    const zipPath = path.join(this.dataPath, `${options.session}.zip`);
    await new Promise((resolve, reject) => {
      fs.createReadStream(zipPath)
        .pipe(bucket.openUploadStream(`${options.session}.zip`))
        .on('error', err => reject(err))
        .on('close', () => resolve());
    });
    options.bucket = bucket;
    await this.deletePrevious(options);
  }

  async extract(options) {
    var bucket = new this.mongoose.mongo.GridFSBucket(this.mongoose.connection.db, {
      bucketName: `whatsapp-${options.session}`
    });
    const dir = path.dirname(options.path);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Find all files with this name, sort by uploadDate descending to get the latest
    const documents = await bucket.find({
      filename: `${options.session}.zip`
    }).sort({ uploadDate: -1 }).toArray();

    if (documents.length === 0) {
      throw new Error(`Session file not found: ${options.session}.zip`);
    }

    const latestFileId = documents[0]._id;
    console.log(`Extracting latest WhatsApp session file: ${latestFileId} uploaded on ${documents[0].uploadDate}`);

    return new Promise((resolve, reject) => {
      bucket.openDownloadStream(latestFileId)
        .pipe(fs.createWriteStream(options.path))
        .on('error', err => reject(err))
        .on('close', () => resolve());
    });
  }

  async delete(options) {
    var bucket = new this.mongoose.mongo.GridFSBucket(this.mongoose.connection.db, {
      bucketName: `whatsapp-${options.session}`
    });
    const documents = await bucket.find({
      filename: `${options.session}.zip`
    }).toArray();

    for (const doc of documents) {
      await bucket.delete(doc._id);
    }
  }

  async deletePrevious(options) {
    const documents = await options.bucket.find({
      filename: `${options.session}.zip`
    }).sort({ uploadDate: -1 }).toArray();
    
    // If there are multiple files, keep only the latest one (index 0) and delete all old ones
    if (documents.length > 1) {
      for (let i = 1; i < documents.length; i++) {
        try {
          await options.bucket.delete(documents[i]._id);
          console.log(`Deleted old WhatsApp session file: ${documents[i]._id} uploaded on ${documents[i].uploadDate}`);
        } catch (err) {
          console.error(`Failed to delete old WhatsApp session file ${documents[i]._id}:`, err);
        }
      }
    }
  }
}

function clearLocalAuthDir() {
  const localPath = path.resolve('./.wwebjs_auth');
  if (fs.existsSync(localPath)) {
    try {
      fs.rmSync(localPath, { recursive: true, force: true });
      console.log('Deleted local .wwebjs_auth directory.');
    } catch (err) {
      console.error('Failed to delete local .wwebjs_auth directory:', err);
    }
  }
}

async function resetWhatsAppSession() {
  console.log('Resetting WhatsApp session in DB & local cache...');
  try {
    if (store) {
      await store.delete({ session: 'session' });
      await store.delete({ session: 'RemoteAuth' });
      console.log('Deleted remote WhatsApp session from GridFS.');
    }
  } catch (err) {
    console.error('Failed to delete remote WhatsApp session:', err);
  }

  clearLocalAuthDir();
}

// A single "session invalid" signal (auth failure, LOGOUT/UNPAIRED disconnect)
// is usually a deploy collision — the old container still holds the session —
// NOT a dead session. Count consecutive signals in MongoDB (survives process
// restarts) and wipe the stored session only after several in a row, so a
// genuinely dead session still self-heals to a fresh QR code within a few
// restart cycles. A successful 'ready' resets the counter.
const MAX_CONSECUTIVE_AUTH_FAILURES = 3;

// Returns true if the stored session was wiped.
async function handleInvalidSessionSignal(source) {
  let failureCount = 1;
  try {
    const stateDoc = await WhatsAppState.findOneAndUpdate(
      {},
      { $inc: { authFailureCount: 1 } },
      { upsert: true, new: true }
    );
    failureCount = stateDoc.authFailureCount || 1;
  } catch (err) {
    console.error('Failed to update auth failure counter (preserving session):', err);
  }

  if (failureCount >= MAX_CONSECUTIVE_AUTH_FAILURES) {
    console.log(`${source}: ${failureCount} consecutive failures — wiping stored session to force a fresh QR code.`);
    await resetWhatsAppSession();
    try {
      await WhatsAppState.findOneAndUpdate({}, { $set: { authFailureCount: 0 } });
    } catch (_) {}
    return true;
  }

  console.warn(`${source}: failure ${failureCount}/${MAX_CONSECUTIVE_AUTH_FAILURES} — retaining session in MongoDB, clearing local cache only.`);
  clearLocalAuthDir();
  return false;
}

// -------------------------------------------------------------
// RESET REQUESTED FROM THE DASHBOARD
// The dashboard's reset button only sets WhatsAppState.resetRequestedAt. The
// request is cleared once the stored session is gone, so a reset cut short by
// a crash or restart is finished at the next startup, before the session loads.
// -------------------------------------------------------------
const WHATSAPP_CLIENT_ID = 'session';
// RemoteAuth saves the live session as `RemoteAuth-<clientId>` (GridFS bucket
// whatsapp-RemoteAuth-session). resetWhatsAppSession() clears only the older
// 'session' and 'RemoteAuth' names.
const STORED_SESSION_NAME = `RemoteAuth-${WHATSAPP_CLIENT_ID}`;
const RESET_POLL_INTERVAL_MS = 5000;
const RESET_DESTROY_TIMEOUT_MS = 20000;
let isResetting = false;

/** When the pending reset was requested, or null if none is pending. */
async function findPendingResetRequest() {
  const state = await WhatsAppState.findOne(
    { resetRequestedAt: { $ne: null } },
    { resetRequestedAt: 1 }
  ).lean();
  return state ? state.resetRequestedAt : null;
}

/** Mark a request handled, unless a newer one has arrived since it was read. */
async function clearResetRequest(requestedAt) {
  await WhatsAppState.updateOne(
    { resetRequestedAt: requestedAt },
    { $set: { resetRequestedAt: null } }
  );
}

/** Delete the session under every name it has been stored as, and the local copy. */
async function deleteStoredSessions() {
  // Local copy first: with it gone, a backup already under way has nothing
  // left to upload after the stored copy is deleted.
  clearLocalAuthDir();
  if (store) {
    await store.delete({ session: STORED_SESSION_NAME });
    console.log(`Deleted stored WhatsApp session ${STORED_SESSION_NAME} from GridFS.`);
  }
  await resetWhatsAppSession();
}

/** Startup: finish a reset requested while no worker was running. */
async function handlePendingResetOnStartup() {
  const requestedAt = await findPendingResetRequest();
  if (!requestedAt) return;

  console.log('A WhatsApp reset is pending. Deleting the stored session before connecting...');
  try {
    await deleteStoredSessions();
  } catch (err) {
    // Cleared anyway, so a session that cannot be deleted does not restart the
    // worker over and over; pressing reset again retries it.
    console.error('Failed to delete the stored WhatsApp session for the pending reset:', err);
  }
  await clearResetRequest(requestedAt);
}

/** Polled while running: log out, delete the session and restart. */
async function checkForResetRequest() {
  if (isResetting || isShuttingDown) return;

  let requestedAt;
  try {
    requestedAt = await findPendingResetRequest();
  } catch (err) {
    console.error('Failed to check for a WhatsApp reset request:', err);
    return;
  }
  if (!requestedAt) return;

  isResetting = true;
  // Keeps handleShutdown from saving the session back to MongoDB, and the
  // 'disconnected' handler from counting this as an auth failure.
  isShuttingDown = true;
  console.log('WhatsApp reset requested from the dashboard. Logging out...');

  // Close the client before deleting anything. Destroying it also stops
  // RemoteAuth's 2-minute backup, which could otherwise upload the session
  // again right after it is deleted.
  if (client) {
    let timeoutId;
    try {
      await Promise.race([
        client.destroy(),
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`client.destroy() did not finish within ${RESET_DESTROY_TIMEOUT_MS / 1000}s`)),
            RESET_DESTROY_TIMEOUT_MS
          );
        })
      ]);
    } catch (err) {
      console.error('Could not close the WhatsApp client cleanly; continuing with the reset:', err);
      try {
        await client.authStrategy.destroy();
      } catch {
        // Best effort: the process exits right after this.
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  try {
    await deleteStoredSessions();
    await clearResetRequest(requestedAt);
    await WhatsAppState.findOneAndUpdate(
      {},
      { $set: { status: 'disconnected', pairing: null, qr: '', connectedPhone: '', connectedName: '', authFailureCount: 0 } },
      { upsert: true }
    );
  } catch (err) {
    // The request is still pending, so the next startup finishes the reset.
    console.error('WhatsApp reset did not finish; the worker completes it when it restarts:', err);
  }

  console.log('Exiting worker process after the reset. Docker restarts it with a new QR code.');
  setTimeout(() => {
    process.exit(1);
  }, 1000);
}

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('CRITICAL ERROR: MONGODB_URI environment variable is missing.');
  process.exit(1);
}

// -------------------------------------------------------------
// SCHEMAS & MODELS (shared with the Next.js app via src/lib/models.js)
// -------------------------------------------------------------
const { WhatsAppState, Contact, Scheduler, Config, GenerationJob, VerificationResult, ChatTurn, ChatThread } = require('./src/lib/models.js');

// -------------------------------------------------------------
// INITIALIZE DATABASE & WORKER
// -------------------------------------------------------------
let client;
let store;
let isClientReady = false;
let isShuttingDown = false;
// Assistant turns in flight, and the signal that ends them when the worker
// stops (see dispatchChatTurns and handleShutdown).
const activeChatTurns = new Set();
const chatShutdown = new AbortController();
console.log('Connecting to MongoDB...');
mongoose.connect(MONGODB_URI, { bufferCommands: false }).then(async () => {
  console.log('Connected to MongoDB successfully.');
  
  // Reset connection state on startup
  await WhatsAppState.findOneAndUpdate(
    {},
    { status: 'disconnected', pairing: null, qr: '', connectedPhone: '', connectedName: '' },
    { upsert: true }
  );

  // Reset scheduler retry status on startup so we don't wait for cooldowns
  try {
    await Scheduler.findOneAndUpdate(
      {},
      { $set: { retryCount: 0, nextRetryTime: 0 } }
    );
    console.log('Reset scheduler retry status on startup.');
  } catch (err) {
    console.error('Failed to reset scheduler retry status on startup:', err);
  }

  // A previous worker run may have died mid-generation, leaving jobs stuck in
  // 'running' with an expired lease. Return them to the queue so they retry.
  try {
    const requeued = await requeueStaleJobs(GenerationJob);
    if (requeued > 0) console.log(`Requeued ${requeued} stale generation job(s) on startup.`);
  } catch (err) {
    console.error('Failed to requeue stale generation jobs on startup:', err);
  }

  // Assistant turns are failed, not requeued: running one again would draft
  // its changes a second time. Only turns whose lease has lapsed are touched,
  // so a worker overlapping this one during a deploy keeps its own.
  try {
    const failed = await failStaleTurns(ChatTurn, ChatThread);
    if (failed > 0) console.log(`Failed ${failed} chat turn(s) left running by a previous worker.`);
  } catch (err) {
    console.error('Failed to clean up stale chat turns on startup:', err);
  }

  store = new CustomMongoStore({ mongoose: mongoose, dataPath: './.wwebjs_auth' });

  try {
    await handlePendingResetOnStartup();
  } catch (err) {
    console.error('Failed to check for a pending WhatsApp reset on startup:', err);
  }

  // Determine puppeteer executable path
  // On Linux (Docker): if PUPPETEER_EXECUTABLE_PATH is not explicitly set, leave
  // executablePath undefined so puppeteer uses its own downloaded Chrome for Testing.
  // This guarantees version compatibility (puppeteer 24.38 needs Chrome 146, but
  // Debian's system chromium may be a different/incompatible version like 150).
  let executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (!executablePath && process.platform === 'darwin') {
    const macChromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (fs.existsSync(macChromePath)) {
      executablePath = macChromePath;
    }
  }
  
  console.log(`Initializing WhatsApp Client (Chrome Path: ${executablePath || 'default'})...`);

  // Build puppeteer args dynamically based on platform
  // Note: --disable-blink-features=AutomationControlled is added automatically by wwebjs Client.js
  const puppeteerArgs = [
    '--no-sandbox', 
    '--disable-setuid-sandbox', 
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-features=IsolateOrigins,site-per-process',
    '--disable-web-security',
    '--no-first-run',
    '--no-default-browser-check'
  ];

  // Avoid --single-process as it causes crashes/timeouts in many Docker containers
  if (process.platform !== 'darwin') {
    puppeteerArgs.push('--no-zygote');
  }

  client = new Client({
    authStrategy: new PreservingRemoteAuth({
      clientId: WHATSAPP_CLIENT_ID,
      store: store,
      backupSyncIntervalMs: 120000 // Backup session to DB every 2 mins
    }),
    // Pin an explicit WhatsApp Web version. The library's built-in default
    // (2.3000.1017054665) was pruned from the wa-version repo and now 404s;
    // with strict:false that silently falls back to the live (incompatible)
    // page, which breaks injection ("Execution context was destroyed"). Pinning
    // a version that still exists in the repo keeps the page consistent and
    // injectable. NOTE: the repo keeps only a rolling window of recent versions,
    // so this may need bumping to a current value if it later starts 404ing.
    webVersion: '2.3000.1043553106-alpha',
    webVersionCache: {
      type: 'remote',
      remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html',
      strict: false
    },
    authTimeoutMs: 180000, // 3 mins — matches protocolTimeout; prevents spurious "auth timeout" on slow containers
    takeoverOnConflict: true, // Take over session if another browser (e.g. old container) is still connected
    takeoverTimeoutMs: 30000, // Wait 30s before taking over
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    puppeteer: {
      executablePath: executablePath,
      headless: true,
      args: puppeteerArgs,
      protocolTimeout: 180000, // Wait up to 3 mins for Puppeteer protocol calls
      timeout: 180000, // Page navigation timeout: 3 mins (default 30s is too short on a small VM)
    }
  });

  client.on('remote_session_saved', () => {
    console.log('WhatsApp Remote Session saved to MongoDB store successfully.');
  });

  // -------------------------------------------------------------
  // WHATSAPP EVENT HANDLERS
  // -------------------------------------------------------------
  let waitingForLink = false;
  const canPair = () => waitingForLink && !isShuttingDown && !isClientReady;
  setInterval(createPairingPoll(WhatsAppState, client, canPair), 2000);

  client.on('qr', async (qr) => {
    if (isClientReady || isShuttingDown) return;
    waitingForLink = true;
    console.log('WhatsApp QR Code generated.');
    try {
      const dataUrl = await qrcode.toDataURL(qr);
      if (!canPair()) return;
      await WhatsAppState.updateOne(
        { resetRequestedAt: null, status: { $ne: 'ready' }, $or: [{ pairing: null }, { 'pairing.failed': true }] },
        { status: 'qr_code', qr: dataUrl, connectedPhone: '', connectedName: '' }
      );
    } catch (err) {
      console.error('Failed to generate QR data URL:', err);
    }
  });

  client.on('authenticated', async () => {
    waitingForLink = false;
    try {
      await WhatsAppState.updateOne(
        { status: 'qr_code', resetRequestedAt: null },
        { status: 'connecting', qr: '', pairing: null }
      );
    } catch {
      console.warn('Could not update WhatsApp authentication status.');
    }
  });

  client.on('ready', async () => {
    waitingForLink = false;
    if (isClientReady) {
      console.log('WhatsApp Client is READY (already processed, skipping duplicate event).');
      return;
    }
    isClientReady = true;
    console.log('WhatsApp Client is READY!');
    const phone = client.info.wid.user;
    const name = client.info.pushname || 'Connected Device';
    
    await WhatsAppState.findOneAndUpdate(
      {},
      { status: 'ready', pairing: null, qr: '', connectedPhone: phone, connectedName: name, authFailureCount: 0 },
      { upsert: true }
    );

    // Sync Contacts in the background
    syncContacts(client);

    // Run an immediate scheduler check once ready (after 5 seconds to let contacts/session stabilize)
    setTimeout(() => {
      console.log('Running immediate startup scheduler check...');
      runSchedulerCheck();
    }, 5000);

    // Force an initial backup after the session stabilizes (60 seconds)
    // This ensures that even if sessionExists was true on startup, we save the refreshed/updated session.
    setTimeout(async () => {
      // A reset or shutdown under way owns the session now.
      if (isShuttingDown) return;
      try {
        if (client && client.authStrategy && typeof client.authStrategy.storeRemoteSession === 'function') {
          console.log('Forcing initial WhatsApp session backup to MongoDB store...');
          await client.authStrategy.storeRemoteSession();
          console.log('Initial WhatsApp session backup completed.');
        }
      } catch (err) {
        console.error('Failed to run initial forced session backup:', err);
      }
    }, 60000);
  });

  client.on('disconnected', async (reason) => {
    waitingForLink = false;
    console.log('WhatsApp Client disconnected. Reason:', reason);
    isClientReady = false;

    // Never wipe the MongoDB session on a transient disconnect — CONFLICT,
    // NAVIGATION, TIMEOUT, etc. happen routinely during redeploys
    // while the old and new containers briefly fight over the same session.
    // Even LOGOUT/UNPAIRED can be a deploy-race artifact, so those only count
    // toward the consecutive-failure threshold instead of wiping immediately.
    const reasonStr = String(reason);
    const looksLoggedOut = ['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE'].includes(reasonStr);

    if (isResetting) {
      console.log('Reset in progress — the stored session is being deleted.');
    } else if (isShuttingDown) {
      console.log('Shutdown in progress — preserving WhatsApp session in MongoDB.');
    } else if (looksLoggedOut) {
      await handleInvalidSessionSignal(`Disconnected (${reasonStr})`);
    } else {
      console.log(`Transient disconnect (${reasonStr}) — preserving WhatsApp session in MongoDB. Clearing local cache only.`);
      clearLocalAuthDir();
    }

    await WhatsAppState.findOneAndUpdate(
      {},
      { status: 'disconnected', pairing: null, qr: '', connectedPhone: '', connectedName: '' },
      { upsert: true }
    );

    // Only exit if this is NOT a managed shutdown (the shutdown handler manages its own exit)
    if (!isShuttingDown) {
      console.log('Exiting worker process to restart and generate new QR code...');
      setTimeout(() => {
        process.exit(1);
      }, 2000);
    }
  });

  client.on('auth_failure', async (msg) => {
    waitingForLink = false;
    console.error('WhatsApp Authentication Failure:', msg);

    await handleInvalidSessionSignal('Authentication failure');

    await WhatsAppState.findOneAndUpdate(
      {},
      { status: 'disconnected', pairing: null, qr: '', connectedPhone: '', connectedName: '' },
      { upsert: true }
    );
    console.log('Exiting worker process to restart...');
    setTimeout(() => {
      process.exit(1);
    }, 2000);
  });

  client.on('loading_screen', (percent, message) => {
    console.log(`WhatsApp Client Loading: ${percent}% - ${message}`);
  });

  // Initialize with retry logic (exponential backoff)
  const MAX_INIT_RETRIES = 5;
  const BASE_RETRY_DELAY_MS = 30000; // 30 seconds

  async function initializeWithRetry(attempt = 1) {
    try {
      console.log(`WhatsApp client initialization attempt ${attempt}/${MAX_INIT_RETRIES}...`);
      await client.initialize();
      console.log('WhatsApp client initialized successfully.');
    } catch (err) {
      console.error(`Failed to initialize WhatsApp client (attempt ${attempt}/${MAX_INIT_RETRIES}):`, err);

      if (attempt >= MAX_INIT_RETRIES) {
        console.error(`All ${MAX_INIT_RETRIES} initialization attempts failed. Restarting worker process...`);
        // Update state in DB so the frontend knows
        try {
          await WhatsAppState.findOneAndUpdate(
            {},
            { status: 'disconnected', pairing: null, qr: '', connectedPhone: '', connectedName: '' },
            { upsert: true }
          );
        } catch (_) {}
        setTimeout(() => process.exit(1), 2000);
        return;
      }

      // Destroy any leftover browser instance before retrying
      try {
        if (client.pupBrowser) {
          await client.pupBrowser.close();
        }
      } catch (_) {}

      const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1); // 30s, 60s, 120s, 240s, 480s
      console.log(`Retrying in ${delay / 1000} seconds...`);
      setTimeout(() => initializeWithRetry(attempt + 1), delay);
    }
  }

  initializeWithRetry();

  // Guard flag to prevent overlapping scheduler executions
  let isSchedulerRunning = false;

  // Dashboard generations are independent per day, so keep enough execution
  // slots open for the entire week instead of serializing the durable queue.
  const MAX_CONCURRENT_GENERATION_JOBS = 7;
  const GENERATION_POLL_INTERVAL_MS = 1000;
  const activeGenerationTasks = new Set();
  let isGenerationDispatching = false;

  async function dispatchGenerationJobs() {
    if (isGenerationDispatching) return;

    const availableSlots = MAX_CONCURRENT_GENERATION_JOBS - activeGenerationTasks.size;
    if (availableSlots <= 0) return;

    isGenerationDispatching = true;
    try {
      const queuedJobs = await GenerationJob.countDocuments({ status: 'queued' });
      const jobsToStart = Math.min(availableSlots, queuedJobs);

      for (let index = 0; index < jobsToStart; index += 1) {
        const task = runNextGenerationJob()
          .catch(err => {
            console.error('Generation dispatcher failed to run a queued job:', err);
          })
          .finally(() => {
            activeGenerationTasks.delete(task);
          });
        activeGenerationTasks.add(task);
      }
    } catch (err) {
      console.error('Generation dispatcher failed to inspect the queue:', err);
    } finally {
      isGenerationDispatching = false;
    }
  }

  // Start Scheduler Loop (check every 60 seconds)
  async function runSchedulerCheck() {
    if (isSchedulerRunning) {
      console.log('Scheduler check skipped — previous execution still in progress.');
      return;
    }
    isSchedulerRunning = true;
    try {
      await schedulerCheck(client);
    } finally {
      isSchedulerRunning = false;
    }
  }
  setInterval(runSchedulerCheck, 60000);

  // Keep the durable runner off the serverless path while allowing all seven
  // day plans to execute at once. Atomic job claims still prevent duplicates
  // if multiple worker instances overlap during a deployment.
  dispatchGenerationJobs();
  setInterval(dispatchGenerationJobs, GENERATION_POLL_INTERVAL_MS);

  // Assistant turns, queued by /api/chat. They run here because one can take
  // minutes and the dashboard's serverless routes are killed at 300 s. Each
  // is mostly waiting on the model, so a few at once cost little.
  const MAX_CONCURRENT_CHAT_TURNS = 3;
  const CHAT_POLL_INTERVAL_MS = 1000;
  let isChatDispatching = false;

  async function dispatchChatTurns() {
    if (isChatDispatching || isShuttingDown) return;
    isChatDispatching = true;
    try {
      while (activeChatTurns.size < MAX_CONCURRENT_CHAT_TURNS && !isShuttingDown) {
        const turn = await claimNextTurn(ChatTurn);
        if (!turn) break;
        console.log(`Claimed chat turn ${turn.turnId} (thread ${turn.threadId}).`);
        const task = runChatTurn(turn, { ChatTurn, ChatThread, Config }, chatShutdown.signal)
          .catch(err => {
            console.error(`Chat turn ${turn.turnId} crashed:`, err);
          })
          .finally(() => {
            activeChatTurns.delete(task);
          });
        activeChatTurns.add(task);
      }
    } catch (err) {
      console.error('Chat dispatcher failed to claim a turn:', err);
    } finally {
      isChatDispatching = false;
    }
  }

  dispatchChatTurns();
  setInterval(dispatchChatTurns, CHAT_POLL_INTERVAL_MS);

  setInterval(checkForResetRequest, RESET_POLL_INTERVAL_MS);

}).catch(err => {
  console.error('Failed to connect to MongoDB:', err);
  process.exit(1);
});

// -------------------------------------------------------------
// SYNC WHATSAPP CONTACTS TO MONGODB
// -------------------------------------------------------------
async function syncContacts(client) {
  // Wait for WWebJS bridge to be fully available in the browser context
  await new Promise(resolve => setTimeout(resolve, 30000));

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`Fetching WhatsApp chats to cache contacts (attempt ${attempt}/3)...`);
      const chats = await client.getChats();
      console.log(`Fetched ${chats.length} chats. Syncing to database...`);
      
      for (const chat of chats) {
        if (chat.id && chat.name) {
          await Contact.findOneAndUpdate(
            { id: chat.id._serialized },
            { name: chat.name, isGroup: chat.isGroup },
            { upsert: true }
          );
        }
      }
      console.log('WhatsApp contacts synced successfully.');
      return;
    } catch (err) {
      console.error(`Failed to sync contacts (attempt ${attempt}/3):`, err);
      if (attempt < 3) {
        console.log('Retrying contact sync in 15 seconds...');
        await new Promise(r => setTimeout(r, 15000));
      }
    }
  }
}

// -------------------------------------------------------------
// SCHEDULER CHECK & EXECUTION
// -------------------------------------------------------------
async function schedulerCheck(client) {
  // No new sends once a reset or shutdown has started.
  if (isShuttingDown) return;
  try {
    const scheduler = await Scheduler.findOne();
    if (!scheduler) return;

    // 1. Check if a manual Test Send was triggered
    if (scheduler.triggerTest) {
      console.log('Manual Test Send (All) triggered.');
      await Scheduler.findOneAndUpdate({}, { $set: { triggerTest: false } });
      await executeScheduledSend(client, scheduler, true, 'all');
      return;
    }
    if (scheduler.triggerCookTest) {
      console.log('Manual Cook Test Send triggered.');
      await Scheduler.findOneAndUpdate({}, { $set: { triggerCookTest: false } });
      await executeScheduledSend(client, scheduler, true, 'cook');
      return;
    }
    if (scheduler.triggerMyselfTest) {
      console.log('Manual Myself Test Send triggered.');
      await Scheduler.findOneAndUpdate({}, { $set: { triggerMyselfTest: false } });
      await executeScheduledSend(client, scheduler, true, 'myself');
      return;
    }

    // 2. Check if automated sending is enabled
    if (!scheduler.isEnabled) return;

    // 3. Verify recipient configurations
    if (!scheduler.recipientId && !scheduler.userRecipientId) {
      console.warn('Daily Scheduler enabled but both recipientId and userRecipientId are missing.');
      return;
    }

    // 4. Check time and date conditions
    const now = new Date();
    const timezone = scheduler.timezone || 'Asia/Kolkata';
    
    // Format local date: YYYY-MM-DD in target timezone
    const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    
    // Format local time: HH:MM in target timezone
    const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    
    const [targetHour, targetMinute] = scheduler.targetTime.split(':');
    const [currHour, currMinute] = localTime.split(':');

    const currHourInt = parseInt(currHour);
    const currMinuteInt = parseInt(currMinute);
    const currTotalMinutes = currHourInt * 60 + currMinuteInt;

    const targetHourInt = parseInt(targetHour);
    const targetMinuteInt = parseInt(targetMinute);
    const targetTotalMinutes = targetHourInt * 60 + targetMinuteInt;

    // Evaluate active window
    const isMorningWindow = currTotalMinutes >= 0 && currTotalMinutes <= 9 * 60 + 30; // 00:00 to 09:30
    const isAfternoonWindow = currTotalMinutes >= 14 * 60 && currTotalMinutes <= 23 * 60 + 59; // 14:00 to 23:59

    if (!isMorningWindow && !isAfternoonWindow) {
      // Outside valid sending windows — skip checking
      return;
    }

    // Ensure the configured targetTime falls in our current active window to trigger sending
    const isTargetTimeInCurrentWindow = (isMorningWindow && targetTotalMinutes >= 0 && targetTotalMinutes <= 9 * 60 + 30) ||
                                       (isAfternoonWindow && targetTotalMinutes >= 14 * 60 && targetTotalMinutes <= 23 * 60 + 59);

    if (!isTargetTimeInCurrentWindow) {
      return;
    }

    // Check if current time is past/equal target time
    const isPastTargetTime = currTotalMinutes >= targetTotalMinutes;

    // If already sent today, skip (unless last send was in the morning before 9 AM, and we are currently in the afternoon window)
    if (scheduler.lastSentDate === localDate) {
      let shouldSkip = true;
      if (isAfternoonWindow && scheduler.lastSentTime) {
        const [lastHourStr, lastMinStr] = scheduler.lastSentTime.split(':');
        const lastHour = parseInt(lastHourStr);
        const lastMinute = parseInt(lastMinStr);
        const lastTotalMinutes = lastHour * 60 + lastMinute;
        
        // If the last message was sent before 9:00 AM today (540 minutes), do not skip (allow afternoon send)
        if (lastTotalMinutes < 9 * 60) {
          shouldSkip = false;
        }
      }
      if (shouldSkip) return;
    }

    if (isPastTargetTime) {
      // Check if we are in a retry cool-down
      if (scheduler.retryCount > 0 && Date.now() < scheduler.nextRetryTime) {
        // Still cooling down from previous failure
        return;
      }

      console.log(`Time match detected! Target: ${scheduler.targetTime}. Current: ${localTime}. Executing scheduled delivery...`);
      await executeScheduledSend(client, scheduler, false);
    }
  } catch (err) {
    console.error('Error in scheduler check loop:', err);
  }
}

// -------------------------------------------------------------
// CORE GENERATION & WHATSAPP TRANSMISSION
// -------------------------------------------------------------
async function executeScheduledSend(client, scheduler, isTest = false, testTarget = 'all') {
  const now = new Date();
  const timezone = scheduler.timezone || 'Asia/Kolkata';
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  
  try {
    // 1. Verify WhatsApp client is connected
    const state = await WhatsAppState.findOne();
    if (!state || state.status !== 'ready') {
      throw new Error('WhatsApp client is not connected / authenticated.');
    }

    // Verify recipient is configured in the scheduler
    if (isTest) {
      if (testTarget === 'cook' && !scheduler.recipientId) {
        throw new Error('Cook Recipient is not configured in the scheduler.');
      }
      if (testTarget === 'myself' && !scheduler.userRecipientId) {
        throw new Error('Myself Recipient is not configured in the scheduler.');
      }
      if (testTarget === 'all' && !scheduler.recipientId && !scheduler.userRecipientId) {
        throw new Error('Neither Cook Recipient nor Myself Recipient is configured in the scheduler.');
      }
    } else {
      if (!scheduler.recipientId && !scheduler.userRecipientId) {
        throw new Error('Neither Cook Recipient nor Myself Recipient is configured in the scheduler.');
      }
    }

    // 2. Fetch active diet configuration
    const configDoc = await Config.findOne();
    if (!configDoc) {
      throw new Error('Diet configuration is missing.');
    }
    const hasFireworksCreds = configDoc.provider === 'fireworks' && (
      process.env.FIREWORKS_API_KEY || configDoc.fireworksApiKey
    );
    const hasEnterpriseCreds = configDoc.provider === 'gemini-enterprise' && (
      configDoc.enterpriseAuthMethod === 'adc' ||
      (configDoc.enterpriseAuthMethod === 'api-key' && (process.env.GEMINI_API_KEY || process.env.API_KEY || configDoc.enterpriseApiKey)) ||
      (configDoc.enterpriseAuthMethod === 'service-account' && configDoc.enterpriseServiceAccountJson)
    );
    const hasStudioCreds = configDoc.provider !== 'gemini-enterprise' && configDoc.provider !== 'fireworks' && (process.env.GEMINI_API_KEY || process.env.API_KEY || configDoc.apiKey);
    if (!hasFireworksCreds && !hasEnterpriseCreds && !hasStudioCreds) {
      throw new Error('AI API Key or credentials are missing.');
    }

    // 3. Resolve the calendar day independently from the diet configuration.
    const { day: targetDayName, isTomorrow } = deliveryDay(now, timezone);
    const { config, dietId, cacheKey } = scheduledDiet(configDoc, scheduler.weeklyPlan, targetDayName);
    console.log(`Compiling ${dietId} for ${targetDayName} at ${config.global.dailyCalorieTarget} kcal...`);
    const library = await loadIngredientLibrary();
    const { prompt, configHash: currentHash } = generationInput(config, dietId, library, {});

    // 4. Check cache before calling Gemini API. A plan archived for this
    // exact config counts: it is restored rather than generated again.
    let generatedText;
    const { plan: cachedEntry, isValid: isCacheValid, restored } = await resolveCurrentPlan(cacheKey, currentHash);

    if (cachedEntry && isCacheValid && cachedEntry.responseText) {
      console.log(
        `Using ${restored ? 'restored' : 'cached'} diet plan for ${targetDayName}`
        + ` (generated at ${new Date(cachedEntry.generatedAt).toISOString()}).`
      );
      generatedText = cachedEntry.responseText;
    } else {
      if (cachedEntry && !isCacheValid) {
        console.log(`Cache for ${targetDayName} is stale (config changed). Regenerating...`);
      }
      console.log('Generating diet plan from Gemini...');
      const geminiResult = await callGeminiAPI(configDoc, prompt);
      generatedText = geminiResult.text;
      const thinkingText = geminiResult.thinking;

      // An empty response (safety block, no candidates) is a failure, not a
      // plan: sending it would deliver "No plan generated" and mark the day
      // done. Throwing here keeps the retry window open instead.
      if (!generatedText || !generatedText.trim()) {
        throw new Error('The AI returned an empty response, so there is no plan to send.');
      }

      // Save to cache after successful generation; the plan it replaces is
      // archived so its config can have it back later.
      try {
        await storeCurrentPlan(cacheKey, {
          configHash: currentHash,
          responseText: generatedText,
          thinkingText: thinkingText || ''
        });
        console.log(`Cached diet plan for ${targetDayName}.`);
      } catch (cacheErr) {
        console.error('Failed to save to cache (non-fatal):', cacheErr);
      }
    }
    
    // 5. Extract Part 1 (Myself) and Part 2 (Cook instructions)
    const planName = configurationNames(configDoc)[dietId];
    generatedText = labelPlan(generatedText, planName);
    const userMessageToSend = extractMyselfInstructions(generatedText, planName);
    const cookMessageToSend = extractCookInstructions(generatedText, planName);

    // 6. Transmit message
    // Verify window.WWebJS is defined before attempting to send
    let isWWebReady = false;
    try {
      if (client && client.pupPage) {
        isWWebReady = await client.pupPage.evaluate(() => typeof window.WWebJS !== 'undefined');
      }
    } catch (err) {
      console.error('Failed to check window.WWebJS state in browser:', err);
    }

    if (!isWWebReady) {
      console.warn('WhatsApp Client: window.WWebJS is undefined in the browser context. Attempting recovery...');
      try {
        if (client && client.pupPage) {
          await client.inject();
          // Force the appStateHasSyncedEvent handler to run to re-evaluate LoadUtils
          await client.pupPage.evaluate(() => {
            if (typeof window.onAppStateHasSyncedEvent === 'function') {
              window.onAppStateHasSyncedEvent();
            }
          });
          
          // Wait up to 5 seconds for re-injection to complete
          let start = Date.now();
          while (Date.now() - start < 5000) {
            isWWebReady = await client.pupPage.evaluate(() => typeof window.WWebJS !== 'undefined').catch(() => false);
            if (isWWebReady) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
      } catch (injectErr) {
        console.error('Failed recovery injection:', injectErr);
      }

      if (!isWWebReady) {
        throw new Error('WhatsApp browser context is broken (window.WWebJS is undefined and recovery failed).');
      } else {
        console.log('WhatsApp Client recovery: window.WWebJS restored successfully!');
      }
    }

    const shouldSendCook = scheduler.recipientId && (!isTest || testTarget === 'cook' || testTarget === 'all');
    const shouldSendMyself = scheduler.userRecipientId && (!isTest || testTarget === 'myself' || testTarget === 'all');

    await deliverMessages({
      client,
      scheduler,
      windowKey: isTest ? null : localDate + (isTomorrow ? ':afternoon' : ':morning'),
      messages: [
        { role: 'cook', recipient: shouldSendCook && scheduler.recipientId, text: cookMessageToSend },
        { role: 'myself', recipient: shouldSendMyself && scheduler.userRecipientId, text: formatMarkdownForWhatsApp(userMessageToSend) }
      ],
      checkpoint: async (field, key) => {
        const result = await Scheduler.updateOne({ _id: scheduler._id }, { $set: { [field]: key } });
        if (!result.matchedCount) throw new Error('Scheduler no longer exists.');
      }
    });

    // 7. Update scheduler states on Success
    if (!isTest) {
      const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
      await Scheduler.findOneAndUpdate(
        {},
        {
          $set: {
            lastSentDate: localDate,
            lastSentTime: localTime,
            lastError: '',
            retryCount: 0,
            nextRetryTime: 0
          }
        }
      );
    } else {
      console.log('Test send execution completed successfully.');
    }
  } catch (error) {
    console.error('Failed to execute scheduled send:', error);
    
    const errMsg = error.message || String(error);
    const isBrowserBroken = errMsg.includes('getChat') || 
                            errMsg.includes('window.WWebJS') ||
                            errMsg.includes('browser context is broken') ||
                            errMsg.includes('Protocol error') ||
                            errMsg.includes('Session closed') ||
                            errMsg.includes('Target closed') ||
                            errMsg.includes('Navigation failed');

    if (!isTest) {
      // Set retry fields: retry in 30 minutes
      const retryCount = (scheduler.retryCount || 0) + 1;
      const nextRetryTime = Date.now() + 30 * 60 * 1000; // 30 minutes in the future
      
      await Scheduler.findOneAndUpdate(
        {},
        {
          $set: {
            lastError: errMsg,
            retryCount: retryCount,
            nextRetryTime: nextRetryTime
          }
        }
      );
      console.log(`Scheduler updated with retry status. Attempt #${retryCount}. Next retry: ${new Date(nextRetryTime).toLocaleTimeString()}`);
    }

    if (isBrowserBroken) {
      console.error('CRITICAL: WhatsApp browser context appears broken/disconnected. Exiting worker process to force restart...');
      setTimeout(() => {
        process.exit(1);
      }, 3000);
    }
  }
}

// SSE Stream Parser for web ReadableStreams in Node.js
// `signal` aborts a stalled read promptly (a cancelled job cannot wait for the
// next chunk) and cancels the body so the connection stops consuming tokens.
async function* parseSSEResponse(response, customExtractor, signal) {
  if (signal?.aborted) throw new GenerationCancelledError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  let abortPromise = null;
  if (signal) {
    abortPromise = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new GenerationCancelledError()), { once: true });
    });
  }
  const readOnce = () => abortPromise
    ? Promise.race([reader.read(), abortPromise])
    : reader.read();

  try {
    while (true) {
      const { done, value } = await readOnce();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          if (customExtractor) {
            const chunk = customExtractor(parsed);
            if (chunk.text || chunk.thought || chunk.finishReason) {
              yield chunk;
            }
          } else {
            const chunk = extractResponseText(parsed);
            if (chunk.text || chunk.thought || chunk.finishReason) {
              yield chunk;
            }
          }
        } catch {
          // Ignore partial/malformed JSON in SSE line
        }
      }
    }
  } finally {
    // On abort, cancel the body so the provider connection actually closes.
    if (signal?.aborted) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Stream AI response chunks from Fireworks, Gemini Enterprise, or Google AI Studio
async function* streamAIChunks(c, prompt, signal) {
  const model = c.model === 'custom' ? c.customModel : c.model;

  if (c.provider === 'fireworks') {
    const fireworksKey = process.env.FIREWORKS_API_KEY || c.fireworksApiKey;
    if (!fireworksKey) {
      throw new Error('Fireworks API Key is missing.');
    }

    const payload = buildFireworksPayload(model, prompt, {
      temperature: 0.1,
      stream: true,
      maxTokens: c.maxTokens || 0,
      reasoningEffort: c.reasoningEffort || 'default'
    });
    const response = await fetch(FIREWORKS_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${fireworksKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(parseFireworksErrorText(errorText, 'Failed to generate content from Fireworks API.'));
    }

    const extract = createFireworksStreamExtractor();
    let finishReason = '';
    for await (const chunk of parseSSEResponse(response, extract, signal)) {
      if (chunk.finishReason) finishReason = chunk.finishReason;
      if (chunk.text || chunk.thought) yield { text: chunk.text, thinking: chunk.thought };
    }

    const tail = extract.flush();
    if (tail.text || tail.thought) yield { text: tail.text, thinking: tail.thought };

    if (finishReason === 'length') {
      throw new Error('Fireworks stopped early: the response hit the max_tokens limit, so this plan is incomplete. Raise "Max Output Tokens" in API settings or lower the reasoning effort.');
    }
  } else if (c.provider === 'gemini-enterprise') {
    if (c.enterpriseAuthMethod === 'api-key') {
      const enterpriseApiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || c.enterpriseApiKey;
      if (!enterpriseApiKey) {
        throw new Error('Agent Platform API Key is required when API Key authentication is selected.');
      }
      if (!c.enterpriseProjectId) {
        throw new Error('GCP Project ID is required for Gemini Enterprise Agent Platform.');
      }

      const payload = buildGenerationPayload(prompt, c.thinkingLevel, { maxOutputTokens: c.maxTokens || 0 });
      const endpoint = buildEnterpriseEndpoint(
        c.enterpriseProjectId,
        c.enterpriseLocation,
        model,
        enterpriseApiKey,
        { stream: true }
      );

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(parseGeminiErrorText(errorText, 'Failed to generate content from Gemini Enterprise API.'));
      }

      let enterpriseFinishReason = '';
      for await (const chunk of parseSSEResponse(response, undefined, signal)) {
        if (chunk.finishReason) enterpriseFinishReason = chunk.finishReason;
        if (chunk.text || chunk.thought) yield { text: chunk.text, thinking: chunk.thought };
      }
      assertGeminiFinishReason(enterpriseFinishReason);
    } else {
      if (c.enterpriseAuthMethod === 'service-account' && !c.enterpriseServiceAccountJson) {
        throw new Error('Service Account JSON is required when Service Account authentication is selected.');
      }
      if (!c.enterpriseProjectId) {
        throw new Error('GCP Project ID is required for Gemini Enterprise Agent Platform.');
      }

      const { GoogleGenAI } = require('@google/genai');

      let googleAuthOptions = undefined;
      if (c.enterpriseAuthMethod === 'service-account') {
        try {
          googleAuthOptions = {
            credentials: JSON.parse(c.enterpriseServiceAccountJson)
          };
        } catch (err) {
          throw new Error(`Invalid Service Account JSON: ${err.message}`);
        }
      }

      const ai = new GoogleGenAI({
        vertexai: true,
        project: c.enterpriseProjectId,
        location: c.enterpriseLocation || 'global',
        googleAuthOptions
      });

      const configObj = {
        temperature: 0.1,
      };
      if (signal) {
        configObj.abortSignal = signal;
      }

      if (Number(c.maxTokens) > 0) {
        configObj.maxOutputTokens = Number(c.maxTokens);
      }

      const sdkThinkingLevel = normalizeThinkingLevel(c.thinkingLevel);
      if (sdkThinkingLevel) {
        configObj.thinkingConfig = {
          thinkingLevel: sdkThinkingLevel
        };
      }

      const responseStream = await ai.models.generateContentStream({
        model: model,
        contents: prompt,
        config: configObj
      });

      let sdkFinishReason = '';
      for await (const chunk of responseStream) {
        // Guard even with abortSignal set: chunk-active streams must stop at
        // once even if the SDK's abort lands between iterations.
        if (signal?.aborted) throw new GenerationCancelledError();
        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) sdkFinishReason = String(candidate.finishReason);
        const parts = candidate?.content?.parts || [];
        const { text, thought } = extractPartsText(parts);
        if (text || thought) {
          yield { text, thinking: thought };
        }
      }
      assertGeminiFinishReason(sdkFinishReason);
    }
  } else {
    // Default: Google AI Studio API
    const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || c.apiKey;
    if (!apiKey) {
      throw new Error('Gemini API Key is missing.');
    }

    const payload = buildGenerationPayload(prompt, c.thinkingLevel, { maxOutputTokens: c.maxTokens || 0 });
    const response = await fetch(buildStudioEndpoint(model, apiKey, { stream: true }), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(parseGeminiErrorText(errorText, 'Failed to generate content from Gemini API.'));
    }

    let studioFinishReason = '';
    for await (const chunk of parseSSEResponse(response, undefined, signal)) {
      if (chunk.finishReason) studioFinishReason = chunk.finishReason;
      if (chunk.text || chunk.thought) yield { text: chunk.text, thinking: chunk.thought };
    }
    assertGeminiFinishReason(studioFinishReason);
  }
}

// Helper: Call AI API (Fireworks or Google Gemini) with optional streaming progress callback
async function callGeminiAPI(c, prompt, onChunk, signal) {
  let fullText = '';
  let fullThinking = '';
  for await (const chunk of streamAIChunks(c, prompt, signal)) {
    if (signal?.aborted) throw new GenerationCancelledError();
    if (chunk.text) fullText += chunk.text;
    if (chunk.thinking) fullThinking += chunk.thinking;
    if (onChunk) onChunk({ text: fullText, thinking: fullThinking, chunk });
  }
  return { text: fullText, thinking: fullThinking };
}

// -------------------------------------------------------------
// DASHBOARD GENERATION RUNNER
// Claims queued GenerationJob docs written by /api/generate and executes them
// here — off the serverless path, streaming progress live to MongoDB.
// -------------------------------------------------------------
function sanitizeGenerationError(error, configDoc) {
  let message = (error && error.message) ? error.message : String(error || 'Internal Server Error');
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === 'object') {
      if (parsed.error && typeof parsed.error === 'object') {
        const status = parsed.error.status ? `[${parsed.error.status}] ` : '';
        const code = parsed.error.code ? `(${parsed.error.code}) ` : '';
        const details = parsed.error.message || JSON.stringify(parsed.error);
        message = `${status}${code}${details}`.trim();
      } else if (parsed.message) {
        message = parsed.message;
      }
    }
  } catch (_) {}

  // Provider errors are persisted for the returning browser; never let a
  // credential echo into that durable field.
  const secrets = [
    process.env.GEMINI_API_KEY,
    process.env.API_KEY,
    process.env.FIREWORKS_API_KEY,
    configDoc && configDoc.apiKey,
    configDoc && configDoc.fireworksApiKey,
    configDoc && configDoc.enterpriseApiKey,
    configDoc && configDoc.enterpriseServiceAccountJson
  ];
  for (const secret of secrets) {
    if (secret && String(secret).length >= 8) message = message.split(String(secret)).join('[redacted]');
  }
  return message;
}

// Cap on how much of one attempt's finding list is carried in the job document.
// The full verdict for the plan that was kept lives in VerificationResult; the
// per-attempt copies exist to explain a regeneration, not to be a second store.
const MAX_STORED_ATTEMPT_ISSUES = 40;

/** Compact one verification verdict into the job's attempt history. */
function toAttemptRecord(attempt, record, planGeneratedAt) {
  const review = (record && record.aiReview) || {};
  return {
    attempt,
    status: record.ok ? 'passed' : 'failed',
    errorCount: record.errorCount,
    warningCount: record.warningCount,
    issues: (record.issues || []).slice(0, MAX_STORED_ATTEMPT_ISSUES),
    aiStatus: review.status || '',
    aiVerdict: review.verdict || '',
    aiSummary: review.summary || '',
    error: '',
    generatedAt: planGeneratedAt,
    checkedAt: record.checkedAt || new Date()
  };
}

async function runNextGenerationJob() {
  const job = await claimNextQueuedJob(GenerationJob);
  if (!job) return;

  const leaseId = job.leaseId;
  console.log(`Claimed generation job ${job.jobId} for ${job.day} (attempt ${job.attempts}).`);

  let configDoc = null;
  let latestText = '';
  let latestThinking = '';
  let lastCheckpointTime = Date.now();
  let cancelObserved = false;
  const cancelController = new AbortController();

  const heartbeatTimer = setInterval(() => {
    heartbeatJob(GenerationJob, job.jobId, leaseId, {
      responseText: latestText,
      thinkingText: latestThinking
    }).catch(err => {
      console.error(`Heartbeat failed for generation job ${job.jobId}:`, err);
    });
  }, HEARTBEAT_INTERVAL_MS);

  // Poll the cancel flag on a short cadence so a dashboard cancel aborts the
  // provider request promptly (closing the connection stops token consumption)
  // instead of waiting for the next chunk or the model to finish.
  const CANCEL_POLL_INTERVAL_MS = 2000;
  const cancelTimer = setInterval(() => {
    if (cancelObserved) return;
    isCancelRequested(GenerationJob, job.jobId, leaseId)
      .then(requested => {
        if (requested && !cancelObserved) {
          cancelObserved = true;
          cancelController.abort();
        }
      })
      .catch(err => {
        console.error(`Cancel check failed for generation job ${job.jobId}:`, err);
      });
  }, CANCEL_POLL_INTERVAL_MS);

  // Every phase boundary is a cancellation point. The AI review swallows its
  // own abort (a failed review is a status, not an exception), so verification
  // needs this check explicitly or a cancelled job would roll into a retry.
  const throwIfCancelled = async () => {
    if (cancelObserved || await isCancelRequested(GenerationJob, job.jobId, leaseId).catch(() => false)) {
      throw new GenerationCancelledError();
    }
  };

  try {
    configDoc = await Config.findOne();
    if (!configDoc) throw new Error('No configuration found for this generation job.');

    // A queued job can outlive a settings edit. Never mix a saved prompt
    // with a different model, diet or ingredient table during verification.
    const jobLibrary = job.cacheable ? await loadIngredientLibrary() : [];
    // Recompile legacy queued jobs too, since their text came from a browser.
    const input = generationInput(configDoc, job.day, jobLibrary, job);
    if (job.cacheable && input.configHash !== job.configHash) {
      throw new Error('Settings changed while this plan was queued. Generate it again.');
    }

    // A non-cacheable run came from a hand-written prompt, so the checker —
    // which re-derives everything from the *compiled* prompt — would be judging
    // a plan against a brief it was never given. Those runs stay unverified.
    const autoVerify = !!job.autoVerify && !!job.cacheable;
    const maxAttempts = Math.max(1, Number(job.maxGenerationAttempts) || 1);

    // Resumed after a lease takeover: continue the retry budget, don't reset it.
    // Clamped so a job that crashed on its last attempt still produces a plan
    // (the claim cleared the streamed text) without labelling it "attempt 5 of 4".
    let attempt = Math.min(
      maxAttempts - 1,
      Math.max(0, Number(job.generationAttempt) || 0)
    );
    let finalText = '';
    let finalThinking = '';
    let finalRecord = null;
    let rejectedIssues = null;
    let rejectedFeasibility = null;

    for (;;) {
      attempt += 1;
      await throwIfCancelled();
      await startGenerationAttempt(GenerationJob, job.jobId, leaseId, attempt);
      latestText = '';
      latestThinking = '';

      // The base prompt is never mutated — each retry appends the previous
      // attempt's findings to the pristine original, so feedback cannot pile up.
      const prompt = rejectedIssues
        ? input.prompt + buildRetryFeedback(configurationNames(configDoc)[job.day], attempt - 1, rejectedIssues, rejectedFeasibility)
        : input.prompt;

      console.log(
        `Generating plan for ${job.day} via ${configDoc.provider || 'google-ai-studio'}`
        + ` (attempt ${attempt}/${autoVerify ? maxAttempts : 1})...`
      );

      const onChunk = ({ text, thinking }) => {
        if (cancelObserved) throw new GenerationCancelledError();
        latestText = text;
        latestThinking = thinking;
        const now = Date.now();
        // Throttle DB checkpoints to once every 2.5 seconds
        if (now - lastCheckpointTime >= 2500) {
          lastCheckpointTime = now;
          heartbeatJob(GenerationJob, job.jobId, leaseId, {
            responseText: latestText,
            thinkingText: latestThinking
          }).catch(err => {
            console.error(`Checkpoint failed for ${job.day}:`, err);
          });
        }
      };

      const { text, thinking } = await callGeminiAPI(configDoc, prompt, onChunk, cancelController.signal);

      // A cancel that landed after the final chunk still wins over completion.
      await throwIfCancelled();

      if (!text || !text.trim()) {
        throw new Error('The model returned an empty response.');
      }

      finalText = text;
      finalThinking = thinking || '';
      const attemptGeneratedAt = new Date();

      if (!autoVerify) break;

      await startVerificationPhase(GenerationJob, job.jobId, leaseId, {
        responseText: finalText,
        thinkingText: finalThinking
      });
      console.log(`Verifying ${job.day} plan (attempt ${attempt}/${maxAttempts})...`);

      let record = null;
      let verifyError = '';
      try {
        record = await runPlanVerification(configDoc, job.day, finalText, {
          aiReview: !!configDoc.verificationAiReview,
          configHash: job.configHash,
          signal: cancelController.signal,
          library: jobLibrary
        });
      } catch (err) {
        if (isGenerationCancelledError(err) || cancelObserved) throw err;
        verifyError = sanitizeGenerationError(err, configDoc);
      }
      await throwIfCancelled();

      if (!record) {
        // Verification itself is broken (a malformed reference table, a bug):
        // regenerating cannot fix that, so keep the plan and say what happened.
        console.error(`Verification could not run for ${job.day}: ${verifyError}`);
        await recordVerificationAttempt(GenerationJob, job.jobId, leaseId, {
          attempt,
          status: 'error',
          errorCount: 0,
          warningCount: 0,
          issues: [],
          error: verifyError || 'Verification could not run.',
          generatedAt: attemptGeneratedAt,
          checkedAt: new Date()
        }).catch(err => {
          console.error(`Failed to record verification attempt for ${job.day}:`, err);
        });
        break;
      }

      finalRecord = record;
      await recordVerificationAttempt(
        GenerationJob,
        job.jobId,
        leaseId,
        toAttemptRecord(attempt, record, attemptGeneratedAt)
      ).catch(err => {
        console.error(`Failed to record verification attempt for ${job.day}:`, err);
      });

      if (record.ok) {
        console.log(`${job.day} passed verification on attempt ${attempt}.`);
        break;
      }

      if (attempt >= maxAttempts) {
        console.warn(
          `${job.day} still fails verification after ${attempt} attempt(s)`
          + ` (${record.errorCount} error(s)); keeping the last plan.`
        );
        break;
      }

      console.warn(
        `${job.day} failed verification on attempt ${attempt}`
        + ` (${record.errorCount} error(s)); regenerating with the findings fed back.`
      );
      rejectedIssues = record.issues;
      rejectedFeasibility = record.feasibility;
    }

    // Atomic: completion is only recorded when no cancel request has landed.
    // A false return means cancellation won the race — record the job as
    // cancelled and skip caching instead of blessing a cancelled run's result.
    const completed = await completeJob(GenerationJob, job.jobId, leaseId, {
      responseText: finalText,
      thinkingText: finalThinking,
      verificationOk: finalRecord ? finalRecord.ok : null
    });
    if (!completed) {
      throw new GenerationCancelledError();
    }

    // Persist to the per-day cache only when this job was cacheable. Use the
    // snapshot's hash so /api/cache marks it stale if the config changed
    // mid-generation instead of blessing an old prompt with a new hash.
    // Storing archives the plan it replaces (with that plan's verdict, which
    // is why the new verdict is only written after this).
    if (job.cacheable) {
      const generatedAt = new Date();
      try {
        await storeCurrentPlan(job.day, {
          configHash: job.configHash,
          responseText: finalText,
          thinkingText: finalThinking,
          generatedAt
        });
        console.log(`Cached diet plan for ${job.day}.`);
      } catch (cacheErr) {
        console.error(`Failed to cache generation result for ${job.day} (non-fatal):`, cacheErr);
      }

      // The day's stored verdict describes the plan that was kept, so it is
      // stamped with the cache entry that plan just became — otherwise the
      // dashboard would read the fresh verdict as stale.
      if (finalRecord) {
        try {
          await VerificationResult.findOneAndUpdate(
            { day: job.day },
            { $set: { ...finalRecord, planGeneratedAt: generatedAt } },
            { upsert: true }
          );
        } catch (verifyErr) {
          console.error(`Failed to store verification verdict for ${job.day} (non-fatal):`, verifyErr);
        }
      }
    }
    console.log(`Generation job ${job.jobId} for ${job.day} completed.`);
  } catch (error) {
    // Aborted fetches surface as AbortError rather than GenerationCancelledError;
    // cancelObserved is only ever set alongside the abort, so either marks an
    // intentional cancellation.
    if (isGenerationCancelledError(error) || cancelObserved) {
      console.log(`Generation job ${job.jobId} for ${job.day} cancelled by user.`);
      await cancelJob(GenerationJob, job.jobId, leaseId, {
        responseText: latestText,
        thinkingText: latestThinking
      }).catch(err => {
        console.error(`Failed to mark generation job ${job.jobId} as cancelled:`, err);
      });
    } else {
      const message = sanitizeGenerationError(error, configDoc);
      console.error(`Generation job ${job.jobId} for ${job.day} failed:`, message);
      await failJob(GenerationJob, job.jobId, leaseId, message, {
        responseText: latestText,
        thinkingText: latestThinking
      }).catch(err => {
        console.error(`Failed to mark generation job ${job.jobId} as failed:`, err);
      });
    }
  } finally {
    clearInterval(heartbeatTimer);
    clearInterval(cancelTimer);
  }
}

// Helper: Extract Part 1 (Myself Instructions) from response markdown
function extractMyselfInstructions(md, dayName) {
  if (!md) return `No plan generated for ${dayName}.`;

  const part1Regex = /(?:###?\s*)?PART\s*1:\s*FOR\s*MYSELF[^\n]*/i;
  const part2Regex = /(?:###?\s*)?PART\s*2:\s*FOR\s*MY\s*COOK[^\n]*/i;
  
  const match1 = md.match(part1Regex);
  const match2 = md.match(part2Regex);
  const summaryRegex = /(?:###?\s*)?Daily\s*Sodium\s*&\s*Potassium\s*Summary/i;
  const matchSummary = md.match(summaryRegex);
  
  let startIndex = 0;
  if (match1 && match1.index !== undefined) {
    startIndex = match1.index + match1[0].length;
  }
  
  if (matchSummary && matchSummary.index !== undefined) {
    if (!match1 || matchSummary.index < match1.index) {
      startIndex = matchSummary.index;
    }
  }
  
  let endIndex = md.length;
  if (match2 && match2.index !== undefined) {
    endIndex = match2.index;
  }
  
  let part1 = md.substring(startIndex, endIndex).trim();
  
  // Clean up leading/trailing markdown dividers if any
  if (part1.endsWith('---')) {
    part1 = part1.substring(0, part1.length - 3).trim();
  }
  if (part1.startsWith('---')) {
    part1 = part1.substring(3).trim();
  }
  
  return part1;
}

// Helper: Format Markdown content specifically for WhatsApp (convert tables to lists, etc.)
function formatMarkdownForWhatsApp(text) {
  if (!text) return '';

  const lines = text.split('\n');
  const resultLines = [];
  let currentTable = [];

  const flushTable = () => {
    if (currentTable.length === 0) return;
    
    // Process the table rows
    // Filter out header separators
    const dataRows = currentTable.filter(row => {
      const cells = row.split('|').map(c => c.trim()).filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
      if (cells.length > 0 && cells.every(c => /^[-:]+$/.test(c))) {
        return false;
      }
      return true;
    });

    if (dataRows.length > 0) {
      const firstRowCells = dataRows[0].split('|').map(c => c.trim()).filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
      const isHeader = firstRowCells.some(c => /ingredient|weight|calorie/i.test(c));
      
      const startIdx = isHeader ? 1 : 0;
      
      for (let i = startIdx; i < dataRows.length; i++) {
        const cells = dataRows[i].split('|').map(c => c.trim()).filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
        if (cells.length === 0) continue;
        const firstCell = cells[0].toLowerCase();
        if (firstCell.includes('total') || firstCell.includes('sum')) {
          const parts = [];
          if (cells[3]) {
            let calVal = cells[3];
            if (calVal && !/kcal/i.test(calVal) && !isNaN(calVal.replace(/[^\d.]/g, ''))) {
              calVal = `${calVal} kcal`;
            }
            parts.push(`Calories: ${calVal}`);
          }
          if (cells[4]) parts.push(`P: ${cells[4]}`);
          if (cells[5]) parts.push(`C: ${cells[5]}`);
          if (cells[6]) parts.push(`F: ${cells[6]}`);
          
          if (parts.length > 0) {
            resultLines.push(`*${cells[0]}: ${parts.join(' | ')}*`);
          } else {
            let val = '';
            for (let j = cells.length - 1; j >= 0; j--) {
              if (cells[j]) {
                val = cells[j];
                break;
              }
            }
            if (val && !/kcal/i.test(val) && !isNaN(val.replace(/[^\d.]/g, ''))) {
              val = `${val} kcal`;
            }
            resultLines.push(`*${cells[0]}: ${val}*`);
          }
        } else {
          if (cells.length >= 4) {
            let calVal = cells[3];
            if (calVal && !/kcal/i.test(calVal) && !isNaN(calVal.replace(/[^\d.]/g, ''))) {
              calVal = `${calVal} kcal`;
            }
            let macroInfo = '';
            if (cells.length >= 7) {
              const p = cells[4];
              const c = cells[5];
              const f = cells[6];
              if (p || c || f) {
                macroInfo = ` (P: ${p}, C: ${c}, F: ${f})`;
              }
            }
            resultLines.push(`• *${cells[0]}*: ${cells[1]} (Daily: ${cells[2]}) — _${calVal}_${macroInfo}`);
          } else if (cells.length === 3) {
            let calVal = cells[2];
            if (calVal && !/kcal/i.test(calVal) && !isNaN(calVal.replace(/[^\d.]/g, ''))) {
              calVal = `${calVal} kcal`;
            }
            resultLines.push(`• *${cells[0]}*: ${cells[1]} — _${calVal}_`);
          } else if (cells.length === 2) {
            resultLines.push(`• *${cells[0]}*: ${cells[1]}`);
          } else {
            resultLines.push(`• *${cells[0]}*`);
          }
        }
      }
    }
    
    currentTable = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 1) {
      currentTable.push(trimmed);
    } else {
      if (currentTable.length > 0) {
        flushTable();
      }
      
      let processed = line;
      processed = processed.replace(/^\s*(#+)\s*(.*)$/g, '*$2*');
      processed = processed.replace(/^(\s*)[-*+]\s+/g, '$1• ');
      processed = processed.replace(/\*\*/g, '*');
      
      resultLines.push(processed);
    }
  }

  if (currentTable.length > 0) {
    flushTable();
  }

  return resultLines.join('\n');
}

// Helper: Extract Part 2 (Cook Instructions) from response markdown
function extractCookInstructions(md, dayName) {
  if (!md) return `No plan generated for ${dayName}.`;

  const splitRegex = /(?:###?\s*)?PART\s*2:\s*FOR\s*MY\s*COOK[^\n]*/i;
  const match = md.match(splitRegex);
  
  let part2 = '';
  if (match && match.index !== undefined) {
    part2 = md.substring(match.index + match[0].length).trim();
    if (part2.startsWith('---')) {
      part2 = part2.substring(3).trim();
    }
  } else {
    // Fallback: split by last horizontal rule
    const sections = md.split('---');
    if (sections.length > 1) {
      part2 = sections[sections.length - 1].trim();
    } else {
      part2 = md.trim();
    }
  }

  return spaceCookMealBlocks(part2);
}

// -------------------------------------------------------------
// HTTP HEALTH CHECK SERVER
// -------------------------------------------------------------
const http = require('http');
const net = require('net');

function checkTcp(host, port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const start = Date.now();
    socket.setTimeout(4000);
    
    socket.on('connect', () => {
      socket.destroy();
      resolve({ success: true, timeMs: Date.now() - start });
    });
    
    socket.on('error', (err) => {
      socket.destroy();
      resolve({ success: false, error: err.message });
    });
    
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ success: false, error: 'timeout' });
    });
    
    socket.connect(port, host);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = req.url || '';
  if (parsedUrl.startsWith('/diag')) {
    try {
      const googleDiag = await checkTcp('google.com', 443);
      const whatsappDiag = await checkTcp('web.whatsapp.com', 443);
      
      res.writeHead(200, { 
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(JSON.stringify({
        google: googleDiag,
        whatsapp: whatsappDiag,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Diagnostic Error: ' + err.message);
    }
    return;
  }

  // This port is public, so it only reports status and diagnostics. Resets go
  // through the database (checkForResetRequest), and logs are read on the VM
  // with `docker logs diet-worker`.
  try {
    const stateDoc = await WhatsAppState.findOne();
    const schedulerDoc = await Scheduler.findOne();
    
    res.writeHead(200, { 
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*' // Allow Vercel frontend to query if needed
    });
    
    res.end(JSON.stringify({ 
      status: 'online', 
      worker: 'whatsapp-worker', 
      whatsapp: stateDoc ? stateDoc.status : 'unknown',
      scheduler: schedulerDoc ? { enabled: schedulerDoc.isEnabled, lastSent: schedulerDoc.lastSentDate } : 'unknown'
    }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Server Error: ' + e.message);
  }
});

const PORT = process.env.PORT || 7860;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`HTTP Health check server is listening on port ${PORT}`);
});

// -------------------------------------------------------------
// GRACEFUL SHUTDOWN HANDLERS
// -------------------------------------------------------------
async function handleShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}. Gracefully shutting down WhatsApp client...`);

  // Step 0: End assistant turns in flight, so each records that the worker
  // stopped (keeping what it drafted) instead of looking alive until its
  // lease lapses. Capped: docker stop allows 10 s for everything here.
  if (activeChatTurns.size > 0) {
    console.log(`Ending ${activeChatTurns.size} assistant turn(s) in flight...`);
    chatShutdown.abort();
    await Promise.race([
      Promise.allSettled([...activeChatTurns]),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);
  }

  // Step 1: Save the WhatsApp session to MongoDB BEFORE destroying the client.
  // This is critical — client.destroy() triggers the 'disconnected' event, and
  // we must have the session safely stored before that happens.
  try {
    if (typeof client !== 'undefined' && client) {
      if (isClientReady && client.authStrategy && typeof client.authStrategy.storeRemoteSession === 'function') {
        console.log('Saving final WhatsApp session to MongoDB before destroying client...');
        await client.authStrategy.storeRemoteSession();
        console.log('Final WhatsApp session saved successfully.');
      } else {
        console.log('WhatsApp client is not ready/authenticated. Skipping session save on shutdown.');
      }
    }
  } catch (err) {
    console.error('Failed to save WhatsApp session during shutdown:', err);
  }

  // Step 2: Destroy the client (this triggers 'disconnected', but isShuttingDown
  // prevents the handler from wiping the session we just saved).
  try {
    if (typeof client !== 'undefined' && client) {
      console.log('Closing WhatsApp browser connection to release file locks...');
      await client.destroy();
      console.log('WhatsApp client destroyed.');
    }
  } catch (err) {
    console.error('Error during graceful shutdown of WhatsApp client:', err);
  }

  // Step 3: Update DB state and close the MongoDB connection.
  try {
    if (mongoose.connection.readyState !== 0) {
      await WhatsAppState.findOneAndUpdate(
        {},
        { status: 'disconnected', pairing: null, qr: '' }
      );
    }
  } catch (err) {
    console.error('Failed to reset WhatsApp state in database during shutdown:', err);
  }

  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log('MongoDB connection closed.');
    }
  } catch (dbErr) {
    console.error('Error closing MongoDB connection:', dbErr);
  }

  process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

// -------------------------------------------------------------
// CATCH UNHANDLED PROMISE REJECTIONS (e.g. RemoteAuth "auth timeout")
// -------------------------------------------------------------
process.on('unhandledRejection', (reason, promise) => {
  const reasonStr = typeof reason === 'string' ? reason : (reason && reason.message) || String(reason);
  console.error('Unhandled Promise Rejection caught:', reasonStr);

  if (reasonStr.includes('auth timeout')) {
    // This is a stale timeout from RemoteAuth internals that fires even after
    // the client has already authenticated and reached the "ready" state.
    // It is safe to ignore — the session is valid and working.
    console.warn('RemoteAuth "auth timeout" detected — this is a known spurious error. Client is already authenticated. Ignoring.');
  } else {
    console.error('Unhandled rejection (non-auth):', reason);
  }
});
