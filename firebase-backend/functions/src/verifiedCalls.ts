import type { NextFunction, Request, Response } from 'express';
import {
  createHmac,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { RtcRole, RtcTokenBuilder } from 'agora-token';
import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import {
  authenticatedUid,
  DEFAULT_EXPERT_CALL_RATE_PER_MINUTE,
  requireAdmin,
} from './expertCompensation.js';
import { getAgoraRtcWebhookSecret, getVerifiedAgoraConfig, verifiedCallsEnabled } from './secrets.js';
import {
  affordableCallDurationMs,
  BILLING_MINUTE_MS,
  callAmountPaise,
  MAX_CALL_MS,
} from './verifiedCallMath.js';
const ROOT = 'speakly';
const SESSIONS = ROOT + '/verifiedRtcCalls';
const LATE_EVENT_GRACE_MS = 90_000;
export const VERIFIED_CHANNEL_PREFIX = 'verified_';
const MAX_RATE_PAISE = 1_000_000;
// Allow clients that still check in once a minute to finish their calls.
const BILLING_CHECK_GRACE_MS = 75_000;

type Party = {
  uid: string;
  name: string;
  tamilName: string;
  avatarId: number | string;
};
type Session = {
  caller: Party;
  host: Party;
  callerRtcUid: number;
  hostRtcUid: number;
  callerRatePaise: number;
  hostRatePaise: number;
  createdAt: number;
  expiresAt: number;
  adminCall?: true;
  closedAt?: number;
  sealedAt?: number;
  finishedAt?: number;
};
type Debit = { at: number; cashPaise?: number; totalPaise: number };
type ElapsedBilling = {
  startedAt: number;
  checkedAt: number;
  endedAt: number;
  durationMs: number;
  billedPaise: number;
  cashPaise: number;
  exhausted?: boolean;
};
type DebitLedger = {
  entries?: Record<string, Debit>;
  elapsed?: ElapsedBilling;
  closed?: boolean;
  refunded?: boolean;
};
const db = () => admin.database();
const sessionRef = (id: string) => db().ref(SESSIONS + '/' + id);
export const callIdIsValid = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{20}$/.test(id);
const uidIsValid = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const ratePaise = (value: unknown, fallback: number) => {
  const paise = Math.round(Number(value) * 100);
  return Number.isSafeInteger(paise) && paise > 0 && paise <= MAX_RATE_PAISE
    ? paise
    : fallback;
};
const moneyPaise = (value: unknown) => {
  const paise = Math.round(Number(value) * 100);
  return Number.isSafeInteger(paise) && paise > 0 ? paise : 0;
};
const party = (uid: string, user: any): Party => ({
  uid,
  name: String(user.profile?.name || ''),
  tamilName: String(user.profile?.tamilName || ''),
  avatarId: user.profile?.avatarId ?? 1,
});

function migrateMinuteDebits(entries: Record<string, Debit>, through: number) {
  const ordered = Object.values(entries).sort((a, b) => a.at - b.at);
  const startedAt = ordered[0].at;
  let endedAt = startedAt;
  let durationMs = 0;
  let billedPaise = 0;
  let cashPaise = 0;
  for (const entry of ordered) {
    const start = Math.max(endedAt, entry.at);
    const end = Math.min(through, entry.at + BILLING_MINUTE_MS);
    if (end > start) {
      durationMs += end - start;
      endedAt = end;
    }
    billedPaise += entry.totalPaise;
    cashPaise += entry.cashPaise ?? 0;
  }
  return {
    startedAt,
    checkedAt: ordered[ordered.length - 1].at,
    endedAt,
    durationMs,
    billedPaise,
    cashPaise,
  };
}

function updateCallBilling(
  wallet: any,
  id: string,
  session: Session,
  at: number,
  closing = false,
) {
  if (wallet === null) return null;
  const ledger: DebitLedger = wallet.verifiedCallDebits?.[id] || {};
  // A close and an in-flight billing check can reach the wallet in either order.
  if (ledger.closed) return undefined;
  const balance = moneyPaise(wallet.balance);
  const cash = Math.min(balance, moneyPaise(wallet.paidBalance));
  const deadline = Math.min(at, session.expiresAt);
  const entries = !ledger.refunded && ledger.entries;
  const legacy = entries && Object.keys(entries).length > 0 ? entries : undefined;
  const previous: ElapsedBilling | undefined =
    ledger.elapsed ?? (legacy ? migrateMinuteDebits(legacy, deadline) : undefined);
  if (!previous && !closing && balance === 0) return undefined;
  if (!previous && closing) {
    return {
      ...wallet,
      verifiedCallDebits: {
        ...wallet.verifiedCallDebits,
        [id]: { ...ledger, closed: true },
      },
    };
  }
  if (
    ledger.elapsed &&
    !closing &&
    (ledger.elapsed.exhausted || ledger.elapsed.checkedAt >= at)
  ) {
    return undefined;
  }

  const startedAt = previous?.startedAt ?? at;
  const checkedAt = previous?.checkedAt ?? at;
  const lastEnd = previous?.endedAt ?? at;
  const limit = previous?.exhausted ? lastEnd : checkedAt + BILLING_CHECK_GRACE_MS;
  // Existing prepaid minutes are reconciled once. A close uses only time
  // covered by those debits, while a live check can begin elapsed billing.
  const through =
    !ledger.elapsed && legacy && closing
      ? lastEnd
      : Math.max(startedAt, Math.min(deadline, limit));
  const coveredMs = Math.max(0, (previous?.durationMs ?? 0) + through - lastEnd);
  const alreadyBilled = previous?.billedPaise ?? 0;
  const affordableMs = affordableCallDurationMs(
    balance + alreadyBilled,
    session.callerRatePaise,
  );
  const durationMs = Math.min(coveredMs, affordableMs);
  const billedPaise = callAmountPaise(durationMs, session.callerRatePaise);
  const difference = billedPaise - alreadyBilled;
  const alreadyCash = previous?.cashPaise ?? 0;
  const cashDifference =
    difference < 0
      ? -Math.min(alreadyCash, -difference)
      : Math.max(0, difference - (balance - cash));
  const elapsed: ElapsedBilling = {
    startedAt,
    checkedAt: Math.max(at, checkedAt),
    endedAt: through - (coveredMs - durationMs),
    durationMs,
    billedPaise,
    cashPaise: alreadyCash + cashDifference,
    exhausted: Boolean(
      previous?.exhausted || durationMs >= affordableMs || deadline > limit,
    ),
  };
  return {
    ...wallet,
    balance: (balance - difference) / 100,
    paidBalance: (cash - cashDifference) / 100,
    verifiedCallDebits: {
      ...wallet.verifiedCallDebits,
      [id]: { elapsed, closed: closing },
    },
  };
}

export const authenticatedCallRoute =
  (handler: (req: Request, res: Response, uid: string) => Promise<unknown>) =>
  async (req: Request, res: Response, _next: NextFunction) => {
    const uid = await authenticatedUid(req).catch(() => null);
    if (!uid || !uidIsValid(uid)) {
      return res
        .status(401)
        .json({ success: false, message: 'Sign in required' });
    }
    try {
      return await handler(req, res, uid);
    } catch (error) {
      logger.error('Verified call operation failed', error);
      return res
        .status(500)
        .json({ success: false, message: 'Unable to process this call' });
    }
  };

const roomAvailableForAdminCall = (room: any) =>
  room?.status === 'waiting' ||
  room?.status === 'rejected' ||
  room?.status === 'men_rejected' ||
  (room?.status === 'ended' && room.callSettled !== false);

const createCall = (adminCall: boolean) => authenticatedCallRoute(
  async (req, res, uid) => {
    if (adminCall) {
      try {
        await requireAdmin(uid);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'FORBIDDEN') throw error;
        return res.status(403).json({ success: false, message: 'Admin access required' });
      }
    }
    if (!getVerifiedAgoraConfig()) {
      return res
        .status(503)
        .json({ success: false, message: 'Verified calls are unavailable' });
    }
    const { callId, hostUid } = req.body || {};
    if (!callIdIsValid(callId) || !uidIsValid(hostUid) || uid === hostUid) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid call participants' });
    }
    const root = db().ref(ROOT);
    const roomRef = root.child('rooms/' + hostUid);
    const [caller, host, room, hostRate, callerBlock, hostBlock] =
      await Promise.all(
        [
          root.child('users/' + uid).once('value'),
          root.child('users/' + hostUid).once('value'),
          roomRef.once('value'),
          adminCall
            ? Promise.resolve(null)
            : root.child('expertCompensation/' + hostUid).once('value'),
          root.child('blocks/' + uid + '/' + hostUid).once('value'),
          root.child('blocks/' + hostUid + '/' + uid).once('value'),
        ].map(async request => (await request)?.val()),
      );
    const canCallHost = adminCall
      ? room?.female?.uid === hostUid && roomAvailableForAdminCall(room)
      : caller?.isExpert !== true && host?.settings?.voiceCallsEnabled === true &&
        room?.status === 'waiting';
    if (
      !caller ||
      host?.isExpert !== true ||
      !canCallHost ||
      [callerBlock, hostBlock].some(block => block && block.isActive !== false)
    ) {
      return res
        .status(409)
        .json({ success: false, message: 'This host is unavailable' });
    }
    const callerRatePaise = adminCall ? 0 : ratePaise(host.profile?.price, 500);
    if (!adminCall && moneyPaise(caller.wallet?.balance) === 0) {
      return res
        .status(409)
        .json({ success: false, message: 'Insufficient wallet balance' });
    }
    const callerRtcUid = randomInt(1, 2_147_483_647);
    let hostRtcUid = randomInt(1, 2_147_483_647);
    while (hostRtcUid === callerRtcUid)
      hostRtcUid = randomInt(1, 2_147_483_647);
    const createdAt = Date.now();
    const throttle = await root
      .child('verifiedCallStarts/' + uid)
      .transaction(previous => {
        if (Number(previous) > createdAt - 3000) return undefined;
        return createdAt;
      });
    if (!throttle.committed) {
      return res
        .status(429)
        .json({
          success: false,
          message: 'Please wait before trying another call',
        });
    }
    const session: Session = {
      caller: adminCall
        ? { uid, name: 'Speakly Support', tamilName: '', avatarId: 1 }
        : party(uid, caller),
      host: party(hostUid, host),
      callerRtcUid,
      hostRtcUid,
      callerRatePaise,
      hostRatePaise: adminCall
        ? 0
        : ratePaise(hostRate?.callRatePerMinute, DEFAULT_EXPERT_CALL_RATE_PER_MINUTE * 100),
      createdAt,
      expiresAt: createdAt + MAX_CALL_MS,
      ...(adminCall ? { adminCall: true as const } : {}),
    };
    const result = await sessionRef(callId).transaction(current =>
      current === null ? session : undefined,
    );
    if (!result.committed) {
      return res
        .status(409)
        .json({ success: false, message: 'This call already exists' });
    }
    const channelName = VERIFIED_CHANNEL_PREFIX + callId;
    if (adminCall) {
      const claimed = await roomRef.transaction(current => {
        if (current === null) return null;
        if (current.female?.uid !== hostUid || !roomAvailableForAdminCall(current)) return;
        return {
          ...current,
          status: 'calling',
          currentCallId: callId,
          adminCall: true,
          callRequestedAt: createdAt,
          updatedAt: createdAt,
          ringExpiresAt: null,
          callPushStatus: 'pending',
          alertedCallId: null,
          answerId: null,
          callStartedAt: null,
          chargedAmount: 0,
          billingUpdatedAt: null,
          legacyLastChargedAt: null,
          legacyBillingStartedAt: null,
          legacyBilledThrough: null,
          callSettled: null,
          male: session.caller,
          callRatePerMinute: 0,
          agora: {
            channelName,
            male: { uid: callerRtcUid },
            female: { uid: hostRtcUid },
          },
        };
      });
      const claimedRoom = claimed.snapshot.val();
      if (!claimed.committed || claimedRoom?.currentCallId !== callId) {
        await sessionRef(callId).remove();
        return res.status(409).json({ success: false, message: 'This host is unavailable' });
      }
      return res.json({ room: claimedRoom });
    }
    return res.json({
      channelName,
      callerRtcUid,
      hostRtcUid,
      rate: callerRatePaise / 100,
    });
  },
);

