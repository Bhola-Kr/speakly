import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  View,
  Text,
  Modal,
  AppState,
  ScrollView,
  TouchableOpacity,
  PermissionsAndroid,
  Platform,
  Image,
  Alert,
  StatusBar,
  BackHandler,
  DeviceEventEmitter,
  Vibration,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  createAgoraRtcEngine,
  IRtcEngine,
  ChannelProfileType,
  ClientRoleType,
  ConnectionStateType,
  UserOfflineReasonType,
  RemoteAudioState,
} from 'react-native-agora';

import MaterialCommunityIcons from 'react-native-vector-icons/MaterialCommunityIcons';
import LinearGradient from 'react-native-linear-gradient';
import auth from '@react-native-firebase/auth';
import Api from '../../api/api';
import { scopedDatabase as database } from '../../firebase/firebase';
import InCallManager from 'react-native-incall-manager';

import styles from './styles';
import AdminCallBadge from './AdminCallBadge';
import {
  startCallRuntime,
  stopCallRuntime,
  setCallInterval,
} from '../../utils/callRuntime';
import { stopAgoraCall, waitForAgoraTeardown } from '../../utils/agoraCallTeardown';
import Colors from '../../constants/colors';
import { copy } from '../../constants/strings';
import RoomService, { legacyCallChannel } from '../../firebase/RoomService';
import {
  getFemaleAvatar,
  getMaleAvatar,
  getUserAvatar,
  normalizeCallRate,
} from '../../constants/constants';
import { useUser } from '../../hooks/UserContext';
import {
  trackCallConnected,
  trackCallEnded,
  trackCallLifecycle,
  trackCallStarted,
  trackMetaCallCompleted,
  trackMetaFreeTrialStarted,
} from '../../firebase/analytics';
import type { CallFollowUpIntent } from '../../types/callFollowUp';
import { CALL_RECHARGE_PROMPT_EVENT } from '../../utils/callRechargePrompt';
import {
  listenSignupOffer,
  SIGNUP_OFFER_AMOUNT,
} from '../../firebase/signupOffer';

type Props = {
  route: { params: Record<string, any> };
  visible: boolean;
  onMinimize: () => void;
  onFinished: () => void;
};

const LOW_BALANCE_MINUTES = 3;
const BILLING_INTERVAL_MS = 5_000;
const ADMIN_CALL_HEARTBEAT_MS = 25_000;
const LEGACY_AGORA_APP_ID = '7987e176f76542f4b8998d6e8e88f5db';

const formatCallTime = (seconds: number) =>
  (seconds >= 3600
    ? [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    : [Math.floor(seconds / 60), seconds % 60]
  )
    .map(value => String(value).padStart(2, '0'))
    .join(':');

const CallDuration = React.memo(function CallDuration({
  startedAt,
  visible,
  compact,
}: {
  startedAt: number;
  visible: boolean;
  compact: boolean;
}) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useLayoutEffect(() => {
    if (!startedAt || !visible) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const sync = () => {
      clearTimeout(timeout);
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      setElapsedSeconds(previous =>
        Math.max(previous, Math.floor(elapsedMs / 1000)),
      );
      timeout = setTimeout(sync, 1000 - (elapsedMs % 1000));
    };
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') sync();
      else clearTimeout(timeout);
    });
    sync();

    return () => {
      clearTimeout(timeout);
      subscription.remove();
    };
  }, [startedAt, visible]);

  return (
    <>
      <Text
        style={[
          styles.callDurationLabel,
          styles.callDurationLabelCaller,
          compact && styles.callDurationLabelCompact,
        ]}
      >
        Call duration
      </Text>
      <Text
        style={[styles.timer, styles.timerCaller, compact && styles.timerCompact]}
      >
        {startedAt ? formatCallTime(elapsedSeconds) : '--:--'}
      </Text>
    </>
  );
});

