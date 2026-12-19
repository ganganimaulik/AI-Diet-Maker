/* eslint-disable @typescript-eslint/no-require-imports -- shared with the CommonJS worker */
const { compilePromptText } = require('./compile-prompt.js');
const { computeConfigHash } = require('./compute-config-hash.js');

// Older clients still send a compiled prompt. Only a custom, uncached run
// may supply its own text. Both cache inputs must use the same saved data.
function generationInput(config, day, library, body) {
  const cacheable = body.cacheable !== false;
  const prompt = cacheable
    ? compilePromptText(config, { mode: 'single', selectedDay: day, library })
    : body.prompt;
  return { prompt, cacheable, configHash: computeConfigHash(config, day, library) };
}

module.exports = { generationInput };
