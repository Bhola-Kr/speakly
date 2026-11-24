const assert = require('node:assert/strict');
const { test } = require('node:test');
const admin = require('firebase-admin');
const { logger } = require('firebase-functions');
const secrets = require('../lib/secrets.js');
const { markVerifiedCallEnded } = require('../lib/verifiedCalls.js');

const SESSIONS = 'speakly/verifiedRtcCalls';
const CALL_ID = '12345678901234567890';
const WALLET = 'speakly/users/caller/wallet';
const HOST = 'speakly/users/host';

test('hangup credits a promo-funded debit without RTC events and retries without double credit', async t => {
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
    closedAt: start + 60_000,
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
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 1);
  assert.equal(data.get(sessionPath).finishedAt, undefined);

  failFinalWrite = false;
  await markVerifiedCallEnded(CALL_ID, 'host');
  assert.equal(data.get(HOST).expertEarnings.verifiedAvailable, 1);
  assert.equal(data.get(`speakly/callHistory/caller/${CALL_ID}/amount`), 5);
  assert.equal(data.get(`speakly/callHistory/host/${CALL_ID}/amount`), 5);
  assert.ok(data.get(sessionPath).finishedAt);
});
