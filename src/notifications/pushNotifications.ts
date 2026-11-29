import {
  AppState,
  DeviceEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import auth from '@react-native-firebase/auth';
import { FirebaseDatabaseTypes } from '@react-native-firebase/database';
import messaging, {
  FirebaseMessagingTypes,
} from '@react-native-firebase/messaging';
import notifee, {
  AndroidImportance,
  AndroidCategory,
  AndroidVisibility,
  AuthorizationStatus,
  EventType,
  Event,
  TriggerType,
  TimestampTrigger,
} from '@notifee/react-native';
import { hasCompletedSignup } from '../utils/profileValidation';
import { hasExpertVerificationToResume } from '../utils/expertOnboarding';
import { scopedDatabase as database } from '../firebase/firebase';
import RoomService, { type Room } from '../firebase/RoomService';

const CHANNEL_ID = 'voicetamil_general';
// Android notification-channel sound settings are immutable after creation.
// Keep this versioned whenever call sound/importance changes so existing
// installs receive the corrected ringtone configuration.
const INCOMING_CALL_CHANNEL_ID = 'speakly_incoming_calls_v4';
const PENDING_ACCEPTED_CALL_KEY = 'pendingAcceptedNotificationCall';
const HANDLED_CALL_KEY = 'handledNotificationCall';
const CALL_PUSH_DEVICE_KEY = 'callPushDeviceId';
const ACTION_TTL_MS = 60_000;
const CALL_RING_MS = 50_000;
const PUSH_REGISTRATION_REFRESH_MS = 24 * 60 * 60 * 1000;
const nativeCallNotification =
  Platform.OS === 'android' ? NativeModules.CallNotification : undefined;
export const ACCEPTED_CALL_EVENT = 'SpeaklyAcceptedNotificationCall';
let tokenQueue = Promise.resolve();
let signingOut = false;
let permissionRequest: Promise<void> | undefined;

function ensureNotificationPermissionRequested() {
  if (!permissionRequest) {
    permissionRequest = notifee
      .requestPermission()
      .then(() => undefined)
      .catch(error => {
        permissionRequest = undefined;
        throw error;
      });
  }

  return permissionRequest;
}

export async function createNotificationChannel() {
  return notifee.createChannel({
    id: CHANNEL_ID,
    name: 'Speakly 121 notifications',
    importance: AndroidImportance.HIGH,
    sound: 'default',
  });
}

async function configureIncomingCallActions() {
  await notifee.setNotificationCategories([
    {
      id: 'incoming-call',
      actions: [
        { id: 'reject-call', title: 'Reject', destructive: true },
        { id: 'accept-call', title: 'Accept', foreground: true },
      ],
    },
  ]);
}

export async function displayPushNotification(
  message: FirebaseMessagingTypes.RemoteMessage,
) {
  if (message.data?.type === 'incoming_call') {
    if (nativeCallNotification?.showIncomingCall) return;
    // While foregrounded, the room listener shows the in-app incoming call
    // screen and ringtone. A system notification here would duplicate it.
    if (AppState.currentState === 'active') return;
    const callId = String(message.data?.callId || '');
    const femaleUid = String(message.data?.femaleUid || '');
    if (callId && femaleUid) {
      await displayIncomingCallNotification(
        callId,
        String(message.data?.callerName || 'Someone'),
        femaleUid,
        Number(message.data?.expiresAt) || undefined,
        message.data?.adminCall === 'true',
      );
    }
    return;
  }
  const title = message.notification?.title ?? message.data?.title;
  const body = message.notification?.body ?? message.data?.body;
  if (typeof title !== 'string' && typeof body !== 'string') return;

  const channelId = await createNotificationChannel();
  await notifee.displayNotification({
    id: message.messageId,
    title: typeof title === 'string' ? title : 'Speakly 121',
    body: typeof body === 'string' ? body : undefined,
    data: message.data,
    android: {
      channelId,
      smallIcon: 'ic_notification',
      pressAction: { id: 'default' },
      sound: 'default',
    },
    ios: {
      sound: 'default',
      foregroundPresentationOptions: {
        banner: true,
        list: true,
        sound: true,
        badge: false,
      },
    },
  });
}

export async function displayIncomingCallNotification(
  callId: string,
  callerName: string,
  femaleUid: string,
  expiresAt = Date.now() + CALL_RING_MS,
  adminCall = false,
) {
  if (adminCall && nativeCallNotification?.showAdminIncomingCall) {
    await nativeCallNotification.showAdminIncomingCall(callId, callerName, femaleUid, expiresAt);
    return;
  }
  if (nativeCallNotification?.showIncomingCall) {
    await nativeCallNotification.showIncomingCall(callId, callerName, femaleUid, expiresAt);
    return;
  }
  if (expiresAt <= Date.now()) return;
  const notificationId = `incoming-call-${callId}`;
  const displayedNotifications = await notifee.getDisplayedNotifications();
  if (displayedNotifications.some(item => item.id === notificationId)) return;

  if (Platform.OS === 'android') {
    try {
      await NativeModules.CallNotification?.prepareIncomingCallChannel?.();
      await NativeModules.CallNotification?.startIncomingCallRingtone?.();
    } catch (error) {
      console.warn('Unable to start the incoming call ringtone:', error);
    }
  }
  await configureIncomingCallActions();
  const channelId = await notifee.createChannel({
    id: INCOMING_CALL_CHANNEL_ID,
    name: 'Incoming voice calls',
    description: 'Rings when a learner starts a voice call with you',
    importance: AndroidImportance.HIGH,
    vibration: true,
    vibrationPattern: [300, 500, 300, 500],
    visibility: AndroidVisibility.PUBLIC,
  });
  await notifee.displayNotification({
    id: notificationId,
    title: adminCall ? 'Verified Speakly member' : 'Incoming Call',
    body: adminCall ? 'Speakly Support is calling. No host earnings.' : `${callerName || 'Someone'} is calling you`,
    data: { type: 'incoming_call', callId, femaleUid },
    android: {
      channelId,
      smallIcon: 'ic_notification',
      pressAction: { id: 'default' },
      importance: AndroidImportance.HIGH,
      category: AndroidCategory.CALL,
      visibility: AndroidVisibility.PUBLIC,
      ongoing: true,
      onlyAlertOnce: true,
      fullScreenAction: {
        id: 'default',
      },
      actions: [
        {
          title: 'Reject',
          icon: 'ic_call_reject',
          pressAction: { id: 'reject-call' },
        },
        {
          title: 'Accept',
          icon: 'ic_call_accept',
          pressAction: { id: 'accept-call', launchActivity: 'default' },
        },
      ],
    },
    ios: {
      categoryId: 'incoming-call',
      sound: 'default',
      foregroundPresentationOptions: {
        banner: true,
        list: true,
        sound: true,
        badge: false,
      },
    },
  });

  const missedCallTrigger: TimestampTrigger = {
    type: TriggerType.TIMESTAMP,
    timestamp: expiresAt,
  };
  await notifee.createTriggerNotification(
    {
      id: notificationId,
      title: 'Missed Voice Call',
      body: `You missed a call from ${callerName || 'Someone'}`,
      data: { type: 'missed_call', callId, femaleUid },
      android: {
        channelId,
        smallIcon: 'ic_notification',
        pressAction: { id: 'default' },
        category: AndroidCategory.CALL,
        sound: 'default',
      },
      ios: {
        sound: 'default',
      },
    },
    missedCallTrigger,
  );
}

export const cancelIncomingCallNotification = async (callId: string, resolved = true) => {
  if (nativeCallNotification?.cancelIncomingCall) {
    await nativeCallNotification.cancelIncomingCall(callId, resolved);
  }
  if (Platform.OS === 'android') {
    try {
      await NativeModules.CallNotification?.stopIncomingCallRingtone?.();
    } catch (error) {
      console.warn('Unable to stop call ringtone:', error);
    }
  }
  await Promise.all([
    notifee.cancelNotification(`incoming-call-${callId}`),
    notifee.cancelTriggerNotification(`incoming-call-${callId}`),
  ]);
};

export async function handleNotificationEvent(event: Event) {
  const notification = event.detail.notification;
  if (event.type !== EventType.ACTION_PRESS) return;
  const action = event.detail.pressAction?.id;
  if (action !== 'accept-call' && action !== 'reject-call') return;

  const femaleUid = String(notification?.data?.femaleUid || '');
  const callId = String(notification?.data?.callId || '');
  if (!femaleUid || !callId) return;
  if (action === 'accept-call' || auth().currentUser?.uid !== femaleUid) {
    // Persist before Auth restoration or navigation: Android may launch the
    // activity before either is ready on a cold start.
    if ((await AsyncStorage.getItem(HANDLED_CALL_KEY)) === callId) return;
    const existing = await consumePendingAcceptedCall();
    if (existing?.callId === callId) return;
    await AsyncStorage.setItem(
      PENDING_ACCEPTED_CALL_KEY,
      JSON.stringify({ femaleUid, callId, action, createdAt: Date.now() }),
    );
    DeviceEventEmitter.emit(ACCEPTED_CALL_EVENT);
    await cancelIncomingCallNotification(callId);
    return;
  }
  await RoomService.rejectCall(femaleUid, callId);
  await cancelIncomingCallNotification(callId);
}

export async function consumePendingAcceptedCall() {
  const nativeAnswer = await nativeCallNotification?.getPendingCallAction?.();
  if (nativeAnswer) {
    return {
      callId: String(nativeAnswer.callId),
      femaleUid: String(nativeAnswer.femaleUid),
      action: 'accept-call' as const,
      answerId: nativeAnswer.answerId as string | undefined,
      expiresAt: Number(nativeAnswer.expiresAt) || undefined,
      native: true,
    };
  }
  return readStoredCallAction();
}

export async function awaitNativeCallAnswer(callId: string) {
  const result = await nativeCallNotification?.awaitNativeCallAnswer?.(callId);
  return (result ?? null) as { room?: Room } | null;
}

async function readStoredCallAction() {
  const saved = await AsyncStorage.getItem(PENDING_ACCEPTED_CALL_KEY);
  if (!saved) return null;
  try {
    const value = JSON.parse(saved);
    if (!value.createdAt || Date.now() - value.createdAt > ACTION_TTL_MS) {
      await AsyncStorage.removeItem(PENDING_ACCEPTED_CALL_KEY);
      return null;
    }
    return value?.femaleUid && value?.callId
      ? {
          femaleUid: String(value.femaleUid),
          callId: String(value.callId),
          action: value.action,
          answerId: undefined,
          expiresAt: undefined,
          native: false,
        }
      : null;
  } catch {
    await AsyncStorage.removeItem(PENDING_ACCEPTED_CALL_KEY);
    return null;
  }
}

export async function clearPendingAcceptedCall(callId: string) {
  await nativeCallNotification?.clearPendingCallAction?.(callId);
  await AsyncStorage.setItem(HANDLED_CALL_KEY, callId);
  const pending = await readStoredCallAction();
  if (pending?.callId === callId) {
    await AsyncStorage.removeItem(PENDING_ACCEPTED_CALL_KEY);
  }
}

export async function handleBackgroundMessage(
  message: FirebaseMessagingTypes.RemoteMessage,
) {
  // FCM/APNs already displays notification payloads while the app is backgrounded.
  // Only display data-only messages here to avoid duplicate notifications.
  if (!message.notification) await displayPushNotification(message);
}

async function getCallPushDeviceId() {
  const saved = await AsyncStorage.getItem(CALL_PUSH_DEVICE_KEY);
  if (saved) return saved;
  const id = database().ref('callPushDevices').push().key;
  if (!id) throw new Error('Unable to identify this device for notifications');
  await AsyncStorage.setItem(CALL_PUSH_DEVICE_KEY, id);
  return id;
}

async function removeDeviceRegistration(uid: string, deviceId: string) {
  const user = database().ref(`users/${uid}`);
  await Promise.all([
    user.child(`callPushDevices/${deviceId}`).remove(),
    user.child('fcmTokens').transaction(current => {
      if (current === null || current?.deviceId === deviceId) return null;
      return undefined;
    }),
  ]);
}

export function syncPushRegistration() {
  if (signingOut) return Promise.resolve(false);
  const uid = auth().currentUser?.uid;
  const result = tokenQueue
    .then(async () => {
      if (!uid || signingOut || auth().currentUser?.uid !== uid) return false;

      const userSnapshot = await database().ref(`users/${uid}`).once('value');
      const user = userSnapshot.val();
      if (!hasCompletedSignup(user) && !hasExpertVerificationToResume(user)) return false;
      if (signingOut || auth().currentUser?.uid !== uid) return false;

      // Requesting permission can emit an AppState "active" event. Keep this
      // single-flight so that event cannot recursively start another prompt.
      await ensureNotificationPermissionRequested();
      const [settings, deviceId] = await Promise.all([
        notifee.getNotificationSettings(),
        getCallPushDeviceId(),
      ]);
      if (signingOut || auth().currentUser?.uid !== uid) return false;
      if (settings.authorizationStatus < AuthorizationStatus.AUTHORIZED) {
        await removeDeviceRegistration(uid, deviceId);
        return false;
      }
      const previous = user.callPushDevices?.[deviceId];
      const legacy = user.fcmTokens;
      let currentToken = await messaging().getToken();
      if (
        currentToken &&
        [previous?.invalidToken, legacy?.invalidToken].includes(currentToken)
      ) {
        if (signingOut || auth().currentUser?.uid !== uid) return false;
        await messaging().deleteToken();
        currentToken = await messaging().getToken();
        if ([previous?.invalidToken, legacy?.invalidToken].includes(currentToken)) {
          return false;
        }
      }
      if (!currentToken || signingOut || auth().currentUser?.uid !== uid) return false;
      if (
        previous?.token === currentToken &&
        Date.now() - Number(previous.updatedAt) < PUSH_REGISTRATION_REFRESH_MS &&
        (typeof legacy === 'string' || legacy?.token)
      ) return true;
      const registration = {
        token: currentToken,
        platform: Platform.OS,
        deviceId,
        updatedAt: Date.now(),
      };
      await database().ref(`users/${uid}`).update({
        fcmTokens: registration,
        [`callPushDevices/${deviceId}`]: registration,
      });
      return true;
    })
    .catch(error => {
      console.error('Unable to sync push notification token:', error);
      return false;
    });
  tokenQueue = result.then(() => undefined);
  return result;
}

export async function unregisterPushNotifications() {
  signingOut = true;
  try {
    await tokenQueue;
    const uid = auth().currentUser?.uid;
    const deviceId = await AsyncStorage.getItem(CALL_PUSH_DEVICE_KEY);
    if (uid && deviceId) await removeDeviceRegistration(uid, deviceId);
    await messaging().deleteToken();
  } finally {
    signingOut = false;
  }
}

export function startPushNotifications() {
  if (Platform.OS === 'android') {
    notifee
      .getInitialNotification()
      .then(initial => {
        if (
          initial &&
          ['accept-call', 'reject-call'].includes(initial.pressAction.id)
        ) {
          return handleNotificationEvent({
            type: EventType.ACTION_PRESS,
            detail: {
              notification: initial.notification,
              pressAction: initial.pressAction,
            },
          });
        }
      })
      .catch(error =>
        console.warn('Unable to restore notification action:', error),
      );
  }
  let active = true;
  let accountReady = false;
  const unsubscribeMessage = messaging().onMessage(message =>
    displayPushNotification(message).catch(error =>
      console.error('Unable to display push:', error),
    ),
  );
  const unsubscribeNotificationEvents = notifee.onForegroundEvent(event => {
    handleNotificationEvent(event).catch(error =>
      console.error('Unable to handle notification action:', error),
    );
  });
  const unsubscribeToken = messaging().onTokenRefresh(() => {
    syncPushRegistration();
  });
  let profileRef: FirebaseDatabaseTypes.Reference | undefined;
  let profileListener:
    | ((snapshot: FirebaseDatabaseTypes.DataSnapshot) => void)
    | undefined;
  const stopProfileListener = () => {
    if (profileRef && profileListener) {
      profileRef.off('value', profileListener);
    }
    profileRef = undefined;
    profileListener = undefined;
  };
  const unsubscribeAuth = auth().onAuthStateChanged(user => {
    stopProfileListener();
    accountReady = false;
    if (!user) return;

    profileRef = database().ref(`users/${user.uid}`);
    profileListener = snapshot => {
      const account = snapshot.val();
      const nextAccountReady = hasCompletedSignup(account) || hasExpertVerificationToResume(account);

      // The listener watches the full user record, including fcmTokens. Only
      // sync on the transition to a completed account so our own token write
      // cannot trigger another write indefinitely.
      if (nextAccountReady && !accountReady) syncPushRegistration();
      accountReady = nextAccountReady;
    };
    profileRef.on('value', profileListener);
  });
  const appState = AppState.addEventListener('change', state => {
    if (state === 'active') syncPushRegistration();
  });

  (async () => {
    await createNotificationChannel();
    await configureIncomingCallActions();
    if (active) await syncPushRegistration();
  })().catch(error =>
    console.error('Unable to initialize push notifications:', error),
  );

  return () => {
    active = false;
    unsubscribeMessage();
    unsubscribeNotificationEvents();
    unsubscribeToken();
    unsubscribeAuth();
    stopProfileListener();
    appState.remove();
  };
}
