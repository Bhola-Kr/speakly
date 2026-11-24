import type { NextFunction, Request, Response } from 'express';
import {
  createHmac,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { RtcRole, RtcTokenBuilder } from 'agora-token';
import * as admin from 'firebase-admin';
import { logger } from 'firebase-functions';
import { authenticatedUid } from './expertCompensation.js';
import { getAgoraRtcWebhookSecret, getVerifiedAgoraConfig, verifiedCallsEnabled } from './secrets.js';
const ROOT = 'speakly';
const BILLING_MINUTE_MS = 60_000;
const MAX_CALL_MS = 60 * BILLING_MINUTE_MS;
const SESSIONS = ROOT + '/verifiedRtcCalls';
const LATE_EVENT_GRACE_MS = 90_000;
export const VERIFIED_CHANNEL_PREFIX = 'verified_';
const MAX_RATE_PAISE = 1_000_000;
const MINUTE_RETRY_GRACE_MS = 1500;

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
  closedAt?: number;
  sealedAt?: number;
  finishedAt?: number;
};
type Debit = { at: number; totalPaise: number };
type DebitLedger = {
  entries?: Record<string, Debit>;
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

export const createVerifiedCall = authenticatedCallRoute(
  async (req, res, uid) => {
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
    const [caller, host, room, hostRate, callerBlock, hostBlock] =
      await Promise.all(
        [
          root.child('users/' + uid).once('value'),
          root.child('users/' + hostUid).once('value'),
          root.child('rooms/' + hostUid).once('value'),
          root.child('expertCompensation/' + hostUid).once('value'),
          root.child('blocks/' + uid + '/' + hostUid).once('value'),
          root.child('blocks/' + hostUid + '/' + uid).once('value'),
        ].map(async request => (await request).val()),
      );
    if (
      !caller ||
      caller.isExpert === true ||
      host?.isExpert !== true ||
      host.settings?.voiceCallsEnabled !== true ||
      room?.status !== 'waiting' ||
      [callerBlock, hostBlock].some(block => block && block.isActive !== false)
    ) {
      return res
        .status(409)
        .json({ success: false, message: 'This host is unavailable' });
    }
    const callerRatePaise = ratePaise(host.profile?.price, 500);
    if (moneyPaise(caller.wallet?.balance) < callerRatePaise) {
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
      caller: party(uid, caller),
      host: party(hostUid, host),
      callerRtcUid,
      hostRtcUid,
      callerRatePaise,
      hostRatePaise: ratePaise(hostRate?.callRatePerMinute, 100),
      createdAt,
      expiresAt: createdAt + MAX_CALL_MS,
    };
    const result = await sessionRef(callId).transaction(current =>
      current === null ? session : undefined,
    );
    if (!result.committed) {
      return res
        .status(409)
        .json({ success: false, message: 'This call already exists' });
    }
    return res.json({
      channelName: VERIFIED_CHANNEL_PREFIX + callId,
      callerRtcUid,
      hostRtcUid,
      rate: callerRatePaise / 100,
    });
  },
);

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

    // Record the minute in the same transaction that charges the wallet.
    const wallet = db().ref(ROOT + '/users/' + uid + '/wallet');
    const result = await wallet.transaction(current => {
      if (current === null) return null;
      const ledger: DebitLedger = current.verifiedCallDebits?.[id] || {};
      if (ledger.closed) return undefined;
      const entries = Object.values(ledger.entries || {});
      const lastAt = entries.reduce(
        (latest, entry) => Math.max(latest, entry.at),
        0,
      );
      if (lastAt && now - lastAt < BILLING_MINUTE_MS - MINUTE_RETRY_GRACE_MS)
        return undefined;
      if (entries.length >= MAX_CALL_MS / BILLING_MINUTE_MS) return undefined;
      const balance = moneyPaise(current.balance);
      if (balance < session.callerRatePaise) return undefined;
      const cash = Math.min(balance, moneyPaise(current.paidBalance));
      const cashPaise = Math.max(0, session.callerRatePaise - (balance - cash));
      return {
        ...current,
        balance: (balance - session.callerRatePaise) / 100,
        paidBalance: (cash - cashPaise) / 100,
        verifiedCallDebits: {
          ...current.verifiedCallDebits,
          [id]: {
            entries: {
              ...ledger.entries,
              [now]: {
                at: now,
                cashPaise,
                totalPaise: session.callerRatePaise,
              },
            },
          },
        },
      };
    });
    const ledger = result.snapshot.val()?.verifiedCallDebits?.[id] as
      | DebitLedger
      | undefined;
    const entries = Object.values(ledger?.entries || {});
    const charged =
      !ledger?.closed &&
      entries.some(
        entry =>
          entry.at <= now &&
          now - entry.at < BILLING_MINUTE_MS - MINUTE_RETRY_GRACE_MS,
      );
    if (result.committed && charged) {
      await roomRef
        .transaction(current => {
          if (current === null) return null;
          if (current.status !== 'active' || current.currentCallId !== id)
            return undefined;
          return {
            ...current,
            chargedAmount:
              entries.reduce((sum, entry) => sum + entry.totalPaise, 0) / 100,
            updatedAt: Date.now(),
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

  const walletRef = db().ref(ROOT + '/users/' + session.caller.uid + '/wallet');
  const captured = await walletRef.transaction(current => {
    if (current === null) return null;
    const ledger: DebitLedger = current.verifiedCallDebits?.[id] || {};
    if (ledger.closed) return undefined;
    return {
      ...current,
      verifiedCallDebits: {
        ...current.verifiedCallDebits,
        [id]: { ...ledger, closed: true },
      },
    };
  });
  const ledger = captured.snapshot.val()?.verifiedCallDebits?.[id] as DebitLedger | undefined;
  const entries = ledger?.refunded ? [] : Object.values(ledger?.entries || {});
  const billedPaise = entries.reduce((total, entry) => total + entry.totalPaise, 0);
  const earningsPaise = Math.min(billedPaise, entries.length * session.hostRatePaise);
  if (billedPaise > 0) {
    const startedAt = Math.min(...entries.map(entry => entry.at));
    const endedAt = Math.max(startedAt, session.closedAt);
    const durationMs = endedAt - startedAt;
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
    debitCount: entries.length,
    earningsPaise,
  });
}
