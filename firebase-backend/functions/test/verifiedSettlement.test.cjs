const assert = require('node:assert/strict');
const { test } = require('node:test');
const admin = require('firebase-admin');
const { logger } = require('firebase-functions');
const secrets = require('../lib/secrets.js');
const compensation = require('../lib/expertCompensation.js');
const { chargeVerifiedCall, markVerifiedCallEnded } = require('../lib/verifiedCalls.js');

const SESSIONS = 'speakly/verifiedRtcCalls';
const CALL_ID = '12345678901234567890';
const WALLET = 'speakly/users/caller/wallet';
const HOST = 'speakly/users/host';

test('hangup prorates an existing prepaid minute and retries without another refund or credit', async t => {
  t.mock.method(secrets, 'verifiedCallsEnabled', () => true);
  t.mock.method(logger, 'info', () => {});
  const app = admin.initializeApp({ databaseURL: 'https://demo-speakly.firebaseio.com' });
  t.after(() => app.delete());
  const now = Date.now();
  const start = now - 150_000;
  const sessionPath = `${SESSIONS}/${CALL_ID}`;
  const session = {
    caller: { uid: 'caller' },
    host: { uid: 'host' },
    callerRtcUid: 11,
    hostRtcUid: 22,
    callerRatePaise: 500,
    hostRatePaise: 100,
    expiresAt: now + 100_000,
    closedAt: start + 23_000,
  };
  const data = new Map([
    [sessionPath, session],
    [WALLET, { verifiedCallDebits: { [CALL_ID]: { entries: {
      [start]: { at: start, cashPaise: 0, totalPaise: 500 },
    } } } }],
    [HOST, { isExpert: true }],
  ]);
  let failFinalWrite = true;
  t.mock.method(admin.database(), 'ref', path => {
    return {
      async transaction(update) {
        const next = update(data.get(path) ?? null);
        if (next !== undefined) data.set(path, next);
        return { committed: next !== undefined, snapshot: { val: () => data.get(path) } };
      },
      async update(updates) {
        if (path === sessionPath) {
          if (failFinalWrite) throw new Error('Temporary write failure');
          data.set(path, { ...data.get(path), ...updates });
        } else {
          for (const [key, value] of Object.entries(updates)) data.set(key, value);
        }
      },
    };
  });

  await assert.rejects(markVerifiedCallEnded(CALL_ID, 'caller'), /Temporary write failure/);
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 0.38);
  assert.equal(data.get(WALLET).balance, 3.08);
  assert.equal(data.get(sessionPath).finishedAt, undefined);

  failFinalWrite = false;
  await markVerifiedCallEnded(CALL_ID, 'host');
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 0.38);
  assert.equal(data.get(WALLET).balance, 3.08);
  assert.equal(data.get(`speakly/callHistory/caller/${CALL_ID}/amount`), 1.92);
  assert.equal(data.get(`speakly/callHistory/host/${CALL_ID}/amount`), 1.92);
  assert.ok(data.get(sessionPath).finishedAt);
});

test('bills elapsed time and the final partial interval at independent rates', async t => {
  t.mock.method(secrets, 'getVerifiedAgoraConfig', () => ({}));
  t.mock.method(secrets, 'verifiedCallsEnabled', () => true);
  t.mock.method(compensation, 'authenticatedUid', async () => 'caller');
  t.mock.method(logger, 'info', () => {});
  const app = admin.initializeApp({ databaseURL: 'https://demo-speakly.firebaseio.com' });
  t.after(() => app.delete());
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const sessionPath = `${SESSIONS}/${CALL_ID}`;
  const roomPath = 'speakly/rooms/host';
  const data = new Map([
    [sessionPath, {
      caller: { uid: 'caller' },
      host: { uid: 'host' },
      callerRatePaise: 300,
      hostRatePaise: 600,
      expiresAt: start + 3_600_000,
    }],
    [WALLET, { balance: 2, paidBalance: 1 }],
    [HOST, { isExpert: true }],
    [roomPath, {
      currentCallId: CALL_ID,
      status: 'active',
      male: { uid: 'caller' },
      female: { uid: 'host' },
    }],
  ]);
  t.mock.method(admin.database(), 'ref', path => ({
    async once() {
      return { val: () => data.get(path) };
    },
    async transaction(update) {
      const next = update(data.get(path) ?? null);
      if (next !== undefined) data.set(path, next);
      return { committed: next !== undefined, snapshot: { val: () => data.get(path) } };
    },
    async update(updates) {
      if (path) data.set(path, { ...data.get(path), ...updates });
      else for (const [key, value] of Object.entries(updates)) data.set(key, value);
    },
  }));
  const checkBilling = (callId = CALL_ID) => chargeVerifiedCall(
    { params: { callId } },
    { json: body => body },
  );

  assert.deepEqual(await checkBilling(), { charged: true });
  assert.equal(data.get(WALLET).balance, 2);
  now += 20_000;
  assert.deepEqual(await checkBilling(), { charged: true });
  assert.deepEqual(await checkBilling(), { charged: true });
  assert.equal(data.get(WALLET).balance, 1);
  assert.equal(data.get(WALLET).paidBalance, 1);
  now += 10_000;
  await markVerifiedCallEnded(CALL_ID, 'host');
  assert.equal(data.get(WALLET).balance, 0.5);
  assert.equal(data.get(WALLET).paidBalance, 0.5);
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 3);
  assert.equal(data.get(`speakly/callHistory/caller/${CALL_ID}/amount`), 1.5);
  assert.equal(data.get(`speakly/callHistory/caller/${CALL_ID}/duration`), 30_000);

  const nextCallId = 'abcdefghijklmnopqrst';
  data.set(`${SESSIONS}/${nextCallId}`, {
    ...data.get(sessionPath),
    closedAt: undefined,
    finishedAt: undefined,
  });
  data.set(roomPath, { ...data.get(roomPath), currentCallId: nextCallId });
  data.set(WALLET, { ...data.get(WALLET), balance: 0.02, paidBalance: 0.02 });
  assert.deepEqual(await checkBilling(nextCallId), { charged: true });
  now += 5_000;
  assert.deepEqual(await checkBilling(nextCallId), { charged: false });
  assert.equal(data.get(WALLET).balance, 0);
  now += 5_000;
  await markVerifiedCallEnded(nextCallId, 'caller');
  assert.equal(data.get(`speakly/callHistory/caller/${nextCallId}/amount`), 0.02);
  assert.equal(data.get(`speakly/callHistory/caller/${nextCallId}/duration`), 499);
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 3.05);
});
