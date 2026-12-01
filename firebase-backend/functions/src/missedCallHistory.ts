import * as admin from 'firebase-admin';
import { onValueWritten } from 'firebase-functions/v2/database';
import { FIREBASE_DATABASE_URL } from './secrets.js';
import { isDatabaseKey } from './staleCalls.js';
import { callIdIsValid } from './verifiedCalls.js';

const pendingStatuses = ['calling', 'ringing'];
const answeredStatuses = ['accepted', 'active'];

export const recordMissedCallHistory = onValueWritten(
  {
    ref: '/speakly/rooms/{hostUid}',
    instance: new URL(FIREBASE_DATABASE_URL).hostname.split('.')[0],
    retry: true,
  },
  async event => {
    const { hostUid } = event.params;
    const before = event.data.before.val();
    if (!pendingStatuses.includes(before?.status) || before.adminCall === true) return;

    const callId = before.currentCallId;
    const callerUid = before.male?.uid;
    if (
      !callIdIsValid(callId) ||
      !isDatabaseKey(callerUid) ||
      callerUid === hostUid ||
      before.female?.uid !== hostUid
    ) return;

    const after = event.data.after.val();
    if (
      after?.currentCallId === callId &&
      (pendingStatuses.includes(after.status) || answeredStatuses.includes(after.status))
    ) return;

    const endedAt = Date.parse(event.time);
    const requestedAt = Number(before.callRequestedAt || before.createdAt);
    const rate = Number(before.callRatePerMinute);
    const history = {
      callId,
      startedAt: requestedAt > 0 ? Math.min(requestedAt, endedAt) : endedAt,
      endedAt,
      duration: 0,
      amount: 0,
      ...(Number.isFinite(rate) && rate > 0 ? { callRatePerMinute: rate } : {}),
      status: 'Missed',
      maleInfo: before.male,
      femaleInfo: before.female,
    };

    // A retry can run after legacy history has been saved or archived.
    const historyRef = admin.database().ref('speakly/callHistory');
    await Promise.all([hostUid, callerUid].map(uid =>
      historyRef.child(`${uid}/${callId}`).transaction(current =>
        current === null ? history : undefined,
      ),
    ));
  },
);
