import auth from '@react-native-firebase/auth';
import Api from '../api/api';
import firebaseDatabase from '@react-native-firebase/database';
import { scopedDatabase as database } from './firebase';
import {
  calculateCallAmount,
  MIN_CALL_BALANCE,
  normalizeCallRate,
} from '../constants/constants';
import { sendIncomingCallPush } from '../api/calls';
import AsyncStorage from '@react-native-async-storage/async-storage';

const FEMALE_AVAILABILITY_KEY = 'femaleAvailabilityEnabled';
const LEGACY_BILLING_GRACE_MS = 75_000;
export const CALL_IDLE_TIMEOUT_MS = 120 * 1000;
export const HOST_CALL_COMPLETION_LIMIT = 50;

export const legacyCallChannel = (callId: string) => `call_${callId}`;

export const getCallProgressTime = (
  room: Pick<Room, 'updatedAt' | 'callStartedAt'>,
  now: number,
) =>
  [Number(room.updatedAt), Number(room.callStartedAt)].find(
    time => time > 0 && time <= now + CALL_IDLE_TIMEOUT_MS,
  ) ?? 0;

export type HostCallCompletion = {
  completed: number;
  missed: number;
};

export type RoomStatus =
  | 'offline'
  | 'waiting'
  | 'calling'
  | 'ringing'
  | 'accepted'
  | 'active'
  | 'rejected'
  | 'ended'
  | 'men_rejected';

export type CallStatus = 'Missed' | 'Completed';

export interface CallHistory {
  callId: string;
  startedAt: number;
  endedAt: number;
  duration: number; // milliseconds
  amount: number; // amount charged
  callRatePerMinute?: number;
  status: CallStatus;
  maleInfo: UserInfo;
  femaleInfo: UserInfo;
  archivedAt?: number;
}
export interface UserInfo {
  uid: string;
  name: string;
  tamilName?: string;
  gender?: string;
  avatarId: number | string;
  price?: number;
  practiceLanguage?: string;
  supportedLanguages?: string[];
}

export interface Room {
  roomId: string;
  currentCallId: string;
  adminCall?: true | null;
  agora: {
    appId?: string;
    channelName?: string;
    male: {
      uid: number;
      token: string;
    };
    female: {
      uid: number;
      token: string;
    };
  };
  status: RoomStatus;
  female: UserInfo;
  male: UserInfo | null;
  createdAt: number;
  updatedAt: number;
  callRequestedAt?: number | null;
  ringExpiresAt?: number | null;
  callPushStatus?: 'pending' | 'sent' | 'unavailable' | null;
  alertedCallId?: string | null;
  answerId?: string | null;
  callStartedAt?: number | null;
  chargedAmount?: number | null;
  billingUpdatedAt?: number | null;
  legacyLastChargedAt?: number | null;
  legacyBillingStartedAt?: number | null;
  legacyBilledThrough?: number | null;
  callRatePerMinute?: number;
  callSettled?: boolean | null;
}

class RoomService {
  private availabilityUpdateInProgress = false;
  private legacyBillingRequest: Promise<boolean> = Promise.resolve(false);

  private getCurrentUser() {
    const user = auth().currentUser;

    if (!user) {
      throw new Error('User not logged in');
    }

    return user;
  }

  private async getUser(uid: string) {
    const snapshot = await database().ref(`users/${uid}`).once('value');

    if (!snapshot.exists()) {
      throw new Error('User not found');
    }

    return snapshot.val();
  }

  private async logExpertActivity(
    expertUid: string,
    status: 'online' | 'offline' | 'active',
    callId?: string,
  ) {
    const user = await this.getUser(expertUid).catch(() => null);
    const entryRef = database().ref(`expertActivity/${expertUid}`).push();
    const activity = {
      id: entryRef.key,
      expertUid,
      expertName: String(
        user?.profile?.name || user?.profile?.tamilName || 'Host',
      ),
      phone: String(user?.phone || user?.profile?.phone || ''),
      status,
      callId: callId || '',
      createdAt: Date.now(),
    };
    await database()
      .ref()
      .update({
        [`expertActivity/${expertUid}/${entryRef.key}`]: activity,
        [`expertActivityLatest/${expertUid}`]: activity,
      });
  }

  private async armOfflineOnDisconnect(uid: string) {
    // Availability is an account preference, not a socket-presence signal.
    // Cancel legacy handlers so locking/closing the app does not hide females.
    await this.cancelOfflineOnDisconnect(uid);
  }

