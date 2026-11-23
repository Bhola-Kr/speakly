import type { Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import { authenticatedUid, requireAdmin } from './expertCompensation.js';
import { finalizeEndedCall, isDatabaseKey } from './staleCalls.js';

export const endCallForAdmin = async (req: Request, res: Response) => {
  const uid = await authenticatedUid(req).catch(() => null);
  if (!uid) {
    return res
      .status(401)
      .json({ success: false, message: 'Sign in required' });
  }

  try {
    await requireAdmin(uid);
    const roomId = String(req.params.roomId || '');
    const callId = String(req.params.callId || '');
    if (!isDatabaseKey(roomId) || !isDatabaseKey(callId)) {
      return res.status(400).json({ success: false, message: 'Invalid call' });
    }

    const roomRef = admin.database().ref(`speakly/rooms/${roomId}`);
    const endedAt = Date.now();
    const result = await roomRef.transaction(room => {
      if (room === null) return null;
      if (room?.status !== 'active' || room.currentCallId !== callId) {
        return;
      }
      return {
        ...room,
        status: 'ended',
        callSettled: false,
        updatedAt: endedAt,
      };
    });

    const room = result.snapshot.val();
    if (
      room?.status !== 'ended' ||
      room.currentCallId !== callId ||
      room.callSettled !== false
    ) {
      return res.json({ success: true, ended: false });
    }

    // Let both participants receive the terminal state before resetting the room.
    const terminatedAt = Number(room.updatedAt) || endedAt;
    const remainingWait = Math.min(1000, terminatedAt + 1000 - Date.now());
    if (remainingWait > 0) {
      await new Promise(resolve => setTimeout(resolve, remainingWait));
    }
    await finalizeEndedCall(roomId, room, terminatedAt).catch(error =>
      logger.error('Call ended but settlement needs retry', {
        roomId,
        callId,
        error,
      }),
    );
    return res.json({ success: true, ended: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'FORBIDDEN') {
      return res
        .status(403)
        .json({ success: false, message: 'Admin access required' });
    }
    logger.error('Unable to end call for admin', error);
    return res.status(500).json({
      success: false,
      message:
        'Unable to confirm that the call ended. Check the Active Calls list.',
    });
  }
};
