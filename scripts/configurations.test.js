const test = require('node:test');
const assert = require('node:assert/strict');
const { Config } = require('../src/lib/models');
const { dayKeys, configurationNames, labelPlan } = require('../src/lib/configurations');
const { computeConfigHash } = require('../src/lib/compute-config-hash');
const { compilePromptText } = require('../src/lib/compile-prompt');
const { parsePlan } = require('../src/lib/verify-plan');
const { applyBuilderOperations } = require('../src/lib/builder-ops');

const extra = 'CFG_' + 'A'.repeat(32);
const fixture = () => ({
  global: { dailyCalorieTarget: 2000 },
  meals: [{ id: 'veg', name: 'Vegetables', mealsPerDay: 1, ingredients: [] }],
  dailyVariables: {
    MONDAY: [
      { mealId: 'veg', name: 'Rice' },
      { mealId: 'veg', name: 'Potato', disabled: true },
      { mealId: 'veg', name: 'Supplement', personalOnly: true }
    ],
    TUESDAY: [{ mealId: 'veg', name: 'Rice' }]
  }
});

test('legacy slots get distinct automatic titles and ignore private or disabled rows', () => {
  const config = fixture();
  assert.equal(dayKeys(config).length, 7);
  assert.equal(configurationNames(config).MONDAY, 'Rice');
  assert.equal(configurationNames(config).TUESDAY, 'Rice (2)');
  config.dailyVariables.MONDAY[1].disabled = false;
  assert.equal(configurationNames(config).MONDAY, 'Rice + Potato');
});

test('empty extra configurations survive Mongoose serialization and rename without changing hashes', async () => {
  const config = fixture();
  config.dailyVariables[extra] = [];
  config.selectedGenerationDay = extra;
  const doc = new Config(config);
  await doc.validate();
  const hash = computeConfigHash(doc, extra, []);
  doc.dayNames.set(extra, 'Dinner (A) + B');
  assert.equal(computeConfigHash(doc, extra, []), hash);
  const saved = JSON.parse(JSON.stringify(doc));
  assert.equal(dayKeys(saved).length, 8);
  assert.deepEqual(configurationNames(saved), configurationNames(doc));
  assert.equal(configurationNames(saved)[saved.selectedGenerationDay], 'Dinner (A) + B');
  const prompt = compilePromptText(doc, { selectedDay: extra, library: [] });
  assert.match(prompt, /Dinner \(A\) \+ B/);
  assert.ok(!prompt.includes(extra));
});

test('assistant edits and meal switches work independently for extra configurations', () => {
  const config = fixture();
  config.dailyVariables[extra] = [];
  config.dayNames = { [extra]: 'My plan' };
  const { builder, changes } = applyBuilderOperations(config, [
    { action: 'add_ingredient', meal: 'veg', day: extra, name: 'Carrot', weight: '50' },
    { action: 'update_meal', meal: 'veg', disabledDays: [extra] }
  ]);
  assert.equal(builder.dailyVariables[extra][0].name, 'Carrot');
  assert.deepEqual(builder.meals[0].disabledDays, [extra]);
  assert.match(changes[0].where, /My plan/);
  assert.equal(computeConfigHash(config, 'MONDAY', []), computeConfigHash(builder, 'MONDAY', []));
  assert.notEqual(computeConfigHash(config, extra, []), computeConfigHash(builder, extra, []));
  assert.throws(() => applyBuilderOperations(fixture(), [{ action: 'update_meal', meal: 'veg', disabledDays: [extra] }]));
});

