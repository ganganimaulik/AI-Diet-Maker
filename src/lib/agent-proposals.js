/**
 * Draft builder edits or individual app commands for approval. The worker
 * persists cards, while the browser alone executes approved operations.
 * Shared with the standalone worker, so keep this module in CommonJS.
 */

const { randomUUID } = require('node:crypto');
const { ACTIONS, applyBuilderOperations, formatChange } = require('./builder-ops.js');

const { COMMANDS, checkAppAction } = require('./assistant-actions');

const PROPOSE_TOOL_NAME = 'propose_builder_change';

/** Drafts one answer may carry before the user has to pick what comes first. */
const MAX_PROPOSALS_PER_TURN = 5;

const MAX_TITLE_CHARS = 120;
const MAX_REASON_CHARS = 600;

/**
 * One flat object for every action, because both providers handle a typed
 * object in an array but neither takes a union of shapes. builder-ops.js
 * refuses fields an action does not use, so a stray one is reported rather
 * than silently applied.
 */
const OPERATION_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS, 'app_action'],
      description:
        'add_configuration: new day, optionally named or copied. rename_configuration: day and name. swap_configurations: day and otherDay. move_meal: meal and position. app_action: one standalone command. update_targets: the calorie target or Na:K range. update_meal / add_meal / remove_meal: a meal itself, including which configurations it is on. add_ingredient / update_ingredient / remove_ingredient: an ingredient of a meal, or of one configuration when day is set.'
    },
    command: { type: 'string', enum: Object.keys(COMMANDS), description: 'app_action only. Day commands require day. Use one command per proposal.' },
    value: { type: 'string', description: 'Custom prompt text for set_prompt. JSON object encoded as a string for edit_settings, edit_schedule or save_ingredient.' },
    copyFrom: { type: 'string', description: 'Optional source day ID for add_configuration. Copies daily ingredients and meal switches.' },
    otherDay: { type: 'string', description: 'Second configuration ID for swap_configurations.' },
    position: { type: 'number', description: 'New meal position starting at 1.' },
    meal: {
      type: 'string',
      description:
        "Meal id from get_diet_config (an exact meal name also works, including one added earlier in the same change). Required for update_meal, remove_meal and add_ingredient; for update_ingredient / remove_ingredient on a day, the meal the ingredient belongs to."
    },
    day: {
      type: 'string',
      description: "Use the configuration ID from get_diet_config. Use $new for the most recently added day in this draft. For ingredients, edit that configuration's daily ingredients (dailyVariables) instead of the meal's own list."
    },
    ingredient: {
      type: 'string',
      description: 'update_ingredient / remove_ingredient: the current name of the ingredient, exactly as get_diet_config lists it.'
    },
    name: {
      type: 'string',
      description: 'Configuration name (empty for automatic), exact library row name, or add_meal / add_ingredient: its name. update_meal / update_ingredient: a new name, only when renaming.'
    },
    quantity: { type: 'number', description: 'Fixed daily item count, only when requested. Omit weight and AUTO. Keep the count out of the name.' },
    weight: {
      type: 'number',
      description: "Fixed amount in grams — the whole day's total, never per meal. Makes the ingredient fixed and clears any AUTO range."
    },
    isAuto: {
      type: 'boolean',
      description: 'true: the plan generator solves the amount (clears the fixed weight). false: back to a fixed amount, so pass weight or quantity too.'
    },
    minGrams: { type: 'number', description: 'AUTO lower bound in grams. 0 removes it.' },
    maxGrams: { type: 'number', description: 'AUTO upper bound in grams. 0 removes it.' },
    disabled: {
      type: 'boolean',
      description: 'true leaves the meal or ingredient out of plans without deleting it; false brings it back.'
    },
    disabledDays: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Meal: $new can refer to the most recently added configuration. Include every configuration ID the meal is switched off on, as one complete list that replaces the current one — it stays in the plans of all other days. [] puts it back on every day. Use this, not disabled, to skip a meal on particular days.'
    },
    personalOnly: { type: 'boolean', description: "Ingredient: true keeps it out of the cook's instructions." },
    split: {
      type: 'string',
      description: 'Ingredient: how to divide it between dishes, e.g. "50% in subji, rest in chicken". An empty string clears it.'
    },
    mealsPerDay: { type: 'number', description: 'Meal: times it is eaten per day, a whole number from 1 to 12.' },
    cookQuantityMode: {
      type: 'string',
      enum: ['daily', 'per-meal'],
      description: "Meal: whether the cook's message shows the whole day's quantities or per-meal portions."
    },
    prepMethod: { type: 'string', description: 'Meal: preparation and cooking instructions.' },
    dailyCalorieTarget: { type: 'number', description: 'add_configuration: new day, optionally named or copied. rename_configuration: day and name. swap_configurations: day and otherDay. move_meal: meal and position. app_action: one standalone command. update_targets: the daily calorie target in kcal.' },
    idealSodiumPotassiumRatioMin: { type: 'number', description: 'add_configuration: new day, optionally named or copied. rename_configuration: day and name. swap_configurations: day and otherDay. move_meal: meal and position. app_action: one standalone command. update_targets: lower end of the ideal sodium:potassium ratio, e.g. 0.7.' },
    idealSodiumPotassiumRatioMax: { type: 'number', description: 'add_configuration: new day, optionally named or copied. rename_configuration: day and name. swap_configurations: day and otherDay. move_meal: meal and position. app_action: one standalone command. update_targets: upper end of the ideal sodium:potassium ratio, e.g. 0.8.' }
  },
  required: ['action']
};

