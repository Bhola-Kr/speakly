import AsyncStorage from '@react-native-async-storage/async-storage';
import auth from '@react-native-firebase/auth';
import {
  GoogleSignin,
  isSuccessResponse,
} from '@react-native-google-signin/google-signin';
import {
  GOOGLE_DEFAULT_PAYMENT_PHONE,
  isLegacyGooglePaymentPhone,
  normalizeCallRate,
} from '../constants/constants';
import { unregisterPushNotifications } from '../notifications/pushNotifications';
import RoomService from './RoomService';
import { clearMetaUser } from './analytics';
import { databaseRef } from './firebase';
import type { createExpertApplicationDraft } from '../utils/expertOnboarding';

export type UpdateProfileData = {
  id?: string;
  name?: string;
  tamilName?: string;
  image?: string;
  gender?: string;
  role?: 'learner' | 'expert';
  practiceLanguage?: string;
  nativeLanguage?: string;
  supportedLanguages?: string[];
  topics?: string[];
  category?: string;
  birthYear?: number | string;
  avatarId?: number | string;
  avatarSelected?: boolean;
  status?: string;
};

export type VerificationData = {
  phoneVerified?: boolean;
  voiceVerified?: boolean;
};

const ACCOUNT_DELETION_DELAY_MS = 15 * 24 * 60 * 60 * 1000;

const googlePaymentPhone = (
  stored: unknown,
  fallback = GOOGLE_DEFAULT_PAYMENT_PHONE,
) => (stored && !isLegacyGooglePaymentPhone(stored) ? stored : fallback);

class AuthData {
  confirmation: any = null;

  loginWithGoogle = async () => {
    GoogleSignin.configure({
      webClientId:
        '336180604339-851dn2fb8qb8pgut3puigmr1na346h58.apps.googleusercontent.com',
    });
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const response = await GoogleSignin.signIn();
    if (!isSuccessResponse(response)) return null;

    const tokens = await GoogleSignin.getTokens();
    const credential = auth.GoogleAuthProvider.credential(
      response.data.idToken || tokens.idToken,
      tokens.accessToken,
    );
    const result = await auth().signInWithCredential(credential);
    await AsyncStorage.setItem('uid', result.user.uid);

    const isGoogleAccount = result.user.providerData.some(
      provider => provider.providerId === 'google.com',
    );
    if (isGoogleAccount && !result.user.phoneNumber) {
      try {
        const userRef = databaseRef(`users/${result.user.uid}`);
        const existing = (await userRef.once('value')).val();
        if (existing) {
          await userRef.update({
            phone: googlePaymentPhone(existing.phone),
            email: existing.email || result.user.email || '',
            'profile/phone': googlePaymentPhone(existing.profile?.phone),
            'profile/email': existing.profile?.email || result.user.email || '',
          });
        }
      } catch (error) {
        console.warn('Unable to save Google account payment contact:', error);
      }
    }
    return result.user;
  };

  loginWithCustomToken = async (token: string) => {
    const credential = await auth().signInWithCustomToken(token);

    await AsyncStorage.setItem('uid', credential.user.uid);

    return credential.user;
  };
  //-----------------------------
  // Create User
  //-----------------------------
  createUser = async (
    user: any,
    gender: string,
    role: 'learner' | 'expert' = 'learner',
    language = 'English',
    expertApplication?: ReturnType<typeof createExpertApplicationDraft>,
  ) => {
    if (!user?.uid) {
      throw new Error('A valid user is required to create an account.');
    }

    const uid = user.uid;
    const isGoogleAccount = user.providerData?.some(
      (provider: any) => provider.providerId === 'google.com',
    );
    const verifiedPhone = user.phoneNumber || '';
    const phone =
      verifiedPhone ||
      (isGoogleAccount ? GOOGLE_DEFAULT_PAYMENT_PHONE : '');
    const email = user.email || '';
    const now = Date.now();

    const account = (currentUser: any) => {
      const isNewAccount = !currentUser;
      const existing = currentUser || {};
      const profile = existing.profile || {};
      const phoneForRecord = (stored: unknown) =>
        isGoogleAccount ? googlePaymentPhone(stored, phone) : stored || phone;

      return {
        ...existing,
        ...(isNewAccount && expertApplication ? { expertApplication } : {}),
        uid,
        phone: phoneForRecord(existing.phone),
        email: existing.email || email,
        createdAt: existing.createdAt || now,
        lastSeen: now,
        isExpert: existing.isExpert === true,
        profile: {
          avatarId: 1,
          avatarSelected: false,
          category: 'General',
          rating: 4.9,
          status: 'offline',
          name: '',
          tamilName: '',
          image: '',
          birthYear: '',
          age: '',
          ...profile,
          price: normalizeCallRate(profile.price),
          uid,
          phone: phoneForRecord(profile.phone),
          email: profile.email || email,
          gender,
          role: existing.profile?.role || role,
          practiceLanguage: existing.profile?.practiceLanguage || language,
          nativeLanguage: existing.profile?.nativeLanguage || language,
          supportedLanguages:
            existing.profile?.supportedLanguages || [language],
        },
        verification: {
          phoneVerified: Boolean(verifiedPhone),
          voiceVerified: false,
          ...(existing.verification || {}),
        },
        wallet: {
          balance: 0,
          ...(existing.wallet || {}),
        },
        settings: {
          notification: true,
          ...(isNewAccount ? { voiceCallsEnabled: false } : {}),
          ...(existing.settings || {}),
        },
      };
    };

    const userRef = databaseRef(`users/${uid}`);
    const existing = (await userRef.once('value')).val();
    if (!existing) {
      const result = await userRef.transaction(current =>
        current === null ? account(null) : undefined,
      );
      if (result.committed) return;
    }
    const currentUser = existing || (await userRef.once('value')).val();
    if (!currentUser) throw new Error('Unable to save user account.');
    const updated = account(currentUser);
    await userRef.update({
      phone: updated.phone,
      email: updated.email,
      lastSeen: updated.lastSeen,
    });
    await userRef.child('profile').transaction(profile => account({
      ...currentUser,
      profile: profile ?? currentUser.profile,
    }).profile);
  };

