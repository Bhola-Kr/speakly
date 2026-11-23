import {
  getAnalytics,
  logEvent,
  logLogin,
  logPurchase,
  logScreenView,
  setUserId,
  setUserProperty,
} from '@react-native-firebase/analytics';
import auth from '@react-native-firebase/auth';
import database from '@react-native-firebase/database';
import { AppEventsLogger, Settings } from 'react-native-fbsdk-next';

import type { PaymentTransaction } from '../api/api';
import {
  GOOGLE_DEFAULT_PAYMENT_PHONE,
  isLegacyGooglePaymentPhone,
} from '../constants/constants';
import {
  hasValidName,
  isAnonymousProfileName,
} from '../utils/profileValidation';
import { sha256Hex } from '../utils/sha256';
import { databaseRef } from './firebase';

// Public app configuration from Meta for Developers.
const META_APP_ID = '1674665194000370';
const META_CLIENT_TOKEN = 'f09e92fb305d81235d9389e4cae9655c';
const META_APP_NAME = 'Speakly 121';
let metaReady = false;

export const initializeMetaAppEvents = () => {
  if (metaReady || !META_APP_ID || !META_CLIENT_TOKEN) {
    return;
  }

  try {
    Settings.setAppID(META_APP_ID);
    Settings.setClientToken(META_CLIENT_TOKEN);
    Settings.setAppName(META_APP_NAME);
    Settings.setAutoLogAppEventsEnabled(true);
    Settings.initializeSDK();
    metaReady = true;
  } catch (error) {
    if (__DEV__) console.warn('Meta App Events initialization failed:', error);
  }
};

const trackMetaEvent = (
  eventName: string,
  parameters?: Record<string, string | number>,
  valueToSum?: number,
) => {
  initializeMetaAppEvents();
  if (!metaReady) return;
  try {
    if (valueToSum === undefined) {
      AppEventsLogger.logEvent(eventName, parameters || {});
    } else {
      AppEventsLogger.logEvent(eventName, valueToSum, parameters || {});
    }
  } catch (error) {
    if (__DEV__) console.warn('Meta App Event failed:', error);
  }
};

/** Meta event parameters accept only strings and numbers. */
const metaBool = (value: boolean) => (value ? 'true' : 'false');

const safelyTrack = (operation: () => Promise<void>) => {
  // Run on a detached promise so analytics initialization and event delivery
  // can never delay a user-facing flow or throw into its caller.
  Promise.resolve()
    .then(operation)
    .catch(error => {
      if (__DEV__) console.warn('Analytics event failed:', error);
    });
};

// ============================================
// META ONE-TIME MILESTONES
// ============================================
//
// One-time Meta events (registration, trial, first purchase, first paid call)
// are gated on a marker stored in the user's Realtime Database record, so they
// never fire twice across reinstalls, re-logins or devices. The transaction
// commits for exactly one caller; every later attempt aborts.

const metaEventsPath = (uid: string) => `users/${uid}/metaEvents`;

const isCurrentMetaUser = (uid: string) =>
  Boolean(uid) && auth().currentUser?.uid === uid;

const canTrackMetaUser = (uid: string) => {
  if (!isCurrentMetaUser(uid)) return false;
  initializeMetaAppEvents();
  return metaReady;
};

const claimMetaMilestone = async (uid: string, key: string) => {
  if (!canTrackMetaUser(uid)) return false;
  const result = await databaseRef(`${metaEventsPath(uid)}/${key}`).transaction(
    current => {
      if (current) return;
      return Date.now();
    },
    undefined,
    false,
  );
  return result.committed && isCurrentMetaUser(uid);
};

// ============================================
// META USER DATA
// ============================================

export type MetaUserSource = {
  email?: unknown;
  phone?: unknown;
  name?: unknown;
};

const normalizeMetaPhone = (value: unknown) => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let digits = String(value).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  // Only valid Indian mobile numbers (91 + 10 digits starting 6-9). The shared
  // Google payment placeholder is not the user's number and is never sent.
  if (!/^91[6-9]\d{9}$/.test(digits)) return '';
  if (
    digits.endsWith(GOOGLE_DEFAULT_PAYMENT_PHONE) ||
    isLegacyGooglePaymentPhone(digits)
  ) {
    return '';
  }
  return digits;
};

