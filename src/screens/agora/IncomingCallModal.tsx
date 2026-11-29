import React, { useEffect, useRef } from 'react';
import {
  Animated,
  Easing,
  Image,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import InCallManager from 'react-native-incall-manager';
import MaterialCommunityIcons from 'react-native-vector-icons/MaterialCommunityIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Colors from '../../constants/colors';
import UI from '../../constants/ui';
import { copy } from '../../constants/strings';
import Api from '../../api/api';
import AdminCallBadge from './AdminCallBadge';

interface Props {
  visible: boolean;
  avatar: ImageSourcePropType;
  userName: string;
  adminCallId?: string;
  onAccept: () => void;
  onDecline: () => void;
}

const IncomingCallModal = ({
  visible,
  avatar,
  userName,
  adminCallId,
  onAccept,
  onDecline,
}: Props) => {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const slide = useRef(new Animated.Value(1)).current;
  const pulse = useRef(new Animated.Value(0)).current;
  const compact = height < 650;
  const portraitSize = compact ? 108 : 132;
  const portraitShape = {
    width: portraitSize,
    height: portraitSize,
    borderRadius: portraitSize / 2,
  };
  const avatarSize = portraitSize - 16;
  const [verifiedCallId, setVerifiedCallId] = React.useState<string>();
  const adminCall = Boolean(adminCallId && verifiedCallId === adminCallId);

  useEffect(() => {
    if (!visible || !adminCallId) return;
    let active = true;
    Api.getAdminCallStatus(adminCallId)
      .then(({ verified }) => {
        if (active) setVerifiedCallId(verified ? adminCallId : undefined);
      })
      .catch(error => console.warn('Unable to verify support call:', error));
    return () => {
      active = false;
    };
  }, [adminCallId, visible]);

  useEffect(() => {
    if (!visible) return;

    InCallManager.startRingtone('_DEFAULT_', 0, 'default', -1);
    return () => InCallManager.stopRingtone();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;

    slide.setValue(1);
    pulse.setValue(0);

    const entrance = Animated.timing(slide, {
      toValue: 0,
      duration: 280,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    const ringing = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: 1650,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
        isInteraction: false,
      }),
    );

    entrance.start();
    ringing.start();
    return () => {
      entrance.stop();
      ringing.stop();
    };
  }, [pulse, slide, visible]);

  const handleAccept = () => {
    InCallManager.stopRingtone();
    onAccept();
  };

  const handleDecline = () => {
    InCallManager.stopRingtone();
    onDecline();
  };

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleDecline}
    >
      <View style={styles.overlay}>
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              maxHeight: height - insets.top - 12,
              transform: [
                {
                  translateY: slide.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, 64],
                  }),
                },
              ],
            },
          ]}
        >
          <LinearGradient
            colors={[Colors.primaryLight, Colors.background, Colors.surface]}
            locations={[0, 0.56, 1]}
            style={styles.surface}
          >
            <ScrollView
              bounces={false}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={[
                styles.content,
                { paddingBottom: Math.max(insets.bottom, 18) + 8 },
              ]}
            >
              <View style={styles.callStatus}>
                <MaterialCommunityIcons
                  name="phone-in-talk-outline"
                  size={15}
                  color={Colors.primaryPressed}
                />
                <Text style={styles.statusText}>{copy.call.incoming}</Text>
              </View>

              <View style={[styles.portrait, portraitShape]}>
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.ring,
                    portraitShape,
                    {
                      opacity: pulse.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0.64, 0],
                      }),
                      transform: [
                        {
                          scale: pulse.interpolate({
                            inputRange: [0, 1],
                            outputRange: [1, 1.25],
                          }),
                        },
                      ],
                    },
                  ]}
                />
                <LinearGradient
                  colors={[Colors.secondary, Colors.primaryPressed]}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 1 }}
                  style={[styles.avatarFrame, portraitShape]}
                >
                  <View
                    style={[
                      styles.avatarFrameInner,
                      { borderRadius: (avatarSize + 6) / 2 },
                    ]}
                  >
                    <View
                      style={[
                        styles.avatarMask,
                        { borderRadius: avatarSize / 2 },
                      ]}
                    >
                      <Image
                        source={avatar}
                        style={{ width: avatarSize, height: avatarSize }}
                        resizeMode="cover"
                      />
                    </View>
                  </View>
                </LinearGradient>
              </View>

              <Text
                accessibilityRole="header"
                numberOfLines={2}
                style={styles.name}
              >
                {adminCall ? 'Speakly Support' : userName}
              </Text>
              {adminCall && <AdminCallBadge />}

              <View style={styles.actions}>
                <TouchableOpacity
                  accessibilityRole="button"
                  activeOpacity={0.82}
                  onPress={handleDecline}
                  style={styles.button}
                >
                  <View style={[styles.buttonContent, styles.decline]}>
                    <MaterialCommunityIcons
                      name="phone-hangup"
                      size={22}
                      color={Colors.danger}
                    />
                    <Text style={[styles.buttonLabel, styles.declineLabel]}>
                      {copy.common.decline}
                    </Text>
                  </View>
                </TouchableOpacity>

                <TouchableOpacity
                  accessibilityRole="button"
                  activeOpacity={0.82}
                  onPress={handleAccept}
                  style={styles.button}
                >
                  <LinearGradient
                    colors={Colors.buttonGradient}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.buttonContent}
                  >
                    <MaterialCommunityIcons
                      name="phone"
                      size={22}
                      color={Colors.white}
                    />
                    <Text style={styles.buttonLabel}>{copy.common.accept}</Text>
                  </LinearGradient>
                </TouchableOpacity>
              </View>

              <View style={styles.notice}>
                <MaterialCommunityIcons
                  name="shield-check-outline"
                  size={17}
                  color={Colors.primaryPressed}
                />
                <Text style={styles.noticeText}>
                  Stay safe. Never share personal or financial information
                  during calls.
                </Text>
              </View>
            </ScrollView>
          </LinearGradient>
        </Animated.View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
    alignItems: 'center',
    backgroundColor: Colors.overlay,
  },
  sheet: {
    width: '100%',
    maxWidth: 480,
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    backgroundColor: Colors.background,
    ...UI.shadow.modal,
  },
  surface: {
    flexShrink: 1,
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    borderWidth: 1,
    borderColor: Colors.border,
    borderBottomWidth: 0,
    overflow: 'hidden',
  },
  content: {
    alignItems: 'center',
    paddingHorizontal: UI.spacing.xl,
    paddingTop: UI.spacing.xl,
  },
  callStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: Colors.overlayWhite90,
    borderRadius: 20,
    paddingHorizontal: UI.spacing.md,
    paddingVertical: UI.spacing.sm,
  },
  statusText: {
    flexShrink: 1,
    color: Colors.primaryPressed,
    fontSize: UI.typography.secondary,
    fontWeight: '700',
  },
  portrait: {
    marginTop: 28,
    marginBottom: 18,
  },
  ring: {
    position: 'absolute',
    top: 0,
    left: 0,
    borderWidth: 2,
    borderColor: Colors.secondary,
  },
  avatarFrame: {
    alignItems: 'center',
    justifyContent: 'center',
    ...UI.shadow.card,
  },
  avatarFrameInner: {
    padding: 3,
    backgroundColor: Colors.white,
  },
  avatarMask: {
    overflow: 'hidden',
    backgroundColor: Colors.primaryLight,
  },
  name: {
    width: '100%',
    color: Colors.textPrimary,
    fontSize: 30,
    fontWeight: '800',
    textAlign: 'center',
  },
  actions: {
    flexDirection: 'row',
    gap: UI.spacing.md,
    width: '100%',
    marginTop: UI.spacing.xl,
  },
  button: {
    flex: 1,
    minWidth: 0,
    borderRadius: UI.radius.button,
    overflow: 'hidden',
  },
  buttonContent: {
    flex: 1,
    minHeight: 54,
    flexDirection: 'row',
    gap: UI.spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    padding: UI.spacing.md,
  },
  decline: {
    backgroundColor: Colors.errorStrongSurface,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: UI.radius.button,
  },
  buttonLabel: {
    flexShrink: 1,
    color: Colors.white,
    fontSize: UI.typography.body,
    fontWeight: '800',
    textAlign: 'center',
  },
  declineLabel: {
    color: Colors.danger,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: UI.spacing.sm,
    marginTop: UI.spacing.lg,
    paddingHorizontal: UI.spacing.sm,
  },
  noticeText: {
    flexShrink: 1,
    color: Colors.textSecondary,
    fontSize: UI.typography.caption,
    lineHeight: 17,
  },
});

export default IncomingCallModal;
