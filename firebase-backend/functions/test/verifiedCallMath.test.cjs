const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const path = require('node:path');
const ts = require('typescript');

const file = path.join(__dirname, '../src/verifiedCallMath.ts');
const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const functions = {};
new Function('exports', outputText)(functions);
const { summarizeVerifiedCall } = functions;

const join = (uid, at, seq = 1) => ({ uid, at, seq, kind: 'join' });
const leave = (uid, at, duration, seq = 2, reason = 1) => ({
  uid,
  at,
  seq,
  kind: 'leave',
  duration,
  reason,
});
const debit = (at, cashPaise = 500) => ({ at, cashPaise, totalPaise: 500 });
const settle = (events, debits = [debit(10000)], rate = 100, end = 100000) =>
  summarizeVerifiedCall(events, 100, 200, debits, rate, end);

test('pays two verified seconds as three paise at one rupee per minute', () => {
  const result = settle([
    join(100, 9000),
    join(200, 10000),
    leave(200, 12000, 2),
    leave(100, 12000, 3),
  ]);
  assert.equal(result.connectedMs, 2000);
  assert.equal(result.earningsPaise, 3);
  assert.equal(result.billedPaise, 500);
  assert.equal(result.refundPaise, 0);
});

test('never creates pay time when one participant lacks a matched join and leave', () => {
  const result = settle([
    join(100, 10000),
    leave(100, 12000, 2),
    join(200, 10000),
    leave(999, 12000, 2),
  ]);
  assert.equal(result.connectedMs, 0);
  assert.equal(result.earningsPaise, 0);
  assert.equal(result.refundPaise, 500);
  assert.equal(result.refundCashPaise, 500);
});

test('rejects disjoint attendance even with two complete signed intervals', () => {
  const result = settle([
    join(100, 10000),
    leave(100, 12000, 2),
    join(200, 12000),
    leave(200, 15000, 3),
  ]);
  assert.equal(result.connectedMs, 0);
  assert.equal(result.refundPaise, 500);
});

test('a long-lived room cannot turn one debit into hours of earnings', () => {
  const end = 10000 + 5 * 60 * 60 * 1000;
  const result = settle(
    [
      join(100, 10000),
      join(200, 10000),
      leave(100, end, 18000),
      leave(200, end, 18000),
    ],
    [debit(10000)],
    100,
    end,
  );
  assert.equal(result.connectedMs, 60000);
  assert.equal(result.earningsPaise, 100);
});

test('orders delayed events, ignores duplicates, and excludes the reconnect gap', () => {
  const event = join(100, 20000, 3);
  const result = settle([
    leave(100, 25000, 5, 4),
    join(200, 9000),
    event,
    leave(100, 12000, 2),
    event,
    leave(200, 26000, 17),
    join(100, 10000),
  ]);
  assert.equal(result.connectedMs, 7000);
  assert.equal(result.earningsPaise, 11);
});

test('subtracts timeout grace and clips time at the recorded end', () => {
  const result = settle(
    [
      join(100, 10000),
      join(200, 10000),
      leave(100, 26000, 16, 2, 2),
      leave(200, 26000, 16),
    ],
    [debit(10000), debit(70000)],
    100,
    15000,
  );
  assert.equal(result.connectedMs, 5000);
  assert.equal(result.refundPaise, 500);
});

test('charges a genuine promotional call without creating withdrawable money', () => {
  const result = settle(
    [
      join(100, 10000),
      join(200, 10000),
      leave(100, 16000, 6),
      leave(200, 16000, 6),
    ],
    [debit(10000, 0)],
  );
  assert.equal(result.connectedMs, 6000);
  assert.equal(result.earningsPaise, 0);
  assert.equal(result.billedPaise, 500);
});

test('payout cannot exceed the prorated purchased funds and debit windows never double count', () => {
  const result = settle(
    [
      join(100, 10000),
      join(200, 10000),
      leave(100, 90000, 80),
      leave(200, 90000, 80),
    ],
    [debit(10000, 100), debit(69000, 100)],
    1000,
  );
  assert.equal(result.connectedMs, 80000);
  assert.equal(result.earningsPaise, 133);
});
