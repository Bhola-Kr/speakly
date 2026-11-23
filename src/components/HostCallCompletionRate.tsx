import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Colors from '../constants/colors';
import RoomService, {
  HOST_CALL_COMPLETION_LIMIT,
  type HostCallCompletion,
} from '../firebase/RoomService';

type Props = {
  uid: string;
  compact?: boolean;
};

type Result = {
  uid: string;
  completion: HostCallCompletion | null;
};

const getTone = (percentage: number | null) => {
  if (percentage === null) return styles.neutral;
  if (percentage < 60) return styles.danger;
  if (percentage < 80) return styles.info;
  return styles.success;
};

const HostCallCompletionRate = ({ uid, compact = false }: Props) => {
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    if (!uid) return;
    return RoomService.listenHostCallCompletion(
      uid,
      completion => setResult({ uid, completion }),
      () => setResult({ uid, completion: null }),
    );
  }, [uid]);

  const current = result?.uid === uid ? result : null;
  const completion = current?.completion;
  const total = completion ? completion.completed + completion.missed : 0;
  const percentage =
    completion && total > 0
      ? Math.round((completion.completed / total) * 100)
      : null;
  const status = !current
    ? 'Loading'
    : completion
    ? 'No calls yet'
    : 'Unavailable';
  const value = percentage === null ? status : `${percentage}%`;
  const tone = getTone(percentage);

  if (compact) {
    return (
      <Text style={[styles.compact, tone]}>Call completion · {value}</Text>
    );
  }

  return (
    <View style={styles.card}>
      <View style={styles.copy}>
        <Text style={styles.label}>Call completion rate</Text>
        <Text style={styles.detail}>
          {total > 0 && completion
            ? `${completion.completed} of ${total} completed · Last ${HOST_CALL_COMPLETION_LIMIT} calls`
            : `Last ${HOST_CALL_COMPLETION_LIMIT} calls`}
        </Text>
      </View>
      <Text style={[styles.badge, tone]}>{value}</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  copy: { flex: 1 },
  label: { color: Colors.text, fontSize: 15, fontWeight: '800' },
  detail: { marginTop: 4, color: Colors.subText, fontSize: 12 },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    overflow: 'hidden',
    fontSize: 14,
    fontWeight: '800',
  },
  compact: {
    alignSelf: 'flex-start',
    marginTop: 4,
    fontSize: 12,
    fontWeight: '800',
  },
  neutral: { color: Colors.subText },
  danger: { color: Colors.danger, backgroundColor: Colors.errorStrongSurface },
  info: { color: Colors.info, backgroundColor: Colors.infoSurface },
  success: {
    color: Colors.success,
    backgroundColor: Colors.successStrongSurface,
  },
});

export default HostCallCompletionRate;
