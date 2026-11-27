import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  NativeModules,
  PermissionsAndroid,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useIsFocused } from '@react-navigation/native';
import LinearGradient from 'react-native-linear-gradient';
import Ionicons from 'react-native-vector-icons/Ionicons';
import notifee, { AuthorizationStatus } from '@notifee/react-native';

import { getUserAvatar } from '../constants/constants';
import RoomService from '../firebase/RoomService';
import { syncPushRegistration } from '../notifications/pushNotifications';
import { useActiveCall } from '../hooks/ActiveCallContext';
import { useUser } from '../hooks/UserContext';
import {
  DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT,
  listenMinimumWithdrawalAmount,
  requestExpertWithdrawal,
} from '../firebase/expertEarnings';
import Colors from '../constants/colors';
import { copy } from '../constants/strings';
import HostCallCompletionRate from '../components/HostCallCompletionRate';
import HostOnlineBackdrop, {
  hostOnlineColors,
  useHostOnlinePulse,
} from '../components/HostOnlineBackdrop';

const COLORS = {
  background: Colors.background,
  navy: Colors.textPrimary,
  teal: Colors.primary,
  tealDark: Colors.primaryPressed,
  tealPale: Colors.primaryLight,
  body: Colors.textSecondary,
  white: Colors.surface,
  border: Colors.border,
  purple: Colors.accent,
  purplePale: Colors.accentLight,
  online: Colors.online,
  offline: Colors.offline,
};

interface Props {
  navigation: any;
}

const readEarningsAmount = (value: unknown) => {
  const amount =
    typeof value === 'number' || typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
};

