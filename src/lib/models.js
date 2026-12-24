/**
 * Shared mongoose schemas & models.
 *
 * Used by:
 *   - src/lib/db.ts       (ES import, for Next.js API routes)
 *   - whatsapp-worker.js  (CommonJS require)
 *
 * Keep this file as plain JS so it works in both contexts without a build step.
 */

const mongoose = require('mongoose');

const { Schema } = mongoose;

// 1. Config Schema (Diet Maker Page settings)
const IngredientSchema = new Schema({
  name: { type: String, required: true },
  quantity: {
    type: String,
    validate: {
      validator(value) {
        return !this.isAuto && !this.weight && Number.isFinite(Number(value)) && Number(value) > 0;
      },
      message: 'Use a positive item count with weight blank and AUTO off.'
    }
  },
  weight: { type: String, default: '' },
  isAuto: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  personalOnly: { type: Boolean, default: false },
  split: { type: String, default: '' },
  maxGrams: { type: String, default: '' },
  minGrams: { type: String, default: '' },
  mealId: { type: String, default: '' }
}, { _id: false });

// name/value intentionally not required: a freshly added split starts empty
// (the prompt compiler skips splits with an empty value).
const CustomSplitSchema = new Schema({
  id: { type: String, required: true },
  name: { type: String, default: '' },
  value: { type: String, default: '' },
  mealId: { type: String, default: '' }
}, { _id: false });

const MealSchema = new Schema({
  id: { type: String, required: true },
  name: { type: String, required: true },
  mealsPerDay: { type: Number, default: 1 },
  ingredients: [IngredientSchema],
  water: { type: String, default: '' },
  prepMethod: { type: String, default: '' },
  cookQuantityMode: { type: String, enum: ['daily', 'per-meal'], default: 'daily' },
  disabled: { type: Boolean, default: false },
  // Configuration IDs this otherwise active meal is switched off
  // on. No default on purpose: a meal with no days off stores no field at all,
  // so the builder's saved-vs-edited comparison sees the same shape it sent.
  disabledDays: { type: [String], default: undefined }
}, { _id: false });

const ConfigSchema = new Schema({
  apiKey: { type: String, default: '' },
  provider: { type: String, default: 'google-ai-studio' },
  fireworksApiKey: { type: String, default: '' },
  enterpriseAuthMethod: { type: String, default: 'api-key' },
  enterpriseApiKey: { type: String, default: '' },
  enterpriseProjectId: { type: String, default: '' },
  enterpriseLocation: { type: String, default: 'global' },
  enterpriseServiceAccountJson: { type: String, default: '' },
  model: { type: String, default: 'gemini-3.7-flash' },
  customModel: { type: String, default: 'gemini-3.7-flash' },
  // Gemini thinking depth: 'default' omits thinkingConfig, else low|medium|high
  thinkingLevel: { type: String, default: 'high' },
  // 0 = provider default (Fireworks falls back to 16384, Gemini to the model's own limit)
  maxTokens: { type: Number, default: 0 },
  // 'default' = omit reasoning_effort from the request (Fireworks only)
  reasoningEffort: { type: String, default: 'default' },
  // Plan verification. The arithmetic checker always runs and never calls a
  // model; these settings only drive the optional second-opinion AI review,
  // which may use a different provider/model than plan generation.
  verificationAiReview: { type: Boolean, default: false },
  // '' means "reuse the generation provider/model" so the review keeps working
  // for configs saved before these fields existed.
  verificationProvider: { type: String, default: '' },
  verificationModel: { type: String, default: '' },
  verificationCustomModel: { type: String, default: '' },
  verificationThinkingLevel: { type: String, default: 'default' },
  verificationReasoningEffort: { type: String, default: 'default' },
  verificationMaxTokens: { type: Number, default: 0 },
  // Verify every generated plan automatically and regenerate it, with the
  // findings fed back into the prompt, until it passes or the retries run out.
  verificationAutoRetry: { type: Boolean, default: true },
  // Regenerations after the first attempt, so a day costs at most
  // 1 + verificationMaxRetries generations.
  verificationMaxRetries: { type: Number, default: 3 },
  // Chat assistant. Like the verification settings, '' means "reuse the
  // generation provider/model", so an existing config keeps working untouched.
  // Chat wants fast turnarounds over deep reasoning, so these usually differ.
  agentProvider: { type: String, default: '' },
  agentModel: { type: String, default: '' },
  agentCustomModel: { type: String, default: '' },
  agentThinkingLevel: { type: String, default: 'low' },
  agentReasoningEffort: { type: String, default: 'default' },
  agentMaxTokens: { type: Number, default: 8192 },
  global: {
    dailyCalorieTarget: { type: Number, default: 3200 },
    idealSodiumPotassiumRatioMin: { type: Number, default: 0.79 },
    idealSodiumPotassiumRatioMax: { type: Number, default: 0.80 }
  },
  meals: [MealSchema],
  customSplits: [CustomSplitSchema],
  deletedWeekdays: { type: [String], default: [] },
  dayNames: { type: Map, of: String, default: {} },
  dailyVariables: {
    type: Map,
    of: [IngredientSchema],
    default: {}
  },
  dailySplits: {
    type: Map,
    of: [CustomSplitSchema],
    default: {}
  },
  selectedGenerationDay: { type: String, default: 'MONDAY' }
}, { timestamps: true });

