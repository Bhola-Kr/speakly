const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { beforeEach, test } = require('node:test');
const admin = require('firebase-admin');
const { logger } = require('firebase-functions');
const secrets = require('../lib/secrets.js');
const { verifyAgoraCallback } = require('../lib/verifiedCalls.js');

const secret = 'local-agora-test-secret';
beforeEach(t => {
  t.mock.method(secrets, 'getAgoraRtcWebhookSecret', () => secret);
});

function sign(rawBody) {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function invoke(rawBody, signature, method = 'POST', endRoom = async () => {
  assert.fail('Unexpected room close');
}) {
  const result = { status: 200 };
  const response = {
    set(name, value) {
      result[name] = value;
      return this;
    },
    status(status) {
      result.status = status;
      return this;
    },
    sendStatus(status) {
      result.status = status;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };
  await verifyAgoraCallback({
    method,
    rawBody,
    get: name => name === 'Agora-Signature-V2' ? signature : undefined,
  }, response, endRoom);
  return result;
}

test('returns a JSON acknowledgement for a signed Agora console health check', async () => {
  const rawBody = Buffer.from('{ "productId": 1, "eventType": 107, "payload": { "channelName": "test_webhook", "uid": 12121212 } }');
  assert.deepEqual(await invoke(rawBody, sign(rawBody)), {
    status: 200,
    body: { success: true },
  });
});

test('rejects missing signatures and validates the exact request bytes', async () => {
  const rawBody = Buffer.from('{ "productId": 1 }');
  assert.equal((await invoke(rawBody)).status, 401);
  assert.equal((await invoke(rawBody, sign(Buffer.from('{"productId":1}')))).status, 401);
});

test('acknowledges valid delivery while verified call writes are disabled', async t => {
  const log = t.mock.method(logger, 'info', () => {});
  t.mock.method(secrets, 'verifiedCallsEnabled', () => false);
  const rawBody = Buffer.from(JSON.stringify({
    productId: 1,
    eventType: 107,
    payload: {
      channelName: 'verified_12345678901234567890',
      ts: Math.floor(Date.now() / 1000),
      uid: 12121212,
      clientSeq: 1,
    },
  }));
  assert.deepEqual(await invoke(rawBody, sign(rawBody)), {
    status: 200,
    body: { success: true },
  });
  assert.equal(log.mock.calls[0].arguments[1].outcome, 'verified_calls_disabled');
});

test('identifies callbacks from a legacy channel even with verified calls enabled', async t => {
  const log = t.mock.method(logger, 'info', () => {});
  t.mock.method(secrets, 'verifiedCallsEnabled', () => true);
  const rawBody = Buffer.from(JSON.stringify({
    productId: 1,
    eventType: 107,
    payload: { channelName: 'call_12345678901234567890' },
  }));

  assert.equal((await invoke(rawBody, sign(rawBody))).status, 200);
  assert.equal(log.mock.calls[0].arguments[1].outcome, 'legacy_channel');
});

test('closes on a signed live-broadcast leave and retries room teardown', async t => {
  const log = t.mock.method(logger, 'info', () => {});
  const errors = t.mock.method(logger, 'error', () => {});
  const app = admin.initializeApp({ databaseURL: 'https://demo-speakly.firebaseio.com' });
  const db = admin.database();
  const callId = '12345678901234567890';
  const now = Math.floor(Date.now() / 1000);
  let session = {
    caller: { uid: 'caller' },
    host: { uid: 'host' },
    callerRtcUid: 1010,
    hostRtcUid: 2020,
    createdAt: (now - 60) * 1000,
    expiresAt: (now + 60) * 1000,
  };
  t.mock.method(db, 'ref', path => {
    if (path === 'speakly/users/caller/wallet') {
      return { transaction: async () => ({ snapshot: { val: () => null } }) };
    }
    assert.equal(path, 'speakly/verifiedRtcCalls/' + callId);
    return {
      async update(updates) { session = { ...session, ...updates }; },
      async transaction(update) {
        const next = update(session);
        if (next !== undefined) session = next;
        return {
          committed: next !== undefined,
          snapshot: { exists: () => session !== null, val: () => session },
        };
      },
    };
  });
  t.mock.method(secrets, 'verifiedCallsEnabled', () => true);
  t.after(() => app.delete());

  const endRoom = t.mock.fn(async () => {});
  async function deliver(eventType, payload, expectedStatus = 200) {
    const rawBody = Buffer.from(JSON.stringify({
      productId: 1,
      eventType,
      payload: { channelName: 'verified_' + callId, ...payload },
    }));
    const response = await invoke(rawBody, sign(rawBody), 'POST', endRoom);
    assert.equal(response.status, expectedStatus);
  }

  const join = { ts: now - 15, uid: 1010, clientSeq: 1 };
  await deliver(103, join);
  await deliver(103, join);
  await deliver(105, { ts: now - 12, uid: 2020, clientSeq: 1 });
  const leave = { ts: now - 1, uid: 1010, clientSeq: 2, duration: 14, reason: 1 };
  await deliver(104, { ...leave, uid: 3030 });
  assert.equal(session.closedAt, undefined);
  assert.equal(endRoom.mock.calls.length, 0);

  endRoom.mock.mockImplementationOnce(async () => {
    throw new Error('Temporary room write failure');
  });
  await deliver(104, leave, 500);
  assert.equal(session.closedAt, (now - 1) * 1000);
  assert.equal(errors.mock.calls.length, 1);
  await deliver(104, leave);
  assert.deepEqual(endRoom.mock.calls[1].arguments, [callId, 'host', 'caller']);
  await deliver(106, { ts: now, uid: 2020, clientSeq: 2, duration: 12, reason: 1 });
  assert.deepEqual(endRoom.mock.calls[2].arguments, [callId, 'host', 'caller']);
  await deliver(102, { ts: now, lastUid: 2020 });

  assert.equal(session.closedAt, (now - 1) * 1000);
  assert.deepEqual(
    log.mock.calls.filter(call => call.arguments[0] === 'Agora RTC callback')
      .map(call => call.arguments[1].outcome),
    [
      'participant_joined', 'participant_joined', 'participant_joined', 'event_skipped',
      'participant_left', 'participant_left', 'channel_closed',
    ],
  );
});

test('rejects malformed signed payloads and methods other than POST', async () => {
  const invalidJson = Buffer.from('{');
  assert.equal((await invoke(invalidJson, sign(invalidJson))).status, 400);
  assert.deepEqual(await invoke(undefined, undefined, 'GET'), {
    status: 405,
    Allow: 'POST',
  });
});
