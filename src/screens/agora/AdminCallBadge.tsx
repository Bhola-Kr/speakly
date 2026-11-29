import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import MaterialCommunityIcons from 'react-native-vector-icons/MaterialCommunityIcons';
import Colors from '../../constants/colors';

export default function AdminCallBadge({
  isCaller = false,
}: {
  isCaller?: boolean;
}) {
  return (
    <View style={styles.wrapper}>
      <View style={styles.badge}>
        <MaterialCommunityIcons
          name="shield-check"
          size={17}
          color={Colors.secondary}
        />
        <Text style={styles.title}>Verified Speakly member</Text>
      </View>
      <Text style={styles.detail}>
        {isCaller
          ? 'No wallet charge or host earnings'
          : 'No host earnings for this call'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { alignItems: 'center', alignSelf: 'center', marginTop: 8 },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  title: { color: Colors.secondary, fontSize: 13, fontWeight: '800' },
  detail: {
    color: Colors.textSecondary,
    fontSize: 12,
    marginTop: 4,
    textAlign: 'center',
  },
});
