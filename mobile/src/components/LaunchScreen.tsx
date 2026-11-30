import { useEffect, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Image, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { colors } from './ui';

const ink = '#103C35';
const ticks = Array.from({ length: 36 }, (_, index) => index);

export default function LaunchScreen({ message, onClose }: { message: string; onClose?: () => void }) {
  const [motion, setMotion] = useState(false);
  const [pulse] = useState(() => new Animated.Value(0));
  const { width, height } = useWindowDimensions();
  const dial = Math.min(226, width * 0.53, height * 0.32);
  useEffect(() => {
    let active = true;
    const update = (reduce: boolean) => { if (active) setMotion(!reduce); };
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', update);
    void AccessibilityInfo.isReduceMotionEnabled().then(update).catch(() => {});
    return () => { active = false; subscription?.remove(); };
  }, []);
  useEffect(() => {
    if (!motion) { pulse.setValue(0); return; }
    const animation = Animated.loop(Animated.timing(pulse, {
      toValue: 1, duration: 2400, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== 'web', isInteraction: false,
    }));
    animation.start();
    return () => animation.stop();
  }, [motion, pulse]);

  return <SafeAreaView style={styles.screen} onLayout={() => { if (Platform.OS !== 'web') SplashScreen.hide(); }}>
    <StatusBar style="light" />
    <View pointerEvents="none" accessible={false} style={StyleSheet.absoluteFill}>
      <View style={[styles.contour, styles.north]} /><View style={[styles.contour, styles.north, styles.northInset]} />
      <View style={[styles.contour, styles.south]} /><View style={[styles.contour, styles.south, styles.southInset]} />
    </View>
    <View style={styles.center}>
      <View accessible={false} importantForAccessibility="no-hide-descendants" aria-hidden style={[styles.dial, { width: dial, height: dial, borderRadius: dial / 2 }]}>
        {ticks.map(i => <View key={i} style={[styles.tickAxis, { height: dial, transform: [{ rotate: `${i * 10}deg` }] }]}>
          <View style={[styles.tick, i % 9 === 0 && styles.cardinalTick]} />
        </View>)}
        <Animated.View style={[styles.wave, { width: dial * 0.57, height: dial * 0.57, borderRadius: dial,
          opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.64, 0] }),
          transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.51] }) }] }]} />
        <Image source={require('../../assets/images/launch-compass.png')} style={{ width: dial * 0.41, height: dial * 0.41 }} />
      </View>
      <Text accessibilityRole="header" style={styles.name}>Within Limits</Text>
      <Text style={styles.tagline}>Find your people.</Text>
    </View>
    <View style={styles.footer}>
      <View style={styles.status} accessibilityLiveRegion="polite"><View style={styles.light} /><Text style={styles.message}>{message}</Text></View>
      {onClose && <Pressable accessibilityRole="button" onPress={onClose} style={({ pressed }) => [styles.close, pressed && { opacity: 0.65 }]}><Text style={styles.closeText}>Close preview</Text></Pressable>}
    </View>
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: ink, overflow: 'hidden' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 18 },
  contour: { position: 'absolute', width: 590, height: 320, borderRadius: 160, borderWidth: 1, borderColor: '#225047', transform: [{ rotate: '-33deg' }] },
  north: { right: -275, top: -200 }, northInset: { right: -260, top: -180 },
  south: { left: -350, bottom: -148 }, southInset: { left: -330, bottom: -168 },
  dial: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#397065' },
  tickAxis: { position: 'absolute', alignItems: 'center', width: 3 },
  tick: { marginTop: 6, height: 3, width: 1, backgroundColor: '#538276' },
  cardinalTick: { height: 9, width: 2, backgroundColor: colors.lime },
  wave: { position: 'absolute', borderWidth: 1, borderColor: '#8BAD79' },
  name: { fontSize: 43, fontWeight: '700', letterSpacing: -2, color: '#F4F8EC', textAlign: 'center', marginTop: 24 },
  tagline: { fontSize: 16, color: '#BAD2C4', marginTop: 6, textAlign: 'center' },
  footer: { alignItems: 'center', paddingHorizontal: 20, paddingVertical: 22, gap: 12 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  light: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.lime },
  message: { color: '#D6E6D9', fontSize: 14, flexShrink: 1 },
  close: { borderWidth: 1, borderColor: '#699385', borderRadius: 24, paddingHorizontal: 20, minHeight: 44, justifyContent: 'center' },
  closeText: { color: '#F4F8EC', fontWeight: '600' },
});
