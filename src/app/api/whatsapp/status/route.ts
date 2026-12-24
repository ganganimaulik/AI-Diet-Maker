import { NextResponse } from 'next/server';
import { dbConnect, Config, WhatsAppState, Scheduler } from '@/lib/db';
import { isAuthenticated } from '@/lib/auth';

import { validateWeeklyPlan } from '@/lib/weekly-plan';

export async function GET() {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await dbConnect();

    let state = await WhatsAppState.findOne().select('+pairing');
    if (!state) {
      state = await WhatsAppState.create({
        status: 'disconnected',
        qr: '',
        connectedPhone: '',
        connectedName: '',
      });
    }

    let scheduler = await Scheduler.findOne();
    if (!scheduler) {
      scheduler = await Scheduler.create({
        isEnabled: false,
        targetTime: '14:00',
        timezone: 'Asia/Kolkata',
        recipientType: 'contact',
        recipientId: '',
        recipientName: '',
        userRecipientType: 'contact',
        userRecipientId: '',
        userRecipientName: '',
        lastSentDate: '',
        lastSentTime: '',
        lastError: '',
        retryCount: 0,
        nextRetryTime: 0,
      });
    }

    // Check the WhatsApp worker health: it runs in Docker on an Oracle Cloud
    // Always-Free VM, and we ping its health endpoint directly.
    let workerStatus = 'UNREACHABLE';
    let workerDetails: { hardware: string; sdk: string } | null = null;

    const workerUrl = process.env.WORKER_URL || 'http://158.101.23.222:7860';
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), 4000); // 4s timeout

      const workerRes = await fetch(`${workerUrl}/`, { signal: controller.signal });
      clearTimeout(id);

      if (workerRes.ok) {
        const workerData = await workerRes.json();
        workerStatus = workerData?.status === 'online' ? 'RUNNING' : 'DOWN';
        workerDetails = { hardware: 'Oracle Cloud Always-Free · Phoenix', sdk: 'Docker' };
      } else {
        workerStatus = `HTTP_ERROR_${workerRes.status}`;
      }
    } catch (err) {
      console.error('Error fetching worker status:', err);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      workerStatus = isAbort ? 'TIMEOUT' : 'UNREACHABLE';
    }

    const { status, qr, connectedPhone, connectedName, pairing } = state;
    const active = status === 'qr_code' && pairing && !pairing.failed && pairing.expiresAt > new Date();
    return NextResponse.json({
      state: {
        status, qr: active ? '' : qr, connectedPhone, connectedName,
        pairing: status === 'qr_code' && pairing ? {
          requestId: pairing.requestId,
          expiresAt: pairing.expiresAt,
          code: active ? pairing.code : undefined,
          failed: !active
        } : undefined
      },
      scheduler, workerStatus, workerDetails
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('Error fetching WhatsApp status:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const {
      weeklyPlan,
      isEnabled,
      targetTime,
      timezone,
      recipientType,
      recipientId,
      recipientName,
      userRecipientType,
      userRecipientId,
      userRecipientName
    } = await req.json();
    await dbConnect();

    if (weeklyPlan !== undefined) {
      const config = await Config.findOne().select('dailyVariables deletedWeekdays').lean();
      try {
        validateWeeklyPlan(weeklyPlan, config);
      } catch (error) {
        return NextResponse.json({ error: (error as Error).message }, { status: 400 });
      }
    }

    const updatedScheduler = await Scheduler.findOneAndUpdate(
      {},
      {
        $set: {
          ...(weeklyPlan !== undefined && { weeklyPlan }),
          isEnabled,
          targetTime,
          timezone,
          recipientType,
          recipientId,
          recipientName,
          userRecipientType,
          userRecipientId,
          userRecipientName,
        },
      },
      { upsert: true, new: true }
    );

    return NextResponse.json({ success: true, scheduler: updatedScheduler });
  } catch (error) {
    console.error('Error updating scheduler settings:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
