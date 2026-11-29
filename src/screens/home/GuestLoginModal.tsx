import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Keyboard,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import MaterialCommunityIcons from 'react-native-vector-icons/MaterialCommunityIcons';

import Colors from '../../constants/colors';
import { maleAvatars } from '../../constants/constants';
import { sendOtp, verifyMSGOtp } from '../../api/calls';
import authData from '../../firebase/authData';
import { AudioVerification } from '../AudioVerificationScreen';
import { databaseRef } from '../../firebase/firebase';
import {
  createExpertApplicationDraft,
  getApprovedExpertRoute,
  getExpertVerificationParams,
  hasExpertVerificationToResume,
} from '../../utils/expertOnboarding';
import {
  createAnonymousName,
  createAnonymousNameFromPhone,
} from '../../utils/profileValidation';
import {
  metaUserSourceFromRecord,
  trackGuestAuthentication,
  trackLoginModalEvent,
} from '../../firebase/analytics';

type Props = {
  visible: boolean;
  onClose: () => void;
  onAuthenticated: (expertRoute?: {
    name: string;
    params?: object;
  }) => void | Promise<void>;
  onVerificationComplete: (route: { name: string; params?: object }) => void;
  initialVerification?: ReturnType<typeof getExpertVerificationParams>;
  onOpenTerms: () => void;
  onOpenPrivacy: () => void;
  offerActive: boolean;
  offerAmount: number;
  offerFreeMinutes: number;
  hostName?: string;
};