const formatEarnings = (value: unknown) =>
  readEarningsAmount(value).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const FemaleHomeScreen: React.FC<Props> = ({ navigation }) => {
  const [goingOnline, setGoingOnline] = useState(false);
  const [requestingWithdrawal, setRequestingWithdrawal] = useState(false);
  const [minimumWithdrawalAmount, setMinimumWithdrawalAmount] = useState(
    DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT,
  );
  const fullScreenPermissionPrompted = useRef(false);

  const { user } = useUser();
  const { activeCall, showCall } = useActiveCall();
  const tamilName = String(user?.profile?.tamilName || '').trim();
  const englishName = String(user?.profile?.name || '').trim();
  const displayName = tamilName || englishName || 'Host';
  const showEnglishName = Boolean(
    tamilName && englishName && tamilName !== englishName,
  );
  const isOnline = user?.profile?.status === 'online';
  const isFocused = useIsFocused();
  const onlinePulse = useHostOnlinePulse(isOnline && isFocused);
  const earnings = user?.expertEarnings;
  const recordedTotal = readEarningsAmount(earnings?.total);
  const recordedBalance = readEarningsAmount(earnings?.available);
  const totalEarnings = readEarningsAmount(earnings?.verifiedTotal);
  const availableEarnings = readEarningsAmount(earnings?.verifiedAvailable);
  const pendingWithdrawal = earnings?.verifiedPendingWithdrawal;
  const earlierWithdrawal = earnings?.pendingWithdrawal;
  const hasVerifiedEarnings =
    earnings?.verifiedTotal != null ||
    earnings?.verifiedAvailable != null ||
    Boolean(pendingWithdrawal?.id);
  const hasEarlierEarnings = recordedTotal > 0 || recordedBalance > 0;
  const canWithdraw =
    availableEarnings >= minimumWithdrawalAmount && !pendingWithdrawal?.id;

  const ensureFullScreenCallPermission = useCallback(async () => {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 34) return true;
    const callNotification = NativeModules.CallNotification;
    if (await callNotification?.canUseFullScreenIntent?.()) return true;

    return new Promise<boolean>(resolve => {
      Alert.alert(
        'Allow full-screen calls',
        'Turn on full-screen call alerts in Android settings to receive calls over the lock screen.',
        [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          {
            text: 'Open settings',
            onPress: async () => {
              try {
                await callNotification.openFullScreenIntentSettings();
                resolve(await callNotification.canUseFullScreenIntent());
              } catch (error) {
                console.warn('Unable to open full-screen call settings:', error);
                Alert.alert(
                  'Settings unavailable',
                  'Open Android settings and allow full-screen call alerts for Speakly 121.',
                );
                resolve(false);
              }
            },
          },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
  }, []);

  useEffect(() => {
    if (
      !isOnline ||
      !isFocused ||
      Platform.OS !== 'android' ||
      fullScreenPermissionPrompted.current
    ) {
      return;
    }
    fullScreenPermissionPrompted.current = true;
    ensureFullScreenCallPermission().catch(error =>
      console.warn('Unable to verify full-screen call access:', error),
    );
  }, [ensureFullScreenCallPermission, isFocused, isOnline]);

  useEffect(
    () => listenMinimumWithdrawalAmount(setMinimumWithdrawalAmount),
    [],
  );

  const requestWithdrawal = async () => {
    if (requestingWithdrawal || !canWithdraw) return;
    try {
      setRequestingWithdrawal(true);
      const request = await requestExpertWithdrawal();
      Alert.alert(
        'Withdrawal Requested',
        `Your request for ₹${request.amount} has been submitted. The admin will review and process it. During the review, they may contact you on your registered phone number.`,
      );
    } catch (error: any) {
      Alert.alert(
        'Unable to Request Withdrawal',
        error?.message || 'Please try again.',
      );
    } finally {
      setRequestingWithdrawal(false);
    }
  };

  const goOnLine = async () => {
    if (activeCall) {
      showCall();
      return;
    }
    if (goingOnline) {
      return;
    }

    try {
      setGoingOnline(true);
      if (Platform.OS === 'android') {
        const microphone = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        );
        if (microphone !== PermissionsAndroid.RESULTS.GRANTED) {
          Alert.alert(
            'Microphone access required',
            'Allow microphone access before going online so you can answer voice calls.',
          );
          return;
        }
        const notifications = await notifee.requestPermission();
        if (notifications.authorizationStatus < AuthorizationStatus.AUTHORIZED) {
          Alert.alert(
            'Call notifications required',
            'Allow notifications in Android settings to receive calls when the app is closed.',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Open settings',
                onPress: () => {
                  notifee.openNotificationSettings().catch(error =>
                    console.warn('Unable to open notification settings:', error),
                  );
                },
              },
            ],
          );
          return;
        }
        if (!(await ensureFullScreenCallPermission())) return;
      }
      if (!(await syncPushRegistration())) {
        Alert.alert(
          'Call notifications unavailable',
          'Enable notifications and check your connection, then try going online again.',
        );
        return;
      }
      await RoomService.goOnline();
      navigation.navigate('OnlineRoom');
    } catch (error) {
      console.log('Unable to go online:', error);
      Alert.alert(
        'Unable to Go Online',
        error instanceof Error ? error.message : 'Please try again in a moment.',
      );
    } finally {
      setGoingOnline(false);
    }
  };

  const goOffline = () => {
    if (activeCall) {
      showCall();
      return;
    }
    if (goingOnline) return;

    Alert.alert(
      'Go Offline?',
      'You will not receive any incoming calls while you are offline.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: copy.host.goOffline,
          style: 'destructive',
          onPress: async () => {
            try {
              setGoingOnline(true);
              await RoomService.goOffline();
            } catch (error) {
              console.log('Unable to go offline:', error);
              Alert.alert(
                'Unable to Go Offline',
                'Please try again in a moment.',
              );
            } finally {
              setGoingOnline(false);
            }
          },
        },
      ],
    );
  };

  return (
    <SafeAreaView
      style={[styles.container, isOnline && styles.onlineContainer]}
      edges={['top', 'left', 'right']}
    >
      {isOnline && <HostOnlineBackdrop pulse={onlinePulse} />}
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.content}
      >
        <View style={styles.header}>
          <View style={styles.headerCopy}>
            <Text style={[styles.greeting, isOnline && styles.onlineAccent]}>
              {copy.host.dashboard.toUpperCase()}
            </Text>
            <Text numberOfLines={1} style={styles.userName}>
              {displayName}
            </Text>
            {showEnglishName && (
              <Text numberOfLines={1} style={styles.userEnglishName}>
                {englishName}
              </Text>
            )}
          </View>

          <TouchableOpacity
            activeOpacity={0.82}
            onPress={() =>
              navigation.navigate('ProfileSetting', { gender: 'female' })
            }
            style={styles.avatarButton}
          >
            <Image
              source={getUserAvatar(user)}
              style={[styles.avatar, isOnline && styles.onlineAvatar]}
            />
            <View
              style={[
                styles.avatarStatus,
                !isOnline && styles.avatarStatusOffline,
              ]}
            />
          </TouchableOpacity>
        </View>

        <LinearGradient
          colors={
            isOnline
              ? [hostOnlineColors.dark, hostOnlineColors.deep]
              : [COLORS.white, COLORS.white]
          }
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[styles.statusCard, isOnline && styles.statusCardOnline]}
        >
          <View style={styles.statusCopy}>
            <View style={styles.statusHeader}>
              <View
                style={[
                  styles.statusIndicator,
                  isOnline
                    ? styles.statusIndicatorOnline
                    : styles.statusIndicatorOffline,
                ]}
              />
              <Text
                style={[styles.statusTitle, isOnline && styles.onlineTextMuted]}
              >
                ACCOUNT STATUS
              </Text>
            </View>

            <Text
              style={[styles.statusValue, isOnline && styles.statusValueOnline]}
            >
              {isOnline ? 'Online' : 'Offline'}
            </Text>

            <Text
              style={[
                styles.statusDescription,
                isOnline && styles.onlineTextMuted,
              ]}
            >
              Your profile is currently{' '}
              <Text style={styles.statusEmphasis}>
                {isOnline ? 'visible' : 'hidden'}
              </Text>
              {' to callers.'}
            </Text>
          </View>

          <View
            style={[
              styles.visibilityIcon,
              isOnline && styles.onlineVisibilityIcon,
            ]}
          >
            <Ionicons
              name={isOnline ? 'eye-outline' : 'eye-off-outline'}
              size={34}
              color={isOnline ? hostOnlineColors.light : COLORS.purple}
            />
          </View>
        </LinearGradient>

        <View style={styles.primaryActionSection}>
          <Text
            style={[styles.primaryActionLabel, isOnline && styles.onlineAccent]}
          >
            {isOnline ? 'YOU ARE AVAILABLE' : 'READY TO RECEIVE CALLS?'}
          </Text>
          <View style={styles.actionStage}>
            {isOnline && (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.actionPulse,
                  {
                    opacity: onlinePulse.interpolate({
                      inputRange: [0, 1],
                      outputRange: [0.85, 0.3],
                    }),
                    transform: [
                      {
                        scale: onlinePulse.interpolate({
                          inputRange: [0, 1],
                          outputRange: [1, 1.1],
                        }),
                      },
                    ],
                  },
                ]}
              />
            )}
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={isOnline ? 'Go Offline' : 'Go Online'}
              activeOpacity={0.86}
              onPress={isOnline ? goOffline : goOnLine}
              disabled={goingOnline}
              style={[
                styles.onlineButtonTouch,
                isOnline
                  ? styles.offlineButtonShadow
                  : styles.onlineButtonShadow,
              ]}
            >
              <LinearGradient
                colors={
                  isOnline
                    ? [hostOnlineColors.accent, hostOnlineColors.dark]
                    : ['#22C55E', '#15803D']
                }
                start={{ x: 0.15, y: 0 }}
                end={{ x: 0.85, y: 1 }}
                style={[
                  styles.onlineButton,
                  goingOnline && styles.loadingButton,
                ]}
              >
                {goingOnline ? (
                  <ActivityIndicator size="large" color={COLORS.white} />
                ) : (
                  <>
                    <View style={styles.onlineIconCircle}>
                      <Ionicons
                        name={isOnline ? 'power-outline' : 'radio-outline'}
                        size={38}
                        color={COLORS.white}
                      />
                    </View>
                    <Text style={styles.onlineText}>
                      {isOnline
                        ? copy.host.goOffline.toUpperCase()
                        : copy.host.goOnline.toUpperCase()}
                    </Text>
                  </>
                )}
              </LinearGradient>
            </TouchableOpacity>
          </View>
          <Text style={styles.primaryActionHint}>
            {goingOnline
              ? isOnline
                ? 'Updating your availability…'
                : 'Preparing your host room…'
              : isOnline
              ? 'Tap when you want to stop receiving calls'
              : 'Tap to become visible and receive calls'}
          </Text>
        </View>

        {user?.uid && (
          <View style={styles.completionSection}>
            <HostCallCompletionRate uid={user.uid} />
          </View>
        )}

        <View
          style={[styles.earningsCard, isOnline && styles.onlineEarningsCard]}
        >
          <View style={styles.earningsHeader}>
            <View style={styles.earningsCopy}>
              <Text
                style={[
                  styles.earningsEyebrow,
                  isOnline && styles.onlineAccent,
                ]}
              >
                {hasVerifiedEarnings
                  ? 'VERIFIED EARNINGS'
                  : copy.host.earnings.toUpperCase()}
              </Text>
              <Text style={styles.earningsTotal}>
                ₹
                {formatEarnings(
                  hasVerifiedEarnings ? totalEarnings : recordedTotal,
                )}
              </Text>
              <Text style={styles.earningsAvailable}>
                {hasVerifiedEarnings
                  ? `₹${formatEarnings(
                      availableEarnings,
                    )} available to withdraw`
                  : `₹${formatEarnings(recordedBalance)} recorded balance`}
              </Text>
            </View>
            <View
              style={[
                styles.earningsIcon,
                isOnline && styles.onlineEarningsIcon,
              ]}
            >
              <Ionicons
                name="wallet-outline"
                size={30}
                color={isOnline ? hostOnlineColors.dark : COLORS.tealDark}
              />
            </View>
          </View>

          {hasVerifiedEarnings && hasEarlierEarnings && (
            <Text style={styles.withdrawalMinimum}>
              Earlier earnings ₹{formatEarnings(recordedTotal)} · Recorded
              balance ₹{formatEarnings(recordedBalance)}
            </Text>
          )}
          {earlierWithdrawal?.id && (
            <Text style={styles.withdrawalMinimum}>
              Earlier withdrawal pending · ₹
              {formatEarnings(earlierWithdrawal.amount)}
            </Text>
          )}

          <TouchableOpacity
            activeOpacity={0.85}
            disabled={requestingWithdrawal || !canWithdraw}
            onPress={requestWithdrawal}
            style={[
              styles.withdrawButton,
              isOnline && styles.onlineWithdrawButton,
              !canWithdraw && styles.withdrawButtonDisabled,
            ]}
          >
            {requestingWithdrawal ? (
              <ActivityIndicator color={COLORS.white} />
            ) : (
              <Text style={styles.withdrawButtonText}>
                {pendingWithdrawal?.id
                  ? `Withdrawal pending · ₹${formatEarnings(
                      pendingWithdrawal.amount,
                    )}`
                  : 'Request withdrawal'}
              </Text>
            )}
          </TouchableOpacity>

          {!pendingWithdrawal?.id &&
            availableEarnings > 0 &&
            availableEarnings < minimumWithdrawalAmount && (
              <Text style={styles.withdrawalMinimum}>
                Minimum withdrawal is ₹{formatEarnings(minimumWithdrawalAmount)}
                .
              </Text>
            )}
          {!hasVerifiedEarnings && hasEarlierEarnings && (
            <Text style={styles.withdrawalMinimum}>
              Withdrawals use verified earnings.
            </Text>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  onlineContainer: {
    backgroundColor: hostOnlineColors.background,
  },
  onlineAccent: {
    color: hostOnlineColors.dark,
  },
  content: {
    paddingBottom: 120,
  },
  header: {
    minHeight: 102,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginHorizontal: 20,
    paddingTop: 10,
  },
  headerCopy: {
    flex: 1,
    paddingRight: 16,
  },
  greeting: {
    color: COLORS.tealDark,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 2.1,
  },
  userName: {
    marginTop: 6,
    color: COLORS.navy,
    fontSize: 31,
    lineHeight: 36,
    fontWeight: '900',
    letterSpacing: -0.8,
  },
  userEnglishName: {
    marginTop: 1,
    color: COLORS.body,
    fontSize: 13,
  },
  avatarButton: {
    marginTop: -5,
  },
  avatar: {
    width: 66,
    height: 66,
    borderRadius: 33,
    borderWidth: 3,
    borderColor: COLORS.white,
    backgroundColor: COLORS.tealPale,
  },
  onlineAvatar: {
    borderColor: hostOnlineColors.light,
    backgroundColor: hostOnlineColors.surface,
  },
  avatarStatus: {
    position: 'absolute',
    right: 1,
    bottom: 3,
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: COLORS.white,
    backgroundColor: COLORS.online,
  },
  avatarStatusOffline: {
    backgroundColor: COLORS.offline,
  },
  onlineButtonTouch: {
    width: 196,
    height: 196,
    borderRadius: 98,
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.32,
    shadowRadius: 22,
    elevation: 12,
  },
  onlineButtonShadow: {
    shadowColor: Colors.successStrong,
  },
  offlineButtonShadow: {
    shadowColor: hostOnlineColors.dark,
  },
  onlineButton: {
    width: 196,
    height: 196,
    borderRadius: 98,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 6,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  loadingButton: {
    opacity: 0.78,
  },
  primaryActionSection: {
    alignItems: 'center',
    marginBottom: 22,
    paddingTop: 2,
  },
  actionStage: {
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 5,
  },
  actionPulse: {
    position: 'absolute',
    width: 208,
    height: 208,
    borderRadius: 104,
    borderWidth: 1,
    borderColor: hostOnlineColors.accent,
    backgroundColor: hostOnlineColors.light,
  },
  primaryActionLabel: {
    marginBottom: 15,
    color: COLORS.body,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1.7,
  },
  primaryActionHint: {
    marginTop: 15,
    color: COLORS.body,
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
  },
  completionSection: {
    marginHorizontal: 20,
    marginBottom: 16,
  },
  earningsCard: {
    marginHorizontal: 20,
    marginBottom: 20,
    padding: 16,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.white,
  },
  onlineEarningsCard: {
    backgroundColor: hostOnlineColors.surface,
    borderColor: hostOnlineColors.border,
  },
  earningsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  earningsCopy: { flex: 1, marginRight: 12 },
  earningsEyebrow: {
    color: COLORS.tealDark,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1.6,
  },
  earningsTotal: {
    marginTop: 4,
    color: COLORS.navy,
    fontSize: 28,
    fontWeight: '900',
  },
  earningsAvailable: { marginTop: 2, color: COLORS.body, fontSize: 14 },
  earningsIcon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.tealPale,
  },
  onlineEarningsIcon: {
    backgroundColor: hostOnlineColors.light,
  },
  withdrawButton: {
    minHeight: 44,
    marginTop: 12,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.tealDark,
  },
  onlineWithdrawButton: {
    backgroundColor: hostOnlineColors.dark,
  },
  withdrawButtonDisabled: { opacity: 0.5 },
  withdrawButtonText: { color: COLORS.white, fontSize: 15, fontWeight: '800' },
  withdrawalMinimum: {
    marginTop: 8,
    color: COLORS.body,
    fontSize: 12,
    textAlign: 'center',
  },
  onlineIconCircle: {
    width: 68,
    height: 68,
    marginBottom: 10,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  onlineText: {
    color: COLORS.white,
    fontSize: 17,
    fontWeight: '900',
    letterSpacing: 0.7,
  },
  statusCard: {
    minHeight: 132,
    marginHorizontal: 20,
    marginBottom: 18,
    paddingHorizontal: 18,
    paddingVertical: 18,
    borderWidth: 1,
    borderColor: '#EEF0F5',
    borderRadius: 28,
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: COLORS.white,
    shadowColor: COLORS.navy,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.035,
    shadowRadius: 16,
    elevation: 2,
  },
  statusCardOnline: {
    borderColor: hostOnlineColors.dark,
    shadowColor: hostOnlineColors.dark,
    shadowOpacity: 0.18,
    elevation: 4,
  },
  statusCopy: {
    flex: 1,
    zIndex: 2,
  },
  statusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  statusIndicator: {
    width: 11,
    height: 11,
    marginRight: 10,
    borderRadius: 6,
    backgroundColor: COLORS.online,
  },
  statusIndicatorOffline: {
    backgroundColor: COLORS.offline,
  },
  statusIndicatorOnline: {
    backgroundColor: hostOnlineColors.light,
  },
  statusTitle: {
    color: COLORS.body,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1.8,
  },
  statusValue: {
    marginTop: 8,
    color: '#6B7280',
    fontSize: 28,
    fontWeight: '900',
    letterSpacing: -0.8,
  },
  statusValueOnline: {
    color: COLORS.white,
  },
  onlineTextMuted: {
    color: hostOnlineColors.light,
  },
  statusDescription: {
    width: '94%',
    marginTop: 4,
    color: COLORS.body,
    fontSize: 13,
    lineHeight: 18,
  },
  statusEmphasis: {
    fontWeight: '800',
  },
  visibilityIcon: {
    width: 56,
    height: 56,
    marginLeft: -18,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.purplePale,
  },
  onlineVisibilityIcon: {
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
});

export default FemaleHomeScreen;