const normalizeMetaEmail = (value: unknown) => {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
};

const splitMetaName = (value: unknown) => {
  if (
    typeof value !== 'string' ||
    !hasValidName(value, 2) ||
    isAnonymousProfileName(value)
  ) {
    return {};
  }
  const name = value.trim();
  const [firstName, ...rest] = name.split(/\s+/);
  return {
    firstName: firstName.toLowerCase(),
    ...(rest.length ? { lastName: rest.join(' ').toLowerCase() } : {}),
  };
};

/** Builds Meta user data from a `users/{uid}` record. */
export const metaUserSourceFromRecord = (
  record?: (MetaUserSource & { profile?: MetaUserSource }) | null,
): MetaUserSource => ({
  email: record?.email || record?.profile?.email,
  phone:
    normalizeMetaPhone(record?.phone) ||
    normalizeMetaPhone(record?.profile?.phone),
  name: record?.profile?.name,
});

// The uid of a phone-OTP account is the phone number itself, and setUserID is
// sent to Meta unhashed. Send a stable SHA-256 of the uid instead.
const metaUserIdFor = (uid: string) => sha256Hex(`speakly:${uid}`);

/**
 * Sets Meta advanced-matching data (hashed by the SDK) and the user ID.
 * Called after login/registration and on app start for a signed-in user.
 */
export const identifyMetaUser = (uid: string, source: MetaUserSource) => {
  try {
    if (!canTrackMetaUser(uid)) return;
    const firebaseUser = auth().currentUser;
    const email =
      normalizeMetaEmail(source.email) ||
      normalizeMetaEmail(firebaseUser?.email);
    const phone =
      normalizeMetaPhone(firebaseUser?.phoneNumber) ||
      normalizeMetaPhone(source.phone);
    const name = source.name || firebaseUser?.displayName;
    AppEventsLogger.setUserData({
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...splitMetaName(name),
      country: 'in',
    });
    AppEventsLogger.setUserID(metaUserIdFor(uid));
  } catch (error) {
    if (__DEV__) console.warn('Meta user data failed:', error);
  }
};

/**
 * Clears Meta user data and user ID on logout. This SDK version has no
 * clearUserData(); setUserData({}) passes null for every field on both
 * platforms, which removes the stored values.
 */
export const clearMetaUser = () => {
  try {
    if (auth().currentUser) return;
    initializeMetaAppEvents();
    if (!metaReady) return;
    AppEventsLogger.setUserID(null);
    AppEventsLogger.setUserData({});
  } catch (error) {
    if (__DEV__) console.warn('Meta user data clear failed:', error);
  }
};

// ============================================
// IDENTITY / LOGIN
// ============================================

export const identifyAnalyticsUser = (uid: string, role: 'caller' | 'expert') =>
  safelyTrack(async () => {
    const analytics = getAnalytics();
    await setUserId(analytics, uid);
    await setUserProperty(analytics, 'user_role', role);
  });

type LoginMethod = 'phone_otp' | 'google';

const META_REGISTRATION_METHOD: Record<LoginMethod, string> = {
  phone_otp: 'phone',
  google: 'google',
};

/**
 * Meta CompletedRegistration: fires only for a newly created account, and only
 * once per user (server-side marker), so re-logins and reinstalls never repeat
 * it.
 */
const trackMetaRegistration = async (uid: string, method: LoginMethod) => {
  if (!(await claimMetaMilestone(uid, 'registration'))) return;
  trackMetaEvent(AppEventsLogger.AppEvents.CompletedRegistration, {
    [AppEventsLogger.AppEventParams.RegistrationMethod]:
      META_REGISTRATION_METHOD[method],
  });
};

const trackAuthentication = (
  uid: string,
  isExpert: boolean,
  method: LoginMethod,
  isNewUser: boolean,
  userSource?: MetaUserSource,
) => {
  const role = isExpert ? 'expert' : 'caller';
  safelyTrack(async () => {
    const analytics = getAnalytics();
    await setUserId(analytics, uid);
    await setUserProperty(analytics, 'user_role', role);
    await logLogin(analytics, { method });
    if (isNewUser) {
      await logEvent(analytics, 'sign_up', { method });
    }
  });

  safelyTrack(async () => {
    if (!canTrackMetaUser(uid)) return;
    identifyMetaUser(uid, userSource || {});
    trackMetaEvent('Login', { method, user_role: role });
    if (isNewUser) {
      await trackMetaRegistration(uid, method);
    }
  });
};

