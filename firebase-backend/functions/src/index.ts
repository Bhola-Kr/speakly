import { logger, https } from 'firebase-functions/v1';
import express, { Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { RECHARGE_PACKS } from './constants';
import {
  FIREBASE_DATABASE_URL,
  FIREBASE_PROJECT_ID,
  MSG91_AUTH_KEY,
  MSG91_WIDGET_ID,
  MSG91_WIDGET_API_URL,
  MSG91_VERIFY_ACCESS_TOKEN_URL,
  OUTBOUND_IP_URL,
} from './secrets';
import {
  generatePaymentHash,
  confirmPayment,
  confirmRazorpayPayment,
  initiatePayment,
  initiateRazorpayPayment,
  listPayments,
  listUserPaymentsForAdmin,
  payuWebhook,
  razorpayWebhook,
  verifyPayment,
} from './payments';
import {
  authenticatedUid,
  getExpertCompensationForAdmin,
  getMyExpertCompensation,
  notifyExpertApproval,
  notifyAdminsOfExpertApplication,
  requireAdmin,
  settleExpertEarnings,
  updateExpertCompensation,
} from './expertCompensation';
import { closeVerifiedCall, endVerifiedCallRoom, isDatabaseKey } from './staleCalls';
import { endCallForAdmin } from './adminCalls';
import { sendIncomingCallToDevices } from './callPushDevices';
import { generateLegacyAgoraTokens } from './legacyAgora';
import {
  callIdIsValid, chargeVerifiedCall, createAdminCall, createVerifiedCall, getAdminCallStatus,
  getVerifiedCallToken, isVerifiedAdminCall,
  verifyAgoraCallback,
} from './verifiedCalls';
import { claimSignupOffer, reserveVerifiedWithdrawal, processVerifiedWithdrawal } from './verifiedWallet';

const app = express();
const handleAgoraRtcEvent = async (req: Request, res: Response) => {
  await verifyAgoraCallback(req, res, endVerifiedCallRoom);
};

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const FIREBASE_DATA_ROOT = 'speakly';
const HOST_FOLLOW_UP_MAX_LENGTH = 240;
const INCOMING_CALL_RING_MS = 50_000;

admin.initializeApp({
  projectId: FIREBASE_PROJECT_ID,
  databaseURL: FIREBASE_DATABASE_URL,
});

function normalizePhone(phone: string): string {
  const mobile = phone.replace(/\D/g, '');
  if (mobile.length === 10) {
    return `91${mobile}`;
  }

  return mobile;
}

app.get('/myIp', async (_req, res) => {
  try {
    const response = await fetch(OUTBOUND_IP_URL);
    const data = await response.json();

    logger.info('Firebase outbound IP', data);

    return res.json(data);
  } catch (error) {
    logger.error('IP check failed', error);

    return res.status(500).json({
      success: false,
    });
  }
});

async function getUserFcmToken(uid: string) {
  const tokenSnapshot = await admin
    .database()
    .ref(`${FIREBASE_DATA_ROOT}/users/${uid}/fcmTokens`)
    .once('value');
  const tokenData = tokenSnapshot.val();
  const token = typeof tokenData === 'string' ? tokenData : tokenData?.token;

  return typeof token === 'string' && token.trim() ? token.trim() : null;
}

async function deliverHostFollowUp(
  recipientUid: string,
  hostUid: string,
  body: string,
  profile: any,
  callId?: string,
) {
  const token = await getUserFcmToken(recipientUid);
  if (!token) return false;
  const hostName =
    String(profile?.tamilName || profile?.name || '').trim().slice(0, 100) ||
    'Your host';
  try {
    await admin.messaging().send({
      token,
      notification: { title: hostName, body },
      data: {
        type: 'host_follow_up',
        senderUid: hostUid,
        senderName: hostName,
        ...(callId ? { callId } : {}),
      },
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default' } } },
    });
    return true;
  } catch (error: any) {
    if (
      error?.code === 'messaging/registration-token-not-registered' ||
      error?.code === 'messaging/invalid-registration-token'
    ) {
      return false;
    }
    throw error;
  }
}

app.post('/sendChatNotification', async (req: Request, res: Response) => {
  try {
    const {
      type,
      recipientUid,
      senderUid,
      senderName,
      conversationId,
      messageId,
      messageType,
      preview,
    } = req.body;

    if (
      type !== 'chat_message' ||
      typeof recipientUid !== 'string' ||
      !recipientUid.trim() ||
      typeof senderUid !== 'string' ||
      !senderUid.trim() ||
      typeof senderName !== 'string' ||
      !senderName.trim() ||
      typeof conversationId !== 'string' ||
      !conversationId.trim() ||
      typeof messageId !== 'string' ||
      !messageId.trim() ||
      (messageType !== 'text' && messageType !== 'voice') ||
      typeof preview !== 'string'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Valid chat notification data is required',
      });
    }

    const fcmToken = await getUserFcmToken(recipientUid.trim());

    if (!fcmToken) {
      return res.status(200).json({ success: true, delivered: false });
    }

    await admin.messaging().send({
      token: fcmToken,
      notification: {
        title: senderName.trim().slice(0, 100),
        body: preview.slice(0, 200),
      },
      data: {
        type: 'chat_message',
        senderUid: senderUid.trim(),
        senderName: senderName.trim(),
        conversationId: conversationId.trim(),
        messageId: messageId.trim(),
        messageType,
        recipientUid: recipientUid.trim(),
      },
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default' } } },
    });

    return res.status(200).json({ success: true, delivered: true });
  } catch (error) {
    logger.error('Send Chat Notification Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to send chat notification',
    });
  }
});