export const createVerifiedCall = createCall(false);
export const createAdminCall = createCall(true);

export async function isVerifiedAdminCall(
  callId: string,
  hostUid: string,
  callerUid: string,
) {
  if (!callIdIsValid(callId)) return false;
  const session = (await sessionRef(callId).once('value')).val() as Session | null;
  return session?.adminCall === true &&
    session.host.uid === hostUid &&
    session.caller.uid === callerUid &&
    !session.closedAt &&
    !session.sealedAt &&
    Date.now() < session.expiresAt;
}

export const getAdminCallStatus = authenticatedCallRoute(async (req, res, uid) => {
  const callId = req.params.callId;
  if (!callIdIsValid(callId)) return res.status(400).json({ success: false, message: 'Invalid call' });
  const room = (await db().ref(ROOT + '/rooms/' + uid).once('value')).val();
  const verified = room?.currentCallId === callId &&
    room?.status === 'ringing' && uidIsValid(room.male?.uid) &&
    await isVerifiedAdminCall(callId, uid, room.male.uid);
  return res.set('Cache-Control', 'no-store').json({ verified });
});

export const getVerifiedCallToken = authenticatedCallRoute(
  async (req, res, uid) => {
    const config = getVerifiedAgoraConfig();
    const callId = req.params.callId;
    if (!config || !callIdIsValid(callId)) {
      return res
        .status(404)
        .json({ success: false, message: 'Verified call unavailable' });
    }
    const session = (
      await sessionRef(callId).once('value')
    ).val() as Session | null;
    if (
      !session ||
      session.closedAt ||
      session.sealedAt ||
      Date.now() >= session.expiresAt ||
      (uid !== session.caller.uid && uid !== session.host.uid)
    ) {
      return res
        .status(403)
        .json({ success: false, message: 'Call access denied' });
    }
    const room = (
      await db()
        .ref(ROOT + '/rooms/' + session.host.uid)
        .once('value')
    ).val();
    if (
      room?.currentCallId !== callId ||
      room.male?.uid !== session.caller.uid ||
      room.female?.uid !== session.host.uid ||
      !['accepted', 'active'].includes(room.status)
    ) {
      return res
        .status(409)
        .json({ success: false, message: 'This call is not active' });
    }
    const channelName = VERIFIED_CHANNEL_PREFIX + callId;
    const rtcUid =
      uid === session.caller.uid ? session.callerRtcUid : session.hostRtcUid;
    const validSeconds = Math.max(
      1,
      Math.floor((session.expiresAt - Date.now()) / 1000),
    );
    const token = RtcTokenBuilder.buildTokenWithUid(
      config.appId,
      config.certificate,
      channelName,
      rtcUid,
      RtcRole.PUBLISHER,
      validSeconds,
      validSeconds,
    );
    return res.set('Cache-Control', 'no-store').json({
      appId: config.appId,
      channelName,
      uid: rtcUid,
      token,
      adminCall: session.adminCall === true,
    });
  },
);

