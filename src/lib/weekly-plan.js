/* eslint-disable @typescript-eslint/no-require-imports -- shared with the CommonJS worker */
const { WEEKDAYS, dayKeys } = require('./configurations.js');

function validateEntry(entry, keys, day) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).some(key => key !== 'dietId' && key !== 'calories')) {
    throw new Error(`Invalid schedule for ${day}.`);
  }
  if (entry.dietId !== undefined && !keys.includes(entry.dietId)) {
    throw new Error(`Choose an available saved diet for ${day}.`);
  }
  if (entry.calories !== undefined && (!Number.isSafeInteger(entry.calories) || entry.calories <= 0)) {
    throw new Error(`Enter a positive whole number of calories for ${day} or leave it blank.`);
  }
}

function validateWeeklyPlan(plan, config) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Invalid weekly plan.');
  const keys = dayKeys(config);
  for (const [day, entry] of Object.entries(plan)) {
    if (!WEEKDAYS.includes(day)) throw new Error('Invalid weekday.');
    validateEntry(entry, keys, day);
  }
}

// Advance the local weekday directly so daylight saving changes cannot skip a day.
function deliveryDay(now, timeZone) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(now).toUpperCase();
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(now);
  const isTomorrow = Number(hour) >= 14;
  return { isTomorrow, day: WEEKDAYS[(WEEKDAYS.indexOf(weekday) + Number(isTomorrow)) % 7] };
}

function scheduledDiet(config, plan, day) {
  const row = plan instanceof Map ? plan.get(day) : plan?.[day];
  const entry = row?.toObject ? row.toObject() : row ?? {};
  validateEntry(entry, dayKeys(config), day);
  const dietId = entry.dietId ?? day;
  if (entry.calories === undefined || entry.calories === config.global.dailyCalorieTarget) {
    return { config, dietId, cacheKey: dietId };
  }
  // Keep the builder's current plan and verification intact for its normal target.
  const base = config.toObject ? config.toObject() : config;
  return {
    config: { ...base, global: { ...base.global, dailyCalorieTarget: entry.calories } },
    dietId,
    cacheKey: `WHATSAPP_${day}_${dietId}`
  };
}

module.exports = { validateWeeklyPlan, deliveryDay, scheduledDiet };