app.post('/sendCallNotification', async (req: Request, res: Response) => {
  try {
    const callerUid = await authenticatedUid(req).catch(() => null);
    if (!callerUid) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const { type, recipientUid, femaleUid, callId } = req.body || {};

    if (
      type !== 'incoming_call' ||
      !isDatabaseKey(femaleUid) ||
      recipientUid !== femaleUid ||
      !callIdIsValid(callId)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Valid incoming call notification data is required',
      });
    }

    const roomRef = admin.database().ref(`${FIREBASE_DATA_ROOT}/rooms/${femaleUid}`);
    const now = Date.now();
    const ringing = await roomRef.transaction(room => {
      if (room === null) return null;
      if (
        room.currentCallId !== callId ||
        room.male?.uid !== callerUid ||
        room.female?.uid !== femaleUid ||
        room.status !== 'calling'
      ) return undefined;
      return {
        ...room,
        status: 'ringing',
        callPushStatus: 'pending',
        ringExpiresAt: now + INCOMING_CALL_RING_MS,
        updatedAt: now,
      };
    });
    const room = ringing.snapshot.val();
    if (!ringing.committed || !room) {
      return res.json({ success: true, delivered: false });
    }
    const adminCall = room.adminCall === true && await isVerifiedAdminCall(callId, femaleUid, callerUid);
    const callerName = adminCall ? 'Speakly Support' :
      String(room.male.name || 'Someone').trim().slice(0, 100) || 'Someone';
    // A data-only Android push lets native code post the live call immediately.
    const userRef = admin.database().ref(`${FIREBASE_DATA_ROOT}/users/${femaleUid}`);
    const sent = await sendIncomingCallToDevices(userRef, {
      data: {
        type: 'incoming_call',
        femaleUid,
        callId,
        callerName,
        ...(adminCall ? { adminCall: 'true' } : {}),
        expiresAt: String(room.ringExpiresAt),
      },
      android: { priority: 'high' },
      apns: {
        headers: {
          'apns-collapse-id': callId,
          'apns-expiration': String(Math.floor(room.ringExpiresAt / 1000)),
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: {
              title: adminCall ? 'Verified Speakly member' : 'Incoming Voice Call',
              body: adminCall ? 'Speakly Support is calling. No host earnings.' : `${callerName} is calling you`,
            },
            category: 'incoming-call',
            sound: 'default',
          },
        },
      },
    }, room.ringExpiresAt).catch(error => {
      logger.error('Unable to dispatch incoming call push', { callId, error });
      return false;
    });

    await roomRef.transaction(current => {
      if (current === null) return null;
      if (current?.currentCallId !== callId || current.status !== 'ringing') return;
      return { ...current, callPushStatus: sent ? 'sent' : 'unavailable' };
    });
    return res.status(200).json({ success: true, delivered: sent });
  } catch (error) {
    logger.error('Send Call Notification Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to send incoming call notification',
    });
  }
});

