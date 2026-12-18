// Shared by the worker and the browser. App commands always require a separate
// approval. Only the browser dispatches them to the planner's existing controls.
/* eslint-disable @typescript-eslint/no-require-imports */
const { configurationNames } = require('./configurations');
const { validateLibraryEntry } = require('./ingredient-library');

/* eslint-enable @typescript-eslint/no-require-imports */

const DAY_COMMANDS = {
  select_day: 'Open configuration', view_plan: 'View plan', generate_day: 'Generate plan',
  regenerate_day: 'Regenerate plan', verify_day: 'Verify plan', cancel_day: 'Cancel generation',
  clear_day: 'Delete cached plan'
};
const COMMANDS = {
  ...DAY_COMMANDS,
  generate_all: 'Generate all configurations', verify_all: 'Verify all cached plans',
  cancel_all: 'Cancel all generations', clear_all: 'Delete all cached plans',
  save_config: 'Save all current configuration and API settings', undo: 'Undo last builder edit',
  redo: 'Redo builder edit', open_library: 'Open ingredient library',
  save_ingredient: 'Save ingredient library row immediately', delete_ingredient: 'Delete ingredient library row',
  open_prompt: 'Open generation prompt', set_prompt: 'Use custom generation prompt', reset_prompt: 'Use automatic prompt',
  open_settings: 'Open Settings and WhatsApp', edit_settings: 'Edit model settings (unsaved)',
  edit_schedule: 'Edit WhatsApp schedule (unsaved)', save_schedule: 'Save current WhatsApp schedule',
  test_cook: 'Send WhatsApp test to current cook', test_myself: 'Send WhatsApp test to current personal recipient',
  reset_whatsapp: 'Disconnect WhatsApp'
};

function validateSetting(key, value, schedule) {
  if (schedule) {
    if (key === 'timezone') return ['Asia/Kolkata', 'UTC', 'America/New_York', 'America/Chicago', 'America/Denver',
      'America/Los_Angeles', 'Europe/London', 'Europe/Paris', 'Asia/Singapore', 'Asia/Dubai', 'Australia/Sydney'].includes(value);
    if (['recipientName', 'userRecipientName'].includes(key)) return typeof value === 'string' && value.length <= 200;
    if (key === 'isEnabled') return typeof value === 'boolean';
    return key === 'targetTime' && typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  }
  if (['verificationAiReview', 'verificationAutoRetry'].includes(key)) return typeof value === 'boolean';
  if (key === 'verificationMaxRetries') return Number.isInteger(value) && value >= 0 && value <= 5;
  const field = key.replace(/^(agent|verification)([A-Z])/, (_, prefix, letter) => letter.toLowerCase());
  switch (field) {
    case 'maxTokens': return Number.isInteger(value) && value >= 0 && value <= 1000000;
    case 'provider': return ['fireworks', 'google-ai-studio', 'gemini-enterprise'].includes(value) || (key !== field && value === '');
    case 'model':
    case 'customModel': return typeof value === 'string' && /^[a-zA-Z0-9_./:-]{1,200}$/.test(value);
    case 'thinkingLevel': return ['default', 'low', 'medium', 'high'].includes(value);
    case 'reasoningEffort': return ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value);
    default: return false;
  }
}

function checkAppAction(builder, operations) {
  const [op] = operations;
  if (op?.action !== 'app_action') throw new Error('Expected an app command.');
  if (operations.length !== 1) throw new Error('Propose each app command on its own.');
  const { command } = op;
  if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command)) throw new Error('Unknown app command.');
  const operation = { action: 'app_action', command };
  const details = [];
  if (Object.hasOwn(DAY_COMMANDS, command)) {
    const day = String(op.day || '').trim().toUpperCase();
    const names = configurationNames(builder);
    if (!Object.hasOwn(names, day)) throw new Error('Specify a day ID from get_diet_config.');
    operation.day = day;
    details.push(names[day]);
  }
  if (['save_ingredient', 'delete_ingredient'].includes(command)) {
    const name = typeof op.name === 'string' ? op.name.trim() : '';
    if (!name || name.length > 150) throw new Error('Specify the exact library ingredient name.');
    operation.name = name;
    details.push(name);
  }
  if (['edit_settings', 'edit_schedule', 'save_ingredient'].includes(command)) {
    const input = JSON.parse(op.value);
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) throw new Error('Expected a JSON object.');
    if (command === 'save_ingredient') {
      const result = validateLibraryEntry({ ...input, name: operation.name }, []);
      if (!result.ok) throw new Error(result.error);
      operation.value = JSON.stringify(result.entry);
    } else {
      for (const [key, value] of Object.entries(input)) {
        if (!validateSetting(key, value, command === 'edit_schedule')) throw new Error('Unsupported setting or value: ' + key);
      }
      operation.value = JSON.stringify(input);
    }
    const fields = Object.entries(JSON.parse(operation.value));
    details.push(...fields.map(([key, value]) => key + ': ' + (Array.isArray(value) ? value.join(', ') : String(value) || '(clear)')));
  }
  if (command === 'set_prompt') {
    if (typeof op.value !== 'string' || !op.value.trim() || op.value.length > 20000) throw new Error('Supply a prompt up to 20000 characters.');
    operation.value = op.value;
    details.push(op.value);
  }
  for (const [key, value] of Object.entries(op)) {
    if (!Object.hasOwn(operation, key) && value != null && value !== '') throw new Error(key + ' does not apply to ' + command);
  }
  const after = [COMMANDS[command], ...details].join(' · ');
  return { operations: [operation], changes: [{ kind: 'add', where: 'App action', field: 'Action', before: '', after }] };
}

module.exports = { COMMANDS, checkAppAction };
