const test = require('node:test');
const assert = require('node:assert/strict');
const { Config } = require('../src/lib/models');
const { DEFAULT_INGREDIENT_LIBRARY: library, findUnlistedIngredients } = require('../src/lib/ingredient-library');
const { computeConfigHash } = require('../src/lib/compute-config-hash');
const { compilePromptText } = require('../src/lib/compile-prompt');
const { verifyPlan } = require('../src/lib/verify-plan');
const { applyBuilderOperations } = require('../src/lib/builder-ops');

const fixture = () => ({
  global: { dailyCalorieTarget: 17 },
  meals: [{ id: 'salad', name: 'Salad', mealsPerDay: 2, ingredients: [
    { name: 'Lemon', quantity: '1', weight: '', isAuto: false }
  ] }],
  dailyVariables: { MONDAY: [] }
});

test('counts persist, affect the cache, and coexist with grams in both editors', async () => {
  const config = fixture();
  config.dailyVariables.MONDAY.push({ name: 'Onion', mealId: 'salad', weight: '110', isAuto: false });
  const doc = new Config(config);
  await doc.validate();
  assert.deepEqual(findUnlistedIngredients(config, library), []);
  const prompt = compilePromptText(doc, { library });
  assert.match(prompt, /Lemon: 1 pc/);
  assert.match(prompt, /Onion: 110g/);
  const hash = () => computeConfigHash(doc, 'MONDAY', library);
  const original = hash();
  doc.meals[0].ingredients[0].quantity = '2';
  assert.notEqual(hash(), original);
  const previous = hash();
  const onion = doc.dailyVariables.get('MONDAY')[0];
  onion.weight = '';
  onion.quantity = '0.5';
  assert.notEqual(hash(), previous);
  assert.match(compilePromptText(doc, { library }), /Onion: 0.5 pc/);
  onion.quantity = '0';
  await assert.rejects(doc.validate());
});

test('assistant edits switch between count, grams and AUTO without stale amounts', () => {
  const edit = (config, fields) => applyBuilderOperations(config, [
    { action: 'update_ingredient', meal: 'salad', ingredient: 'Lemon', ...fields }
  ]).builder;
  const grams = edit(fixture(), { weight: 60 });
  assert.equal(grams.meals[0].ingredients[0].quantity, undefined);
  const count = edit(grams, { quantity: 2 });
  assert.equal(count.meals[0].ingredients[0].weight, '');
  assert.equal(count.meals[0].ingredients[0].quantity, '2');
  assert.equal(edit(count, { isAuto: true }).meals[0].ingredients[0].quantity, undefined);
  assert.throws(() => edit(count, { weight: 40, quantity: 2 }));
});

test('nutrition uses the edible serving while cook and table amounts use counts', () => {
  const plan = `1. Salad (2 Meals Per Day)
| Ingredient | Weight Per Meal | Daily Total | Calories | Protein | Carbs | Fat |
|---|---|---|---|---|---|---|
| Lemon | 0.5 pc | 1 pc | 8 | 0.3g (1 kcal) | 2.7g (11 kcal) | 0.1g (1 kcal) |
| Total | | | 8 | 0.3g (1 kcal) | 2.7g (11 kcal) | 0.1g (1 kcal) |
---
### Plan: Salad
Salad: 2 Meals Per Day
1 Lemon (daily total)`;
  const config = fixture();
  const verify = text => verifyPlan(config, 'MONDAY', text, library);
  const issues = text => verify(text).issues.filter(i => ['weights', 'cook', 'reference'].includes(i.category));
  assert.deepEqual(issues(plan), []);
  assert.equal(verify(plan).computed.calories, 16.8);
  assert.equal(verify(plan).computed.potassium, 80);
  assert.ok(issues(plan.replace('1 pc', '1g')).some(i => i.category === 'weights'));
  assert.ok(issues(plan.replace('1 Lemon', '2 Lemon')).some(i => i.category === 'cook'));
  config.meals[0].cookQuantityMode = 'per-meal';
  assert.deepEqual(issues(plan.replace('1 Lemon (daily total)', '0.5 Lemon (per meal)')), []);
});