const GuestLoginModal = ({
  visible,
  onClose,
  onAuthenticated,
  onVerificationComplete,
  initialVerification,
  onOpenTerms,
  onOpenPrivacy,
  offerActive,
  offerAmount,
  offerFreeMinutes,
  hostName,
}: Props) => {
  const [step, setStep] = useState<'phone' | 'otp'>('phone');
  const [role, setRole] = useState<'learner' | 'expert'>('learner');
  const joiningAsExpert = role === 'expert';
  const [otpVerification, setOtpVerification] =
    useState<ReturnType<typeof getExpertVerificationParams>>();
  const verification = otpVerification ?? initialVerification;
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [requestId, setRequestId] = useState('');
  const [loading, setLoading] = useState(false);
  const [authMethod, setAuthMethod] = useState<'phone' | 'google' | null>(null);
  const otpRef = useRef<TextInput>(null);

  useEffect(() => {
    if (visible) trackLoginModalEvent('LoginModalOpened');
    if (!visible) {
      setStep('phone');
      setRole('learner');
      setOtpVerification(undefined);
      setOtp('');
      setRequestId('');
      setLoading(false);
      setAuthMethod(null);
    }
  }, [visible]);

  const requestOtp = async () => {
    if (phone.length !== 10 || loading) return;
    trackLoginModalEvent('LoginMethodSelected', { method: 'phone_otp' });
    try {
      setLoading(true);
      setAuthMethod('phone');
      const response = await sendOtp(`91${phone}`);
      if (!response?.success || !response.reqId) {
        throw new Error(response?.message || 'Unable to send OTP.');
      }
      setRequestId(response.reqId);
      setStep('otp');
      trackLoginModalEvent('LoginOtpRequested', { method: 'phone_otp' });
      requestAnimationFrame(() => otpRef.current?.focus());
    } catch (error: any) {
      trackLoginModalEvent('LoginOtpRequestFailed', { method: 'phone_otp' });
      Alert.alert('Unable to send OTP', error?.message || 'Please try again.');
    } finally {
      setLoading(false);
      setAuthMethod(null);
    }
  };

  const verifyOtp = async () => {
    if (otp.length !== 4 || loading) return;
    try {
      setLoading(true);
      setAuthMethod('phone');
      const response = await verifyMSGOtp(`91${phone}`, otp, requestId);
      if (!response?.success || !response.token) {
        throw new Error(response?.message || 'Invalid OTP.');
      }
      const firebaseUser = await authData.loginWithCustomToken(response.token);
      const existing = await authData.getUser(firebaseUser.uid);
      const isNewUser = !existing;
      let account = existing;
      if (joiningAsExpert && !existing) {
        await authData.createUser(
          firebaseUser,
          '',
          'expert',
          'English',
          createExpertApplicationDraft(firebaseUser.uid),
        );
        account = await authData.getUser(firebaseUser.uid);
      } else if (!existing) {
        const randomAvatarId =
          maleAvatars[Math.floor(Math.random() * maleAvatars.length)].id;
        await authData.createUser(firebaseUser, 'male', 'learner', 'English');
        await authData.updateProfile({
          name: createAnonymousNameFromPhone(`91${phone}`),
          gender: 'male',
          role: 'learner',
          avatarId: randomAvatarId,
          avatarSelected: true,
          practiceLanguage: 'English',
          nativeLanguage: 'English',
          supportedLanguages: ['English'],
        });
      }
      if (
        joiningAsExpert &&
        account?.isExpert !== true &&
        !hasExpertVerificationToResume(account) &&
        account?.expertApplication?.status !== 'approved'
      ) {
        const application = await databaseRef(
          `users/${firebaseUser.uid}/expertApplication`,
        ).transaction(current => {
          if (['pending', 'approved'].includes(current?.status)) return;
          return createExpertApplicationDraft(firebaseUser.uid);
        });
        account = { ...account, expertApplication: application.snapshot.val() };
      }
      const verificationParams = hasExpertVerificationToResume(account)
        ? getExpertVerificationParams(account)
        : undefined;
      trackGuestAuthentication(
        firebaseUser.uid,
        existing?.isExpert === true,
        'phone_otp',
        isNewUser,
        { ...metaUserSourceFromRecord(existing), phone: `91${phone}` },
      );
      if (verificationParams?.quick) {
        Keyboard.dismiss();
        setOtpVerification(verificationParams);
      } else if (verificationParams) {
        await onAuthenticated({
          name: 'AudioVerification',
          params: verificationParams,
        });
      } else {
        await onAuthenticated(
          account?.isExpert === true
            ? getApprovedExpertRoute(account, firebaseUser)
            : undefined,
        );
      }
    } catch (error: any) {
      trackLoginModalEvent('LoginOtpVerificationFailed', {
        method: 'phone_otp',
      });
      Alert.alert('Login failed', error?.message || 'Please try again.');
    } finally {
      setLoading(false);
      setAuthMethod(null);
    }
  };

  const loginWithGoogle = async () => {
    if (loading || joiningAsExpert) return;
    trackLoginModalEvent('LoginMethodSelected', { method: 'google' });
    try {
      setLoading(true);
      setAuthMethod('google');
      const firebaseUser = await authData.loginWithGoogle();
      if (!firebaseUser) return;

      const existing = await authData.getUser(firebaseUser.uid);
      const isNewUser = !existing;
      if (!existing) {
        await authData.createUser(firebaseUser, 'male', 'learner', 'English');
        await authData.updateProfile({
          name:
            firebaseUser.displayName?.trim() ||
            createAnonymousName(firebaseUser.uid),
          gender: 'male',
          role: 'learner',
          avatarId: 1,
          avatarSelected: true,
          practiceLanguage: 'English',
          nativeLanguage: 'English',
          supportedLanguages: ['English'],
        });
      }
      const record = metaUserSourceFromRecord(existing);
      trackGuestAuthentication(
        firebaseUser.uid,
        existing?.isExpert === true,
        'google',
        isNewUser,
        {
          ...record,
          email: firebaseUser.email || record.email,
          name: record.name || firebaseUser.displayName,
        },
      );
      await onAuthenticated(
        existing?.isExpert === true
          ? getApprovedExpertRoute(existing, firebaseUser)
          : undefined,
      );
    } catch (error: any) {
      trackLoginModalEvent('LoginGoogleFailed', { method: 'google' });
      Alert.alert('Google login failed', error?.message || 'Please try again.');
    } finally {
      setLoading(false);
      setAuthMethod(null);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (!loading && !verification) onClose();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.overlay}
      >
        <TouchableOpacity
          activeOpacity={1}
          disabled={loading || Boolean(verification)}
          style={StyleSheet.absoluteFill}
          onPress={() => {
            trackLoginModalEvent('LoginModalDismissed', { method: 'backdrop' });
            onClose();
          }}
        />
        <ScrollView
          key={verification ? 'verification' : 'login'}
          keyboardShouldPersistTaps="handled"
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
        >
          <View style={styles.card}>
            {verification ? (
              visible && (
                <AudioVerification
                  params={verification}
                  onComplete={onVerificationComplete}
                  embedded
                />
              )
            ) : (
              <>
                <View style={styles.topRow}>
                  <View style={styles.icon}>
                    <MaterialCommunityIcons
                      name="account-circle-outline"
                      size={24}
                      color={Colors.primary}
                    />
                  </View>
                  <TouchableOpacity
                    disabled={loading}
                    onPress={onClose}
                    style={styles.closeButton}
                  >
                    <MaterialCommunityIcons
                      name="close"
                      size={23}
                      color={Colors.subText}
                    />
                  </TouchableOpacity>
                </View>

                <Text style={styles.title}>
                  {step === 'phone'
                    ? joiningAsExpert
                      ? 'Join as an expert'
                      : hostName
                      ? `Sign in to call ${hostName}`
                      : 'Sign in to start your free call'
                    : 'Enter your OTP'}
                </Text>
                <Text style={styles.subtitle}>
                  {step === 'phone'
                    ? joiningAsExpert
                      ? 'Verify your phone to apply as a host.'
                      : offerActive && offerAmount > 0
                      ? `Claim ₹${offerAmount} free · Talk for ${offerFreeMinutes} minutes · No subscription`
                      : 'Sign in to start talking · No subscription'
                    : `We sent a 4-digit code to +91 ${phone}.`}
                </Text>
                {step === 'phone' && (
                  <View style={styles.roleRow}>
                    {(['learner', 'expert'] as const).map(option => (
                      <TouchableOpacity
                        key={option}
                        accessibilityRole="radio"
                        accessibilityState={{
                          checked: role === option,
                          disabled: loading,
                        }}
                        disabled={loading}
                        onPress={() => setRole(option)}
                        style={[
                          styles.roleButton,
                          role === option && styles.roleButtonSelected,
                        ]}
                      >
                        <Text style={styles.roleText}>
                          {option === 'expert' ? 'Expert' : 'Caller'}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
                {joiningAsExpert && step === 'phone' ? (
                  <View style={styles.privacyNote}>
                    <MaterialCommunityIcons
                      name="microphone-outline"
                      size={17}
                      color={Colors.primary}
                      importantForAccessibility="no"
                    />
                    <Text style={styles.privacyText}>
                      Audio verification is required. After OTP, agree to be
                      contacted and submit a 5-second voice sample. A Speakly
                      admin will review it before you can host calls.
                    </Text>
                  </View>
                ) : !joiningAsExpert ? (
                  <View style={styles.privacyNote}>
                    <MaterialCommunityIcons
                      name="shield-lock-outline"
                      size={17}
                      color={Colors.primary}
                    />
                    <Text style={styles.privacyText}>
                      Your number stays private and is never shared during
                      calls.
                    </Text>
                  </View>
                ) : null}

                {step === 'phone' ? (
                  <View style={styles.inputRow}>
                    <Text style={styles.prefix}>+91</Text>
                    <TextInput
                      value={phone}
                      onChangeText={value =>
                        setPhone(value.replace(/\D/g, '').slice(0, 10))
                      }
                      placeholder="Mobile number"
                      placeholderTextColor={Colors.placeholder}
                      keyboardType="number-pad"
                      autoFocus
                      style={styles.input}
                    />
                  </View>
                ) : (
                  <TextInput
                    ref={otpRef}
                    value={otp}
                    onChangeText={value =>
                      setOtp(value.replace(/\D/g, '').slice(0, 4))
                    }
                    placeholder="4-digit OTP"
                    placeholderTextColor={Colors.placeholder}
                    keyboardType="number-pad"
                    maxLength={4}
                    style={[styles.inputRow, styles.otpInput]}
                  />
                )}

                <TouchableOpacity
                  disabled={
                    loading ||
                    (step === 'phone' ? phone.length !== 10 : otp.length !== 4)
                  }
                  onPress={step === 'phone' ? requestOtp : verifyOtp}
                  style={[
                    styles.primaryButton,
                    (loading ||
                      (step === 'phone'
                        ? phone.length !== 10
                        : otp.length !== 4)) &&
                      styles.primaryButtonDisabled,
                  ]}
                >
                  {loading && authMethod === 'phone' ? (
                    <ActivityIndicator color={Colors.white} />
                  ) : (
                    <Text style={styles.primaryText}>
                      {step === 'phone'
                        ? 'Get OTP'
                        : joiningAsExpert
                        ? 'Verify & Continue'
                        : 'Verify & Start Call'}
                    </Text>
                  )}
                </TouchableOpacity>

                {step === 'phone' && !joiningAsExpert && (
                  <>
                    <View style={styles.dividerRow}>
                      <View style={styles.dividerLine} />
                      <Text style={styles.dividerText}>or</Text>
                      <View style={styles.dividerLine} />
                    </View>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel="Sign in with Google"
                      disabled={loading}
                      onPress={loginWithGoogle}
                      activeOpacity={0.82}
                      style={[
                        styles.googleButton,
                        loading && styles.googleButtonDisabled,
                      ]}
                    >
                      <View style={styles.googleIconWrap}>
                        {loading && authMethod === 'google' ? (
                          <ActivityIndicator size="small" color="#4285F4" />
                        ) : (
                          <MaterialCommunityIcons
                            name="google"
                            size={21}
                            color="#4285F4"
                          />
                        )}
                      </View>
                      <Text style={styles.googleButtonText}>
                        Continue with Google
                      </Text>
                      <View style={styles.googleButtonSpacer} />
                    </TouchableOpacity>
                  </>
                )}

                {step === 'otp' && (
                  <TouchableOpacity
                    disabled={loading}
                    onPress={() => {
                      setOtp('');
                      setRequestId('');
                      setStep('phone');
                    }}
                  >
                    <Text style={styles.changeNumber}>Change number</Text>
                  </TouchableOpacity>
                )}
                <Text style={styles.legal}>
                  By continuing, you agree to Speakly 121’s
                </Text>
                <View style={styles.legalLinks}>
                  <TouchableOpacity
                    accessibilityRole="link"
                    onPress={onOpenTerms}
                  >
                    <Text style={styles.legalLink}>Terms & Conditions</Text>
                  </TouchableOpacity>
                  <Text style={styles.legalSeparator}>and</Text>
                  <TouchableOpacity
                    accessibilityRole="link"
                    onPress={onOpenPrivacy}
                  >
                    <Text style={styles.legalLink}>Privacy Policy</Text>
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'center',
    padding: 20,
    backgroundColor: 'rgba(7,26,45,0.48)',
  },
  scroll: { flexGrow: 0 },
  scrollContent: { flexGrow: 1, justifyContent: 'center' },
  roleRow: { flexDirection: 'row', gap: 8, marginTop: 14, marginBottom: 12 },
  roleButton: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderColor: Colors.border,
    borderWidth: 1,
    borderRadius: 10,
  },
  roleButtonSelected: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryLight,
  },
  roleText: { color: Colors.textPrimary, fontSize: 14, fontWeight: '700' },
  card: {
    width: '100%',
    maxWidth: 390,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 16,
    borderRadius: 18,
    backgroundColor: Colors.white,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  icon: {
    width: 36,
    height: 36,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.surface,
  },
  closeButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    marginTop: 6,
    color: Colors.text,
    fontSize: 21,
    fontWeight: '900',
  },
  subtitle: {
    marginTop: 2,
    color: Colors.subText,
    fontSize: 14,
    lineHeight: 18,
  },
  privacyNote: {
    marginTop: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
  },
  privacyText: {
    flex: 1,
    marginLeft: 7,
    color: Colors.primary,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '700',
  },
  inputRow: {
    minHeight: 46,
    marginTop: 8,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 15,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.white,
  },
  prefix: { color: Colors.text, fontSize: 16, fontWeight: '800' },
  input: { flex: 1, marginLeft: 10, color: Colors.text, fontSize: 16 },
  otpInput: {
    color: Colors.text,
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: 8,
  },
  primaryButton: {
    minHeight: 46,
    marginTop: 8,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.primary,
  },
  primaryButtonDisabled: { opacity: 0.45 },
  primaryText: { color: Colors.white, fontSize: 16, fontWeight: '800' },
  dividerRow: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
  },
  dividerLine: { flex: 1, height: 1, backgroundColor: Colors.border },
  dividerText: {
    marginHorizontal: 10,
    color: Colors.subText,
    fontSize: 12,
    fontWeight: '700',
  },
  googleButton: {
    width: '100%',
    minHeight: 48,
    marginTop: 8,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.white,
    shadowColor: Colors.text,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 2,
  },
  googleButtonDisabled: { opacity: 0.55 },
  googleIconWrap: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.surface,
  },
  googleButtonText: {
    color: Colors.text,
    fontSize: 15,
    fontWeight: '800',
  },
  googleButtonSpacer: { width: 32 },
  changeNumber: {
    marginTop: 6,
    color: Colors.primary,
    textAlign: 'center',
    fontSize: 14,
    fontWeight: '700',
  },
  legal: {
    marginTop: 6,
    color: Colors.subText,
    textAlign: 'center',
    fontSize: 11,
    lineHeight: 16,
  },
  legalLinks: {
    marginTop: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
  },
  legalLink: {
    color: Colors.primary,
    fontSize: 12,
    fontWeight: '800',
    textDecorationLine: 'underline',
  },
  legalSeparator: {
    marginHorizontal: 5,
    color: Colors.subText,
    fontSize: 11,
  },
});

export default GuestLoginModal;