  private async cancelOfflineOnDisconnect(uid: string) {
    await Promise.all([
      database().ref(`rooms/${uid}`).onDisconnect().cancel(),
      database().ref(`users/${uid}/profile/status`).onDisconnect().cancel(),
    ]);
  }

  private scheduleRoomReset(
    femaleUid: string,
    terminalStatus: RoomStatus,
    callId?: string,
    delayMs = 1000,
  ) {
    setTimeout(() => {
      database()
        .ref(`rooms/${femaleUid}`)
        .transaction(room => {
          if (room === null) return null;
          if (
            !room ||
            room.status !== terminalStatus ||
            (callId && room.currentCallId !== callId)
          ) {
            return;
          }

          return {
            ...room,
            status: 'waiting',
            currentCallId: '',
            adminCall: null,
            male: null,
            callStartedAt: null,
            chargedAmount: null,
            billingUpdatedAt: null,
            legacyLastChargedAt: null,
            legacyBillingStartedAt: null,
            legacyBilledThrough: null,
            callSettled: null,
            updatedAt: Date.now(),
          };
        })
        .then(async result => {
          if (
            terminalStatus === 'ended' &&
            result.committed &&
            result.snapshot.val()?.status === 'waiting'
          ) {
            await this.restoreHostStatusAfterCall(femaleUid);
          }
        })
        .catch(error => console.error('Unable to reset room:', error));
    }, delayMs);
  }

  async restoreHostStatusAfterCall(femaleUid: string) {
    const roomSnapshot = await database().ref(`rooms/${femaleUid}`).once('value');
    const room = roomSnapshot.val() as Room | null;
    if (
      !room ||
      room.female?.uid !== femaleUid ||
      !['ended', 'waiting', 'rejected', 'men_rejected'].includes(room.status)
    ) {
      return;
    }

    await database()
      .ref(`users/${femaleUid}/profile/status`)
      .transaction(status => {
        if (status === null) return null;
        if (status === 'busy') return 'online';
      });
  }

  async goOnline() {
    this.availabilityUpdateInProgress = true;
    try {
      await this.setOnline();
    } finally {
      this.availabilityUpdateInProgress = false;
    }
  }

  private async setOnline() {
    const firebaseUser = this.getCurrentUser();
    const user = await this.getUser(firebaseUser?.uid);
    const tamilName = String(user?.profile?.tamilName || '').trim();

    const room: Room = {
      roomId: firebaseUser.uid,
      currentCallId: '',
      status: 'waiting',
      female: {
        uid: firebaseUser.uid,
        name: user.profile.name,
        ...(tamilName ? { tamilName } : {}),
        gender: user.profile.gender,
        avatarId: user.profile.avatarId,
        price: normalizeCallRate(user.profile.price),
        practiceLanguage: String(
          user.profile.practiceLanguage ||
            user.profile.supportedLanguages?.[0] ||
            'English',
        ),
        supportedLanguages: Array.isArray(user.profile.supportedLanguages)
          ? user.profile.supportedLanguages
          : [],
      },
      callRatePerMinute: normalizeCallRate(user.profile.price),
      male: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agora: {
        male: { uid: 0, token: '' },
        female: { uid: 0, token: '' },
      },
    };

    await this.armOfflineOnDisconnect(firebaseUser.uid);

    const updates: Record<string, any> = {
      [`users/${firebaseUser.uid}/profile/status`]: 'online',
      [`users/${firebaseUser.uid}/settings/voiceCallsEnabled`]: true,
    };

    try {
      const result = await database().ref(`rooms/${firebaseUser.uid}`).transaction(current => {
        if (
          current &&
          (['calling', 'ringing', 'accepted', 'active'].includes(current.status) ||
            (current.status === 'ended' && current.callSettled === false))
        ) return;
        return room;
      }, undefined, false);
      if (!result.committed) {
        throw new Error('There is already a call in progress on this account.');
      }
      await database().ref().update(updates);
      await AsyncStorage.setItem(FEMALE_AVAILABILITY_KEY, 'true');
      await this.logExpertActivity(firebaseUser.uid, 'online').catch(error =>
        console.warn('Unable to record expert activity:', error),
      );
    } catch (error) {
      await this.cancelOfflineOnDisconnect(firebaseUser.uid);
      throw error;
    }
  }

  async goOffline() {
    this.availabilityUpdateInProgress = true;
    try {
      await this.setOffline();
    } finally {
      this.availabilityUpdateInProgress = false;
    }
  }