export const trackLoginSuccess = (
  uid: string,
  isExpert: boolean,
  isNewUser = false,
  userSource?: MetaUserSource,
) => trackAuthentication(uid, isExpert, 'phone_otp', isNewUser, userSource);

export const trackGuestAuthentication = trackAuthentication;

export const trackLoginModalEvent = (
  eventName:
    | 'LoginModalOpened'
    | 'LoginModalDismissed'
    | 'LoginMethodSelected'
    | 'LoginOtpRequested'
    | 'LoginOtpRequestFailed'
    | 'LoginOtpVerificationFailed'
    | 'LoginGoogleFailed',
  parameters: Record<string, string | number> = {},
) =>
  safelyTrack(async () => {
    trackMetaEvent(eventName, parameters);
    await logEvent(getAnalytics(), eventName.toLowerCase(), parameters);
  });

// ============================================
// CALLS
// ============================================

export const trackCallLifecycle = (
  eventName:
    | 'OutgoingCallAttempted'
    | 'OutgoingCallRinging'
    | 'OutgoingCallCancelled'
    | 'OutgoingCallRejected'
    | 'OutgoingCallTimedOut'
    | 'IncomingCallAccepted'
    | 'IncomingCallDeclined'
    | 'CallEnded'
    | 'CallConnectionLost'
    | 'CallReconnected',
  parameters: Record<string, string | number> = {},
) =>
  safelyTrack(async () => {
    trackMetaEvent(eventName, parameters);
    await logEvent(getAnalytics(), eventName.toLowerCase(), parameters);
  });

export const trackCallConnected = (
  role: 'caller' | 'expert',
  ratePerMinute: number,
) =>
  safelyTrack(async () => {
    trackMetaEvent(
      'CallConnected',
      {
        user_role: role,
        rate_per_minute: ratePerMinute,
      },
      ratePerMinute,
    );
    await logEvent(getAnalytics(), 'call_connected', {
      user_role: role,
      rate_per_minute: ratePerMinute,
    });
  });

/** Firebase call_ended. Meta receives CallCompleted instead (see below). */
export const trackCallEnded = (
  role: 'caller' | 'expert',
  durationSeconds: number,
  reason: string,
) =>
  safelyTrack(async () => {
    await logEvent(getAnalytics(), 'call_ended', {
      user_role: role,
      duration_seconds: Math.max(0, Math.floor(durationSeconds)),
      end_reason: reason,
    });
  });

/**
 * Meta StartTrial: the caller's free first call has started. Once per user.
 */
export const trackMetaFreeTrialStarted = (uid: string) =>
  safelyTrack(async () => {
    if (!uid || !(await claimMetaMilestone(uid, 'startTrial'))) return;
    trackMetaEvent(
      AppEventsLogger.AppEvents.StartTrial,
      { [AppEventsLogger.AppEventParams.Currency]: 'INR' },
      0,
    );
  });

type MetaCallEnd = {
  uid: string;
  callId?: string;
  durationSeconds: number;
  /** The free-call window was active for this call. */
  freeWindowActive: boolean;
  /** The caller has claimed the signup offer (first completed call is free). */
  signupOfferClaimed: boolean;
  /** At least one minute was charged to the caller's balance. */
  billed: boolean;
};

/**
 * Meta CallCompleted (every connected caller call) and FirstPaidCall (first
 * billed call after the free trial, once per user).
 *
 * call_number comes from a per-user counter in the database, seeded from the
 * caller's completed call history so existing users continue their count.
 */
