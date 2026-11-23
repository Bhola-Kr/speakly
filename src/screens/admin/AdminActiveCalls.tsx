import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { endCallForAdmin } from '../../api/calls';
import Colors from '../../constants/colors';
import {
  GOOGLE_DEFAULT_PAYMENT_PHONE,
  isLegacyGooglePaymentPhone,
  normalizeCallRate,
} from '../../constants/constants';
import { databaseRef } from '../../firebase/firebase';
import {
  CALL_IDLE_TIMEOUT_MS,
  getCallProgressTime,
  type Room,
} from '../../firebase/RoomService';

type ActiveCall = {
  id: string;
  roomId: string;
  startedAt: number;
  lastProgressAt: number;
  rate: number;
  charged: number;
  host: { uid: string; name: string };
  caller: { uid: string; name: string };
};

const formatTime = (seconds: number) => {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
};

const formatBalance = (balance: number) =>
  `₹${balance.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const useContact = (uid: string) => {
  const [contact, setContact] = useState({ name: '', phone: '' });

  useEffect(() => {
    let cancelled = false;
    const ref = databaseRef(`users/${uid}`);
    Promise.allSettled([
      ref.child('profile').once('value'),
      ref.child('phone').once('value'),
    ]).then(([profileResult, phoneResult]) => {
      if (cancelled) return;
      const profile =
        profileResult.status === 'fulfilled' ? profileResult.value.val() : null;
      const phone =
        phoneResult.status === 'fulfilled' ? phoneResult.value.val() : null;
      const contactPhone = [phone, profile?.phone].find(value => {
        const digits = String(value ?? '').replace(/\D/g, '');
        return (
          digits.length >= 10 &&
          !digits.endsWith(GOOGLE_DEFAULT_PAYMENT_PHONE) &&
          !isLegacyGooglePaymentPhone(digits)
        );
      });
      setContact({
        name: String(profile?.name || profile?.tamilName || '').trim(),
        phone: String(contactPhone ?? '').trim(),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  return contact;
};

const CallRow = ({ call, now }: { call: ActiveCall; now: number }) => {
  const host = useContact(call.host.uid);
  const caller = useContact(call.caller.uid);
  const [balance, setBalance] = useState<number | null>(null);
  const [ending, setEnding] = useState(false);
  const confirmationOpen = useRef(false);
  const hostName = host.name || call.host.name || 'Host';
  const callerName = caller.name || call.caller.name || 'Caller';

  const confirmEndCall = () => {
    if (confirmationOpen.current || ending) return;
    confirmationOpen.current = true;
    Alert.alert(
      'End this call?',
      `${hostName} and ${callerName} will be disconnected.`,
      [
        {
          text: 'Cancel',
          style: 'cancel',
          onPress: () => {
            confirmationOpen.current = false;
          },
        },
        {
          text: 'End call',
          style: 'destructive',
          onPress: async () => {
            setEnding(true);
            try {
              const result = await endCallForAdmin(call.roomId, call.id);
              if (!result.ended) {
                Alert.alert(
                  'Call already ended',
                  'This call is no longer active.',
                );
              }
            } catch (error) {
              Alert.alert(
                'Unable to end call',
                error instanceof Error
                  ? error.message
                  : 'Check the Active Calls list and try again.',
              );
            } finally {
              confirmationOpen.current = false;
              setEnding(false);
            }
          },
        },
      ],
      { cancelable: false },
    );
  };

  useEffect(() => {
    const ref = databaseRef(`users/${call.caller.uid}/wallet/balance`);
    const listener = ref.on(
      'value',
      snapshot => {
        const value = Number(snapshot.val() ?? 0);
        setBalance(Number.isFinite(value) ? value : null);
      },
      () => setBalance(null),
    );
    return () => ref.off('value', listener);
  }, [call.caller.uid]);

  const elapsed =
    call.startedAt > 0
      ? Math.max(0, Math.floor((now - call.startedAt) / 1000))
      : null;
  const remaining =
    elapsed === null || balance === null
      ? null
      : Math.max(
          0,
          (Math.floor(Math.max(0, balance) / call.rate) +
            Math.floor(call.charged / call.rate)) *
            60 -
            elapsed,
        );

  return (
    <View style={styles.card}>
      <View style={styles.people}>
        <View style={styles.contact}>
          <Text style={styles.label}>Host</Text>
          <Text style={styles.name}>{hostName}</Text>
          <Text style={styles.subText}>
            {host.phone || 'Phone unavailable'}
          </Text>
        </View>
        <View style={styles.contact}>
          <Text style={styles.label}>Caller</Text>
          <Text style={styles.name}>{callerName}</Text>
          <Text style={styles.subText}>
            {caller.phone || 'Phone unavailable'}
          </Text>
        </View>
      </View>
      <View style={styles.metrics}>
        <View style={styles.metric}>
          <Text style={styles.label}>Elapsed</Text>
          <Text style={styles.value}>
            {elapsed === null ? '—' : formatTime(elapsed)}
          </Text>
        </View>
        <View style={styles.metric}>
          <Text style={styles.label}>Wallet balance</Text>
          <Text style={styles.value}>
            {balance === null ? '—' : formatBalance(balance)}
          </Text>
        </View>
        <View style={styles.metric}>
          <Text style={styles.label}>Est. wallet time left</Text>
          <Text style={styles.value}>
            {remaining === null ? '—' : formatTime(remaining)}
          </Text>
        </View>
      </View>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`End call between ${hostName} and ${callerName}`}
        accessibilityState={{ disabled: ending, busy: ending }}
        disabled={ending}
        onPress={confirmEndCall}
        style={styles.endCall}
      >
        {ending ? (
          <ActivityIndicator size="small" color={Colors.danger} />
        ) : (
          <Text style={styles.endCallText}>End call</Text>
        )}
      </TouchableOpacity>
    </View>
  );
};

const AdminActiveCalls = () => {
  const [calls, setCalls] = useState<ActiveCall[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(Date.now);
  const liveCalls = calls.filter(
    call => now - call.lastProgressAt <= CALL_IDLE_TIMEOUT_MS,
  );
  const hasCalls = liveCalls.length > 0;

  useEffect(() => {
    const query = databaseRef('rooms').orderByChild('status').equalTo('active');
    const listener = query.on(
      'value',
      snapshot => {
        const receivedAt = Date.now();
        const active: ActiveCall[] = [];
        snapshot.forEach(child => {
          const room = child.val() as Room | null;
          if (
            room?.currentCallId &&
            room.male?.uid &&
            room.male.uid !== child.key &&
            child.key &&
            room.female?.uid === child.key
          ) {
            const startedAt = Number(room.callStartedAt);
            const lastProgressAt = getCallProgressTime(room, receivedAt);
            if (
              !Number.isFinite(startedAt) ||
              startedAt <= 0 ||
              !lastProgressAt
            ) {
              return false;
            }
            const charged = Number(room.chargedAmount);
            active.push({
              id: room.currentCallId,
              roomId: child.key,
              startedAt,
              lastProgressAt,
              rate: normalizeCallRate(room.callRatePerMinute),
              charged: Number.isFinite(charged) ? Math.max(0, charged) : 0,
              host: {
                uid: room.female?.uid || child.key || '',
                name: room.female?.name || room.female?.tamilName || '',
              },
              caller: { uid: room.male.uid, name: room.male.name || '' },
            });
          }
          return false;
        });
        active.sort((a, b) => b.startedAt - a.startedAt);
        setNow(receivedAt);
        setCalls(active);
        setLoading(false);
        setError(false);
      },
      () => {
        setCalls([]);
        setLoading(false);
        setError(true);
      },
    );
    return () => query.off('value', listener);
  }, []);

  useEffect(() => {
    if (!hasCalls) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasCalls]);

  return (
    <FlatList
      data={liveCalls}
      keyExtractor={call => call.id}
      renderItem={({ item }) => <CallRow call={item} now={now} />}
      contentContainerStyle={styles.content}
      ListHeaderComponent={
        <View style={styles.header}>
          <Text style={styles.heading}>Ongoing calls</Text>
          {hasCalls && <Text style={styles.live}>{liveCalls.length} live</Text>}
        </View>
      }
      ListEmptyComponent={
        loading ? (
          <ActivityIndicator color={Colors.secondary} />
        ) : (
          <Text style={styles.empty}>
            {error
              ? 'Unable to load active calls.'
              : 'No active calls right now.'}
          </Text>
        )
      }
    />
  );
};

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, paddingBottom: 60 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
    marginBottom: 12,
  },
  heading: { color: Colors.text, fontSize: 17, fontWeight: '800' },
  live: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    backgroundColor: Colors.successStrongSurface,
    color: Colors.success,
    fontSize: 12,
    fontWeight: '700',
    borderRadius: 9,
    overflow: 'hidden',
  },
  card: {
    marginBottom: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 14,
    backgroundColor: Colors.surface,
  },
  people: { flexDirection: 'row', gap: 12, marginBottom: 12 },
  contact: { flex: 1 },
  label: { color: Colors.subText, fontSize: 11, fontWeight: '600' },
  name: { marginTop: 2, color: Colors.text, fontSize: 15, fontWeight: '800' },
  subText: { marginTop: 2, color: Colors.subText, fontSize: 12 },
  metrics: {
    flexDirection: 'row',
    gap: 4,
    padding: 8,
    borderRadius: 8,
    backgroundColor: Colors.background,
  },
  metric: { flex: 1 },
  value: { marginTop: 4, color: Colors.text, fontSize: 14, fontWeight: '800' },
  endCall: {
    alignSelf: 'flex-end',
    justifyContent: 'center',
    alignItems: 'center',
    minWidth: 92,
    minHeight: 44,
    marginTop: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: Colors.errorStrongSurface,
  },
  endCallText: { color: Colors.danger, fontSize: 13, fontWeight: '800' },
  empty: { marginTop: 16, color: Colors.subText, textAlign: 'center' },
});

export default AdminActiveCalls;