// 2. WhatsApp Client State Schema
const WhatsAppStateSchema = new Schema({
  status: { type: String, enum: ['disconnected', 'connecting', 'qr_code', 'ready'], default: 'disconnected' },
  qr: { type: String, default: '' },
  pairing: {
    type: new Schema({
      requestId: String,
      phone: String,
      code: String,
      expiresAt: Date,
      failed: Boolean
    }, { _id: false }),
    select: false
  },
  connectedPhone: { type: String, default: '' },
  connectedName: { type: String, default: '' },
  // Consecutive auth failures across worker restarts; the stored session is
  // wiped only after several in a row (a single failure is usually a deploy race)
  authFailureCount: { type: Number, default: 0 },
  // Set by the dashboard's reset button. The worker deletes the stored session,
  // clears this, and restarts with a new QR code; a request made while no
  // worker is running is handled at its next startup.
  resetRequestedAt: { type: Date, default: null }
}, { timestamps: true });

// 3. Cached Contacts Schema
const ContactSchema = new Schema({
  id: { type: String, required: true, unique: true },
  name: { type: String, default: '' },
  isGroup: { type: Boolean, default: false }
}, { timestamps: true });

// 4. Scheduler Schema
const SchedulerSchema = new Schema({
  weeklyPlan: {
    type: Map,
    of: new Schema({
      dietId: String,
      calories: { type: Number, min: 1, validate: Number.isSafeInteger }
    }, { _id: false }),
    default: () => ({})
  },
  isEnabled: { type: Boolean, default: false },
  targetTime: { type: String, default: '14:00' },
  timezone: { type: String, default: 'Asia/Kolkata' },
  recipientType: { type: String, enum: ['contact', 'group'], default: 'contact' },
  recipientId: { type: String, default: '' },
  recipientName: { type: String, default: '' },
  userRecipientType: { type: String, enum: ['contact', 'group'], default: 'contact' },
  userRecipientId: { type: String, default: '' },
  userRecipientName: { type: String, default: '' },
  lastCookDelivery: { type: String, default: '' },
  lastSelfDelivery: { type: String, default: '' },
  lastSentDate: { type: String, default: '' },
  lastSentTime: { type: String, default: '' },
  lastError: { type: String, default: '' },
  retryCount: { type: Number, default: 0 },
  nextRetryTime: { type: Number, default: 0 },
  triggerTest: { type: Boolean, default: false },
  triggerCookTest: { type: Boolean, default: false },
  triggerMyselfTest: { type: Boolean, default: false }
}, { timestamps: true });

// 5. Cached Response Schema (AI diet plan cache per day)
const CachedResponseSchema = new Schema({
  day: { type: String, required: true },
  configHash: { type: String, required: true },
  responseText: { type: String, default: '' },
  thinkingText: { type: String, default: '' },
  generatedAt: { type: Date, default: Date.now }
}, { timestamps: true });

// Ensure one cached response per day. This is the day's *current* plan — the
// one verification, the assistant and the WhatsApp send read. The plans it
// replaced live in PlanHistory below.
CachedResponseSchema.index({ day: 1 }, { unique: true });