  private async setOffline() {
    const firebaseUser = this.getCurrentUser();

    await AsyncStorage.setItem(FEMALE_AVAILABILITY_KEY, 'false');

    const updates: Record<string, any> = {
      [`rooms/${firebaseUser.uid}/status`]: 'offline',
      [`rooms/${firebaseUser.uid}/male`]: null,
      [`rooms/${firebaseUser.uid}/currentCallId`]: '',
      [`rooms/${firebaseUser.uid}/updatedAt`]: Date.now(),
      [`users/${firebaseUser.uid}/profile/status`]: 'offline',
      [`users/${firebaseUser.uid}/settings/voiceCallsEnabled`]: false,
    };

    await database().ref().update(updates);
    await this.logExpertActivity(firebaseUser.uid, 'offline').catch(error =>
      console.warn('Unable to record expert activity:', error),
    );
    await this.cancelOfflineOnDisconnect(firebaseUser.uid);
  }

  async restoreFemaleAvailability() {
    // A connection event can arrive while an explicit Go Online/Offline update
    // is still being written. Do not let its stale snapshot trigger a competing
    // availability update.
    if (this.availabilityUpdateInProgress) return false;

    const firebaseUser = this.getCurrentUser();
    const [userSnapshot, roomSnapshot] = await Promise.all([
      database().ref(`users/${firebaseUser.uid}`).once('value'),
      database().ref(`rooms/${firebaseUser.uid}`).once('value'),
    ]);
    const user = userSnapshot.val();
    if (user?.isExpert !== true) return false;
    // Only the explicit Go Online action enables persistent availability.
    // Back navigation, app backgrounding and reconnects never disable it.
    if (user?.settings?.voiceCallsEnabled !== true) return false;

    const room = roomSnapshot.val() as Room | null;
    if (
      room &&
      ['waiting', 'calling', 'ringing', 'accepted', 'active'].includes(
        room.status,
      )
    ) {
      await this.armOfflineOnDisconnect(firebaseUser.uid);
      if (room.status === 'waiting' && user?.profile?.status !== 'online') {
        await database()
          .ref(`users/${firebaseUser.uid}/profile/status`)
          .set('online');
      }
      return true;
    }

    await this.goOnline();
    return true;
  }

  async isBlocked(firstUid: string, secondUid: string) {
    const [firstBlocksSecond, secondBlocksFirst] = await Promise.all([
      database().ref(`blocks/${firstUid}/${secondUid}`).once('value'),
      database().ref(`blocks/${secondUid}/${firstUid}`).once('value'),
    ]);

    const isActiveBlock = (snapshot: any) =>
      snapshot.exists() && snapshot.val()?.isActive !== false;

    return isActiveBlock(firstBlocksSecond) || isActiveBlock(secondBlocksFirst);
  }

