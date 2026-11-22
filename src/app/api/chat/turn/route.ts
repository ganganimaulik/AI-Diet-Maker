import { NextResponse } from 'next/server';
import { isAuthenticated } from '@/lib/auth';
import { dbConnect, ChatThread, ChatTurn, type IChatMessage } from '@/lib/db';
import { failStaleTurns, isActiveStatus, requestCancelTurn } from '@/lib/chat-turns';
import { serializeMessage, serializeTurn } from '@/lib/chat-serialize';

/** The answer a turn has stored in its thread so far, if any. */
async function findAnswer(threadId: string, turnId: string): Promise<IChatMessage | null> {
  const thread = await ChatThread.findOne({ threadId }, { messages: { $elemMatch: { turnId } } }).lean();
  return thread?.messages?.[0] || null;
}

/**
 * GET /api/chat/turn?turnId=x
 * An assistant turn's progress, as the worker last wrote it: the answer so
 * far, its lookups and the drafts it has stored. Once the turn has ended,
 * `message` is its answer as stored in the thread (null when a stopped turn
 * drafted nothing, so stored nothing).
 */
export async function GET(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const turnId = new URL(req.url).searchParams.get('turnId');
    if (!turnId) return NextResponse.json({ error: 'turnId is required.' }, { status: 400 });

    await dbConnect();
    await failStaleTurns(ChatTurn, ChatThread).catch((error: unknown) => {
      console.error('Error failing stale chat turns:', error);
    });

    const turn = await ChatTurn.findOne({ turnId }).lean();
    if (!turn) return NextResponse.json({ error: 'That answer no longer exists.' }, { status: 404 });

    const answer = await findAnswer(turn.threadId, turnId);
    return NextResponse.json(
      {
        turn: serializeTurn(turn, answer),
        message: !isActiveStatus(turn.status) && answer ? serializeMessage(answer) : null
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Error reading a chat turn:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/chat/turn?turnId=x
 * Stop: a queued turn is cancelled at once; a running one is flagged and the
 * worker ends it within about a second. Keep polling to see it end.
 */
export async function DELETE(req: Request) {
  try {
    if (!(await isAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const turnId = new URL(req.url).searchParams.get('turnId');
    if (!turnId) return NextResponse.json({ error: 'turnId is required.' }, { status: 400 });

    await dbConnect();
    const turn = await requestCancelTurn(ChatTurn, turnId);
    return NextResponse.json({ stopping: !!turn });
  } catch (error) {
    console.error('Error stopping a chat turn:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