// 5b. Plans that were a day's current plan and got replaced, one per config
// hash, so going back to an earlier config restores its plan instead of
// generating it again (see src/lib/plan-cache.js).
const PlanHistorySchema = new Schema({
  day: { type: String, required: true },
  configHash: { type: String, required: true },
  responseText: { type: String, default: '' },
  thinkingText: { type: String, default: '' },
  // When the model produced the plan. Kept as is, so a restored plan still says
  // when it was generated and its verdict still matches it.
  generatedAt: { type: Date, default: null },
  // The day's stored verdict on this exact plan when it was replaced, restored
  // with it. Mixed so it carries whatever a VerificationResult holds.
  verification: { type: Schema.Types.Mixed, default: null },
  // When the plan was last replaced; the oldest are pruned first.
  archivedAt: { type: Date, default: Date.now }
}, { timestamps: true });

PlanHistorySchema.index({ day: 1, configHash: 1 }, { unique: true });
PlanHistorySchema.index({ day: 1, archivedAt: -1 });

// 6. Verification verdict for one day's cached plan.
const VerificationIssueSchema = new Schema({
  severity: { type: String, enum: ['error', 'warning'], default: 'error' },
  category: { type: String, default: '' },
  message: { type: String, default: '' },
  // 'math' = the deterministic re-derivation, 'ai' = the review model's opinion.
  source: { type: String, enum: ['math', 'ai'], default: 'math' }
}, { _id: false });

const VerificationResultSchema = new Schema({
  day: { type: String, required: true },
  // Hash of the config that produced the plan. A later config edit stales the
  // verdict exactly as it stales the cached plan it was computed from.
  configHash: { type: String, default: '' },
  planGeneratedAt: { type: Date, default: null },
  ok: { type: Boolean, default: false },
  errorCount: { type: Number, default: 0 },
  warningCount: { type: Number, default: 0 },
  issues: [VerificationIssueSchema],
  // Free-form result payloads; kept as Mixed so adding a computed field later
  // does not need a migration.
  computed: { type: Schema.Types.Mixed, default: null },
  stated: { type: Schema.Types.Mixed, default: null },
  feasibility: { type: Schema.Types.Mixed, default: null },
  target: { type: Number, default: 0 },
  aiReview: { type: Schema.Types.Mixed, default: null },
  checkedAt: { type: Date, default: Date.now }
}, { timestamps: true });

VerificationResultSchema.index({ day: 1 }, { unique: true });

// 7. One automatic verification pass inside a generation job. The job keeps
// every attempt so the dashboard can show why a plan was regenerated, not just
// the verdict on the plan that finally survived.
const GenerationAttemptSchema = new Schema({
  // 1-based generation attempt this verdict belongs to.
  attempt: { type: Number, default: 1 },
  // 'passed'  – the arithmetic pass found no errors
  // 'failed'  – it found errors; the plan is regenerated if retries remain
  // 'error'   – verification itself could not run (retrying would not help)
  // 'skipped' – auto-verification was off, or the run was not cacheable
  status: { type: String, enum: ['passed', 'failed', 'error', 'skipped'], default: 'failed' },
  errorCount: { type: Number, default: 0 },
  warningCount: { type: Number, default: 0 },
  issues: [VerificationIssueSchema],
  aiStatus: { type: String, default: '' },
  aiVerdict: { type: String, default: '' },
  aiSummary: { type: String, default: '' },
  // Why verification could not run, for status 'error'.
  error: { type: String, default: '' },
  generatedAt: { type: Date, default: null },
  checkedAt: { type: Date, default: Date.now }
}, { _id: false });

