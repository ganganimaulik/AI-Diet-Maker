'use client';
/* eslint-disable @next/next/no-img-element */
import { useEffect, useState } from 'react';
import type { WhatsAppHook } from '@/hooks/useWhatsApp';
import type { WhatsAppStatus } from '@/lib/types';

interface WhatsAppConnectionCardProps {
  whatsappState: WhatsAppStatus;
  isResettingWhatsapp: boolean;
  onReset: () => void;
  updatePairing: WhatsAppHook['updatePairing'];
}

function LinkDevice({ whatsappState, updatePairing }: Pick<WhatsAppConnectionCardProps, 'whatsappState' | 'updatePairing'>) {
  const { pairing, qr } = whatsappState;
  const [usePhone, setUsePhone] = useState(false);
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expiredAt, setExpiredAt] = useState('');
  const expiresAt = pairing?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timeout = setTimeout(() => setExpiredAt(expiresAt), Date.parse(expiresAt) - Date.now());
    return () => clearTimeout(timeout);
  }, [expiresAt]);

  const failed = pairing && (pairing.failed || expiredAt === expiresAt);

  async function changeMethod(start: boolean) {
    setBusy(true);
    setError('');
    try {
      if (start) await updatePairing({ phone });
      else if (pairing) await updatePairing({ requestId: pairing.requestId });
      setUsePhone(start);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update WhatsApp linking. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (!usePhone && !pairing) {
    return (
      <div className="whatsapp-link">
        {qr ? (
          <>
            <p>Scan this QR code with WhatsApp on your phone.</p>
            <div className="whatsapp-qr-container">
              <img src={qr} alt="WhatsApp QR code" className="whatsapp-qr-img" />
            </div>
            <p className="note-text">The QR code refreshes automatically.</p>
          </>
        ) : <p role="status">Getting a new QR code…</p>}
        <button type="button" className="btn-secondary" onClick={() => setUsePhone(true)}>
          Link with phone number
        </button>
      </div>
    );
  }

  return (
    <div className="whatsapp-link">
      {pairing && !failed ? (
        <div role="status">
          {pairing.code ? (
            <>
              <p>Enter this code in WhatsApp on your phone.</p>
              <div className="whatsapp-link__code">{pairing.code.slice(0, 4)} {pairing.code.slice(4)}</div>
              <p>Open <strong>Linked devices → Link a device → Link with phone number instead</strong>.</p>
              <p className="note-text">Keep this code private. It expires shortly.</p>
            </>
          ) : 'Requesting your WhatsApp code…'}
        </div>
      ) : (
        <form onSubmit={event => { event.preventDefault(); changeMethod(true); }}>
          {failed && <p role="alert">The code expired or could not be generated. Check your number and try again.</p>}
          <label className="form-label" htmlFor="whatsapp-phone">WhatsApp number with country code</label>
          <input id="whatsapp-phone" className="form-input" type="tel" autoComplete="tel"
            placeholder="+91 98765 43210" required maxLength={30} value={phone} disabled={busy}
            onChange={event => { setPhone(event.target.value); setError(''); }} />
          <button type="submit" className="btn-primary" disabled={busy || !phone.trim()}>
            Get linking code
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => changeMethod(false)}>
        Use QR code instead
      </button>
    </div>
  );
}

export default function WhatsAppConnectionCard({ whatsappState, isResettingWhatsapp, onReset, updatePairing }: WhatsAppConnectionCardProps) {
  return (
    <section className="settings-group-card">
      <h3 className="settings-group-title">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ color: 'var(--accent-green)', marginRight: '0.25rem' }}>
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
        </svg>
        <span>WhatsApp Bot Connection</span>
        <span className={`whatsapp-status-badge ${whatsappState.status}`} style={{ marginLeft: 'auto' }}>
          {whatsappState.status === 'ready' && 'Ready'}
          {whatsappState.status === 'connecting' && 'Connecting'}
          {whatsappState.status === 'qr_code' && 'Link device'}
          {whatsappState.status === 'disconnected' && 'Offline'}
        </span>
      </h3>

      {whatsappState.status === 'qr_code' && (
        <LinkDevice whatsappState={whatsappState} updatePairing={updatePairing} />
      )}

      {whatsappState.status === 'ready' && (
        <div className="whatsapp-connected">
          <span style={{ fontSize: '1.75rem' }} aria-hidden="true">📱</span>
          <div style={{ minWidth: 0 }}>
            <div className="whatsapp-connected__name">{whatsappState.connectedName}</div>
            <div className="whatsapp-connected__phone">Number: {whatsappState.connectedPhone}</div>
          </div>
        </div>
      )}

      {whatsappState.status === 'disconnected' && (
        <p className="note-text" style={{ fontSize: '0.85rem', margin: '0.5rem 0' }}>
          The WhatsApp background worker is starting up. If this message remains after 30 seconds, please check the worker logs.
        </p>
      )}

      {whatsappState.status === 'connecting' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.5rem 0' }}>
          <div className="spinner" style={{ width: '18px', height: '18px', borderWidth: '2px' }}></div>
          <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Initializing WhatsApp Web session...</span>
        </div>
      )}

      <div className="card-footer-action">
        <button
          className="btn-secondary"
          style={{
            borderColor: 'rgba(244, 63, 94, 0.3)',
            color: '#fca5a5',
            background: 'rgba(244, 63, 94, 0.05)'
          }}
          disabled={isResettingWhatsapp}
          onClick={onReset}
        >
          {isResettingWhatsapp ? (
            <>
              <div className="spinner" style={{ width: '16px', height: '16px', borderWidth: '2px', borderTopColor: '#fca5a5' }}></div>
              Resetting Connection...
            </>
          ) : (
            <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
              </svg>
              Reset WhatsApp Connection
            </>
          )}
        </button>
        <p className="note-text" style={{ textAlign: 'center', marginTop: '0.5rem' }}>
          ⚠️ If you logged out from WhatsApp on your phone or need to switch accounts, use this reset button to clear the session and link a device again.
        </p>
      </div>
    </section>
  );
}
