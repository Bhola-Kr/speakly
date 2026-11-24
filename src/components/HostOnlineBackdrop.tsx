import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';

export const hostOnlineColors = {
  background: '#DFF5E7',
  surface: '#F5FCF7',
  border: '#B6DEC5',
  accent: '#148051',
  dark: '#104D35',
  deep: '#0A3928',
  light: '#C8EFD7',
};

export function useHostOnlinePulse(active: boolean) {
  const pulse = useRef(new Animated.Value(0)).current;
  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    let current = true;
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      setReduceMotion,
    );
    AccessibilityInfo.isReduceMotionEnabled()
      .then(enabled => {
        if (current) setReduceMotion(enabled);
      })
      .catch(() => {});
    return () => {
      current = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    pulse.setValue(0);
    if (!active || reduceMotion) return;

    const breathing = Animated.loop(
      Animated.sequence(
        [1, 0].map(toValue =>
          Animated.timing(pulse, {
            toValue,
            duration: 1900,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
            isInteraction: false,
          }),
        ),
      ),
    );

    breathing.start();
    return () => breathing.stop();
  }, [active, pulse, reduceMotion]);

  return pulse;
}

export default function HostOnlineBackdrop({
  pulse,
}: {
  pulse: Animated.Value;
}) {
  return (
    <LinearGradient
      pointerEvents="none"
      colors={[
        hostOnlineColors.background,
        '#E9F8EE',
        hostOnlineColors.surface,
      ]}
      locations={[0, 0.52, 1]}
      style={styles.backdrop}
    >
      <Animated.View
        style={[
          styles.glow,
          {
            opacity: pulse.interpolate({
              inputRange: [0, 1],
              outputRange: [0.48, 0.82],
            }),
            transform: [
              {
                translateY: pulse.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0, 36],
                }),
              },
            ],
          },
        ]}
      />
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFill,
    overflow: 'hidden',
  },
  glow: {
    position: 'absolute',
    top: '17%',
    right: '-32%',
    width: '96%',
    aspectRatio: 1,
    borderRadius: 280,
    backgroundColor: hostOnlineColors.light,
  },
});
