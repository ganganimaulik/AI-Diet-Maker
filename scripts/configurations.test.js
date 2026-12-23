const test = require('node:test');
const assert = require('node:assert/strict');
const { Config } = require('../src/lib/models');
const { withoutConfiguration, dayKeys, configurationNames, labelPlan } = require('../src/lib/configurations');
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

test('failed configuration reads never write defaults and can be retried', async () => {
  const { fetchSavedConfig } = require('../src/lib/config-load');
  const saved = fixture();
  const responses = [
    Response.json({ error: 'Internal server error' }, { status: 500 }),
    Response.json({ config: saved }, { status: 403 }),
    Response.json({}),
    Response.json({ config: {} }),
    new Response('invalid JSON'),
    Response.json({ config: saved })
  ];
  const requests = [];
  const request = async (url, options) => {
    requests.push([url, options?.method || 'GET']);
    return responses.shift();
  };
  for (let i = 0; i < 5; i++) await assert.rejects(fetchSavedConfig(request));
  assert.deepEqual(await fetchSavedConfig(request), saved);
  assert.deepEqual(requests, Array(6).fill(['/api/config', 'GET']));
});

test('cached generation ignores stale client text and uses the saved diet and library together', () => {
  const { generationInput } = require('../src/lib/generation-input');
  const config = new Config(fixture());
  const library = [{ name: 'Rice', aliases: [], kcal: 321, protein: 7, carbs: 75, fat: 1, sodium: 1, potassium: 5 }];
  const previous = generationInput(config, 'MONDAY', library, {});
  config.global.dailyCalorieTarget = 1900;
  library[0].kcal = 345;
  const current = generationInput(config, 'MONDAY', library, { prompt: previous.prompt });
  assert.equal(current.cacheable, true);
  assert.match(current.prompt, /Daily Calorie Target: 1900 kcal/);
  assert.match(current.prompt, /345/);
  assert.notEqual(current.configHash, previous.configHash);
  assert.equal(current.configHash, computeConfigHash(config, 'MONDAY', library));
  const custom = generationInput(config, 'MONDAY', library, { prompt: 'Custom', cacheable: false });
  assert.equal(custom.prompt, 'Custom');
  assert.equal(custom.cacheable, false);
});

for (const failed of ['cook', 'myself']) {
  test(`scheduled retry after restart only resends to failed recipient (${failed})`, async () => {
    const { Scheduler } = require('../src/lib/models');
    const { deliverMessages } = require('../src/lib/scheduled-delivery');
    const saved = new Scheduler();
    const calls = [];
    const messages = ['cook', 'myself'].map(role => ({ role, recipient: role, text: role }));
    let offline = true;
    const send = (windowKey) => deliverMessages({
      client: { async sendMessage(id) {
        calls.push(id);
        if (offline && id === failed) throw new Error('offline');
      } },
      scheduler: Scheduler.hydrate(saved.toObject()),
      checkpoint: async (field, key) => saved.set(field, key),
      windowKey,
      messages
    });
    const morning = '2026-12-19:morning';
    await assert.rejects(send(morning), /offline/);
    offline = false;
    await send(morning);
    await send(morning);
    assert.deepEqual(calls, ['cook', 'myself', failed]);
    calls.length = 0;
    await send(null);
    await send(morning);
    assert.deepEqual(calls, ['cook', 'myself']);
    calls.length = 0;
    messages[0].recipient = 'new cook';
    await send(morning);
    await send('2026-12-19:afternoon');
    await send('2026-12-20:morning');
    assert.deepEqual(calls, ['new cook', 'new cook', 'myself', 'new cook', 'myself']);
  });
}

const { Scheduler } = require('../src/lib/models');
const { scheduledDiet, deliveryDay, validateWeeklyPlan } = require('../src/lib/weekly-plan');
const { generationInput: scheduledInput } = require('../src/lib/generation-input');