  async callFemale(femaleUid: string) {
    if (!femaleUid) throw new Error('This host is unavailable.');
    const firebaseUser = this.getCurrentUser();
    const roomRef = database().ref(`rooms/${femaleUid}`);

    // Load the server room before starting the transaction. On a male user's
    // first call attempt, RTDB can otherwise invoke the transaction callback
    // with a cold-cache null even though the room already exists.
    const [blocked, male, initialRoomSnapshot] = await Promise.all([
      this.isBlocked(femaleUid, firebaseUser.uid),
      this.getUser(firebaseUser.uid),
      roomRef.once('value'),
    ]);
    if (blocked) throw new Error('You are blocked by this user.');
    if (!initialRoomSnapshot.exists()) {
      throw new Error('This user is currently offline.');
    }

    const initialRoom = initialRoomSnapshot.val() as Room;
    const callId = database().ref('callHistory').push().key;
    if (!callId) {
      throw new Error('Unable to create call.');
    }
    const verified = await Api.createVerifiedCall(callId, femaleUid);
    let callRatePerMinute: number;
    let agora: Room['agora'];
    if (verified) {
      callRatePerMinute = verified.rate;
      agora = {
        channelName: verified.channelName,
        male: { uid: verified.callerRtcUid, token: '' },
        female: { uid: verified.hostRtcUid, token: '' },
      };
    } else {
      if (Number(male.wallet?.balance || 0) < MIN_CALL_BALANCE) {
        throw new Error('Insufficient wallet balance');
      }
      const channelName = legacyCallChannel(callId);
      const [host, tokens] = await Promise.all([
        this.getUser(femaleUid),
        Api.generateLegacyAgoraTokens(channelName),
      ]);
      callRatePerMinute = normalizeCallRate(host.profile?.price);
      agora = tokens;
      if (agora.channelName !== channelName) {
        throw new Error('Unable to initialize the call.');
      }
    }

    let transactionInvocationCount = 0;

    const claimRoom = (room: Room | null) => {
      const isFirstInvocation = transactionInvocationCount === 0;
      transactionInvocationCount += 1;

      if (room == null) {
        // Use the server value only for the transaction's first cold-cache
        // invocation. A later null means the room was genuinely removed and
        // must not be recreated from stale data.
        if (!isFirstInvocation) {
          return;
        }

        room = { ...initialRoom };
      }

      if (
        room.status === 'rejected' ||
        room.status === 'men_rejected' ||
        (room.status === 'ended' && room.callSettled !== false)
      ) {
        room.status = 'waiting';
        room.currentCallId = '';
        room.male = null;
        room.callStartedAt = null;
        room.chargedAmount = null;
        room.callSettled = null;
      }

      if (room.status !== 'waiting') {
        return;
      }
      room.status = 'calling';
      room.currentCallId = callId;
      room.adminCall = null;
      room.callRequestedAt = Date.now();
      room.ringExpiresAt = null;
      room.callPushStatus = 'pending';
      room.alertedCallId = null;
      room.answerId = null;
      room.callStartedAt = null;
      room.chargedAmount = 0;
      room.billingUpdatedAt = null;
      room.legacyLastChargedAt = null;
      room.legacyBillingStartedAt = null;
      room.legacyBilledThrough = null;
      room.callSettled = null;
      room.male = {
        uid: firebaseUser.uid,
        name: male.profile.name,
        gender: male.profile.gender,
        avatarId: male.profile.avatarId,
      };
      room.female = {
        ...room.female,
        price: callRatePerMinute,
      };
      room.callRatePerMinute = callRatePerMinute;
      room.agora = agora;

      room.updatedAt = Date.now();
      return room;
    };

    let transaction = await roomRef.transaction(claimRoom);

    // Some Android RTDB clients can still abort the first transaction while
    // returning the now-cached waiting room. Retry that specific false abort
    // inside this call attempt so the user does not have to tap Call twice.
    if (
      !transaction.committed &&
      (transaction.snapshot.val() as Room | null)?.status === 'waiting'
    ) {
      transactionInvocationCount = 0;
      transaction = await roomRef.transaction(claimRoom);
    }

    if (!transaction.committed) {
      const room = transaction.snapshot.val() as Room | null;

      if (!room) {
        throw new Error('This user is currently offline.');
      }

      if (['calling', 'ringing', 'accepted', 'active'].includes(room.status)) {
        throw new Error('This user is currently busy on another call.');
      }

      throw new Error(
        'This user is not available right now. Please try again.',
      );
    }

    const claimedRoom = transaction.snapshot.val() as Room;
    this.requestIncomingCallPush(claimedRoom);
    return claimedRoom;
  }

  async callHostAsAdmin(hostUid: string) {
    const callId = database().ref('callHistory').push().key;
    if (!callId) throw new Error('Unable to create call.');
    const { room } = await Api.createAdminCall(callId, hostUid);
    this.requestIncomingCallPush(room);
    return room;
  }

  private requestIncomingCallPush(claimedRoom: Room) {
    const { currentCallId: callId, female: { uid: femaleUid }, male } = claimedRoom;
    const roomRef = database().ref(`rooms/${femaleUid}`);
    sendIncomingCallPush({
      recipientUid: femaleUid,
      femaleUid,
      callId,
      callerName: String(male?.name || 'Someone'),
    })
      .then(response => {
        if (!response?.success) return;
        return roomRef.transaction(room => {
          if (room === null) return null;
          if (
            !room ||
            room.status !== 'calling' ||
            room.currentCallId !== callId
          ) {
            return;
          }
          return {
            ...room,
            status: 'ringing',
            callPushStatus: response.delivered === false ? 'unavailable' : 'sent',
            updatedAt: Date.now(),
          };
        });
      })
      .catch(error => {
        console.warn('Unable to request incoming call push:', error);
        return roomRef.transaction(room => {
          if (room?.currentCallId !== callId || room.status !== 'calling') return;
          // Keep the in-app room listener available when the push request fails.
          return { ...room, status: 'ringing', callPushStatus: 'unavailable' };
        }).catch(updateError =>
          console.warn('Unable to record call push failure:', updateError),
        );
      });
  }