  //-----------------------------
  // Current User
  //-----------------------------

  getCurrentUser = () => {
    return auth().currentUser;
  };

  //-----------------------------
  // Logout
  //-----------------------------

  logout = async () => {
    const currentUser = auth().currentUser;
    if (currentUser) {
      const user = await this.getUser(currentUser.uid);
      if (user?.isExpert === true) {
        await RoomService.goOffline();
      }
    }
    await unregisterPushNotifications();
    await auth().signOut();
    clearMetaUser();
    if (GoogleSignin.hasPreviousSignIn()) {
      await GoogleSignin.signOut().catch(() => null);
    }

    await AsyncStorage.removeItem('uid');
  };

  //-----------------------------
  // User Details
  //-----------------------------

  getUser = async (uid: string) => {
    const snapshot = await databaseRef(`users/${uid}`).once('value');

    return snapshot.val();
  };

  //-----------------------------
  // Update User
  //-----------------------------

  updateUser = async (uid: string, data: any) => {
    await databaseRef(`users/${uid}`).update(data);
  };

  requestAccountDeletion = async () => {
    const user = this.getCurrentUser();

    if (!user) {
      throw new Error('No authenticated user found.');
    }

    const requestedAt = Date.now();
    const scheduledDeletionAt = requestedAt + ACCOUNT_DELETION_DELAY_MS;

    await databaseRef(`users/${user.uid}/accountDeletion`).transaction(
      currentRequest => ({
        ...(currentRequest || {}),
        status: true,
        requestedAt: currentRequest?.requestedAt || requestedAt,
        scheduledDeletionAt:
          currentRequest?.scheduledDeletionAt || scheduledDeletionAt,
        updatedAt: requestedAt,
      }),
    );

    return { requestedAt, scheduledDeletionAt };
  };

  updateVerification = async (verificationData: VerificationData) => {
    const user = this.getCurrentUser();

    if (!user) {
      throw new Error('No authenticated user found.');
    }

    await databaseRef(`users/${user.uid}/verification`).update(
      verificationData,
    );
  };

  updateProfile = async (profileData: UpdateProfileData) => {
    try {
      const user = this.getCurrentUser();

      if (!user) {
        throw new Error('No authenticated user found.');
      }

      if (!profileData || Object.keys(profileData).length === 0) {
        throw new Error('No profile data provided.');
      }

      await databaseRef(`users/${user.uid}/profile`).update(profileData);

      if (
        profileData.avatarId !== undefined ||
        profileData.name !== undefined ||
        profileData.tamilName !== undefined
      ) {
        await databaseRef(`rooms/${user.uid}`).transaction(room => {
          if (!room?.female || room.female.uid !== user.uid) {
            return;
          }

          const female = {
            ...room.female,
            ...(profileData.avatarId !== undefined
              ? { avatarId: profileData.avatarId }
              : {}),
            ...(profileData.name !== undefined
              ? { name: profileData.name }
              : {}),
            ...(profileData.tamilName !== undefined
              ? { tamilName: profileData.tamilName }
              : {}),
          };

          return {
            ...room,
            female,
            updatedAt: Date.now(),
          };
        });
      }

      // Keep Firebase Auth profile in sync
      if (profileData.name) {
        await user.updateProfile({
          displayName: profileData.name,
        });
      }

      return {
        success: true,
        message: 'Profile updated successfully.',
      };
    } catch (error: any) {
      console.error('updateProfile:', error);

      let message = 'Something went wrong while updating the profile.';

      switch (error?.code) {
        case 'database/permission-denied':
          message = 'You do not have permission to update this profile.';
          break;

        case 'database/network-error':
          message = 'Network error. Please check your internet connection.';
          break;

        default:
          if (error?.message) {
            message = error.message;
          }
      }

      throw new Error(message);
    }
  };
}

export default new AuthData();
