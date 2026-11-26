export const MAX_CALL_MS = 60 * 60 * 1000;
export const BILLING_MINUTE_MS = 60_000;

export type RtcEvent = {
  at: number;
  uid: number;
  seq: number;
  kind: 'join' | 'leave';
  duration?: number;
  reason?: number;
};

export type Debit = { at: number; cashPaise: number; totalPaise: number };

export const callAmountPaise = (durationMs: number, ratePaise: number) =>
  Math.round((durationMs * ratePaise) / BILLING_MINUTE_MS);

export const affordableCallDurationMs = (balancePaise: number, ratePaise: number) =>
  Math.ceil(((balancePaise + 0.5) * BILLING_MINUTE_MS) / ratePaise) - 1;

type Interval = { start: number; end: number };

function connectedIntervals(events: RtcEvent[], uid: number, deadline: number) {
  const ordered = events
    .filter(event => event.uid === uid)
    .sort((a, b) => a.seq - b.seq);
  const intervals: Interval[] = [];
  let join: RtcEvent | undefined;
  let lastEnd = 0;
  let lastSeq = -1;
  for (const event of ordered) {
    if (event.seq === lastSeq) continue;
    lastSeq = event.seq;
    if (event.kind === 'join') {
      // A second join without a paired departure invalidates the open interval.
      join = event;
      continue;
    }
    if (join && event.at > join.at && event.duration && event.reason !== 999) {
      const start = Math.max(
        join.at,
        event.at - event.duration * 1000,
        lastEnd,
      );
      // Agora waits for missing packets before reporting a timeout.
      const timeout =
        event.reason === 2 ? 10_000 : event.reason === 10 ? 4_000 : 0;
      const end = Math.min(event.at - timeout, deadline);
      if (end > start) {
        intervals.push({ start, end });
        lastEnd = end;
      }
    }
    join = undefined;
  }
  return intervals;
}

export function summarizeVerifiedCall(
  events: RtcEvent[],
  callerRtcUid: number,
  hostRtcUid: number,
  debits: Debit[],
  hostRatePaise: number,
  deadline: number,
) {
  const caller = connectedIntervals(events, callerRtcUid, deadline);
  const host = connectedIntervals(events, hostRtcUid, deadline);
  let connectedMs = 0;
  let startedAt = 0;
  let endedAt = 0;
  let earningsNumerator = 0;
  let lastDebitEnd = 0;
  let billedPaise = 0;
  let refundPaise = 0;
  let refundCashPaise = 0;

  for (const debit of [...debits].sort((a, b) => a.at - b.at)) {
    const debitEnd = Math.min(deadline, debit.at + BILLING_MINUTE_MS);
    const debitStart = Math.max(debit.at, lastDebitEnd);
    let covered = 0;
    for (const a of caller) {
      for (const b of host) {
        const start = Math.max(a.start, b.start, debitStart);
        const end = Math.min(a.end, b.end, debitEnd);
        if (end > start) {
          if (!startedAt) startedAt = start;
          endedAt = Math.max(endedAt, end);
          covered += end - start;
        }
      }
    }
    if (covered > 0) {
      billedPaise += debit.totalPaise;
      connectedMs += covered;
      earningsNumerator += covered * Math.min(hostRatePaise, debit.cashPaise);
    } else {
      refundPaise += debit.totalPaise;
      refundCashPaise += debit.cashPaise;
    }
    lastDebitEnd = Math.max(lastDebitEnd, debitEnd);
  }
  return {
    startedAt,
    endedAt,
    connectedMs,
    earningsPaise: Math.floor(earningsNumerator / BILLING_MINUTE_MS),
    billedPaise,
    refundPaise,
    refundCashPaise,
  };
}