export const chargeVerifiedCall = authenticatedCallRoute(
  async (req, res, uid) => {
    if (!getVerifiedAgoraConfig())
      return res
        .status(503)
        .json({ success: false, message: 'Verified billing is unavailable' });
    const id = req.params.callId;
    if (!callIdIsValid(id))
      return res.status(400).json({ success: false, message: 'Invalid call' });
    const session = (
      await sessionRef(id).once('value')
    ).val() as Session | null;
    if (!session || session.caller.uid !== uid) {
      return res
        .status(403)
        .json({ success: false, message: 'Call access denied' });
    }
    const now = Date.now();
    const roomRef = db().ref(ROOT + '/rooms/' + session.host.uid);
    const room = (await roomRef.once('value')).val();
    if (
      session.closedAt ||
      session.sealedAt ||
      now >= session.expiresAt ||
      room?.status !== 'active' ||
      room.currentCallId !== id ||
      room.male?.uid !== uid ||
      room.female?.uid !== session.host.uid
    ) {
      return res.json({ charged: false });
    }

    if (session.adminCall) {
      // Keep the active room alive without opening a wallet ledger.
      const heartbeat = await roomRef.transaction(current => {
        if (current === null) return null;
        if (current.status !== 'active' || current.currentCallId !== id) return;
        return { ...current, updatedAt: Math.max(Number(current.updatedAt) || 0, now) };
      });
      return res.json({ charged: heartbeat.committed && heartbeat.snapshot.val()?.currentCallId === id });
    }

    const wallet = db().ref(ROOT + '/users/' + uid + '/wallet');
    const result = await wallet.transaction(current =>
      updateCallBilling(current, id, session, now),
    );
    const ledger = result.snapshot.val()?.verifiedCallDebits?.[id] as
      | DebitLedger
      | undefined;
    const elapsed = ledger?.elapsed;
    const charged = Boolean(elapsed && !ledger?.closed && !elapsed.exhausted);
    if (result.committed && elapsed) {
      await roomRef
        .transaction(current => {
          if (current === null) return null;
          if (current.status !== 'active' || current.currentCallId !== id)
            return undefined;
          if (current.billingUpdatedAt > elapsed.checkedAt) return undefined;
          return {
            ...current,
            chargedAmount: elapsed.billedPaise / 100,
            billingUpdatedAt: elapsed.checkedAt,
            updatedAt: elapsed.checkedAt,
          };
        })
        .catch(error =>
          logger.warn('Unable to refresh call billing display', error),
        );
    }
    return res.json({ charged });
  },
);