// 8. Persisted dashboard generation state. There is one current job per day;
// starting a new job replaces that day's terminal record, while an active job
// is returned idempotently. API credentials deliberately do not belong here.
const GenerationJobSchema = new Schema({
  jobId: { type: String, required: true },
  day: { type: String, required: true },
  status: {
    type: String,
    enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
    default: 'queued'
  },
  // Set by /api/generate DELETE: a queued job is cancelled outright, a running
  // job is flagged so the worker aborts it at the next stream checkpoint.
  cancelRequested: { type: Boolean, default: false },
  // The prompt must survive a serverless restart so a later status poll can
  // resume an abandoned job. select:false keeps it out of ordinary reads and
  // API serialization; the runner opts in explicitly.
  prompt: { type: String, required: true, select: false },
  provider: { type: String, default: 'google-ai-studio' },
  model: { type: String, default: 'gemini-3.7-flash' },
  thinkingLevel: { type: String, default: 'default' },
  maxTokens: { type: Number, default: 0 },
  reasoningEffort: { type: String, default: 'default' },
  enterpriseAuthMethod: { type: String, default: 'api-key' },
  enterpriseProjectId: { type: String, default: '' },
  enterpriseLocation: { type: String, default: 'global' },
  configHash: { type: String, required: true },
  cacheable: { type: Boolean, default: true },
  // Which half of the run is executing. The job stays 'running' throughout —
  // verification and its retries are part of producing the plan, not a state
  // after it — so the lease/claim queries never had to learn a new status.
  phase: { type: String, enum: ['generating', 'verifying'], default: 'generating' },
  // Verify each generated plan and regenerate on failure (snapshotted from the
  // config at enqueue time so a mid-run settings change cannot alter the run).
  autoVerify: { type: Boolean, default: false },
  // 1-based count of generation passes done so far, and the ceiling on them.
  // Kept across a lease takeover so a crashed worker resumes the retry budget
  // rather than restarting it.
  generationAttempt: { type: Number, default: 0 },
  maxGenerationAttempts: { type: Number, default: 1 },
  verificationAttempts: [GenerationAttemptSchema],
  // Verdict on the plan this job finished with; null when it was never verified.
  verificationOk: { type: Boolean, default: null },
  responseText: { type: String, default: '' },
  thinkingText: { type: String, default: '' },
  error: { type: String, default: '' },
  leaseId: { type: String, default: '', select: false },
  leaseExpiresAt: { type: Date, default: null },
  heartbeatAt: { type: Date, default: null },
  requestedAt: { type: Date, default: Date.now },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  attempts: { type: Number, default: 0 }
}, { timestamps: true });

GenerationJobSchema.index({ day: 1 }, { unique: true });
GenerationJobSchema.index({ jobId: 1 }, { unique: true });
GenerationJobSchema.index({ status: 1, leaseExpiresAt: 1 });

// 9. Assistant chat. The assistant's own database access is read-only; these
// are the rows the app writes on its behalf so a conversation survives a
// reload. Deliberately outside the collections the assistant can read, so its
// context never folds back into itself.
const ChatToolStepSchema = new Schema({
  name: { type: String, default: '' },
  // Arguments as sent to the tool, for showing what was actually looked up.
  args: { type: Schema.Types.Mixed, default: null },
  ok: { type: Boolean, default: true },
  error: { type: String, default: '' },
  ms: { type: Number, default: 0 }
}, { _id: false });

// One before → after line on a proposal's confirmation card.
const ChatProposalChangeSchema = new Schema({
  kind: { type: String, enum: ['add', 'remove', 'change'], default: 'change' },
  where: { type: String, default: '' },
  field: { type: String, default: '' },
  before: { type: String, default: '' },
  after: { type: String, default: '' }
}, { _id: false });

// A Diet Builder edit the assistant drafted. The app applies it in the
// browser only when the user says so, and records that decision here.
const ChatProposalSchema = new Schema({
  id: { type: String, required: true },
  title: { type: String, default: '' },
  reason: { type: String, default: '' },
  // Canonical builder-ops.js operations, replayed against the builder on Apply.
  operations: { type: [Schema.Types.Mixed], default: [] },
  changes: [ChatProposalChangeSchema],
  status: { type: String, enum: ['pending', 'applied', 'rejected'], default: 'pending' },
  decidedAt: { type: Date, default: null }
}, { _id: false });