app.post('/sendHostFollowUpNotification', async (req: Request, res: Response) => {
  try {
    const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const hostUid = (await admin.auth().verifyIdToken(match[1])).uid;
    const { recipientUid, callId, message } = req.body;
    const callerUid = typeof recipientUid === 'string' ? recipientUid.trim() : '';
    const historyId = typeof callId === 'string' ? callId.trim() : '';
    const body = typeof message === 'string' ? message.trim() : '';
    if (
      !isDatabaseKey(callerUid) ||
      !isDatabaseKey(historyId) ||
      !body ||
      body.length > HOST_FOLLOW_UP_MAX_LENGTH
    ) {
      return res.status(400).json({ success: false, message: 'A caller and message of 240 characters or less are required' });
    }

    const historySnapshot = await admin.database()
      .ref(`${FIREBASE_DATA_ROOT}/callHistory/${hostUid}/${historyId}`)
      .once('value');
    const history = historySnapshot.val();
    if (!history || history.femaleInfo?.uid !== hostUid || history.maleInfo?.uid !== callerUid) {
      return res.status(403).json({ success: false, message: 'This caller is not in your call history' });
    }

    const hostSnapshot = await admin.database()
      .ref(`${FIREBASE_DATA_ROOT}/users/${hostUid}/profile`)
      .once('value');
    const delivered = await deliverHostFollowUp(
      callerUid,
      hostUid,
      body,
      hostSnapshot.val(),
      historyId,
    );
    return res.status(200).json({ success: true, delivered });
  } catch (error) {
    logger.error('Send Host Follow Up Notification Error', error);
    return res.status(500).json({ success: false, message: 'Unable to send notification' });
  }
});

app.post('/admin/notifications/host', async (req: Request, res: Response) => {
  const uid = await authenticatedUid(req).catch(() => null);
  if (!uid) {
    return res.status(401).json({ success: false, message: 'Sign in required' });
  }

  try {
    await requireAdmin(uid);
    const { hostUid, recipientUid, message } = req.body || {};
    const body = typeof message === 'string' ? message.trim() : '';
    if (
      !isDatabaseKey(hostUid) ||
      !isDatabaseKey(recipientUid) ||
      hostUid === recipientUid ||
      !body ||
      body.length > HOST_FOLLOW_UP_MAX_LENGTH
    ) {
      return res.status(400).json({
        success: false,
        message: 'Select a host and a recipient and enter up to 240 characters.',
      });
    }

    const host = admin.database().ref(`${FIREBASE_DATA_ROOT}/users/${hostUid}`);
    const [hostAccess, profile] = await Promise.all([
      host.child('isExpert').once('value'),
      host.child('profile').once('value'),
    ]);
    if (hostAccess.val() !== true) {
      return res.status(404).json({
        success: false,
        message: 'The selected host is no longer available.',
      });
    }

    const delivered = await deliverHostFollowUp(
      recipientUid,
      hostUid,
      body,
      profile.val(),
    );
    return res.json({ success: true, delivered });
  } catch (error) {
    if (error instanceof Error && error.message === 'FORBIDDEN') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    logger.error('Unable to send host notification for admin', error);
    return res.status(500).json({ success: false, message: 'Unable to send notification' });
  }
});

app.get('/rechargePacks', async (_req: Request, res: Response) => {
  try {
    return res.status(200).json({
      success: true,
      data: RECHARGE_PACKS,
    });
  } catch (error) {
    logger.error('Get Recharge Packs Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to get recharge packs',
    });
  }
});

app.post('/payments/initiate', initiatePayment);
app.post('/payments/razorpay/initiate', initiateRazorpayPayment);
app.post('/payments/hash', generatePaymentHash);
app.post('/payments/:transactionId/confirm', confirmPayment);
app.post('/payments/:transactionId/razorpay/confirm', confirmRazorpayPayment);
app.post('/payments/:transactionId/verify', verifyPayment);
app.get('/payments', listPayments);
app.get('/admin/users/:uid/payment-history', listUserPaymentsForAdmin);
app.post('/payu/callback', payuWebhook);
app.post('/razorpay/webhook', razorpayWebhook);
app.get('/expert-compensation/me', getMyExpertCompensation);
app.get('/admin/users/:uid/expert-compensation', getExpertCompensationForAdmin);
app.put('/admin/users/:uid/expert-compensation', updateExpertCompensation);
app.post('/calls/:callId/settle-expert-earnings', settleExpertEarnings);
app.post('/calls/verified', createVerifiedCall);
app.post('/admin/calls', createAdminCall);
app.get('/calls/:callId/admin-status', getAdminCallStatus);
app.get('/calls/:callId/rtc-token', getVerifiedCallToken);
app.post('/calls/:callId/charge-minute', chargeVerifiedCall);
app.post('/calls/:callId/close', closeVerifiedCall);
app.post('/agora/rtc-events', handleAgoraRtcEvent);
app.post('/offers/signup/claim', claimSignupOffer);
app.post('/withdrawals/verified', reserveVerifiedWithdrawal);
app.post('/admin/withdrawals/:requestId/verified', processVerifiedWithdrawal);
app.post('/admin/rooms/:roomId/calls/:callId/end', endCallForAdmin);
app.post(
  '/admin/users/:uid/expert-approval-notification',
  notifyExpertApproval,
);
app.post('/expert-applications/notify-admins', notifyAdminsOfExpertApplication);

