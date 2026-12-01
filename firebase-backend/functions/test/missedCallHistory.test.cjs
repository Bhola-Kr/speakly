const assert = require('node:assert/strict');
const { test } = require('node:test');
const admin = require('firebase-admin');
const { recordMissedCallHistory } = require('../lib/missedCallHistory.js');

admin.initializeApp({ databaseURL: 'https://missed-call-test.firebaseio.com' });

const hostUid = 'host';
const callerUid = 'caller';
const callId = '-0123456789012345678';
const time = '2026-12-01T10:01:00Z';
const requestedAt = Date.parse('2026-12-01T10:00:00Z');
const room = {
  currentCallId: callId,
  status: 'ringing',
  callRequestedAt: requestedAt,
  callRatePerMinute: 5,
  male: { uid: callerUid, name: 'Caller', avatarId: 1 },
  female: { uid: hostUid, name: 'Host', avatarId: 2 },
};

function run(before, after) {
  return recordMissedCallHistory.run({
    params: { hostUid },
    time,
    data: { before: { val: () => before }, after: { val: () => after } },
  });
}

function mockHistory(t, records = new Map()) {
  t.mock.method(admin.database(), 'ref', path => {
    assert.equal(path, 'speakly/callHistory');
    return {
      child: key => ({
        async transaction(update) {
          const next = update(records.get(key) ?? null);
          if (next !== undefined) records.set(key, next);
        },
      }),
    };
  });
  return records;
}

test('records unanswered calling and ringing attempts in both histories', async t => {
  const records = mockHistory(t);
  const expected = {
    callId,
    startedAt: requestedAt,
    endedAt: Date.parse(time),
    duration: 0,
    amount: 0,
    callRatePerMinute: 5,
    status: 'Missed',
    maleInfo: room.male,
    femaleInfo: room.female,
  };

  const transitions = [
    [{ ...room, status: 'calling' }, { ...room, status: 'men_rejected' }],
    [room, { ...room, status: 'men_rejected' }],
    [room, { ...room, status: 'rejected' }],
    [room, { status: 'offline', currentCallId: '' }],
  ];
  for (const [before, after] of transitions) {
    records.clear();
    await run(before, after);
    assert.deepEqual(records, new Map([
      [`${hostUid}/${callId}`, expected],
      [`${callerUid}/${callId}`, expected],
    ]));
  }
});

test('ignores pending updates, answered calls, and admin calls', async t => {
  const records = mockHistory(t);
  await run({ ...room, status: 'calling' }, room);
  await run(room, { ...room, alertedCallId: callId });
  await run(room, { ...room, status: 'accepted' });
  await run(room, { ...room, status: 'active' });
  await run({ ...room, status: 'accepted' }, { ...room, status: 'ended' });
  await run({ ...room, adminCall: true }, { ...room, status: 'men_rejected' });
  assert.equal(records.size, 0);
});

test('a retry fills in missing history and preserves an archived entry', async t => {
  const hostKey = `${hostUid}/${callId}`;
  const archived = { status: 'Missed', archivedAt: Date.parse(time) + 1 };
  const records = mockHistory(t, new Map([[hostKey, archived]]));
  const after = { ...room, status: 'men_rejected' };
  await run(room, after);
  await run(room, after);
  assert.strictEqual(records.get(hostKey), archived);
  assert.equal(records.get(`${callerUid}/${callId}`).status, 'Missed');
  assert.equal(records.size, 2);
});