export async function isTerminalVerifiedRoom(
  callId: string,
  expertUid: string,
  channelName: unknown,
  now: number,
) {
  if (!verifiedCallsEnabled()) return false;
  if (
    channelName !== VERIFIED_CHANNEL_PREFIX + callId ||
    !callIdIsValid(callId)
  )
    return true;
  const call = (await sessionRef(callId).once('value')).val() as Session | null;
  return (
    !call ||
    call.host.uid !== expertUid ||
    Boolean(call.closedAt) ||
    now >= call.expiresAt
  );
}

export async function markVerifiedCallEnded(
  callId: string,
  participantUid: string,
): Promise<Session | null> {
  if (!verifiedCallsEnabled() || !callIdIsValid(callId)) return null;
  const now = Date.now();
  const result = await sessionRef(callId).transaction((session: Session | null) => {
    if (session === null) return null;
    if (
      session.closedAt ||
      !uidIsValid(session.caller?.uid) ||
      !uidIsValid(session.host?.uid) ||
      (session.caller.uid !== participantUid && session.host.uid !== participantUid)
    )
      return undefined;
    return { ...session, closedAt: now };
  });
  const session = result.snapshot.val() as Session | null;
  if (
    session &&
    uidIsValid(session.caller?.uid) &&
    uidIsValid(session.host?.uid) &&
    (session.caller.uid === participantUid || session.host.uid === participantUid)
  ) {
    await creditClosedCall(callId, session);
    return session;
  }
  return null;
}

