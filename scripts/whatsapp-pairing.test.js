const test = require('node:test');
const assert = require('node:assert/strict');
const { createPairingPoll, normalizePhone } = require('../src/lib/whatsapp-pairing');

test('phone linking accepts formatted international numbers and rejects invalid input', () => {
  assert.equal(normalizePhone(' +1 (202) 555-0108 '), '12025550108');
  assert.equal(normalizePhone('919876543210'), '919876543210');
  for (const invalid of [null, 12025550108, '', '0123456789', '+123', '+1234567890123456', '1+2025550108', '1234567ext']) {
    assert.equal(normalizePhone(invalid), null);
  }
});

function setup() {
  const state = { pairing: { requestId: 'one', phone: '12025550108', expiresAt: new Date(Date.now() + 45000) } };
  const calls = [];
  const client = {
    async requestPairingCode(phone) { calls.push(phone); return 'ABCD1234'; },
    async cancelPairingCode() { calls.push('cancel'); }
  };
  const model = {
    findOne: () => ({ select: () => ({ lean: async () => structuredClone(state) }) }),
    async updateOne(filter, update) {
      if (filter['pairing.requestId'] !== state.pairing?.requestId ||
          (filter['pairing.phone'] && filter['pairing.phone'] !== state.pairing.phone)) {
        return { matchedCount: 0 };
      }
      if (update.$unset?.['pairing.phone']) delete state.pairing.phone;
      for (const [key, value] of Object.entries(update.$set)) {
        if (key.startsWith('pairing.')) state.pairing[key.slice(8)] = value;
        else state[key] = value;
      }
      return { matchedCount: 1 };
    }
  };
  const poll = createPairingPoll(model, client, () => true);
  return { state, calls, client, poll, model };
}

test('only one worker requests the code, drops the phone and cancels on expiry', async () => {
  const { state, calls, poll, client, model } = setup();
  const secondPoll = createPairingPoll(model, client, () => true);
  await Promise.all([poll(), secondPoll()]);
  await poll();
  assert.deepEqual(calls, ['12025550108']);
  assert.equal(state.pairing.phone, undefined);
  assert.equal(state.pairing.code, 'ABCD1234');
  state.pairing.expiresAt = new Date(0);
  await poll();
  assert.deepEqual(calls, ['12025550108', 'cancel']);
  assert.equal(state.pairing.code, undefined);
  assert.equal(state.pairing.failed, true);
});

test('switching to QR cancels phone pairing without another notification', async () => {
  const { state, calls, poll } = setup();
  await poll();
  delete state.pairing;
  await poll();
  await poll();
  assert.deepEqual(calls, ['12025550108', 'cancel']);
});

test('a late response cannot overwrite a replacement request', async () => {
  const { state, calls, client, poll } = setup();
  client.requestPairingCode = async () => {
    state.pairing = { ...state.pairing, requestId: 'two', phone: '12025550109' };
    return 'ABCD1234';
  };
  await poll();
  assert.deepEqual(calls, ['cancel']);
  assert.equal(state.pairing.requestId, 'two');
  assert.equal(state.pairing.code, undefined);
});

test('invalid code responses clear the number and restore QR linking', async () => {
  const { state, calls, client, poll } = setup();
  client.requestPairingCode = async () => null;
  await poll();
  assert.equal(state.pairing.failed, true);
  assert.equal(state.pairing.phone, undefined);
  assert.deepEqual(calls, ['cancel']);
});