test('weekly WhatsApp choices persist and use the selected ingredients and calorie target', async () => {
  const data = fixture();
  data.dailyVariables[extra] = [{ mealId: 'veg', name: 'Carrot', weight: '50' }];
  const config = new Config(data);
  const weeklyPlan = {
    MONDAY: { dietId: extra, calories: 2300 },
    FRIDAY: { dietId: extra, calories: 1800 },
    SUNDAY: { dietId: extra }
  };
  validateWeeklyPlan(weeklyPlan, config);
  const scheduler = new Scheduler({ weeklyPlan });
  await scheduler.validate();
  assert.deepEqual(scheduler.toJSON().weeklyPlan, weeklyPlan);
  const monday = scheduledDiet(config, scheduler.weeklyPlan, 'MONDAY');
  const friday = scheduledDiet(config, weeklyPlan, 'FRIDAY');
  const sunday = scheduledDiet(config, weeklyPlan, 'SUNDAY');
  const input = choice => scheduledInput(choice.config, choice.dietId, [], {});
  assert.match(input(monday).prompt, /Carrot/);
  assert.match(input(monday).prompt, /2300 kcal/);
  assert.match(input(friday).prompt, /1800 kcal/);
  assert.notEqual(input(monday).configHash, input(friday).configHash);
  assert.notEqual(monday.cacheKey, extra);
  assert.equal(sunday.cacheKey, extra);
  assert.equal(config.global.dailyCalorieTarget, 2000);
  assert.equal(scheduledDiet(config, undefined, 'TUESDAY').cacheKey, 'TUESDAY');
  assert.equal(scheduledDiet(config, { MONDAY: { calories: 1700 } }, 'MONDAY').dietId, 'MONDAY');
});

test('invalid weekly entries cannot silently switch to a different diet', () => {
  for (const row of [{ dietId: extra }, { calories: 0 }, { calories: 1.5 }, { calories: '2000' }]) {
    assert.throws(() => validateWeeklyPlan({ MONDAY: row }, fixture()));
    assert.throws(() => scheduledDiet(fixture(), { MONDAY: row }, 'MONDAY'));
  }
  assert.throws(() => validateWeeklyPlan({ TODAY: {} }, fixture()));
});

test('WhatsApp uses the local target weekday at the afternoon cutoff and across DST', () => {
  const india = date => deliveryDay(new Date(date), 'Asia/Kolkata');
  assert.deepEqual(india('2026-12-20T08:29Z'), { day: 'SUNDAY', isTomorrow: false });
  assert.deepEqual(india('2026-12-20T08:30Z'), { day: 'MONDAY', isTomorrow: true });
  assert.equal(deliveryDay(new Date('2026-03-08T04:30Z'), 'America/New_York').day, 'SUNDAY');
});

test('deleting the second matching configuration survives a database round trip', async () => {
  const original = fixture();
  original.selectedGenerationDay = 'TUESDAY';
  original.meals.push({ id: 'side', name: 'Side', ingredients: [], disabledDays: ['TUESDAY', 'FRIDAY'] });
  assert.equal(configurationNames(original).TUESDAY, 'Rice (2)');
  const edited = withoutConfiguration(original, 'TUESDAY');
  const doc = new Config(edited);
  await doc.validate();
  const saved = doc.toJSON();
  assert.equal(dayKeys(saved).length, 6);
  assert.equal(configurationNames(saved).MONDAY, 'Rice');
  assert.equal(saved.selectedGenerationDay, 'MONDAY');
  assert.equal(saved.dailyVariables.TUESDAY, undefined);
  assert.deepEqual(saved.meals[1].disabledDays, ['FRIDAY']);
  assert.equal(configurationNames(original).TUESDAY, 'Rice (2)');
  assert.throws(() => scheduledDiet(doc, {}, 'TUESDAY'), /TUESDAY/);
  assert.throws(() => validateWeeklyPlan({}, saved), /TUESDAY/);
  validateWeeklyPlan({ TUESDAY: { dietId: 'MONDAY' } }, saved);
});

test('added configurations can be removed and the last remaining one is protected', () => {
  const original = fixture();
  original.dailyVariables[extra] = [];
  original.dayNames = { [extra]: 'Extra' };
  original.selectedGenerationDay = extra;
  const edited = withoutConfiguration(original, extra);
  assert.deepEqual(edited.dayNames, {});
  assert.equal(edited.selectedGenerationDay, 'MONDAY');
  assert.ok(!dayKeys(edited).includes(extra));
  const last = dayKeys(edited).slice(0, -1).reduce(withoutConfiguration, edited);
  assert.deepEqual(dayKeys(last), ['SUNDAY']);
  assert.equal(last.selectedGenerationDay, 'SUNDAY');
  assert.equal(withoutConfiguration(last, 'SUNDAY'), last);
});