export const trackMetaCallCompleted = (call: MetaCallEnd) =>
  safelyTrack(async () => {
    if (!canTrackMetaUser(call.uid)) return;
    const historySnapshot = await databaseRef(`callHistory/${call.uid}`).once(
      'value',
    );
    const priorCompleted = Object.values(historySnapshot.val() || {}).filter(
      (item: any) =>
        item?.status === 'Completed' &&
        (!call.callId || item?.callId !== call.callId),
    ).length;

    if (!isCurrentMetaUser(call.uid)) return;
    if (
      call.callId &&
      !(await claimMetaMilestone(call.uid, `calls/${call.callId}`))
    ) {
      return;
    }
    const counter = await databaseRef(
      `${metaEventsPath(call.uid)}/callCount`,
    ).transaction(
      current => {
        const count = Number(current);
        return (
          (Number.isFinite(count) && count > 0 ? count : priorCompleted) + 1
        );
      },
      undefined,
      false,
    );
    if (!counter.committed || !isCurrentMetaUser(call.uid)) return;
    const callNumber = Number(counter.snapshot.val()) || priorCompleted + 1;

    // Same rule the call screen uses: a caller who claimed the signup offer
    // gets their first completed call free.
    const isFree =
      call.freeWindowActive ||
      (call.signupOfferClaimed && priorCompleted === 0);
    const durationSec = Math.max(0, Math.floor(call.durationSeconds));

    trackMetaEvent('CallCompleted', {
      duration_sec: durationSec,
      is_free: metaBool(isFree),
      call_number: callNumber,
    });

    if (isFree || !call.billed) return;
    const freeCalls = call.signupOfferClaimed ? 1 : 0;
    const hadPaidCallBefore = priorCompleted > freeCalls;
    if (hadPaidCallBefore) return;
    if (!(await claimMetaMilestone(call.uid, 'firstPaidCall'))) return;
    trackMetaEvent('FirstPaidCall', { duration_sec: durationSec });
  });

export const trackFirstCallOfferApplied = (coins: number) =>
  safelyTrack(() => {
    trackMetaEvent('FirstCallOfferApplied', { coins_credited: coins }, coins);
    return logEvent(getAnalytics(), 'first_call_offer_applied', {
      free_minutes: 2,
      coins_credited: coins,
    });
  });

// ============================================
// CHECKOUT / PAYMENTS
// ============================================

/** Meta InitiatedCheckout: the recharge screen was opened. */
export const trackMetaCheckoutOpened = (amount: number) =>
  safelyTrack(async () => {
    if (!(amount > 0)) return;
    trackMetaEvent(
      AppEventsLogger.AppEvents.InitiatedCheckout,
      { [AppEventsLogger.AppEventParams.Currency]: 'INR' },
      amount,
    );
  });

/** Firebase begin_checkout: the user tapped Pay. */
export const trackCheckoutStarted = (amount: number, coins: number) =>
  safelyTrack(() =>
    logEvent(getAnalytics(), 'begin_checkout', {
      currency: 'INR',
      value: amount,
      coins,
    }),
  );

export const trackScreenView = (screenName: string) =>
  safelyTrack(() => {
    const analytics = getAnalytics();
    return logScreenView(analytics, {
      screen_name: screenName,
      screen_class: screenName,
    });
  });

export const trackCallStarted = (
  role: 'caller' | 'expert',
  ratePerMinute: number,
) =>
  safelyTrack(() => {
    trackMetaEvent(
      'CallStarted',
      {
        user_role: role,
        rate_per_minute: ratePerMinute,
      },
      ratePerMinute,
    );
    const analytics = getAnalytics();
    return logEvent(analytics, 'call_started', {
      user_role: role,
      rate_per_minute: ratePerMinute,
    });
  });

/**
 * Firebase purchase events after checkout returns success. Meta purchases are
 * reported from the server-written payment history instead
 * (reportConfirmedMetaPurchases), which also covers payments the webhook
 * confirms after the checkout screen has closed.
 */
export const trackPaymentSuccess = (
  payment: PaymentTransaction,
  gateway: 'payu' | 'razorpay',
) =>
  safelyTrack(async () => {
    const analytics = getAnalytics();
    const purchase = {
      transaction_id: payment.transactionId,
      currency: payment.currency,
      value: payment.amount,
      payment_type: gateway,
      coins_credited: payment.creditedAmount,
    };

    await logPurchase(analytics, purchase);
    await logEvent(analytics, 'payment_success', purchase);
  });

const confirmedAtOf = (payment: PaymentTransaction) =>
  Number(payment.creditedAt || payment.updatedAt || payment.createdAt || 0);

