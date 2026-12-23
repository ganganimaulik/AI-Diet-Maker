// The original slots keep their database keys and default calendar assignments for
// scheduled delivery. Additional slots only need an entry in dailyVariables.
const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

function isDayKey(key) {
  return typeof key === 'string' && (WEEKDAYS.includes(key) || /^CFG_[A-F0-9]{32}$/.test(key));
}

function dayKeys(config) {
  const vars = config?.dailyVariables;
  const keys = vars instanceof Map ? [...vars.keys()] : Object.keys(vars || {});
  // Older saves can omit empty weekdays, so only explicit deletions remove them.
  const deleted = new Set(config?.deletedWeekdays || []);
  return [...new Set([...WEEKDAYS, ...keys.filter(isDayKey)])].filter(key => !deleted.has(key));
}

/** @param {import('./types').Config} config */
function withoutConfiguration(config, key) {
  const keys = dayKeys(config);
  if (keys.length <= 1 || !keys.includes(key)) return config;
  const dailyVariables = { ...config.dailyVariables };
  const dayNames = { ...config.dayNames };
  delete dailyVariables[key];
  delete dayNames[key];
  const meals = config.meals.map(meal => {
    if (!meal.disabledDays?.includes(key)) return meal;
    const remaining = meal.disabledDays.filter(day => day !== key);
    const next = { ...meal };
    if (remaining.length) next.disabledDays = remaining;
    else delete next.disabledDays;
    return next;
  });
  return {
    ...config, dailyVariables, dayNames, meals,
    deletedWeekdays: WEEKDAYS.includes(key) ? [...(config.deletedWeekdays || []), key] : config.deletedWeekdays,
    selectedGenerationDay: config.selectedGenerationDay === key
      ? keys.find(day => day !== key) : config.selectedGenerationDay
  };
}

function read(map, key) {
  return map instanceof Map ? map.get(key) : map?.[key];
}

function isMealActiveOnDay(meal, day) {
  if (!meal || meal.disabled) return false;
  const dayKey = String(day || '').toUpperCase();
  return !Array.from(meal.disabledDays || []).some(off => String(off).toUpperCase() === dayKey);
}

function activeMealsForDay(config, day) {
  return (config?.meals || []).filter(meal => isMealActiveOnDay(meal, day));
}

const singleLine = value => String(value || '').replace(/\s+/g, ' ').trim();

function automaticName(config, day) {
  const meals = activeMealsForDay(config, day);
  const names = (read(config?.dailyVariables, day) || [])
    .filter(ing => !ing.disabled && !ing.personalOnly && meals.some(m => m.id === (ing.mealId || 'meal-chicken')))
    .map(ing => singleLine(ing.name)).filter(Boolean);
  return [...new Set(names)].join(' + ') || meals.map(m => singleLine(m.name)).filter(Boolean).join(' + ') || 'New configuration';
}

/** @returns {Record<string, string>} */
function configurationNames(config) {
  const used = new Set();
  const labels = {};
  const counts = new Map();
  for (const key of dayKeys(config)) {
    const base = singleLine(read(config?.dayNames, key)) || automaticName(config, key);
    let name = base;
    const lower = base.toLowerCase();
    let count = counts.get(lower) || 1;
    while (used.has(name.toLowerCase())) name = base + ' (' + (++count) + ')';
    counts.set(lower, count);
    used.add(name.toLowerCase());
    labels[key] = name;
  }
  return labels;
}

// Titles are presentation metadata. Refresh them even on previously cached
// plans, without invalidating calculations or changing ingredient lines.
function labelPlan(text, name) {
  return text
    .replace(/^(#{1,6}\s*Daily Totals \(Summary\)\s*[-—–]\s*).+$/gim, (_, prefix) => prefix + name)
    .replace(/^([-*] +\*\*).+?(\*\*:\s*Total Sodium:)/gim, (_, prefix, suffix) => prefix + name + suffix)
    .replace(/^### +(Plan|MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY) *:.*$/gim, () => '### Plan: ' + name);
}

function newConfigurationId() {
  return 'CFG_' + crypto.randomUUID().replaceAll('-', '').toUpperCase();
}

// Calendar slots stay fixed. Move the name, daily ingredients and meal switches together.
/** @param {Pick<import('./types').Config, 'meals'|'dailyVariables'|'dayNames'>} builder */
function swappedConfigurations(builder, a, b) {
  const meals = builder.meals.map(meal => {
    const off = meal.disabledDays || [];
    if (off.includes(a) === off.includes(b)) return meal;
    return { ...meal, disabledDays: off.map(day => day === a ? b : day === b ? a : day) };
  });
  return {
    meals,
    dayNames: { ...builder.dayNames, [a]: builder.dayNames?.[b] || '', [b]: builder.dayNames?.[a] || '' },
    dailyVariables: { ...builder.dailyVariables, [a]: builder.dailyVariables[b] || [], [b]: builder.dailyVariables[a] || [] }
  };
}

module.exports = { withoutConfiguration, newConfigurationId, swappedConfigurations, WEEKDAYS, isDayKey, dayKeys, automaticName, configurationNames, labelPlan, activeMealsForDay, isMealActiveOnDay };