  listenIncomingCall(femaleUid: string, callback: (room: Room) => void) {
    const ref = database().ref(`rooms/${femaleUid}`);

    const listener = ref.on('value', snapshot => {
      if (!snapshot.exists()) {
        return;
      }

      callback(snapshot.val() as Room);
    });

    return () => ref.off('value', listener);
  }

  listenCallStatus(femaleUid: string, callback: (room: Room) => void) {
    const ref = database().ref(`rooms/${femaleUid}`);
    const listener = ref.on('value', snapshot => {
      if (!snapshot.exists()) {
        return;
      }
      callback(snapshot.val() as Room);
    });

    return () => ref.off('value', listener);
  }

  private async respondToIncomingCall(
    femaleUid: string,
    callId: string,
    status: 'accepted' | 'rejected',
  ) {
    if (!callId || this.getCurrentUser().uid !== femaleUid) return null;
    const result = await database().ref(`rooms/${femaleUid}`).transaction(room => {
      if (room === null) return null;
      if (
        room.currentCallId !== callId ||
        room.female?.uid !== femaleUid ||
        !['calling', 'ringing'].includes(room.status) ||
        (room.ringExpiresAt && room.ringExpiresAt <= Date.now())
      ) return;
      return {
        ...room,
        status,
        updatedAt: firebaseDatabase.ServerValue.TIMESTAMP,
      };
    }, undefined, false);
    const room = result.snapshot.val() as Room | null;
    return result.committed && room?.status === status ? room : null;
  }

  async acceptCall(femaleUid: string, callId: string) {
    const room = await this.respondToIncomingCall(femaleUid, callId, 'accepted');
    if (room) {
      database().ref(`users/${femaleUid}/profile/status`).set('busy').catch(error =>
        console.warn('Unable to mark host busy:', error),
      );
    }
    return room;
  }

  async rejectCall(femaleUid: string, callId: string) {
    const room = await this.respondToIncomingCall(femaleUid, callId, 'rejected');
    if (room) this.scheduleRoomReset(femaleUid, 'rejected', callId);
  }

  async markCallAlerted(femaleUid: string, callId: string) {
    if (this.getCurrentUser().uid !== femaleUid) return;
    await database().ref(`rooms/${femaleUid}`).transaction(room => {
      if (room === null) return null;
      if (
        room?.currentCallId !== callId ||
        room.status !== 'ringing' ||
        room.alertedCallId === callId ||
        (room.ringExpiresAt && room.ringExpiresAt <= Date.now())
      ) return;
      return { ...room, alertedCallId: callId };
    }, undefined, false);
  }

  async menRejectCall(femaleUid: string, callId: string) {
    if (!callId) return;
    const callerUid = this.getCurrentUser().uid;
    const roomRef = database().ref(`rooms/${femaleUid}`);

    const transaction = await roomRef.transaction(room => {
      if (room === null) return null;
      if (
        room?.currentCallId !== callId ||
        room.male?.uid !== callerUid ||
        !['calling', 'ringing'].includes(room.status)
      ) {
        return;
      }

      return {
        ...room,
        status: 'men_rejected',
        updatedAt: Date.now(),
      };
    });

    const room = transaction.snapshot.val() as Room | null;
    if (transaction.committed && room) {
      this.scheduleRoomReset(femaleUid, 'men_rejected', callId);
      if (room.agora?.channelName === legacyCallChannel(callId)) {
        await this.saveLegacyCallHistory(room, Date.now());
      } else if (callId) {
        this.requestVerifiedClose(callId);
      }
    }
  }

  async callConnected(femaleUid: string, callId: string): Promise<number | null> {
    const roomRef = database().ref(`rooms/${femaleUid}`);
    const connectedAt = Date.now();
    const transaction = await roomRef.transaction(room => {
      if (room === null) return null;
      if (
        !room ||
        room.currentCallId !== callId ||
        (room.status !== 'accepted' && room.status !== 'active') ||
        (room.status === 'active' &&
          connectedAt - getCallProgressTime(room, connectedAt) > CALL_IDLE_TIMEOUT_MS)
      ) {
        return;
      }

      return {
        ...room,
        status: 'active',
        callStartedAt: room.callStartedAt || connectedAt,
        updatedAt: firebaseDatabase.ServerValue.TIMESTAMP,
      };
    });
    const room = transaction.snapshot.val() as Room | null;
    if (!transaction.committed || !room) return null;
    this.logExpertActivity(
      femaleUid,
      'active',
      room.currentCallId,
    ).catch(error => console.warn('Unable to record expert activity:', error));
    return Number(room.callStartedAt || connectedAt);
  }

