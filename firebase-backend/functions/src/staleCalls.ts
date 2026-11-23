import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { creditExpertEarningsForCall } from './expertCompensation.js';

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

const normalizeRate = (value: unknown) => {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? rate : 5;
};

export const finalizeEndedCall = async (
  expertUid: string,
  endedRoom: any,
  endedAt: number,
) => {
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
  if (validCall) {
    const rate = normalizeRate(endedRoom.callRatePerMinute);
    const recordedAmount = Number(endedRoom.chargedAmount || 0);
    const amount = Number.isFinite(recordedAmount)
      ? Math.floor(Math.max(0, recordedAmount) / rate) * rate
      : 0;
    const history = {
      callId,
      startedAt:
        timestamp(endedRoom.callStartedAt) ||
        timestamp(endedRoom.callRequestedAt) ||
        endedAt,
      endedAt,
      duration: (amount / rate) * 60 * 1000,
      amount,
      callRatePerMinute: rate,
      status: amount > 0 ? 'Completed' : 'Missed',
      maleInfo: endedRoom.male,
      femaleInfo: endedRoom.female,
    };

    const historyUpdates: Record<string, unknown> = {};
    for (const uid of [endedRoom.male.uid, expertUid]) {
      for (const [field, value] of Object.entries(history)) {
        historyUpdates[`${DATA_ROOT}/callHistory/${uid}/${callId}/${field}`] =
          value;
      }
    }
    await database.ref().update(historyUpdates);
    await creditExpertEarningsForCall(callId, history);
  }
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
      male: null,
      callStartedAt: null,
      chargedAmount: null,
      callSettled: null,
      updatedAt: Date.now(),
    };
  });
  if (validCall) {
    await database.ref(`${DATA_ROOT}/callPresence/${callId}`).remove();
  }
};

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
        room?.status === 'active' ||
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
        if (room.status === 'active') {
          const valid = hasCallParticipants(room, expertUid);
          const progress = latestProgress(room, now);
          const idleMs = now - progress;
          if (valid && idleMs <= CALL_IDLE_TIMEOUT_MS) {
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
              current.status !== 'active' ||
              current.currentCallId !== room.currentCallId ||
              (hasCallParticipants(current, expertUid) &&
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

        await finalizeEndedCall(expertUid, endedRoom, endedAt);
      } catch (error) {
        logger.error('Unable to finalize stale call', { callId, error });
      }
    }
  },
);