// ============================================
// MSG91 OTP WIDGET - SEND OTP
// ============================================
app.post('/sendOtp', async (req: Request, res: Response) => {
  try {
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'phone is required',
      });
    }

    if (!MSG91_AUTH_KEY) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 auth key is not configured',
      });
    }

    if (!MSG91_WIDGET_ID) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 widget ID is not configured',
      });
    }

    const mobile = normalizePhone(phone);

    if (mobile.length !== 12 || !mobile.startsWith('91')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Indian phone number',
      });
    }

    const response = await fetch(
      `${MSG91_WIDGET_API_URL}/sendOtp`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          authkey: MSG91_AUTH_KEY,
        },
        body: JSON.stringify({
          widgetId: MSG91_WIDGET_ID,
          identifier: mobile,
        }),
      },
    );

    const data = await response.json();

    logger.info('MSG91 Send OTP Response', {
      status: response.status,
      data,
    });

    if (!response.ok || data?.type === 'error') {
      return res.status(400).json({
        success: false,
        message: data?.message || 'Unable to send OTP',
      });
    }

    // MSG91 returns reqId in data.message
    const reqId = data?.message;

    if (!reqId) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 did not return reqId',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'OTP sent successfully',
      reqId,
    });
  } catch (error) {
    logger.error('MSG91 Send OTP Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to send OTP',
    });
  }
});

// ============================================
// MSG91 OTP WIDGET - VERIFY OTP
// ============================================
app.post('/verifyOtp', async (req: Request, res: Response) => {
  try {
    const { phone, otp, reqId } = req.body;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'phone is required',
      });
    }

    if (!otp) {
      return res.status(400).json({
        success: false,
        message: 'otp is required',
      });
    }

    if (!reqId) {
      return res.status(400).json({
        success: false,
        message: 'reqId is required',
      });
    }

    if (!MSG91_AUTH_KEY) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 auth key is not configured',
      });
    }

    if (!MSG91_WIDGET_ID) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 widget ID is not configured',
      });
    }

    const mobile = normalizePhone(phone);

    if (mobile.length !== 12 || !mobile.startsWith('91')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Indian phone number',
      });
    }

    // ==========================================
    // STEP 1: VERIFY OTP
    // ==========================================

    const verifyOtpResponse = await fetch(
      `${MSG91_WIDGET_API_URL}/verifyOtp`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authkey: MSG91_AUTH_KEY,
        },
        body: JSON.stringify({
          widgetId: MSG91_WIDGET_ID,
          identifier: mobile,
          reqId,
          otp: String(otp),
        }),
      },
    );

    const verifyOtpData = await verifyOtpResponse.json();

    logger.info('MSG91 Verify OTP Response', {
      status: verifyOtpResponse.status,
    });

    if (!verifyOtpResponse.ok || verifyOtpData?.type === 'error') {
      return res.status(401).json({
        success: false,
        message: verifyOtpData?.message || 'Invalid OTP',
      });
    }

    const accessToken = verifyOtpData?.message || verifyOtpData?.data?.message;

    if (!accessToken) {
      logger.error('MSG91 did not return access token');

      return res.status(500).json({
        success: false,
        message: 'MSG91 access token was not returned',
      });
    }

    logger.info('MSG91 Access Token Received', {
      accessTokenReceived: true,
    });

    // ==========================================
    // STEP 3: VERIFY ACCESS TOKEN
    // ==========================================

    const verifyAccessTokenResponse = await fetch(
      MSG91_VERIFY_ACCESS_TOKEN_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          authkey: MSG91_AUTH_KEY,
          'access-token': accessToken,
        }),
      },
    );

    const verifyAccessTokenData = await verifyAccessTokenResponse.json();

    logger.info('MSG91 Verify Access Token Response', {
      status: verifyAccessTokenResponse.status,
    });

    const identity = verifyAccessTokenData?.type === 'success'
      ? verifyAccessTokenData.message
      : verifyAccessTokenData?.data?.type === 'success'
      ? verifyAccessTokenData.data.message
      : null;
    if (
      !verifyAccessTokenResponse.ok ||
      typeof identity !== 'string' ||
      !/^\+?\d{10,12}$/.test(identity.trim()) ||
      normalizePhone(identity) !== mobile
    ) {
      return res.status(401).json({
        success: false,
        message: 'The code was not verified for this phone number.',
      });
    }

    // ==========================================
    // STEP 4: OTP VERIFIED
    // ==========================================

    const uid = mobile;

    try {
      await admin.auth().getUser(uid);
    } catch (error: any) {
      if (error.code === 'auth/user-not-found') {
        await admin.auth().createUser({
          uid,
          phoneNumber: `+${uid}`,
        });
      } else {
        throw error;
      }
    }

    // ==========================================
    // STEP 5: FIREBASE CUSTOM TOKEN
    // ==========================================

    const firebaseToken = await admin.auth().createCustomToken(uid);

    return res.status(200).json({
      success: true,
      message: 'OTP verified successfully',
      uid,
      token: firebaseToken,
    });
  } catch (error) {
    logger.error('MSG91 Verify OTP Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to verify OTP',
    });
  }
});