export async function verifyAgoraCallback(
  req: Request,
  res: Response,
  endRoom: (callId: string, hostUid: string, callerUid: string) => Promise<void>,
) {
  if (req.method !== 'POST') {
    return res.set('Allow', 'POST').sendStatus(405);
  }
  const secret = getAgoraRtcWebhookSecret();
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  const signature = req.get('Agora-Signature-V2') || '';
  if (!secret) return res.sendStatus(503);
  if (!raw || !/^[0-9a-f]{64}$/i.test(signature)) return res.sendStatus(401);
  const expected = createHmac('sha256', secret)
    .update(raw)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex')))
    return res.sendStatus(401);

  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ success: false });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ success: false });
  }

  try {
    const payload = body.payload;
    const channel = payload?.channelName;
    const type = body.eventType;
    const eventType = Number.isInteger(type) ? type : null;
    const acknowledge = (outcome: string, callId?: string) => {
      logger.info('Agora RTC callback', { outcome, eventType, callId });
      return res.status(200).json({ success: true });
    };
    if (body.productId !== 1) return acknowledge('non_rtc_product');
    if (channel === 'test_webhook') return acknowledge('health_check');
    if (typeof channel !== 'string') return acknowledge('unrecognized_channel');
    if (channel.startsWith('call_')) return acknowledge('legacy_channel');
    if (!channel.startsWith(VERIFIED_CHANNEL_PREFIX)) {
      return acknowledge('unrecognized_channel');
    }
    const id = channel.slice(VERIFIED_CHANNEL_PREFIX.length);
    const at = Number(payload.ts) * 1000;
    const now = Date.now();
    if (
      !callIdIsValid(id) ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > now + 5000 ||
      ![102, 103, 104, 105, 106, 107, 108].includes(type)
    )
      return acknowledge('invalid_or_unsupported_event');
    if (!verifiedCallsEnabled()) {
      return acknowledge('verified_calls_disabled', id);
    }
    if ([103, 105, 107].includes(type)) return acknowledge('participant_joined', id);

    const uid = Number(payload.uid);
    const canClose = (session: Session) =>
      at >= session.createdAt - 1000 &&
      at <= session.expiresAt + LATE_EVENT_GRACE_MS &&
      (type === 102 || uid === session.callerRtcUid || uid === session.hostRtcUid) &&
      uidIsValid(session.host?.uid) &&
      uidIsValid(session.caller?.uid);
    const result = await sessionRef(id).transaction((session: Session | null) => {
      if (session === null) return null;
      if (!canClose(session) || session.closedAt) return undefined;
      return { ...session, closedAt: Math.min(at, now) };
    });
    const session = result.snapshot.val() as Session | null;
    if (!session) return acknowledge('session_missing', id);
    if (!canClose(session)) return acknowledge('event_skipped', id);

    await creditClosedCall(id, session);
    await endRoom(id, session.host.uid, session.caller.uid);
    return acknowledge(type === 102 ? 'channel_closed' : 'participant_left', id);
  } catch (error) {
    logger.error('Unable to process signed Agora call event', error);
    return res.sendStatus(500);
  }
}

