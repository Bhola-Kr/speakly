const assert = require('node:assert/strict');
const { test } = require('node:test');
const admin = require('firebase-admin');
const { sendIncomingCallToDevices } = require('../lib/callPushDevices.js');

function userReference(data) {
  function reference(key) {
    return {
      child: name => reference(key ? `${key}/${name}` : name),
      async once() {
        return {
          ref: reference(key),
          val: () => data.get(key) ?? null,
          forEach: callback => {
            for (const path of data.keys()) {
              if (path.startsWith(`${key}/`)) {
                callback({ ref: reference(path), val: () => data.get(path) });
              }
            }
          },
        };
      },
      async transaction(update) {
        assert.equal(update(null), null, 'a cold transaction reaches the database');
        const next = update(data.get(key) ?? null);
        if (next !== undefined) data.set(key, next);
      },
    };
  }
  return reference('');
}

function rejectedToken() {
  return Object.assign(new Error('Unregistered'), {
    code: 'messaging/registration-token-not-registered',
  });
}

const message = { data: { type: 'incoming_call' }, android: { priority: 'high' } };

test('sends to each unique device and retires all copies of an invalid token', async t => {
  const app = admin.initializeApp({ projectId: 'demo-speakly' });
  t.after(() => app.delete());
  const data = new Map([
    ['fcmTokens', 'stale'],
    ['callPushDevices/one', { token: 'stale' }],
    ['callPushDevices/two', { token: 'live' }],
  ]);
  const sent = [];
  t.mock.method(admin.messaging(), 'send', async payload => {
    sent.push(payload.token);
    assert.equal(payload.android.priority, 'high');
    assert.ok(payload.android.ttl > 0 && payload.android.ttl <= 50_000);
    if (payload.token === 'stale') throw rejectedToken();
  });

  assert.equal(await sendIncomingCallToDevices(userReference(data), message, Date.now() + 50_000), true);
  assert.deepEqual(sent.sort(), ['live', 'stale']);
  assert.equal(data.get('fcmTokens').invalidToken, 'stale');
  assert.equal(data.get('callPushDevices/one').token, undefined);
  assert.equal(data.get('callPushDevices/two').token, 'live');
});

test('preserves and tries a token refreshed during rejection of an older token', async t => {
  const app = admin.initializeApp({ projectId: 'demo-speakly' });
  t.after(() => app.delete());
  const data = new Map([['fcmTokens', { token: 'stale' }]]);
  const sent = [];
  t.mock.method(admin.messaging(), 'send', async ({ token }) => {
    sent.push(token);
    if (token === 'stale') {
      data.set('fcmTokens', { token: 'replacement' });
      throw rejectedToken();
    }
  });

  assert.equal(await sendIncomingCallToDevices(userReference(data), message, Date.now() + 50_000), true);
  assert.deepEqual(sent, ['stale', 'replacement']);
  assert.deepEqual(data.get('fcmTokens'), { token: 'replacement' });
});

test('returns unavailable for missing, expired, or persistently invalid registrations', async t => {
  const app = admin.initializeApp({ projectId: 'demo-speakly' });
  t.after(() => app.delete());
  const sent = [];
  t.mock.method(admin.messaging(), 'send', async ({ token }) => {
    sent.push(token);
    throw rejectedToken();
  });
  const data = new Map();
  const user = userReference(data);
  assert.equal(await sendIncomingCallToDevices(user, message, Date.now() + 50_000), false);
  data.set('fcmTokens', { token: 'stale' });
  assert.equal(await sendIncomingCallToDevices(user, message, Date.now() - 1), false);
  assert.deepEqual(sent, []);
  assert.equal(await sendIncomingCallToDevices(user, message, Date.now() + 50_000), false);
  assert.deepEqual(sent, ['stale']);
});