const CallScreen = ({ route, visible, onMinimize, onFinished }: Props) => {
  const { user } = useUser();
  const signupOfferClaimedAt = user?.offers?.signupOffer?.claimedAt;
  const signupOfferClaimedRef = useRef(Boolean(signupOfferClaimedAt));
  useEffect(() => {
    signupOfferClaimedRef.current = Boolean(signupOfferClaimedAt);
  }, [signupOfferClaimedAt]);
  const { height: screenHeight, width: screenWidth } = useWindowDimensions();
  const compactLayout = screenHeight < 700 || screenWidth < 360;
  const speakerRef = useRef(true);

  useEffect(() => {
    InCallManager.start({ media: 'audio', auto: true });
    InCallManager.setForceSpeakerphoneOn(speakerRef.current);

    return () => {
      InCallManager.stop();
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onMinimize();
      return true;
    });
    return () => {
      back.remove();
    };
  }, [visible, onMinimize]);

  const {
    channelName: routeChannelName,
    userName = 'N/A',
    tamilName: routeTamilName,
    avatarId = 1,
    gender = 'male',
    femaleUid,
    maleUid,
    callId,
    confirmedRoom,
    maleGender,
    expertGender,
    callRatePerMinute: routeCallRate,
    agora,
  } = route?.params ?? {};
  // Every call must use the unique Agora channel stored with its call record.
  // Falling back to a shared channel can connect unrelated callers together.
  const channelName = String(routeChannelName || agora?.channelName || '');
  const callRatePerMinute = normalizeCallRate(routeCallRate);

  const isLegacyCall = Boolean(
    callId && channelName === legacyCallChannel(callId),
  );
  const participant = gender === 'male' ? agora?.male : agora?.female;
  const uid = participant?.uid;
  const legacyToken = participant?.token;
  const legacyAppId = agora?.appId || LEGACY_AGORA_APP_ID;
  const remoteUid = gender === 'male' ? agora?.female?.uid : agora?.male?.uid;
  const isCaller = gender === 'male';
  const tamilName = String(routeTamilName || '').trim();
  const englishName = String(userName || '').trim();
  const displayName =
    gender === 'male'
      ? tamilName || englishName || 'N/A'
      : englishName || 'N/A';
  const showEnglishName = Boolean(
    gender === 'male' && tamilName && englishName && tamilName !== englishName,
  );

  const engine = useRef<IRtcEngine | null>(null);

  const billingTimerRef = useRef<(() => void) | null>(null);
  const billingStartingRef = useRef(false);
  const peerRecoveryRef = useRef<(() => void) | null>(null);
  const callEndedRef = useRef(false);
  const callStartedTrackedRef = useRef(false);
  const countdownAlertedRef = useRef(false);
  const freeCallEndsAtRef = useRef(0);
  const connectedRef = useRef(false);
  const roomReadyRef = useRef(false);
  const remoteAudioReadyRef = useRef(false);
  const callConnectedAtRef = useRef(0);
  const callEndTrackedRef = useRef(false);
  const freeTrialTrackedRef = useRef(false);
  const billingAuthorizedRef = useRef(false);
  const adminCallRef = useRef(false);
  const [adminCall, setAdminCall] = useState(false);
  const showWallet = !adminCall;

  const [durationStartedAt, setDurationStartedAt] = useState(0);
  const [roomStartedAt, setRoomStartedAt] = useState(0);

  const [status, setStatus] = useState<string>(copy.call.connecting);

  const [connected, setConnected] = useState(false);

  const [billingStarted, setBillingStarted] = useState(false);

  const [muted, setMuted] = useState(false);

  const [speaker, setSpeaker] = useState(speakerRef.current);

  const [safetyActionLoading, setSafetyActionLoading] = useState(false);

  const [callerBalance, setCallerBalance] = useState<number | null>(null);
  const [freeCallEndsAt, setFreeCallEndsAt] = useState(0);
  const [showFreeCallModal, setShowFreeCallModal] = useState(false);
  const [freeCallMinutes, setFreeCallMinutes] = useState(2);
  const [freeCallAmount, setFreeCallAmount] = useState(SIGNUP_OFFER_AMOUNT);
  const [freeCallSecondsRemaining, setFreeCallSecondsRemaining] = useState(0);

  const walletBalance = Number(user?.wallet?.balance);
  const participantBalance = isCaller ? walletBalance : callerBalance;
  const displayedBalance =
    showWallet && participantBalance !== null && Number.isFinite(participantBalance)
      ? Math.max(0, participantBalance)
      : null;
  const estimatedSecondsRemaining =
    displayedBalance === null
      ? null
      : Math.floor((displayedBalance * 60) / callRatePerMinute);
  const countdownBalance = gender === 'male' ? walletBalance : callerBalance;

  useEffect(() => {
    if (
      !roomStartedAt ||
      !showWallet ||
      gender !== 'male' ||
      !user?.uid ||
      !signupOfferClaimedAt ||
      !femaleUid
    )
      return;
    let cancelled = false;
    let stopListeningForOffer: (() => void) | undefined;
    const configureFirstFreeCall = async () => {
      const historySnapshot = await database()
        .ref(`callHistory/${user.uid}`)
        .once('value');
      if (cancelled) return;
      const history = historySnapshot.val() || {};
      const hasCompletedCall = Object.values(history).some(
        (item: any) => item?.status === 'Completed',
      );
      if (hasCompletedCall) return;
      const creditedAmount = Number(user?.offers?.signupOffer?.amount);

      stopListeningForOffer = listenSignupOffer(config => {
        if (!config.active || config.amount <= 0) {
          freeCallEndsAtRef.current = 0;
          setFreeCallEndsAt(0);
          setFreeCallSecondsRemaining(0);
          setShowFreeCallModal(false);
          return;
        }

        const endsAt = roomStartedAt + config.freeMinutes * 60_000;
        setFreeCallMinutes(config.freeMinutes);
        setFreeCallAmount(
          Number.isFinite(creditedAmount) && creditedAmount > 0
            ? creditedAmount
            : config.amount,
        );
        freeCallEndsAtRef.current = endsAt;
        setFreeCallEndsAt(endsAt);
        setFreeCallSecondsRemaining(
          Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)),
        );
        setShowFreeCallModal(true);
        if (endsAt > Date.now() && !freeTrialTrackedRef.current) {
          freeTrialTrackedRef.current = true;
          trackMetaFreeTrialStarted(String(user.uid));
        }
      });
    };
    configureFirstFreeCall().catch(error =>
      console.warn('Unable to load first-call free limit:', error),
    );
    return () => {
      cancelled = true;
      stopListeningForOffer?.();
    };
  }, [
    roomStartedAt,
    showWallet,
    femaleUid,
    gender,
    user?.offers?.signupOffer?.amount,
    signupOfferClaimedAt,
    user?.uid,
  ]);

  useEffect(() => {
    if (
      !connected ||
      !billingStarted ||
      countdownBalance === null ||
      !Number.isFinite(countdownBalance)
    ) {
      return;
    }

    const countdownThreshold = callRatePerMinute * LOW_BALANCE_MINUTES;
    if (countdownBalance > countdownThreshold) {
      countdownAlertedRef.current = false;
      return;
    }

    if (!countdownAlertedRef.current) {
      countdownAlertedRef.current = true;
      Vibration.vibrate([0, 400, 200, 400]);
    }
  }, [billingStarted, callRatePerMinute, connected, countdownBalance]);

  useEffect(() => {
    if (!showWallet || gender !== 'female' || !maleUid) {
      setCallerBalance(null);
      return;
    }

    const balanceRef = database().ref(`users/${maleUid}/wallet/balance`);
    const listener = balanceRef.on('value', snapshot => {
      const balance = Number(snapshot.val());

      setCallerBalance(Number.isFinite(balance) ? Math.max(0, balance) : 0);
    });

    return () => {
      balanceRef.off('value', listener);
    };
  }, [gender, maleUid, showWallet]);

  const requestPermission = useCallback(async () => {
    if (Platform.OS !== 'android') {
      return true;
    }

    const granted = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
    );

    return granted === PermissionsAndroid.RESULTS.GRANTED;
  }, []);

  const stopBilling = useCallback(() => {
    if (billingTimerRef.current) {
      billingTimerRef.current();
      billingTimerRef.current = null;
    }
  }, []);

  const pauseBilling = useCallback(() => {
    stopBilling();
    setBillingStarted(false);
  }, [stopBilling]);

  const finishCall = useCallback(
    async (updateRoom = true, endReason?: CallFollowUpIntent['source']) => {
      if (callEndedRef.current) {
        return;
      }

      callEndedRef.current = true;
      const endingRoom =
        updateRoom && femaleUid && callId
          ? RoomService.endCall(femaleUid, callId, isLegacyCall).catch(error =>
              console.error('Unable to update ended call:', error),
            )
          : undefined;
      if (!callEndTrackedRef.current) {
        callEndTrackedRef.current = true;
        const durationSeconds = callConnectedAtRef.current
          ? Math.max(0, (Date.now() - callConnectedAtRef.current) / 1000)
          : 0;
        trackCallEnded(
          isCaller ? 'caller' : 'expert',
          durationSeconds,
          endReason || (callConnectedAtRef.current ? 'normal' : 'not_connected'),
        );
        const callerUid = auth().currentUser?.uid;
        if (isCaller && callerUid && callConnectedAtRef.current && !adminCallRef.current) {
          trackMetaCallCompleted({
            uid: callerUid,
            callId,
            durationSeconds,
            freeWindowActive: freeTrialTrackedRef.current,
            signupOfferClaimed: signupOfferClaimedRef.current,
            billed: billingAuthorizedRef.current,
          });
        }
      }
      peerRecoveryRef.current?.();
      peerRecoveryRef.current = null;
      pauseBilling();

      const rtcEngine = engine.current;
      engine.current = null;
      if (rtcEngine) stopAgoraCall(rtcEngine);
      stopCallRuntime();

      if (callId) {
        const participantUid =
          gender === 'male' ? auth().currentUser?.uid : femaleUid;
        if (participantUid) {
          RoomService.stopCallPresence(callId, participantUid).catch(error =>
            console.warn('Unable to clear call presence:', error),
          );
        }
      }

      onFinished();

      if (endReason && gender === 'male' && femaleUid) {
        const followUpIntent: CallFollowUpIntent = {
          action: 'call_again',
          hostUid: femaleUid,
          hostName: displayName,
          hostProfile: {
            uid: femaleUid,
            name: englishName || displayName,
            ...(tamilName ? { tamilName } : {}),
            gender: expertGender,
            avatarId,
            price: callRatePerMinute,
          },
          originalCallId: callId || '',
          ratePerMinute: callRatePerMinute,
          source: endReason,
          createdAt: Date.now(),
        };
        setTimeout(
          () =>
            DeviceEventEmitter.emit(CALL_RECHARGE_PROMPT_EVENT, followUpIntent),
          250,
        );
      }

      await endingRoom;
      if (!updateRoom && isLegacyCall && isCaller && femaleUid && callId) {
        await RoomService.settleLegacyCall(femaleUid, callId).catch(error =>
          console.warn('Unable to settle legacy call:', error),
        );
      }
    },
    [
      avatarId,
      callId,
      callRatePerMinute,
      displayName,
      englishName,
      expertGender,
      femaleUid,
      gender,
      isCaller,
      isLegacyCall,
      onFinished,
      pauseBilling,
      tamilName,
    ],
  );

  useEffect(() => {
    if (!freeCallEndsAt) return;
    let endingTimer: ReturnType<typeof setTimeout> | undefined;

    const updateCountdown = () => {
      const remaining = Math.max(
        0,
        Math.ceil((freeCallEndsAt - Date.now()) / 1000),
      );
      setFreeCallSecondsRemaining(remaining);

      if (remaining === 0 && !endingTimer && !callEndedRef.current) {
        setStatus('Free minutes ended');
        endingTimer = setTimeout(
          () => finishCall(true, 'free_call_expired'),
          800,
        );
      }
    };

    updateCountdown();
    const tick = setCallInterval(updateCountdown, 1000);
    return () => {
      tick();
      if (endingTimer) clearTimeout(endingTimer);
    };
  }, [finishCall, freeCallEndsAt]);

  const finishCallFromRemote = useCallback(
    (updateRoom: boolean, message: string) => {
      if (callEndedRef.current) {
        return;
      }

      finishCall(updateRoom);
      if (gender === 'male') {
        Alert.alert(copy.call.ended, message);
      }
    },
    [finishCall, gender],
  );

  const endForInsufficientBalance = useCallback(async () => {
    if (callEndedRef.current) {
      return;
    }

    const ending = finishCall(true, 'insufficient_balance');
    await ending;
  }, [finishCall]);

  const checkCallBilling = useCallback(async () => {
    try {
      const charged = await RoomService.updateCallBilling(
        femaleUid,
        callId,
        isLegacyCall,
      );
      if (charged && !adminCallRef.current) billingAuthorizedRef.current = true;
      return charged;
    } catch (error) {
      console.warn('Unable to charge call:', error);
      await finishCall(true);
      return false;
    }
  }, [callId, femaleUid, finishCall, isLegacyCall]);

  const startBilling = useCallback(async () => {
    if (
      gender !== 'male' ||
      callEndedRef.current ||
      !connectedRef.current ||
      !roomReadyRef.current ||
      !remoteAudioReadyRef.current ||
      billingTimerRef.current ||
      billingStartingRef.current
    ) {
      return;
    }

    billingStartingRef.current = true;

    try {
      const billingAuthorized = await checkCallBilling();

      if (
        callEndedRef.current ||
        !connectedRef.current ||
        !roomReadyRef.current ||
        !remoteAudioReadyRef.current
      ) {
        return;
      }

      if (!billingAuthorized) {
        if (adminCallRef.current) await finishCall();
        else await endForInsufficientBalance();
        return;
      }

      if (!adminCallRef.current) setBillingStarted(true);
      billingTimerRef.current = setCallInterval(async () => {
        if (
          callEndedRef.current ||
          !connectedRef.current ||
          !roomReadyRef.current ||
          peerRecoveryRef.current ||
          (freeCallEndsAtRef.current > 0 &&
            Date.now() >= freeCallEndsAtRef.current)
        )
          return;
        const billingCanContinue = await checkCallBilling();

        if (!billingCanContinue) {
          if (adminCallRef.current) await finishCall();
          else await endForInsufficientBalance();
        }
      }, adminCallRef.current ? ADMIN_CALL_HEARTBEAT_MS : BILLING_INTERVAL_MS);
    } finally {
      billingStartingRef.current = false;
    }
  }, [checkCallBilling, endForInsufficientBalance, finishCall, gender]);

  const initializeAgora = useCallback(async (isCancelled: () => boolean) => {
    if (!callId || (!isLegacyCall && channelName !== `verified_${callId}`)) {
      Alert.alert('Call Error', 'Unable to initialize the call.');
      await finishCall();
      return;
    }

    const [permission, credentials] = await Promise.all([
      requestPermission(),
      isLegacyCall
        ? { appId: legacyAppId, channelName, uid, token: legacyToken, adminCall: false }
        : Api.getVerifiedCallToken(callId),
      waitForAgoraTeardown(),
    ]);
    if (isCancelled() || callEndedRef.current) return;
    adminCallRef.current = credentials.adminCall === true;
    setAdminCall(adminCallRef.current);
    if (!permission) {
      Alert.alert('Permission', 'Microphone permission required.');
      await finishCall();
      return;
    }
    if (
      credentials.channelName !== channelName ||
      !credentials.token ||
      !credentials.uid ||
      credentials.uid !== uid ||
      !remoteUid ||
      uid === remoteUid
    ) {
      Alert.alert('Call Error', 'Unable to initialize the call.');
      await finishCall();
      return;
    }

    try {
      await startCallRuntime();
    } catch (error) {
      if (isCancelled() || callEndedRef.current) return;
      console.error('Unable to start background call service:', error);
      Alert.alert(
        'Unable to start call',
        'Please reopen Speakly 121 and try again.',
      );
      await finishCall();
      return;
    }
    if (isCancelled() || callEndedRef.current) {
      stopCallRuntime();
      return;
    }

    const rtcEngine = createAgoraRtcEngine();

    rtcEngine.initialize({
      appId: credentials.appId,
    });

    rtcEngine.enableAudio();

    rtcEngine.setDefaultAudioRouteToSpeakerphone(speakerRef.current);

    const isCurrent = () =>
      !isCancelled() && !callEndedRef.current && engine.current === rtcEngine;
    let peerPresent = false;
    let transportInterrupted = false;
    let roomActivationPending = false;

    const activateRoom = async () => {
      if (roomReadyRef.current || roomActivationPending) return;
      roomActivationPending = true;
      const startedAt = await RoomService.callConnected(femaleUid, callId).catch(
        error => {
          console.warn('Unable to verify the active call:', error);
          return null;
        },
      );
      roomActivationPending = false;
      if (!isCurrent() || !connectedRef.current) return;
      if (startedAt === null) {
        await finishCall(false);
        return;
      }
      roomReadyRef.current = true;
      setRoomStartedAt(current => current || startedAt);

      const participantUid =
        gender === 'male' ? auth().currentUser?.uid : femaleUid;
      if (participantUid) {
        RoomService.startCallPresence(callId, participantUid)
          .then(() => {
            if (callEndedRef.current) {
              return RoomService.stopCallPresence(callId, participantUid);
            }
          })
          .catch(error => console.warn('Unable to update call presence:', error));
      }
      if (isCaller && !adminCallRef.current && !callStartedTrackedRef.current) {
        callStartedTrackedRef.current = true;
        trackCallStarted('caller', callRatePerMinute);
      }
      await startBilling();
    };

    const updatePeerConnection = () => {
      if (!isCurrent() || transportInterrupted || !peerPresent) return;
      if (!connectedRef.current) {
        peerRecoveryRef.current?.();
        peerRecoveryRef.current = null;
        connectedRef.current = true;
        setConnected(true);
        setStatus(copy.call.connected);
        if (!callConnectedAtRef.current) {
          const now = Date.now();
          callConnectedAtRef.current = now;
          setDurationStartedAt(now);
          if (!adminCallRef.current) {
            trackCallConnected(isCaller ? 'caller' : 'expert', callRatePerMinute);
          }
        } else {
          trackCallLifecycle('CallReconnected', {
            role: isCaller ? 'caller' : 'expert',
            call_id: callId,
          });
        }
      }
      if (roomReadyRef.current) void startBilling();
      else void activateRoom();
    };

    const markConnectionInterrupted = () => {
      roomReadyRef.current = false;
      if (!callConnectedAtRef.current) return;

      if (connectedRef.current) {
        connectedRef.current = false;
        setConnected(false);
        pauseBilling();
        setStatus(copy.call.reconnecting);
        trackCallLifecycle('CallConnectionLost', {
          role: isCaller ? 'caller' : 'expert',
          call_id: callId,
        });
      }
      if (!peerRecoveryRef.current) {
        peerRecoveryRef.current = setCallInterval(async () => {
          peerRecoveryRef.current?.();
          peerRecoveryRef.current = null;
          await finishCall();
        }, 120000);
      }
    };

    rtcEngine.registerEventHandler({
      onJoinChannelSuccess: () => {
        if (!isCurrent()) return;
        rtcEngine.setEnableSpeakerphone(speakerRef.current);
      },

      onUserJoined: (_connection, joinedUid) => {
        if (!isCurrent() || joinedUid !== remoteUid) return;
        peerPresent = true;
        updatePeerConnection();
      },

      onRemoteAudioStateChanged: (_connection, audioUid, state) => {
        if (
          !isCurrent() ||
          audioUid !== remoteUid ||
          state !== RemoteAudioState.RemoteAudioStateDecoding
        ) {
          return;
        }
        peerPresent = true;
        remoteAudioReadyRef.current = true;
        updatePeerConnection();
      },

      onUserOffline: (_connection, offlineUid, reason) => {
        if (!isCurrent() || offlineUid !== remoteUid) return;
        peerPresent = false;
        remoteAudioReadyRef.current = false;
        if (reason === UserOfflineReasonType.UserOfflineQuit) {
          finishCallFromRemote(true, 'The call has ended.');
        } else {
          markConnectionInterrupted();
        }
      },

      onConnectionStateChanged: (_connection, state) => {
        if (!isCurrent()) return;
        switch (state) {
          case ConnectionStateType.ConnectionStateConnected:
            transportInterrupted = false;
            updatePeerConnection();
            break;
          case ConnectionStateType.ConnectionStateReconnecting:
          case ConnectionStateType.ConnectionStateDisconnected:
            if (state === ConnectionStateType.ConnectionStateDisconnected) {
              peerPresent = false;
              remoteAudioReadyRef.current = false;
            }
            if (!transportInterrupted) {
              transportInterrupted = true;
              markConnectionInterrupted();
            }
            break;
          case ConnectionStateType.ConnectionStateFailed:
            void finishCall();
            break;
        }
      },
    });

    engine.current = rtcEngine;

    const result = rtcEngine.joinChannel(
      credentials.token,
      channelName,
      credentials.uid,
      {
        channelProfile: isLegacyCall
          ? ChannelProfileType.ChannelProfileCommunication
          : ChannelProfileType.ChannelProfileLiveBroadcasting,
        clientRoleType: ClientRoleType.ClientRoleBroadcaster,
        publishMicrophoneTrack: true,
        autoSubscribeAudio: true,
      },
    );
    if (result !== 0) throw new Error(`Agora could not join the call (${result})`);
  }, [
    callRatePerMinute,
    callId,
    channelName,
    femaleUid,
    finishCall,
    finishCallFromRemote,
    isCaller,
    isLegacyCall,
    legacyAppId,
    legacyToken,
    gender,
    requestPermission,
    pauseBilling,
    startBilling,
    remoteUid,
    uid,
  ]);

  const leaveCall = () => {
    Alert.alert('End Call', 'Are you sure you want to end this call?', [
      {
        text: 'Cancel',
        style: 'cancel',
      },
      {
        text: 'End',
        style: 'destructive',
        onPress: async () => {
          await finishCall();
        },
      },
    ]);
  };

  const toggleMute = () => {
    const value = !muted;

    setMuted(value);

    engine.current?.muteLocalAudioStream(value);
  };

  const toggleSpeaker = () => {
    const value = !speakerRef.current;

    speakerRef.current = value;
    setSpeaker(value);

    InCallManager.setForceSpeakerphoneOn(value);

    engine.current?.setEnableSpeakerphone(value);
  };

  const reportUser = (reason: string) => {
    if (!connected) {
      return;
    }

    const reporterUid = auth().currentUser?.uid;
    const reportedUid = gender === 'male' ? femaleUid : maleUid;

    if (!reporterUid || !reportedUid) {
      Alert.alert(
        'Unable to Report',
        'The other user could not be identified.',
      );
      return;
    }

    RoomService.reportUser(reporterUid, reportedUid, reason)
      .then(() => {
        Alert.alert(
          'Report Submitted',
          'Your report has been received and will be reviewed by our moderation team.',
        );
      })
      .catch(() => {
        Alert.alert('Unable to Report', 'Please try again.');
      });
  };

  const showReportOptions = () => {
    if (!connected) {
      return;
    }

    Alert.alert('Report User', 'Choose a reason for this report.', [
      {
        text: 'Harassment',
        onPress: () => reportUser('Harassment'),
      },
      {
        text: 'Inappropriate behaviour',
        onPress: () => reportUser('Inappropriate behaviour'),
      },
      {
        text: 'Other',
        onPress: () => reportUser('Other'),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const blockUser = () => {
    if (!connected) {
      return;
    }

    const blockerUid = auth().currentUser?.uid;
    const blockedUid = gender === 'male' ? femaleUid : maleUid;

    if (!blockerUid || !blockedUid) {
      Alert.alert('Unable to Block', 'The other user could not be identified.');
      return;
    }

    Alert.alert(
      'Block User',
      `Block ${displayName}? You will no longer be able to call each other.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Block',
          style: 'destructive',
          onPress: async () => {
            setSafetyActionLoading(true);

            try {
              await RoomService.blockUser(blockerUid, blockedUid);
              await finishCall();
            } catch {
              Alert.alert('Unable to Block', 'Please try again.');
              setSafetyActionLoading(false);
            }
          },
        },
      ],
    );
  };

  const showSafetyOptions = () => {
    if (!connected || safetyActionLoading) {
      return;
    }

    Alert.alert(
      'Safety Options',
      `Manage your interaction with ${displayName}.`,
      [
        { text: 'Report User', onPress: showReportOptions },
        { text: 'Block User', style: 'destructive', onPress: blockUser },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  useEffect(() => {
    let cancelled = false;
    callEndedRef.current = false;
    roomReadyRef.current = false;
    initializeAgora(() => cancelled).catch(async error => {
      if (cancelled) return;
      console.error('Unable to initialize call:', error);
      await finishCall();
    });

    return () => {
      cancelled = true;
      callEndedRef.current = true;
      connectedRef.current = false;
      remoteAudioReadyRef.current = false;
      peerRecoveryRef.current?.();
      peerRecoveryRef.current = null;
      stopBilling();
      stopCallRuntime();

      const participantUid =
        gender === 'male' ? auth().currentUser?.uid : femaleUid;
      if (callId && participantUid) {
        RoomService.stopCallPresence(callId, participantUid).catch(error =>
          console.warn('Unable to clear call presence:', error),
        );
      }

      const rtcEngine = engine.current;
      engine.current = null;
      if (rtcEngine) stopAgoraCall(rtcEngine);
    };
  }, [
    callId,
    femaleUid,
    finishCall,
    gender,
    initializeAgora,
    stopBilling,
  ]);

  useEffect(() => {
    if (!femaleUid) {
      return;
    }

    let observedCurrentCall = confirmedRoom === true;
    return RoomService.listenCallStatus(femaleUid, room => {
      if (room.currentCallId !== callId) {
        if (observedCurrentCall) void finishCall(false);
        return;
      }
      observedCurrentCall = true;
      if (
        gender === 'female' &&
        room.status === 'active' &&
        Number(room.chargedAmount || 0) > 0
      ) {
        setBillingStarted(true);
      }

      if (room.status === 'ended' && gender === 'male') {
        finishCallFromRemote(false, 'The call has ended.');
      } else if (
        ['ended', 'waiting', 'offline', 'rejected', 'men_rejected'].includes(
          room.status,
        )
      ) {
        finishCall(false);
      }
    });
  }, [callId, confirmedRoom, femaleUid, finishCall, finishCallFromRemote, gender]);

  return (
    <LinearGradient
      colors={[Colors.background, Colors.primaryLight]}
      style={styles.container}
    >
      {visible && (
        <StatusBar
          backgroundColor={Colors.background}
          barStyle="dark-content"
        />
      )}
      <Modal
        transparent
        visible={showFreeCallModal}
        animationType="fade"
        onRequestClose={() => setShowFreeCallModal(false)}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: 'rgba(37,27,32,0.58)',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
          }}
        >
          <View
            style={{
              width: '100%',
              maxWidth: 360,
              borderRadius: 28,
              padding: 26,
              alignItems: 'center',
              backgroundColor: Colors.surface,
            }}
          >
            <View
              style={{
                width: 72,
                height: 72,
                borderRadius: 36,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: Colors.primaryLight,
              }}
            >
              <MaterialCommunityIcons
                name="gift-outline"
                size={36}
                color={Colors.primary}
              />
            </View>
            <Text
              style={{
                marginTop: 18,
                color: Colors.primary,
                fontSize: 12,
                fontWeight: '900',
                letterSpacing: 1.5,
              }}
            >
              FIRST CALL OFFER
            </Text>
            <Text
              style={{
                marginTop: 8,
                color: Colors.textPrimary,
                fontSize: 23,
                lineHeight: 30,
                fontWeight: '900',
                textAlign: 'center',
              }}
            >
              Your first {freeCallMinutes}{' '}
              {freeCallMinutes === 1 ? 'minute' : 'minutes'} are free
            </Text>
            <Text
              style={{
                marginTop: 10,
                color: Colors.textSecondary,
                fontSize: 15,
                lineHeight: 22,
                textAlign: 'center',
              }}
            >
              We added ₹{freeCallAmount} free call balance. It covers{' '}
              {freeCallMinutes}{' '}
              {freeCallMinutes === 1 ? 'minute' : 'minutes'} with any host.
            </Text>
            <TouchableOpacity
              onPress={() => setShowFreeCallModal(false)}
              style={{
                width: '100%',
                marginTop: 22,
                borderRadius: 16,
                overflow: 'hidden',
              }}
            >
              <LinearGradient
                colors={[Colors.primary, Colors.primaryPressed]}
                style={{
                  height: 54,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text
                  style={{
                    color: Colors.white,
                    fontSize: 16,
                    fontWeight: '800',
                  }}
                >
                  Continue call
                </Text>
              </LinearGradient>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
      <View pointerEvents="none" style={styles.callerDecorations}>
        <View style={styles.callerGlowTop} />
        <View style={styles.callerGlowBottom} />
      </View>
      <SafeAreaView edges={['top', 'bottom']} style={styles.safeArea}>
        <View
          style={[
            styles.header,
            styles.headerCaller,
            compactLayout && styles.headerCompact,
          ]}
        >
          <TouchableOpacity
            onPress={onMinimize}
            accessibilityLabel="Minimize call"
            style={styles.headerActionCaller}
          >
            <MaterialCommunityIcons
              name="arrow-left"
              size={26}
              color={Colors.textPrimary}
            />
          </TouchableOpacity>

          <Text
            style={[
              styles.headerTitle,
              styles.headerTitleCaller,
              compactLayout && styles.headerTitleCompact,
            ]}
          >
            Ongoing Voice Call
          </Text>

          {connected ? (
            <TouchableOpacity
              accessibilityLabel="Safety options"
              accessibilityRole="button"
              disabled={safetyActionLoading}
              onPress={showSafetyOptions}
              style={styles.headerActionCaller}
            >
              <MaterialCommunityIcons
                name={safetyActionLoading ? 'loading' : 'shield-alert-outline'}
                size={25}
                color={Colors.primary}
              />
            </TouchableOpacity>
          ) : (
            <View style={styles.safetyPlaceholder} />
          )}
        </View>

        {gender === 'male' && freeCallSecondsRemaining > 0 && (
          <View
            style={{
              alignSelf: 'center',
              marginTop: 8,
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 18,
              backgroundColor:
                freeCallSecondsRemaining <= 15
                  ? Colors.warningStrongSurface
                  : Colors.primaryLight,
              borderWidth: 1,
              borderColor:
                freeCallSecondsRemaining <= 15
                  ? Colors.warning
                  : Colors.primary,
            }}
          >
            <Text
              style={{
                color:
                  freeCallSecondsRemaining <= 15
                    ? Colors.warning
                    : Colors.primary,
                fontSize: 14,
                fontWeight: '800',
              }}
            >
              {freeCallSecondsRemaining <= 5
                ? `Free call ending in ${freeCallSecondsRemaining} seconds`
                : freeCallSecondsRemaining <= 15
                ? `${freeCallSecondsRemaining} seconds left\n${displayName} is waiting after the call.`
                : freeCallSecondsRemaining <= 30
                ? `${freeCallSecondsRemaining} seconds left with ${displayName}\nYou can recharge after the call to continue.`
                : `Free call · ${freeCallSecondsRemaining}s`}
            </Text>
          </View>
        )}

        <ScrollView
          style={styles.callContent}
          contentContainerStyle={[
            styles.avatarContainer,
            styles.avatarContainerCaller,
            compactLayout && styles.avatarContainerCompact,
          ]}
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          <LinearGradient
            colors={Colors.buttonGradient}
            style={[
              styles.avatarOuter,
              styles.avatarOuterCaller,
              compactLayout && styles.avatarOuterCompact,
            ]}
          >
            <Image
              source={
                gender === 'male'
                  ? String(expertGender).toLowerCase() === 'male'
                    ? getMaleAvatar(avatarId)
                    : getFemaleAvatar(avatarId)
                  : String(maleGender).toLowerCase() === 'female'
                  ? getFemaleAvatar(avatarId)
                  : getMaleAvatar(avatarId)
              }
              style={[
                styles.avatar,
                styles.avatarCaller,
                compactLayout && styles.avatarCompact,
              ]}
            />

            <View style={styles.currentUserAvatarBadge}>
              <Image
                source={getUserAvatar(user)}
                style={styles.currentUserAvatar}
              />
              <View style={styles.currentUserOnlineDot} />
            </View>
          </LinearGradient>

          <View style={[styles.callDetails, styles.callDetailsCaller]}>
            <Text
              numberOfLines={1}
              style={[
                styles.name,
                styles.nameCaller,
                compactLayout && styles.nameCompact,
              ]}
            >
              {adminCall && !isCaller ? 'Speakly Support' : displayName}
            </Text>

            {showEnglishName && (
              <Text
                numberOfLines={1}
                style={[
                  styles.englishName,
                  styles.englishNameCaller,
                  compactLayout && styles.englishNameCompact,
                ]}
              >
                {englishName}
              </Text>
            )}

            {adminCall && <AdminCallBadge isCaller={isCaller} />}

            <View
              style={[
                styles.statusContainer,
                styles.statusContainerCaller,
                compactLayout && styles.statusContainerCompact,
              ]}
            >
              <View
                style={[
                  styles.dot,
                  {
                    backgroundColor: connected
                      ? Colors.online
                      : Colors.connectionWarning,
                  },
                ]}
              />

              <Text style={[styles.status, styles.statusCaller]}>{status}</Text>
            </View>

            {displayedBalance !== null && (
              <View
                style={[
                  styles.callerBalance,
                  compactLayout && styles.callerBalanceCompact,
                ]}
              >
                <View style={styles.callBalanceRupee}>
                  <Text style={styles.callBalanceRupeeText}>₹</Text>
                </View>
                <Text style={styles.callerBalanceLabel}>
                  {gender === 'male' ? 'Your balance' : 'Caller balance'}
                </Text>
                <Text style={styles.callerBalanceValue}>
                  ₹{displayedBalance.toFixed(2)}
                </Text>
              </View>
            )}
            {(freeCallSecondsRemaining > 0 ||
              estimatedSecondsRemaining !== null) && (
              <Text style={styles.balanceEstimate}>
                {freeCallSecondsRemaining > 0
                  ? `Free call: ${formatCallTime(freeCallSecondsRemaining)} left`
                  : `About ${formatCallTime(estimatedSecondsRemaining ?? 0)} of calling left`}
              </Text>
            )}

            <CallDuration
              startedAt={durationStartedAt}
              visible={visible}
              compact={compactLayout}
            />
          </View>
        </ScrollView>

        <View
          style={[
            styles.controls,
            styles.controlsCaller,
            compactLayout && styles.controlsCompact,
          ]}
        >
          <View style={[styles.row, compactLayout && styles.rowCompact]}>
            {/* Speaker */}

            <View style={styles.controlItem}>
              <TouchableOpacity
                accessibilityLabel={
                  speaker ? 'Turn speaker off' : 'Turn speaker on'
                }
                accessibilityRole="button"
                style={[
                  styles.controlButton,
                  styles.controlButtonCaller,
                  compactLayout && styles.controlButtonCompact,
                  speaker && styles.controlButtonActiveCaller,
                ]}
                activeOpacity={0.8}
                onPress={toggleSpeaker}
              >
                <MaterialCommunityIcons
                  name={speaker ? 'volume-high' : 'volume-off'}
                  size={compactLayout ? 22 : 24}
                  color={speaker ? Colors.white : Colors.primary}
                />
              </TouchableOpacity>

              <Text style={[styles.controlText, styles.controlTextCaller]}>
                Speaker
              </Text>
            </View>

            {/* Mute */}

            <View style={styles.controlItem}>
              <TouchableOpacity
                accessibilityLabel={
                  muted ? 'Unmute microphone' : 'Mute microphone'
                }
                accessibilityRole="button"
                style={[
                  styles.controlButton,
                  styles.controlButtonCaller,
                  compactLayout && styles.controlButtonCompact,
                  muted && styles.controlButtonActiveCaller,
                ]}
                activeOpacity={0.8}
                onPress={toggleMute}
              >
                <MaterialCommunityIcons
                  name={muted ? 'microphone-off' : 'microphone'}
                  size={compactLayout ? 22 : 24}
                  color={muted ? Colors.white : Colors.primary}
                />
              </TouchableOpacity>

              <Text style={[styles.controlText, styles.controlTextCaller]}>
                {muted ? 'Unmute' : 'Mute'}
              </Text>
            </View>
          </View>

          {/* End Call */}

          <TouchableOpacity
            accessibilityLabel="End call"
            accessibilityRole="button"
            activeOpacity={0.9}
            style={styles.endButtonCaller}
            onPress={leaveCall}
          >
            <MaterialCommunityIcons
              name="phone-hangup"
              size={compactLayout ? 22 : 24}
              color={Colors.white}
            />
            <Text style={styles.endButtonCallerText}>End Call</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    </LinearGradient>
  );
};

export default CallScreen;