async function creditClosedCall(id: string, session: Session) {
  if (session.finishedAt || !session.closedAt) return;
  const ref = sessionRef(id);
  const now = Date.now();
  if (session.adminCall) {
    await ref.update({ finishedAt: now });
    return;
  }

  const walletRef = db().ref(ROOT + '/users/' + session.caller.uid + '/wallet');
  const closedAt = session.closedAt;
  const captured = await walletRef.transaction(current =>
    updateCallBilling(current, id, session, closedAt, true),
  );
  const ledger = captured.snapshot.val()?.verifiedCallDebits?.[id] as DebitLedger | undefined;
  const elapsed = ledger?.elapsed;
  const earningsPaise = elapsed
    ? callAmountPaise(elapsed.durationMs, session.hostRatePaise)
    : 0;
  if (elapsed && elapsed.durationMs > 0) {
    const { startedAt, endedAt, durationMs, billedPaise } = elapsed;
    const history = {
      callId: id,
      startedAt,
      endedAt,
      duration: durationMs,
      amount: billedPaise / 100,
      callRatePerMinute: session.callerRatePaise / 100,
      status: 'Completed',
      maleInfo: session.caller,
      femaleInfo: session.host,
    };
    const updates: Record<string, unknown> = {};
    for (const uid of [session.caller.uid, session.host.uid]) {
      for (const [key, value] of Object.entries(history)) {
        updates[ROOT + '/callHistory/' + uid + '/' + id + '/' + key] = value;
      }
    }
    await db().ref().update(updates);
    if (earningsPaise > 0) {
      const credit = await db()
        .ref(ROOT + '/users/' + session.host.uid)
        .transaction(user => {
          if (user === null) return null;
          const value = user.expertEarnings || {};
          if (value.verifiedCreditedCalls?.[id]) return undefined;
          return {
            ...user,
            expertEarnings: {
              ...value,
              verifiedTotal:
                (moneyPaise(value.verifiedTotal) + earningsPaise) / 100,
              verifiedAvailable:
                (moneyPaise(value.verifiedAvailable) + earningsPaise) /
                100,
              verifiedCreditedCalls: {
                ...value.verifiedCreditedCalls,
                [id]: {
                  amount: earningsPaise / 100,
                  durationMs,
                  creditedAt: now,
                },
              },
              updatedAt: now,
            },
          };
        });
      if (!credit.snapshot.val()?.expertEarnings?.verifiedCreditedCalls?.[id]) {
        throw new Error('Unable to save host credit');
      }
    }
  }
  await ref.update({ readyAt: null, finishedAt: now, events: null });
  logger.info('Call earnings credited from recorded charges', {
    callId: id,
    durationMs: elapsed?.durationMs ?? 0,
    earningsPaise,
  });
}