app.post('/resendOtp', async (req: Request, res: Response) => {
  try {
    const { phone, reqId } = req.body;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'phone is required',
      });
    }

    if (!reqId) {
      return res.status(400).json({
        success: false,
        message: 'reqId is required',
      });
    }

    if (!MSG91_AUTH_KEY) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 auth key is not configured',
      });
    }

    if (!MSG91_WIDGET_ID) {
      return res.status(500).json({
        success: false,
        message: 'MSG91 widget ID is not configured',
      });
    }

    const mobile = normalizePhone(phone);

    if (mobile.length !== 12 || !mobile.startsWith('91')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Indian phone number',
      });
    }

    // ==========================================
    // MSG91 RETRY OTP
    // ==========================================

    const body: Record<string, any> = {
      widgetId: MSG91_WIDGET_ID,
      identifier: mobile,
      reqId,
    };

    body.retryChannel = 11;
    const response = await fetch(
      `${MSG91_WIDGET_API_URL}/retryOtp`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authkey: MSG91_AUTH_KEY,
        },
        body: JSON.stringify(body),
      },
    );

    const data = await response.json();

    logger.info('MSG91 Resend OTP Response', {
      status: response.status,
      data,
    });

    // ==========================================
    // MSG91 ERROR
    // ==========================================

    if (!response.ok || data?.type === 'error') {
      return res.status(400).json({
        success: false,
        message: data?.message || 'Unable to resend OTP',
      });
    }

    // ==========================================
    // SUCCESS
    // ==========================================

    return res.status(200).json({
      success: true,
      message: 'OTP resent successfully',
      data,
    });
  } catch (error) {
    logger.error('MSG91 Resend OTP Error', error);

    return res.status(500).json({
      success: false,
      message: 'Unable to resend OTP',
    });
  }
});

// ============================================
// AGORA TOKEN
// ============================================
app.post('/generateAgoraToken', generateLegacyAgoraTokens);

app.post('/generateFirebaseToken', (_req: Request, res: Response) =>
  res.status(410).json({ success: false, message: 'Verify a one-time password to sign in.' }),
);

// ============================================
// HEALTH CHECK
// ============================================
app.get('/', (_req: Request, res: Response) => {
  res.json({
    success: true,
    message: 'Voice Tamil API Running 🚀',
  });
});

// ============================================
// FIREBASE FUNCTIONS
// ============================================
export const apiV2 = https.onRequest({ cors: true }, app);
export const agoraRtcEvents = https.onRequest(handleAgoraRtcEvent);
export { notifyAllUsersWhenExpertOnline } from './hostOnlineNotifications';
export { recordMissedCallHistory } from './missedCallHistory';
