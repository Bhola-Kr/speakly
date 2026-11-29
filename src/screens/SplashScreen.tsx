import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  ActivityIndicator,
  StyleSheet,
  StatusBar,
  TouchableOpacity,
} from 'react-native';

import auth from '@react-native-firebase/auth';
import DeviceInfo from 'react-native-device-info';
import Colors from '../constants/colors';
import { databaseRef } from '../firebase/firebase';
import { clearMetaUser } from '../firebase/analytics';
import type { FirebaseDatabaseTypes } from '@react-native-firebase/database';
import { hasValidUsername } from '../utils/profileValidation';
import {
  EXPERT_MODAL_SOURCE,
  getApprovedExpertRoute,
  getExpertVerificationParams,
  hasExpertVerificationToResume,
} from '../utils/expertOnboarding';
import MaterialCommunityIcons from 'react-native-vector-icons/MaterialCommunityIcons';
import { copy } from '../constants/strings';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';

const STARTUP_TIMEOUT_MS = 10000;
const SESSION_CHECK_DELAY_MS = 2500;
const invalidSessionErrors = new Set([
  'auth/invalid-user-token',
  'auth/user-token-expired',
  'auth/user-disabled',
  'auth/user-not-found',
]);

const SplashScreen = ({ navigation }: any) => {
  const [attempt, setAttempt] = useState(0);
  const [startupFailed, setStartupFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let stopProfile: (() => void) | undefined;
    let stopAuth: (() => void) | undefined;
    const firebaseAuth = auth();

    const finish = () => {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      stopProfile?.();
      stopAuth?.();
    };

    const fail = () => {
      if (!active) return;
      finish();
      setStartupFailed(true);
    };
    const timeout = setTimeout(fail, STARTUP_TIMEOUT_MS);

    const navigateTo = (name: string, params?: Record<string, unknown>) => {
      if (!active) return;
      finish();
      navigation.reset({ index: 0, routes: [{ name, params }] });
    };

    stopAuth = firebaseAuth.onAuthStateChanged(currentUser => {
      if (!active) return;
      const hadProfileRequest = Boolean(stopProfile);
      stopProfile?.();
      stopProfile = undefined;

      if (!currentUser) {
        if (hadProfileRequest) clearMetaUser();
        navigateTo(
          'GuestHome',
          hadProfileRequest ? { promptSignIn: true } : undefined,
        );
        return;
      }

      const ref = databaseRef(`users/${currentUser.uid}`);
      const onProfile = (snapshot: FirebaseDatabaseTypes.DataSnapshot) => {
        if (!active || stopProfile !== unsubscribeProfile) return;
        const userInfo = snapshot.val();
        if (!userInfo) {
          navigateTo('GuestHome');
          return;
        }
        if (hasExpertVerificationToResume(userInfo)) {
          const verification = getExpertVerificationParams(userInfo);
          if (verification.quick) {
            navigateTo('GuestHome', { expertVerification: verification });
          } else {
            navigateTo('AudioVerification', verification);
          }
          return;
        }
        if (userInfo.isExpert === true && userInfo.expertApplication?.source === EXPERT_MODAL_SOURCE) {
          const destination = getApprovedExpertRoute(userInfo, currentUser);
          navigateTo(destination.name, destination.params);
          return;
        }

        if (
          userInfo.profile?.role === 'expert' &&
          (!userInfo.profile.gender ||
            !hasValidUsername(userInfo.profile.name) ||
            userInfo.profile.avatarSelected !== true)
        ) {
          navigateTo('OnboardingPreferences', {
            user: currentUser,
            existingProfile: userInfo.profile,
          });
          return;
        }

        if (
          userInfo.profile?.role === 'expert' &&
          userInfo.expertApplication?.status !== 'approved' &&
          userInfo.expertApplication?.status !== 'rejected'
        ) {
          navigateTo('AudioVerification', {
            language:
              userInfo.profile.supportedLanguages?.[0] ||
              userInfo.profile.nativeLanguage ||
              userInfo.profile.practiceLanguage ||
              'English',
            languages: userInfo.profile.supportedLanguages,
          });
          return;
        }

        navigateTo(userInfo.isExpert === true ? 'FemaleBottomTabs' : 'Main');
      };

      const sessionCheck = setTimeout(() => {
        currentUser.getIdToken(true).catch(
          (error: { code?: string; message?: string }) => {
            // Android can wrap this Firebase response in a generic auth error.
            const invalidSession =
              invalidSessionErrors.has(error.code ?? '') ||
              /\bINVALID_REFRESH_TOKEN\b/.test(error.message ?? '');
            if (
              active &&
              stopProfile === unsubscribeProfile &&
              firebaseAuth.currentUser?.uid === currentUser.uid &&
              invalidSession
            ) {
              firebaseAuth.signOut().catch(fail);
            }
          },
        );
      }, SESSION_CHECK_DELAY_MS);
      const unsubscribeProfile = () => {
        clearTimeout(sessionCheck);
        ref.off('value', onProfile);
      };
      stopProfile = unsubscribeProfile;
      ref.on('value', onProfile, () => {
        if (stopProfile === unsubscribeProfile) fail();
      });
    });
    if (!active) stopAuth();

    return finish;
  }, [attempt, navigation]);

  const retry = () => {
    setStartupFailed(false);
    setAttempt(previous => previous + 1);
  };

  const signInAgain = async () => {
    try {
      await auth().signOut();
      clearMetaUser();
      navigation.reset({
        index: 0,
        routes: [{ name: 'GuestHome', params: { promptSignIn: true } }],
      });
    } catch {
      retry();
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <LinearGradient
        colors={[Colors.background, Colors.primaryLight, Colors.surface]}
        style={styles.container}
      >
        <StatusBar
          backgroundColor={Colors.background}
          barStyle="dark-content"
        />
        <View style={styles.content}>
          {/* Replace with your logo */}
          <View style={styles.logoMark}>
            <MaterialCommunityIcons
              name="waveform"
              size={54}
              color={Colors.white}
            />
          </View>

          <Text style={styles.title}>{copy.brand.splash}</Text>

          <Text style={styles.subtitle}>{copy.brand.tagline}</Text>
          <Text style={styles.valueProposition}>
            {copy.brand.valueProposition}
          </Text>
        </View>

        <View style={styles.bottom}>
          {startupFailed ? (
            <>
              <Text style={styles.loading}>Unable to load your account.</Text>
              <TouchableOpacity
                accessibilityRole="button"
                onPress={retry}
                style={styles.retry}
              >
                <Text style={styles.retryText}>Try again</Text>
              </TouchableOpacity>
              <TouchableOpacity
                accessibilityRole="button"
                onPress={signInAgain}
                style={styles.signIn}
              >
                <Text style={styles.signInText}>Sign in again</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <ActivityIndicator color={Colors.secondary} size="large" />
              <Text style={styles.loading}>Loading...</Text>
            </>
          )}

          <Text style={styles.version}>Version {DeviceInfo.getVersion()}</Text>
        </View>
      </LinearGradient>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  container: {
    flex: 1,
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 70,
  },

  content: {
    flex: 1,
    width: '100%',
    paddingHorizontal: 28,
    justifyContent: 'center',
    alignItems: 'center',
  },

  logoMark: {
    width: 104,
    height: 104,
    borderRadius: 32,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
  },

  title: {
    width: '100%',
    fontSize: 38,
    fontWeight: '900',
    color: Colors.text,
    letterSpacing: -1.5,
    textAlign: 'center',
  },

  subtitle: {
    marginTop: 10,
    fontSize: 16,
    color: Colors.subText,
    letterSpacing: 0.5,
    textAlign: 'center',
  },

  valueProposition: {
    marginTop: 10,
    color: Colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
  },

  bottom: {
    alignItems: 'center',
  },

  loading: {
    marginTop: 14,
    fontSize: 14,
    color: Colors.subText,
  },

  retry: {
    marginTop: 14,
    paddingVertical: 10,
    paddingHorizontal: 24,
    backgroundColor: Colors.primary,
    borderRadius: 12,
  },

  retryText: {
    color: Colors.white,
    fontWeight: '700',
  },

  signIn: {
    marginTop: 10,
    padding: 10,
  },

  signInText: {
    color: Colors.primary,
    fontWeight: '700',
  },

  version: {
    marginTop: 20,
    fontSize: 13,
    color: Colors.subText,
  },
});

export default SplashScreen;