const PROPOSAL_TOOL_SCHEMAS = [
  {
    name: PROPOSE_TOOL_NAME,
    description:
      'Draft a Diet Builder change or standalone app_action for the user to approve. Calling this changes nothing: the user gets a card listing every before → after value and decides whether to apply it. Make one call per independent change so each can be accepted on its own, and combine operations only when they belong together (e.g. replacing one ingredient with another). Operations run in order, all or nothing. Read get_diet_config first so meal ids and ingredient names match.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Card title: a short imperative summary, e.g. "Cut chicken breast to 400 g".'
        },
        reason: {
          type: 'string',
          description: 'One or two sentences on why, with the expected effect on calories and the Na:K ratio when you know it.'
        },
        operations: {
          type: 'array',
          description: 'The edits, in the order they apply.',
          items: OPERATION_SCHEMA
        }
      },
      required: ['title', 'operations']
    }
  }
];

function readCardText(value, field, maxLength, required) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (required && !text) throw new Error(`${field} is required.`);
  if (text.length > maxLength) throw new Error(`${field} is too long (${text.length} characters, limit ${maxLength}).`);
  return text;
}

/**
 * One turn's drafts. `run` is the propose_builder_change tool; `proposals`
 * collects what it drafted.
 *
 * Every draft is checked against the same builder — the one on screen when
 * the question was asked — because the user may apply any of them, in any
 * order, or none.
 *
 * @param {object} builder – { global, meals, dailyVariables }
 * @param {object} [options]
 * @param {(proposal: object) => Promise<void>} [options.onDraft] – stores a
 *   checked draft and shows it to the user, before the model hears that it
 *   worked. If it throws, the draft fails, so the model never tells the user
 *   about a card they cannot see.
 */
function createProposalDrafts(builder, { onDraft } = {}) {
  const proposals = [];

  /** @returns {Promise<{ ok: boolean, result?: object, error?: string }>} */
  async function run(args) {
    try {
      if (proposals.length >= MAX_PROPOSALS_PER_TURN) {
        throw new Error(`This answer already holds ${MAX_PROPOSALS_PER_TURN} drafts. Ask the user which to do first.`);
      }
      const title = readCardText(args.title, 'title', MAX_TITLE_CHARS, true);
      const reason = readCardText(args.reason, 'reason', MAX_REASON_CHARS, false);
      if (Array.isArray(args.operations) && args.operations.some(op => op?.id != null)) {
        throw new Error('IDs for new meals and configurations are assigned automatically. Omit id.');
      }
      const check = args.operations?.[0]?.action === 'app_action' ? checkAppAction : applyBuilderOperations;
      const { operations, changes } = check(builder, args.operations);

      const proposal = { id: randomUUID(), title, reason, operations, changes, status: 'pending', decidedAt: null };
      if (onDraft) {
        try {
          await onDraft(proposal);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`The draft could not be saved, so the user cannot see it (${detail}). Try again.`);
        }
      }
      proposals.push(proposal);
      return {
        ok: true,
        result: {
          proposalId: proposal.id,
          status: 'awaiting_user_approval',
          changes: changes.map(formatChange),
          note:
            'The user now sees this as a card with Apply and Reject buttons. Nothing has changed yet: say briefly what you drafted and why, without restating every value, and never describe it as done.'
        }
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return { proposals, run };
}

module.exports = {
  PROPOSE_TOOL_NAME,
  PROPOSAL_TOOL_SCHEMAS,
  createProposalDrafts
};