  async startCallPresence(callId: string, uid: string) {
    const presenceRef = database().ref(`callPresence/${callId}/${uid}`);
    await presenceRef.onDisconnect().remove();
    await presenceRef.set(true);
  }

  async stopCallPresence(callId: string, uid: string) {
    const presenceRef = database().ref(`callPresence/${callId}/${uid}`);
    await presenceRef.onDisconnect().cancel();
    await presenceRef.remove();
  }

  async updateCallBilling(
    femaleUid: string,
    callId: string,
    isLegacyCall: boolean,
  ): Promise<boolean> {
    if (!callId) return false;
    if (!isLegacyCall) return (await Api.chargeVerifiedCall(callId)).charged;

    return this.queueLegacyBilling(femaleUid, callId);
  }

  private queueLegacyBilling(femaleUid: string, callId: string, closing = false) {
    const now = Date.now();
    const request = this.legacyBillingRequest
      .catch(() => false)
      .then(() => this.updateLegacyBilling(femaleUid, callId, now, closing));
    this.legacyBillingRequest = request;
    return request;
  }

  private async updateLegacyBilling(
    femaleUid: string,
    callId: string,
    now: number,
    closing: boolean,
  ) {
    const { uid } = this.getCurrentUser();
    const roomRef = database().ref(`rooms/${femaleUid}`);
    const canCharge = (room: Room | null): room is Room =>
      room?.status === (closing ? 'ended' : 'active') &&
      room.currentCallId === callId &&
      room.agora?.channelName === legacyCallChannel(callId) &&
      room.male?.uid === uid &&
      (closing || now - getCallProgressTime(room, now) <= CALL_IDLE_TIMEOUT_MS);

    const room = (await roomRef.once('value')).val() as Room | null;
    if (!canCharge(room)) return false;
    const startedAt =
      room.legacyBillingStartedAt ||
      (room.legacyLastChargedAt && room.callStartedAt) ||
      (closing ? 0 : now);
    if (!startedAt) {
      if (closing) await this.saveLegacyCallHistory(room, room.updatedAt);
      return false;
    }

    const rate = normalizeCallRate(room.callRatePerMinute);
    const lastCheckedAt = Number(room.legacyLastChargedAt) || startedAt;
    const through = Math.max(
      startedAt,
      Math.min(
        closing ? room.updatedAt : now,
        lastCheckedAt + LEGACY_BILLING_GRACE_MS,
      ),
    );
    const alreadyCharged = Number(room.chargedAmount || 0);
    const balanceRef = database().ref(`users/${uid}/wallet/balance`);
    let amount = 0;
    let billedThrough = startedAt;
    let canContinue = false;
    const debit = await balanceRef.transaction(balance => {
      if (balance === null) return null;
      const availablePaise = Math.round((Number(balance) + alreadyCharged) * 100);
      const ratePaise = Math.max(1, Math.round(rate * 100));
      const affordableMs = Math.max(
        0,
        Math.ceil(((availablePaise + 0.5) * 60_000) / ratePaise) - 1,
      );
      billedThrough = Math.min(through, startedAt + affordableMs);
      amount = calculateCallAmount(startedAt, billedThrough, ratePaise / 100);
      canContinue =
        availablePaise > 0 &&
        billedThrough < startedAt + affordableMs &&
        now <= lastCheckedAt + LEGACY_BILLING_GRACE_MS;
      return Math.round((Number(balance) + alreadyCharged - amount) * 100) / 100;
    });
    if (!debit.committed || !debit.snapshot.exists()) return false;

    const billingUpdate = await roomRef.transaction(current => {
      if (current === null) return null;
      if (
        !canCharge(current) ||
        current.legacyLastChargedAt !== room.legacyLastChargedAt ||
        Number(current.chargedAmount || 0) !== alreadyCharged
      ) return;
      return {
        ...current,
        chargedAmount: amount,
        legacyBillingStartedAt: startedAt,
        legacyBilledThrough: billedThrough,
        legacyLastChargedAt: now,
        updatedAt: closing ? current.updatedAt : now,
      };
    });
    if (!billingUpdate.committed || !billingUpdate.snapshot.exists()) {
      await balanceRef.transaction(balance =>
        Math.round((Number(balance || 0) + amount - alreadyCharged) * 100) / 100,
      );
      return false;
    }

    if (closing) {
      await this.saveLegacyCallHistory(billingUpdate.snapshot.val(), room.updatedAt);
    }
    return canContinue;
  }