test('renamed cached plans and new headings preserve the cook section', () => {
  const legacy = '### Daily Totals (Summary) — MONDAY\n- **MONDAY**: Total Sodium: 120 mg\n---\n### MONDAY: Rice\nVegetables: 1 Meal Per Day\nRice 50g';
  const named = labelPlan(legacy, 'Dinner + Rice');
  assert.ok(!named.includes('MONDAY'));
  assert.match(named, /### Plan: Dinner \+ Rice/);
  assert.equal(labelPlan(named, 'New name'), labelPlan(legacy, 'New name'));
  assert.equal(parsePlan(legacy, 'MONDAY').cook.blocks.length, 1);
  assert.deepEqual(parsePlan(named, extra).cook.blocks, parsePlan(legacy, 'MONDAY').cook.blocks);
});

const { createProposalDrafts, PROPOSAL_TOOL_SCHEMAS } = require('../src/lib/agent-proposals');
const { checkAppAction } = require('../src/lib/assistant-actions');

test('assistant drafts multiple independent days and replays their stable IDs after serialization', async () => {
  const config = fixture();
  const original = structuredClone(config);
  const drafts = createProposalDrafts(config);
  const response = await drafts.run({ title: 'Add training and rest days', operations: [
    { action: 'add_configuration', name: 'Training' },
    { action: 'add_ingredient', day: '$new', meal: 'veg', name: 'Carrot', weight: 50 },
    { action: 'add_configuration', name: 'Rest' },
    { action: 'update_meal', meal: 'veg', disabledDays: ['$new'] },
    { action: 'add_ingredient', day: 'Training', meal: 'veg', name: 'Peas', weight: 30 }
  ] });
  assert.equal(response.ok, true, response.error);
  assert.deepEqual(config, original);
  const [card] = JSON.parse(JSON.stringify(drafts.proposals));
  const { builder, changes } = applyBuilderOperations(config, card.operations);
  assert.deepEqual(changes, card.changes);
  const [training, rest] = dayKeys(builder).slice(7);
  assert.match(training, /^CFG_[A-F0-9]{32}$/);
  assert.equal(card.operations[1].day, training);
  assert.equal(card.operations[2].id, rest);
  assert.deepEqual(builder.meals[0].disabledDays, [rest]);
  assert.deepEqual(builder.dailyVariables[training].map(row => row.name), ['Carrot', 'Peas']);
  assert.deepEqual(builder.dailyVariables[rest], []);
  assert.equal(configurationNames(builder)[rest], 'Rest');
  assert.equal(computeConfigHash(config, 'MONDAY', []), computeConfigHash(builder, 'MONDAY', []));
  assert.throws(() => applyBuilderOperations(builder, card.operations));
  const saved = new Config(builder);
  await saved.validate();
  assert.equal(configurationNames(saved)[training], 'Training');
  assert.match(compilePromptText(saved, { selectedDay: training, library: [] }), /Carrot/);
});

test('a copied day preserves exclusions and independent overrides, and can be renamed and swapped', () => {
  const config = fixture();
  config.meals[0].disabledDays = ['MONDAY'];
  config.dailyVariables.MONDAY[0].weight = '30';
  const { builder, operations, changes } = applyBuilderOperations(config, [
    { action: 'add_configuration', copyFrom: 'MONDAY' },
    { action: 'rename_configuration', day: '$new', name: 'Spare' },
    { action: 'update_ingredient', day: '$new', meal: 'veg', ingredient: 'Rice', weight: 60 }
  ]);
  const id = operations[0].id;
  assert.equal(builder.dailyVariables.MONDAY[0].weight, '30');
  assert.equal(builder.dailyVariables[id][0].weight, '60');
  assert.deepEqual(builder.meals[0].disabledDays, ['MONDAY', id]);
  assert.deepEqual(applyBuilderOperations(config, operations).changes, changes);
  const swapped = applyBuilderOperations(builder, [{ action: 'swap_configurations', day: id, otherDay: 'TUESDAY' }]).builder;
  assert.equal(configurationNames(swapped).TUESDAY, 'Spare');
  assert.equal(swapped.dailyVariables.TUESDAY[0].weight, '60');
  assert.deepEqual(swapped.meals[0].disabledDays, ['MONDAY', 'TUESDAY']);
  config.dailyVariables.MONDAY[0].weight = '45';
  assert.notDeepEqual(applyBuilderOperations(config, operations).changes, changes);
});

test('bad day drafts fail atomically and cannot supply internal IDs', async () => {
  const config = fixture();
  const drafts = createProposalDrafts(config);
  for (const operation of [
    { action: 'add_configuration', copyFrom: 'unknown' },
    { action: 'add_configuration', id: extra },
    { action: 'add_configuration', name: 'rice' },
    { action: 'rename_configuration', day: 'unknown', name: 'Test' },
    { action: 'swap_configurations', day: 'MONDAY', otherDay: 'MONDAY' }
  ]) {
    assert.equal((await drafts.run({ title: 'Invalid', operations: [{ action: 'add_configuration' }, operation] })).ok, false);
  }
  assert.equal(drafts.proposals.length, 0);
  assert.equal(dayKeys(config).length, 7);
});

test('app commands require separate approval, resolve known days and reject sensitive settings', async () => {
  const schema = PROPOSAL_TOOL_SCHEMAS[0].parameters.properties.operations.items.properties;
  assert.ok(schema.action.enum.includes('add_configuration'));
  assert.ok(schema.command.enum.includes('generate_day'));
  const config = fixture();
  const drafts = createProposalDrafts(config);
  const generate = { action: 'app_action', command: 'generate_day', day: 'MONDAY' };
  assert.equal((await drafts.run({ title: 'Generate', operations: [generate] })).ok, true);
  assert.deepEqual(checkAppAction(config, [generate]).changes, drafts.proposals[0].changes);
  assert.throws(() => checkAppAction(config, [generate, generate]));
  assert.throws(() => checkAppAction(config, [{ ...generate, day: extra }]));
  for (const key of ['apiKey', 'enterpriseServiceAccountJson', 'meals', '__proto__']) {
    assert.throws(() => checkAppAction(config, [{ action: 'app_action', command: 'edit_settings', value: JSON.stringify({ [key]: 'x' }) }]));
  }
  for (const operation of [
    { action: 'app_action', command: 'edit_schedule', value: '{"targetTime":"14:30","isEnabled":true}' },
    { action: 'app_action', command: 'edit_settings', value: '{"agentMaxTokens":8192}' },
    { action: 'app_action', command: 'save_ingredient', name: 'Rice', value: '{"kcal":300,"protein":7,"carbs":70,"fat":1,"sodium":1,"potassium":50}' }
  ]) {
    const card = checkAppAction(config, [operation]);
    assert.deepEqual(checkAppAction(config, card.operations), card);
  }
});
