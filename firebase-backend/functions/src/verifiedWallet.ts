import * as admin from 'firebase-admin';
import { authenticatedCallRoute } from './verifiedCalls.js';
import { requireAdmin } from './expertCompensation.js';
import { verifiedCallsEnabled } from './secrets.js';

const ROOT = 'speakly';
const root = () => admin.database().ref(ROOT);
const paise = (value: unknown) => {
  const amount = Math.round(Number(value) * 100);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
};

export const claimSignupOffer = authenticatedCallRoute(
  async (_req, res, uid) => {
    const userRef = root().child('users/' + uid);
    const config = (
      await root().child('configs/signupOffer').once('value')
    ).val();
    const offerPaise = paise(config?.amount ?? 10);
    if (config?.active === false || !offerPaise) {
      return res.status(409).json({
        success: false,
        message: 'This offer is no longer available.',
      });
    }
    const now = Date.now();
    const result = await userRef.transaction(user => {
      if (user === null) return null;
      if (user.isExpert === true || user.offers?.signupOffer?.claimedAt)
        return undefined;
      return {
        ...user,
        wallet: {
          ...user.wallet,
          balance: (paise(user.wallet?.balance) + offerPaise) / 100,
        },
        offers: {
          ...user.offers,
          signupOffer: { claimedAt: now, amount: offerPaise / 100 },
        },
      };
    });
    if (!result.committed || !result.snapshot.exists()) {
      const message = result.snapshot.val()?.offers?.signupOffer?.claimedAt
        ? 'This signup offer has already been claimed.'
        : 'This offer is available only to regular users.';
      return res.status(409).json({ success: false, message });
    }
    return res.json({ amount: offerPaise / 100 });
  },
);

export const reserveVerifiedWithdrawal = authenticatedCallRoute(
  async (_req, res, uid) => {
    if (!verifiedCallsEnabled())
      return res.status(503).json({
        success: false,
        message: 'Verified withdrawals are unavailable',
      });
    const ref = root();
    const user = (await ref.child('users/' + uid).once('value')).val();
    if (user?.isExpert !== true) {
      return res
        .status(403)
        .json({ success: false, message: 'Host access is required.' });
    }
    const configured = (
      await ref.child('configs/minimumWithdrawalAmount').once('value')
    ).val();
    const minimum = paise(configured) || 9900;
    const requestId = ref.child('withdrawalRequests').push().key!;
    const now = Date.now();
    const reservation = await ref
      .child('users/' + uid + '/expertEarnings')
      .transaction(earnings => {
        if (earnings === null) return null;
        if (
          earnings.verifiedPendingWithdrawal ||
          paise(earnings.verifiedAvailable) < minimum
        )
          return undefined;
        const request = {
          id: requestId,
          expertUid: uid,
          expertName: String(
            user.profile?.name || user.profile?.tamilName || 'Host',
          ),
          phone: String(user.phone || user.profile?.phone || ''),
          amount: paise(earnings.verifiedAvailable) / 100,
          status: 'pending',
          verifiedStatus: 'pending',
          verified: true,
          requestedAt: now,
          updatedAt: now,
        };
        return {
          ...earnings,
          verifiedAvailable: 0,
          verifiedPendingWithdrawal: request,
        };
      });
    const request = reservation.snapshot.val()?.verifiedPendingWithdrawal;
    if (!request) {
      return res.status(409).json({
        success: false,
        message: 'Verified earnings are below the withdrawal minimum.',
      });
    }
    // The authoritative reservation lives in earnings. Retrying recreates the queue
    // entry if the status copy failed after reserving the balance.
    if (
      !(
        await ref.child('withdrawalRequests/' + request.id).once('value')
      ).exists()
    ) {
      await ref
        .child('withdrawalRequests/' + request.id)
        .transaction(current => current ?? request);
    }
    await ref
      .child('users/' + uid + '/withdrawalRequests/' + request.id)
      .transaction(current => current ?? request);
    return res.json(request);
  },
);

export const processVerifiedWithdrawal = authenticatedCallRoute(
  async (req, res, uid) => {
    if (!verifiedCallsEnabled())
      return res.status(503).json({
        success: false,
        message: 'Verified withdrawals are unavailable',
      });
    try {
      await requireAdmin(uid);
    } catch (error) {
      if (error instanceof Error && error.message === 'FORBIDDEN') {
        return res
          .status(403)
          .json({ success: false, message: 'Admin access required.' });
      }
      throw error;
    }
    const id = req.params.requestId;
    const decision = req.body?.decision;
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{20}$/.test(id) ||
      (decision !== 'paid' && decision !== 'rejected')
    ) {
      return res
        .status(400)
        .json({ success: false, message: 'Invalid withdrawal decision.' });
    }
    const ref = root();
    const request = (
      await ref.child('withdrawalRequests/' + id).once('value')
    ).val();
    const expertUid = request?.expertUid;
    if (
      request?.verified !== true ||
      typeof expertUid !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(expertUid)
    ) {
      return res.status(409).json({
        success: false,
        message: 'This request has no verified reservation.',
      });
    }
    const now = Date.now();
    const result = await ref
      .child('users/' + expertUid + '/expertEarnings')
      .transaction(earnings => {
        if (earnings === null) return null;
        const reservation = earnings.verifiedPendingWithdrawal;
        if (reservation?.id !== id || paise(reservation.amount) <= 0)
          return undefined;
        const amount = paise(reservation.amount);
        return {
          ...earnings,
          verifiedPendingWithdrawal: null,
          verifiedAvailable:
            (paise(earnings.verifiedAvailable) +
              (decision === 'rejected' ? amount : 0)) /
            100,
          verifiedWithdrawn:
            (paise(earnings.verifiedWithdrawn) +
              (decision === 'paid' ? amount : 0)) /
            100,
          verifiedWithdrawalResults: {
            ...earnings.verifiedWithdrawalResults,
            [id]: {
              ...reservation,
              status: decision,
              verifiedStatus: decision,
              processedAt: now,
              processedBy: uid,
              updatedAt: now,
            },
          },
        };
      });
    const processed = result.snapshot.val()?.verifiedWithdrawalResults?.[id];
    if (!processed) {
      return res.status(409).json({
        success: false,
        message: 'This request has no verified reservation.',
      });
    }
    await ref.update({
      ['withdrawalRequests/' + id]: processed,
      ['users/' + expertUid + '/withdrawalRequests/' + id]: processed,
    });
    if (processed.status !== decision) {
      return res.status(409).json({
        success: false,
        message: 'This request was already processed.',
      });
    }
    return res.json({ success: true });
  },
);
