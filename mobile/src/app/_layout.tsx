import { Stack } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { StatusBar } from 'expo-status-bar';
import { AuthProvider, useAuth } from '../providers/AuthProvider';
import LaunchScreen from '../components/LaunchScreen';
import { getServerAddress, initializeServerAddress, subscribeServerAddress } from '../services/serverConfig';
import '../services/backgroundLocation';

export default function RootLayout() {
  const address = useSyncExternalStore(subscribeServerAddress, getServerAddress, getServerAddress);
  const [ready, setReady] = useState(false);
  useEffect(() => { void initializeServerAddress().then(() => setReady(true)); }, []);
  return <GestureHandlerRootView style={{ flex: 1 }}><SafeAreaProvider><KeyboardProvider>{ready ? <AuthProvider key={address}><Session /></AuthProvider> : <LaunchScreen message="Opening your workspace…" />}</KeyboardProvider></SafeAreaProvider></GestureHandlerRootView>;
}
function Session() {
  return <><StatusBar style="dark" /><Routes /></>;
}

function Routes() {
  const { loading, canAccessApp } = useAuth();
  if (loading) return <LaunchScreen message="Restoring your session…" />;
  return <><Stack screenOptions={{ headerShown: false }}>
    <Stack.Screen name="sign-in" />
    <Stack.Screen name="server-settings" />
    <Stack.Screen name="launch-preview" />
    <Stack.Protected guard={canAccessApp}>
      <Stack.Screen name="(main)" />
    </Stack.Protected>
  </Stack></>;
}
