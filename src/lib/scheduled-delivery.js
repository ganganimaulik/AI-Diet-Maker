// Keep progress independent of the overall lastSentDate and retry cooldown.
// A manual test never consumes a scheduled send or changes its checkpoints.
async function deliverMessages({ client, scheduler, windowKey, messages, checkpoint }) {
  const failures = [];
  for (const { role, recipient, text } of messages) {
    if (!recipient) continue;
    const field = role === 'cook' ? 'lastCookDelivery' : 'lastSelfDelivery';
    const key = JSON.stringify([windowKey, recipient]);
    if (windowKey && scheduler[field] === key) continue;
    try {
      await client.sendMessage(recipient, text);
      if (windowKey) await checkpoint(field, key);
    } catch (error) {
      failures.push(`${role}: ${error.message || String(error)}`);
    }
  }
  if (failures.length) throw new Error(failures.join(' | '));
}

module.exports = { deliverMessages };
