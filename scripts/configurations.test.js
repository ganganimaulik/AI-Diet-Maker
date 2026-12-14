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