/**
 * Starts Meta purchase reporting for this user. Payments the server confirmed
 * before this point are history and are never reported, so updating the app
 * does not replay old purchases. Stored per user, so it survives reinstalls.
 */
export const ensureMetaPurchaseBaseline = (uid: string) =>
  safelyTrack(async () => {
    if (canTrackMetaUser(uid)) await getMetaPurchaseBaseline(uid);
  });

const purchaseBaselines = new Map<string, Promise<number>>();

const getMetaPurchaseBaseline = (uid: string) => {
  const pending = purchaseBaselines.get(uid);
  if (pending) return pending;

  const load = async () => {
    const ref = databaseRef(`${metaEventsPath(uid)}/purchaseTrackingSince`);
    const snapshot = await ref.once('value');
    if (snapshot.exists()) return Number(snapshot.val()) || 0;
    if (!isCurrentMetaUser(uid)) return 0;
    // Keep the earliest baseline even when two devices start tracking together.
    const result = await ref.transaction(
      current => current ?? database.ServerValue.TIMESTAMP,
      undefined,
      false,
    );
    return Number(result.snapshot.val()) || 0;
  };

  const request = load().finally(() => purchaseBaselines.delete(uid));
  purchaseBaselines.set(uid, request);
  return request;
};

const purchaseReportQueues = new Map<string, Promise<void>>();

/**
 * Meta Purchase (every server-confirmed recharge) and FirstPurchase (first
 * ever successful payment, once per user).
 *
 * Reads `users/{uid}/paymentHistory`, which only the payment backend writes,
 * and reports only entries with status "success". Pending, failed and
 * cancelled payments are never reported. Each transaction is reported once,
 * guarded by a per-transaction marker.
 */
export const reportConfirmedMetaPurchases = (
  uid: string,
  paymentHistory: Record<string, PaymentTransaction> | null | undefined,
) => {
  if (!uid || !paymentHistory) return;

  // Serialize history updates for each account independently.
  const previous = purchaseReportQueues.get(uid) ?? Promise.resolve();
  const report = previous
    .then(async () => {
      if (!canTrackMetaUser(uid)) return;
      const confirmed = Object.values(paymentHistory)
        .filter(
          payment =>
            payment?.status === 'success' &&
            typeof payment.transactionId === 'string' &&
            payment.transactionId &&
            Number.isFinite(Number(payment.amount)) &&
            Number(payment.amount) > 0,
        )
        .sort((a, b) => confirmedAtOf(a) - confirmedAtOf(b));
      if (confirmed.length === 0) return;

      const baseline = await getMetaPurchaseBaseline(uid);
      if (!baseline) return;
      const firstTransactionId = confirmed[0].transactionId;

      for (const payment of confirmed) {
        if (!isCurrentMetaUser(uid)) return;
        if (!(confirmedAtOf(payment) >= baseline)) continue;
        const { transactionId } = payment;
        // RTDB keys cannot contain . # $ [ ] /
        const markerKey = transactionId.replace(/[.#$[\]/]/g, '_');
        if (!(await claimMetaMilestone(uid, `purchases/${markerKey}`))) {
          continue;
        }

        const amount = Number(payment.amount);
        const isFirstPurchase = transactionId === firstTransactionId;
        try {
          AppEventsLogger.logPurchase(amount, payment.currency || 'INR', {
            [AppEventsLogger.AppEventParams.ContentType]: 'wallet_recharge',
            [AppEventsLogger.AppEventParams.OrderId]: transactionId,
            is_first_purchase: metaBool(isFirstPurchase),
          });
        } catch (error) {
          if (__DEV__) console.warn('Meta purchase event failed:', error);
        }

        if (
          isFirstPurchase &&
          (await claimMetaMilestone(uid, 'firstPurchase'))
        ) {
          trackMetaEvent('FirstPurchase', { amount }, amount);
        }
      }
    })
    .catch(error => {
      if (__DEV__) console.warn('Meta purchase reporting failed:', error);
    })
    .finally(() => {
      if (purchaseReportQueues.get(uid) === report) {
        purchaseReportQueues.delete(uid);
      }
    });
  purchaseReportQueues.set(uid, report);
};
