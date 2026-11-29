import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import {
  authenticatedCallRoute,
  callIdIsValid,
  isTerminalVerifiedRoom,
  markVerifiedCallEnded,
} from './verifiedCalls.js';

const DATA_ROOT = 'speakly';
const STALE_CALL_GRACE_MS = 75 * 1000;
const CALL_IDLE_TIMEOUT_MS = 120 * 1000;

const timestamp = (value: unknown) => {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const latestProgress = (room: any, now: number) =>
  [timestamp(room.updatedAt), timestamp(room.callStartedAt)].find(
    time => time > 0 && time <= now + CALL_IDLE_TIMEOUT_MS,
  ) || 0;

export const isDatabaseKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  Buffer.byteLength(value) <= 768 &&
  [...value].every(character => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127 && !'.#$[]/'.includes(character);
  });

const hasCallParticipants = (room: any, expertUid: string) =>
  isDatabaseKey(room.currentCallId) &&
  isDatabaseKey(room.male?.uid) &&
  room.male.uid !== expertUid &&
  room.female?.uid === expertUid;

export const finalizeEndedCall = async (expertUid: string, endedRoom: any) => {
  const callId = String(endedRoom.currentCallId || '');
  const database = admin.database();
  const roomRef = database.ref(`${DATA_ROOT}/rooms/${expertUid}`);
  const currentRoom = (await roomRef.once('value')).val();
  if (
    currentRoom?.status === 'ended' &&
    currentRoom.currentCallId === endedRoom.currentCallId &&
    currentRoom.female?.uid === expertUid
  ) {
    await database
      .ref(`${DATA_ROOT}/users/${expertUid}/profile/status`)
      .transaction(status => {
        if (status === null) return null;
        return status === 'busy' || status === 'active' ? 'online' : undefined;
      })
      .catch(error =>
        logger.warn('Unable to restore host status after call', {
          callId,
          error,
        }),
      );
  }
  const validCall = hasCallParticipants(endedRoom, expertUid);
  if (validCall) await markVerifiedCallEnded(callId, expertUid);
  await roomRef.transaction((current: any) => {
    if (current === null) return null;
    if (
      !current ||
      current.status !== 'ended' ||
      current.currentCallId !== endedRoom.currentCallId
    ) {
      return;
    }
    return {
      ...current,
      status: current.female?.uid === expertUid ? 'waiting' : 'offline',
      currentCallId: '',
      adminCall: null,
      male: null,
      callStartedAt: null,
      chargedAmount: null,
      billingUpdatedAt: null,
      callSettled: null,
      updatedAt: Date.now(),
    };
  });
  if (validCall) {
    await database.ref(`${DATA_ROOT}/callPresence/${callId}`).remove();
  }
};

export async function endVerifiedCallRoom(
  callId: string,
  expertUid: string,
  callerUid: string,
) {
  const result = await admin
    .database()
    .ref(`${DATA_ROOT}/rooms/${expertUid}`)
    .transaction(room => {
      if (room === null) return null;
      if (
        room.currentCallId !== callId ||
        room.female?.uid !== expertUid ||
        room.male?.uid !== callerUid ||
        !['accepted', 'active'].includes(room.status)
      ) {
        return undefined;
      }
      return { ...room, status: 'ended', callSettled: false, updatedAt: Date.now() };
    });
  const room = result.snapshot.val();
  if (
    room?.status === 'ended' &&
    room.currentCallId === callId &&
    room.female?.uid === expertUid &&
    room.male?.uid === callerUid
  ) {
    const wait = Math.min(1000, Number(room.updatedAt) + 1000 - Date.now());
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    await finalizeEndedCall(expertUid, room);
  }
}

export const closeVerifiedCall = authenticatedCallRoute(async (req, res, uid) => {
  const callId = req.params.callId;
  if (!callIdIsValid(callId)) {
    return res.status(400).json({ success: false, message: 'Invalid call' });
  }
  const session = await markVerifiedCallEnded(callId, uid);
  if (session) await endVerifiedCallRoom(callId, session.host.uid, session.caller.uid);
  return res.json({ success: true });
});

export const cleanupStaleCalls = onSchedule(
  {
    schedule: 'every 1 minutes',
    timeZone: 'Asia/Kolkata',
    timeoutSeconds: 120,
  },
  async () => {
    const now = Date.now();
    const roomsSnapshot = await admin
      .database()
      .ref(`${DATA_ROOT}/rooms`)
      .once('value');

    const roomsToProcess = Object.entries(roomsSnapshot.val() || {}).filter(
      ([, room]: [string, any]) =>
        ['calling', 'ringing', 'accepted', 'active'].includes(room?.status) ||
        (room?.status === 'ended' && room?.callSettled === false),
    );

    for (const [expertUid, value] of roomsToProcess) {
      const room: any = value;
      const callId = String(room.currentCallId || '');
      try {
        let endedRoom: any = room;
        let endedAt = timestamp(room.updatedAt) || now;
        if (room.status === 'ended' && now - endedAt < 1000) continue;
        const roomRef = admin.database().ref(`${DATA_ROOT}/rooms/${expertUid}`);
        if (room.status !== 'ended') {
          const valid = hasCallParticipants(room, expertUid);
          const progress = latestProgress(room, now);
          const idleMs = now - progress;
          const terminal = await isTerminalVerifiedRoom(
            callId,
            expertUid,
            room.agora?.channelName,
            now,
          );
          if (!terminal && valid && idleMs <= CALL_IDLE_TIMEOUT_MS) {
            if (room.status !== 'active') continue;
            if (idleMs <= STALE_CALL_GRACE_MS) continue;
            const presence = await admin
              .database()
              .ref(`${DATA_ROOT}/callPresence/${callId}`)
              .once('value');
            if (
              presence.child(room.male.uid).val() === true &&
              presence.child(expertUid).val() === true
            ) {
              continue;
            }
          }

          endedAt = Date.now();
          const endedTransaction = await roomRef.transaction((current: any) => {
            if (current === null) return null;
            if (
              !current ||
              current.status !== room.status ||
              current.currentCallId !== room.currentCallId ||
              (!terminal &&
                hasCallParticipants(current, expertUid) &&
                (!valid || latestProgress(current, now) !== progress))
            ) {
              return;
            }
            return {
              ...current,
              status: 'ended',
              callSettled: false,
              updatedAt: endedAt,
            };
          });
          if (!endedTransaction.committed) continue;
          endedRoom = endedTransaction.snapshot.val();
          if (!endedRoom) continue;
        }

        await finalizeEndedCall(expertUid, endedRoom);
      } catch (error) {
        logger.error('Unable to finalize stale call', { callId, error });
      }
    }
  },
);
