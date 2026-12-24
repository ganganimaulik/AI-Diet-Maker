function normalizePhone(value) {
  if (typeof value !== 'string' || value.length > 30 || !/^\+?[\d ().-]+$/.test(value.trim())) return null;
  const digits = value.replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

// Only the worker owns the browser. Keep each request single-use, even if
// multiple workers briefly overlap during a deployment.
function createPairingPoll(WhatsAppState, client, canPair) {
  let busy = false;
  let activeId = null;

  async function cancel() {
    if (activeId && canPair()) await client.cancelPairingCode();
    activeId = null;
  }

  return async function poll() {
    if (busy || !canPair()) return;
    busy = true;
    try {
      const state = await WhatsAppState.findOne({ status: 'qr_code', resetRequestedAt: null })
        .select('pairing').lean();
      if (!state || !canPair()) return;
      const request = state.pairing;
      if (activeId && (activeId !== request?.requestId || request.failed)) await cancel();
      if (!request || request.failed) return;

      const { requestId, phone, expiresAt } = request;
      const filter = { status: 'qr_code', 'pairing.requestId': requestId };
      const failure = { $set: { pairing: { requestId, failed: true, expiresAt: new Date() } } };
      if (expiresAt <= new Date()) {
        await WhatsAppState.updateOne(filter, failure);
        await cancel();
        return;
      }
      if (!phone || !canPair()) return;

      const claim = await WhatsAppState.updateOne(
        { ...filter, 'pairing.phone': phone },
        { $unset: { 'pairing.phone': 1 }, $set: { qr: '' } }
      );
      if (!claim.matchedCount || !canPair()) return;
      activeId = requestId;
      // The library starts its renewal timer before the first code arrives.
      const codeDeadline = new Date(Date.now() + 150_000);
      let timer;
      let code;
      try {
        // whatsapp-web.js renews codes automatically. Cancel before renewal
        // so an abandoned dashboard never keeps requesting notifications.
        code = await Promise.race([
          client.requestPairingCode(phone, true, 180_000),
          new Promise((_, reject) => { timer = setTimeout(reject, 30_000); })
        ]);
      } catch {
        // Provider errors may contain the phone number.
        console.warn('WhatsApp pairing code request failed.');
      } finally {
        clearTimeout(timer);
      }
      if (!canPair()) return;
      if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/i.test(code) || expiresAt <= new Date()) {
        await WhatsAppState.updateOne(filter, failure);
        await cancel();
        return;
      }
      const saved = await WhatsAppState.updateOne(filter, {
        $set: { 'pairing.code': code, 'pairing.expiresAt': codeDeadline }
      });
      if (!saved.matchedCount) await cancel();
    } catch {
      console.warn('Could not synchronize WhatsApp phone linking. Retrying.');
    } finally {
      busy = false;
    }
  };
}

module.exports = { normalizePhone, createPairingPoll };
