import Constants, { ExecutionEnvironment } from 'expo-constants';
import { AppState, Platform } from 'react-native';
import { api } from './api';
import { pushTarget } from './pushTarget';

type NotificationsApi = typeof import('expo-notifications');
type PushCallbacks = {
  onStatus: (status: string) => void;
  onReceive: () => void;
  onOpen: (path: '/chat' | '/requests' | '/notifications') => void;
  alreadyShown?: (notificationId: string) => boolean;
};
let session: { deviceId: string; callbacks: PushCallbacks; active: boolean; registration?: Promise<void>; stop: () => void } | undefined;
let notifications: NotificationsApi | undefined;

export function startPushNotifications(deviceId: string, callbacks: PushCallbacks) {
  session?.stop();
  const cleanups: (() => void)[] = [];
  const current = { deviceId, callbacks, active: true, registration: undefined as Promise<void> | undefined,
    stop: () => { current.active = false; cleanups.forEach((cleanup) => cleanup()); } };
  session = current;
  if (Platform.OS === 'web' || Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
    callbacks.onStatus('Push notifications require an installed app build. In-app updates remain available.');
    return current.stop;
  }
  const register = (requestPermission: boolean) => {
    if (!current.active || current.registration || !notifications) return;
    const sdk = notifications;
    current.registration = (async () => {
      if (Platform.OS === 'android') await sdk.setNotificationChannelAsync('group-updates', {
        name: 'Group messages and alerts', importance: sdk.AndroidImportance.HIGH,
        vibrationPattern: [0, 250, 150, 250], sound: 'default',
      });
      let permission = await sdk.getPermissionsAsync();
      if (!permission.granted && permission.canAskAgain && requestPermission) permission = await sdk.requestPermissionsAsync();
      if (!current.active) return;
      if (!permission.granted) {
        await api('/api/notifications/push-token/remove', { deviceId });
        callbacks.onStatus('Notifications are off. Allow notifications in your phone’s settings to receive messages when the app is closed.');
        return;
      }
      const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
      if (!projectId) throw new Error('This app build needs an Expo project ID for push notifications.');
      const token = (await sdk.getExpoPushTokenAsync({ projectId })).data;
      if (!current.active) return;
      await api('/api/notifications/push-token', { deviceId, token });
      if (current.active) callbacks.onStatus('Push notifications enabled for group messages and alerts.');
    })().catch((error) => { if (current.active) callbacks.onStatus(error instanceof Error ? error.message : 'Could not enable push notifications. Reopen the app to retry.'); })
      .finally(() => { current.registration = undefined; });
  };
  void import('expo-notifications').then(async (sdk) => {
    if (!current.active) return;
    notifications = sdk;
    sdk.setNotificationHandler({ handleNotification: async (notification) => {
      const data = notification.request.content.data;
      const duplicate = typeof data?.notificationId === 'string' && callbacks.alreadyShown?.(data.notificationId);
      const own = data?.deviceId === deviceId && current.active && !duplicate;
      return { shouldShowBanner: own, shouldShowList: own, shouldPlaySound: own, shouldSetBadge: false };
    } });
    const open = (response: import('expo-notifications').NotificationResponse) => {
      if (!current.active) return;
      const target = pushTarget(response.notification.request.content.data || {}, deviceId);
      if (target) { callbacks.onReceive(); callbacks.onOpen(target); }
      void sdk.clearLastNotificationResponseAsync();
    };
    const receive = sdk.addNotificationReceivedListener((notification) => {
      if (current.active && notification.request.content.data?.deviceId === deviceId) callbacks.onReceive();
    });
    const response = sdk.addNotificationResponseReceivedListener(open);
    const token = sdk.addPushTokenListener(() => register(false));
    const resume = AppState.addEventListener('change', (state) => { if (state === 'active') register(false); });
    cleanups.push(() => receive.remove(), () => response.remove(), () => token.remove(), () => resume.remove());
    register(true);
    const previous = await sdk.getLastNotificationResponseAsync();
    if (previous) open(previous);
  }).catch(() => { if (current.active) callbacks.onStatus('Push notifications need a new installed app build.'); });
  return current.stop;
}

export async function stopPushNotificationsForLogout() {
  const current = session;
  current?.stop();
  await current?.registration;
  if (current && Platform.OS !== 'web' && Constants.executionEnvironment !== ExecutionEnvironment.StoreClient) {
    try { await api('/api/notifications/push-token/remove', { deviceId: current.deviceId }); }
    catch (error) {
      // A failed logout leaves the user signed in; restore their notification listeners.
      startPushNotifications(current.deviceId, current.callbacks);
      throw error;
    }
    await notifications?.dismissAllNotificationsAsync().catch(() => undefined);
    await notifications?.clearLastNotificationResponseAsync().catch(() => undefined);
  }
  session = undefined;
}