  async settleLegacyCall(femaleUid: string, callId: string) {
    await this.queueLegacyBilling(femaleUid, callId, true);
  }

  private requestVerifiedClose(callId: string) {
    Api.closeVerifiedCall(callId).catch(error =>
      console.warn('Unable to close verified call:', error),
    );
  }

  async endCall(femaleUid: string, callId: string, isLegacyCall: boolean) {
    if (!isLegacyCall) this.requestVerifiedClose(callId);
    const roomRef = database().ref(`rooms/${femaleUid}`);
    const endedAt = Date.now();
    const transaction = await roomRef.transaction(room => {
      // RTDB can supply null before fetching the current room from the server.
      if (room === null) return null;
      if (
        !room ||
        room.currentCallId !== callId ||
        room.status === 'ended' ||
        room.status === 'waiting' ||
        room.callSettled
      ) {
        return;
      }

      return {
        ...room,
        status: 'ended',
        callSettled: true,
        updatedAt: endedAt,
      };
    });

    const room = transaction.snapshot.val() as Room | null;
    if (
      isLegacyCall &&
      room?.status === 'ended' &&
      room.currentCallId === callId &&
      room.male?.uid === auth().currentUser?.uid
    ) {
      await this.settleLegacyCall(femaleUid, callId).catch(error =>
        console.warn('Unable to settle legacy call:', error),
      );
    }
    if (!transaction.committed || !room) {
      return;
    }

    this.restoreHostStatusAfterCall(femaleUid).catch(error =>
      console.warn('Unable to restore host status after call:', error),
    );
    this.scheduleRoomReset(femaleUid, 'ended', callId, isLegacyCall ? 5000 : 1000);
    this.logExpertActivity(femaleUid, 'online', room.currentCallId).catch(
      error => console.warn('Unable to record expert activity:', error),
    );
    if (isLegacyCall && !room.callStartedAt) {
      await this.saveLegacyCallHistory(room, endedAt);
    }
  }

  private async saveLegacyCallHistory(room: Room, endedAt: number) {
    if (!room.currentCallId || !room.male?.uid || !room.female?.uid) return;

    const rate = normalizeCallRate(room.callRatePerMinute);
    const startedAt = room.legacyBillingStartedAt || room.callStartedAt || 0;
    const duration = startedAt
      ? Math.max(0, (room.legacyBilledThrough || endedAt) - startedAt)
      : 0;
    const history: CallHistory = {
      callId: room.currentCallId,
      startedAt: startedAt || room.callRequestedAt || room.createdAt,
      endedAt,
      duration,
      amount: Number(room.chargedAmount || 0),
      callRatePerMinute: rate,
      status: duration > 0 ? 'Completed' : 'Missed',
      maleInfo: room.male,
      femaleInfo: room.female,
    };
    await database().ref().update({
      [`callHistory/${room.male.uid}/${room.currentCallId}`]: history,
      [`callHistory/${room.female.uid}/${room.currentCallId}`]: history,
    });
  }

  async getCallHistory() {
    const uid = auth().currentUser?.uid;

    if (!uid) {
      throw new Error('User not logged in');
    }

    const snapshot = await database().ref(`callHistory/${uid}`).once('value');

    const history: CallHistory[] = [];

    snapshot.forEach(child => {
      const item = child.val() as CallHistory;

      if (!item.archivedAt) {
        history.push(item);
      }

      return false;
    });

    history.sort((a, b) => b.startedAt - a.startedAt);

    return history;
  }

  async clearCallHistory() {
    const uid = auth().currentUser?.uid;

    if (!uid) {
      throw new Error('User not logged in');
    }

    const historyRef = database().ref(`callHistory/${uid}`);
    const snapshot = await historyRef.once('value');

    if (!snapshot.exists()) {
      return;
    }

    const archivedAt = Date.now();
    const updates: Record<string, number> = {};

    snapshot.forEach(child => {
      if (child.key) {
        updates[`${child.key}/archivedAt`] = archivedAt;
      }

      return false;
    });

    await historyRef.update(updates);
  }

