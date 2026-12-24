import { NextResponse } from 'next/server';
import { isAuthenticated } from '@/lib/auth';
import { dbConnect, WhatsAppState } from '@/lib/db';
import { normalizePhone } from '@/lib/whatsapp-pairing';

export async function POST(req: Request) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await req.json().catch(() => null);
  const phone = normalizePhone(body?.phone);
  if (!phone) {
    return NextResponse.json({ error: 'Enter a valid phone number including the country code.' }, { status: 400 });
  }

  try {
    await dbConnect();
    const pairing = { requestId: crypto.randomUUID(), phone, expiresAt: new Date(Date.now() + 45_000) };
    const result = await WhatsAppState.updateOne(
      {
        status: 'qr_code', resetRequestedAt: null,
        $or: [{ pairing: null }, { 'pairing.failed': true }, { 'pairing.expiresAt': { $lte: new Date() } }]
      },
      { $set: { pairing } }
    );
    if (!result.matchedCount) {
      return NextResponse.json({ error: 'Wait for WhatsApp to be ready or cancel the current pairing request.' }, { status: 409 });
    }
    return NextResponse.json({ requestId: pairing.requestId, expiresAt: pairing.expiresAt }, { status: 202 });
  } catch {
    return NextResponse.json({ error: 'Could not request a code. Please try again.' }, { status: 503 });
  }
}

export async function DELETE(req: Request) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await req.json().catch(() => null);
  if (typeof body?.requestId !== 'string' || !body.requestId) {
    return NextResponse.json({ error: 'Missing pairing request.' }, { status: 400 });
  }

  try {
    await dbConnect();
    await WhatsAppState.updateOne(
      { status: 'qr_code', 'pairing.requestId': body.requestId },
      { $unset: { pairing: 1 } }
    );
    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: 'Could not cancel linking. Please try again.' }, { status: 503 });
  }
}
