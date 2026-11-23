import React, { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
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
import { SafeAreaView } from 'react-native-safe-area-context';
import { sendHostNotificationForAdmin } from '../../api/calls';
import Colors from '../../constants/colors';
import {
  HOST_FOLLOW_UP_MAX_LENGTH,
  HOST_FOLLOW_UP_TEMPLATES,
} from '../../constants/hostFollowUp';

type Contact = {
  uid?: string;
  isExpert?: boolean;
  phone?: string;
  profile?: { name?: string; tamilName?: string; phone?: string };
};

type Props = {
  users: Contact[];
  loading: boolean;
  error: string;
  matchesUser: (user: Contact, query: string) => boolean;
  onRetry: () => void;
  onClose: () => void;
};

type Picker = 'host' | 'recipient';

const nameOf = (user: Contact) =>
  String(user.profile?.tamilName || user.profile?.name || '').trim() ||
  'Unnamed user';
const contactDetail = (user: Contact) =>
  String(user.phone || user.profile?.phone || user.uid || '');

const AdminHostNotification = ({
  users,
  loading,
  error,
  matchesUser,
  onRetry,
  onClose,
}: Props) => {
  const [hostUid, setHostUid] = useState('');
  const [recipientUid, setRecipientUid] = useState('');
  const [picker, setPicker] = useState<Picker | null>(null);
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const sendInProgress = useRef(false);
  const host = useMemo(
    () => users.find(user => user.uid === hostUid && user.isExpert === true),
    [hostUid, users],
  );
  const recipient = useMemo(
    () => users.find(user => user.uid === recipientUid),
    [recipientUid, users],
  );
  const options = useMemo(
    () =>
      picker
        ? users.filter(
            user =>
              user.uid &&
              (picker === 'host'
                ? user.isExpert === true
                : user.uid !== hostUid) &&
              matchesUser(user, query),
          )
        : [],
    [hostUid, matchesUser, picker, query, users],
  );

  const openPicker = (nextPicker: Picker) => {
    setQuery('');
    setPicker(nextPicker);
  };

  const selectUser = (user: Contact) => {
    if (!user.uid) return;
    if (picker === 'host') {
      setHostUid(user.uid);
      if (recipientUid === user.uid) setRecipientUid('');
    } else {
      setRecipientUid(user.uid);
    }
    setPicker(null);
  };

  const goBack = () => {
    if (sendInProgress.current) return;
    if (picker) setPicker(null);
    else onClose();
  };

  const send = async () => {
    const body = message.trim();
    if (!host?.uid || !recipient?.uid || !body || sendInProgress.current)
      return;
    sendInProgress.current = true;
    setSending(true);
    try {
      const result = await sendHostNotificationForAdmin({
        hostUid: host.uid,
        recipientUid: recipient.uid,
        message: body,
      });
      if (result.delivered) {
        setMessage('');
        Alert.alert('Notification sent', `Sent to ${nameOf(recipient)}.`);
      } else {
        Alert.alert(
          'Notification unavailable',
          `${nameOf(recipient)} has no active device for push notifications.`,
        );
      }
    } catch (sendError) {
      Alert.alert(
        'Unable to send notification',
        sendError instanceof Error ? sendError.message : 'Please try again.',
      );
    } finally {
      sendInProgress.current = false;
      setSending(false);
    }
  };

  const canSend = Boolean(host && recipient && message.trim() && !sending);
  const renderPickerButton = (target: Picker, contact?: Contact) => {
    const label = target === 'host' ? 'Host' : 'Recipient';
    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Select ${label.toLowerCase()}`}
        disabled={sending}
        onPress={() => openPicker(target)}
        style={styles.selection}
      >
        <View style={styles.selectionCopy}>
          <Text style={styles.label}>{label}</Text>
          <Text style={styles.contactName}>
            {contact ? nameOf(contact) : `Select a ${label.toLowerCase()}`}
          </Text>
          {contact && <Text style={styles.meta}>{contactDetail(contact)}</Text>}
        </View>
        <MaterialCommunityIcons
          name="chevron-right"
          size={22}
          color={Colors.subText}
        />
      </TouchableOpacity>
    );
  };

  return (
    <Modal visible animationType="slide" onRequestClose={goBack}>
      <SafeAreaView style={styles.container}>
        <KeyboardAvoidingView
          style={styles.container}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.header}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={
                picker ? 'Back to notification' : 'Close notification'
              }
              onPress={goBack}
              disabled={sending}
              style={styles.back}
            >
              <MaterialCommunityIcons
                name={picker ? 'arrow-left' : 'close'}
                size={24}
                color={Colors.text}
              />
            </TouchableOpacity>
            <Text style={styles.title}>
              {picker === 'host'
                ? 'Select a host'
                : picker === 'recipient'
                ? 'Select a recipient'
                : 'Send host notification'}
            </Text>
          </View>
          {picker ? (
            <FlatList
              data={options}
              keyExtractor={item => String(item.uid)}
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
              ListHeaderComponent={
                <TextInput
                  accessibilityLabel="Search by name or phone number"
                  placeholder="Search by name or phone number"
                  placeholderTextColor={Colors.placeholder}
                  value={query}
                  onChangeText={setQuery}
                  autoCorrect={false}
                  style={styles.input}
                />
              }
              renderItem={({ item }) => (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => selectUser(item)}
                  style={styles.selection}
                >
                  <View style={styles.selectionCopy}>
                    <Text style={styles.contactName}>{nameOf(item)}</Text>
                    <Text style={styles.meta}>{contactDetail(item)}</Text>
                  </View>
                  <MaterialCommunityIcons
                    name="chevron-right"
                    size={22}
                    color={Colors.subText}
                  />
                </TouchableOpacity>
              )}
              ListEmptyComponent={
                loading ? (
                  <ActivityIndicator color={Colors.primary} />
                ) : error ? (
                  <View>
                    <Text style={styles.meta}>{error}</Text>
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.selection}
                      onPress={onRetry}
                    >
                      <Text style={styles.contactName}>Retry</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <Text style={styles.meta}>
                    {picker === 'host'
                      ? 'No matching hosts.'
                      : 'No matching users.'}
                  </Text>
                )
              }
            />
          ) : (
            <ScrollView
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
            >
              {renderPickerButton('host', host)}
              {renderPickerButton('recipient', recipient)}
              <Text style={styles.sectionLabel}>Message templates</Text>
              {HOST_FOLLOW_UP_TEMPLATES.map(template => (
                <TouchableOpacity
                  key={template}
                  accessibilityRole="button"
                  accessibilityState={{ selected: message === template }}
                  disabled={sending}
                  onPress={() => setMessage(template)}
                  style={[
                    styles.template,
                    message === template && styles.selected,
                  ]}
                >
                  <Text style={styles.contactName}>{template}</Text>
                </TouchableOpacity>
              ))}
              <Text style={styles.sectionLabel}>Message</Text>
              <TextInput
                accessibilityLabel="Notification message"
                placeholder="Type a message"
                placeholderTextColor={Colors.placeholder}
                value={message}
                onChangeText={setMessage}
                editable={!sending}
                multiline
                maxLength={HOST_FOLLOW_UP_MAX_LENGTH}
                style={[styles.input, styles.message]}
              />
              <Text style={styles.meta}>
                {message.length}/{HOST_FOLLOW_UP_MAX_LENGTH}
              </Text>
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityState={{ disabled: !canSend, busy: sending }}
                disabled={!canSend}
                onPress={send}
                style={[styles.send, !canSend && styles.disabled]}
              >
                {sending ? (
                  <ActivityIndicator color={Colors.white} />
                ) : (
                  <Text style={styles.sendText}>Send notification</Text>
                )}
              </TouchableOpacity>
            </ScrollView>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    minHeight: 56,
    borderBottomColor: Colors.divider,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { flex: 1, color: Colors.text, fontSize: 18, fontWeight: '800' },
  content: { padding: 16, gap: 8 },
  selection: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  selectionCopy: { flex: 1 },
  label: { color: Colors.subText, fontSize: 12, marginBottom: 3 },
  contactName: { color: Colors.text, fontSize: 14, fontWeight: '600' },
  meta: { color: Colors.subText, fontSize: 12, marginTop: 3 },
  sectionLabel: {
    marginTop: 10,
    color: Colors.text,
    fontSize: 15,
    fontWeight: '800',
  },
  input: {
    minHeight: 46,
    padding: 12,
    backgroundColor: Colors.inputBackground,
    borderColor: Colors.border,
    borderWidth: 1,
    borderRadius: 12,
    color: Colors.text,
    fontSize: 14,
  },
  template: {
    minHeight: 44,
    padding: 12,
    justifyContent: 'center',
    borderRadius: 12,
    borderColor: Colors.border,
    borderWidth: 1,
    backgroundColor: Colors.surface,
  },
  selected: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryLight,
  },
  message: { minHeight: 100, textAlignVertical: 'top' },
  send: {
    minHeight: 48,
    marginTop: 6,
    marginBottom: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: Colors.primary,
  },
  disabled: { opacity: 0.55 },
  sendText: { color: Colors.white, fontSize: 15, fontWeight: '800' },
});

export default AdminHostNotification;