  listenCallHistory(
    callback: (history: CallHistory[]) => void,
    includeArchived = false,
  ) {
    const uid = auth().currentUser?.uid;

    if (!uid) {
      return () => {};
    }

    const ref = database().ref(`callHistory/${uid}`);

    const listener = ref.on('value', snapshot => {
      const history: CallHistory[] = [];

      snapshot.forEach(child => {
        const item = child.val() as CallHistory;

        if (includeArchived || !item.archivedAt) {
          history.push(item);
        }

        return false;
      });

      history.sort((a, b) => b.startedAt - a.startedAt);

      callback(history);
    });

    return () => ref.off('value', listener);
  }

  listenTotalCallDuration(callback: (duration: number) => void) {
    const uid = auth().currentUser?.uid;

    if (!uid) {
      callback(0);
      return () => {};
    }

    const ref = database().ref(`callHistory/${uid}`);

    const listener = ref.on('value', snapshot => {
      let totalDuration = 0;

      snapshot.forEach(child => {
        const duration = Number(child.val()?.duration || 0);
        totalDuration += Number.isFinite(duration) ? Math.max(0, duration) : 0;

        return false;
      });

      callback(totalDuration);
    });

    return () => ref.off('value', listener);
  }

  listenHostCallCompletion(
    uid: string,
    onChange: (completion: HostCallCompletion) => void,
    onError: (error: Error) => void,
  ) {
    const query = database()
      .ref(`callHistory/${uid}`)
      .orderByChild('startedAt')
      .limitToLast(HOST_CALL_COMPLETION_LIMIT);

    const listener = query.on(
      'value',
      snapshot => {
        let completed = 0;
        let missed = 0;

        snapshot.forEach(child => {
          const status = child.val()?.status;
          if (status === 'Completed') completed++;
          if (status === 'Missed') missed++;
          return false;
        });

        onChange({ completed, missed });
      },
      onError,
    );

    return () => query.off('value', listener);
  }

  async blockUser(blockerUid: string, blockedUid: string) {
    const blockRef = database().ref(`blocks/${blockerUid}/${blockedUid}`);

    await blockRef.transaction(existing => {
      const now = Date.now();

      return {
        ...(existing || {}),
        blockedAt: existing?.blockedAt || now,
        lastBlockedAt: now,
        isActive: true,
        unblockedAt: null,
      };
    });
  }

  async unblockUser(blockerUid: string, blockedUid: string) {
    await database().ref(`blocks/${blockerUid}/${blockedUid}`).update({
      isActive: false,
      unblockedAt: Date.now(),
    });
  }

  async reportUser(reporterUid: string, reportedUid: string, reason: string) {
    const reportId = database().ref('reports').push().key;

    await database().ref(`reports/${reportId}`).set({
      reportId,
      reporterUid,
      reportedUid,
      reason,
      createdAt: Date.now(),
      status: 'pending',
    });
  }

  async removeRoom(uid: string) {
    await database()
      .ref(`rooms/${uid}`)
      .transaction(room => {
        if (!room) {
          return;
        }

        return {
          ...room,
          status: 'offline',
          currentCallId: '',
          male: null,
          closedAt: Date.now(),
          updatedAt: Date.now(),
        };
      });
  }

  async cancelCall(femaleUid: string) {
    await database().ref(`rooms/${femaleUid}`).update({
      status: 'waiting',
      currentCallId: '',
      male: null,
      updatedAt: Date.now(),
    });
  }
  async getRandomFemaleRoom(): Promise<Room> {
    const snapshot = await database()
      .ref('rooms')
      .orderByChild('status')
      .equalTo('waiting')
      .once('value');

    const rooms: Room[] = [];

    snapshot.forEach(child => {
      rooms.push(child.val() as Room);
      return false;
    });

    if (rooms.length === 0) {
      throw new Error('No hosts are currently online.');
    }

    // Shuffle so every user has an equal chance
    const shuffled = rooms.sort(() => Math.random() - 0.5);

    // Return the first room whose user profile is still online
    for (const room of shuffled) {
      const userSnapshot = await database()
        .ref(`users/${room.female.uid}`)
        .once('value');

      if (!userSnapshot.exists()) {
        continue;
      }

      const user = userSnapshot.val();

      if (user?.profile?.status === 'online') {
        const rate = normalizeCallRate(user?.profile?.price);
        room.callRatePerMinute = rate;
        room.female = { ...room.female, price: rate };
        return room;
      }
    }

    throw new Error('No hosts are currently online.');
  }
}

export default new RoomService();