const ChatMessageSchema = new Schema({
  role: { type: String, enum: ['user', 'assistant'], required: true },
  // The ChatTurn that wrote this answer. Messages have no id of their own,
  // and the worker updates its answer in place while the turn runs.
  turnId: { type: String, default: '' },
  content: { type: String, default: '' },
  // Database reads the assistant made while producing this message.
  steps: [ChatToolStepSchema],
  // Builder edits drafted in this message, each pending until the user decides.
  proposals: [ChatProposalSchema],
  // Set when the turn failed; the message is kept so the transcript shows why.
  error: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const ChatThreadSchema = new Schema({
  threadId: { type: String, required: true, unique: true },
  // Derived from the first user message; renameable later.
  title: { type: String, default: 'New chat' },
  messages: [ChatMessageSchema],
  lastMessageAt: { type: Date, default: Date.now }
}, { timestamps: true });

ChatThreadSchema.index({ lastMessageAt: -1 });

// One question to the assistant, as a job. /api/chat queues it and the worker
// runs it (see chat-turns.js): a turn can take minutes, more than a
// serverless request survives. The worker writes the turn's progress here for
// the dashboard to poll, and its answer into the ChatThread.
const ChatTurnSchema = new Schema({
  turnId: { type: String, required: true },
  threadId: { type: String, required: true },
  status: {
    type: String,
    enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
    default: 'queued'
  },
  // Set by Stop: a queued turn is cancelled outright, a running one is
  // flagged and the worker aborts it at its next progress write.
  cancelRequested: { type: Boolean, default: false },
  // What to run, fixed when the question is asked: the conversation as the
  // model reads it, the model settings (never credentials — the worker reads
  // those from the config), and the Diet Builder as it was on screen (null to
  // use the saved config). select:false keeps them out of progress polls.
  messages: { type: [Schema.Types.Mixed], default: [], select: false },
  settings: { type: Schema.Types.Mixed, default: {}, select: false },
  builder: { type: Schema.Types.Mixed, default: null, select: false },
  // Progress while it runs: the answer so far, finished lookups, and the
  // lookup in flight.
  text: { type: String, default: '' },
  steps: [ChatToolStepSchema],
  activeTool: { type: Schema.Types.Mixed, default: null },
  error: { type: String, default: '' },
  leaseId: { type: String, default: '', select: false },
  leaseExpiresAt: { type: Date, default: null },
  heartbeatAt: { type: Date, default: null },
  requestedAt: { type: Date, default: Date.now },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null }
}, { timestamps: true });

ChatTurnSchema.index({ turnId: 1 }, { unique: true });
ChatTurnSchema.index({ status: 1, requestedAt: 1 });
ChatTurnSchema.index({ threadId: 1, requestedAt: -1 });
// The answer lives on in the thread; a finished turn is only transport.
ChatTurnSchema.index({ completedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

// 10. Ingredient library: per-100g raw nutrition, one document per ingredient.
// Edited from the Diet Builder; read by the prompt compiler, the verifier and
// the config hash through ingredient-store.js. Table salt is not stored here —
// its figure is part of the calculation rules (see ingredient-library.js).
const IngredientEntrySchema = new Schema({
  // The primary name, normalised. Unique so a double seed or two tabs saving
  // the same ingredient cannot leave two rows for it.
  key: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  aliases: { type: [String], default: [] },
  kcal: { type: Number, default: 0 },
  protein: { type: Number, default: 0 },
  carbs: { type: Number, default: 0 },
  fat: { type: Number, default: 0 },
  sodium: { type: Number, default: 0 },
  potassium: { type: Number, default: 0 },
  // Where the figures came from (a label, a database, an estimate).
  note: { type: String, default: '' },
  // Position in the reference table the prompt prints.
  order: { type: Number, default: 0 }
}, { timestamps: true });

// Compile models (reuse existing compilations across hot reloads)
const Config = mongoose.models.Config || mongoose.model('Config', ConfigSchema);
const WhatsAppState = mongoose.models.WhatsAppState || mongoose.model('WhatsAppState', WhatsAppStateSchema);
const Contact = mongoose.models.Contact || mongoose.model('Contact', ContactSchema);
const Scheduler = mongoose.models.Scheduler || mongoose.model('Scheduler', SchedulerSchema);
const CachedResponse = mongoose.models.CachedResponse || mongoose.model('CachedResponse', CachedResponseSchema);
const PlanHistory = mongoose.models.PlanHistory || mongoose.model('PlanHistory', PlanHistorySchema);
const GenerationJob = mongoose.models.GenerationJob || mongoose.model('GenerationJob', GenerationJobSchema);
const VerificationResult = mongoose.models.VerificationResult || mongoose.model('VerificationResult', VerificationResultSchema);
const ChatThread = mongoose.models.ChatThread || mongoose.model('ChatThread', ChatThreadSchema);
const ChatTurn = mongoose.models.ChatTurn || mongoose.model('ChatTurn', ChatTurnSchema);
const IngredientEntry = mongoose.models.IngredientEntry || mongoose.model('IngredientEntry', IngredientEntrySchema);

module.exports = {
  Config,
  WhatsAppState,
  Contact,
  Scheduler,
  CachedResponse,
  PlanHistory,
  GenerationJob,
  VerificationResult,
  ChatThread,
  ChatTurn,
  IngredientEntry
};
