import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as SecureStore from 'expo-secure-store';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { Alert, Platform } from 'react-native';
import { api } from './api';
import { SERVER_URL } from './serverConfig';
import type { DeviceProfile } from './deviceStorage';
import type { DeviceLocation } from './locationService';
import { newestBackgroundFix, reusableBackgroundSession, validBackgroundSession, type BackgroundSession, type BackgroundStatus } from './backgroundLocationPolicy';

export const BACKGROUND_LOCATION_TASK = 'within-limits-group-gps-v1';
const SESSION_KEY = 'wl.background-location.session.v1';
const STATUS_KEY = 'wl.background-location.status.v1';
const listeners = new Set<(event: { ownerId: string; location: DeviceLocation }) => void>();
const uploads = new Set<AbortController>();
let mutation: Promise<unknown> = Promise.resolve();
let sessionGeneration = 0;
const serialize = <T,>(work: () => Promise<T>): Promise<T> => {
  const next = mutation.catch(() => undefined).then(work);
  mutation = next;
  return next;
};
const supported = () => Platform.OS !== 'web' && Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

async function readSession(): Promise<BackgroundSession | null> {
  const value = await SecureStore.getItemAsync(SESSION_KEY);
  if (!value) return null;
  try { const parsed: unknown = JSON.parse(value); return validBackgroundSession(parsed) ? parsed : null; } catch { return null; }
}

async function stopNative() {
  if (supported() && await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK)) await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
}

async function revoke(session: BackgroundSession) {
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10_000);
  try { await fetch(`${session.serverUrl}/api/devices/background-location/stop`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ deviceId: session.deviceId }), signal: controller.signal }); }
  catch { /* The native task and local credential are already stopped, including offline logout. */ }
  finally { clearTimeout(timeout); }
}

async function stopCurrent() {
  sessionGeneration++;
  for (const upload of uploads) upload.abort();
  const session = await readSession();
  await SecureStore.deleteItemAsync(SESSION_KEY);
  try { await stopNative(); }
  finally {
    await SecureStore.deleteItemAsync(STATUS_KEY);
    if (session) await revoke(session);
  }
}

export async function stopBackgroundLocation() {
  if (!supported()) return;
  return serialize(stopCurrent);
}

export function subscribeBackgroundLocations(listener: (event: { ownerId: string; location: DeviceLocation }) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Import this module from the root layout: headless launches do not mount providers.
if (supported() && !TaskManager.isTaskDefined(BACKGROUND_LOCATION_TASK)) TaskManager.defineTask<{ locations: Location.LocationObject[] }>(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
  const generation = sessionGeneration, session = await readSession();
  if (generation !== sessionGeneration) return;
  if (!session) { await stopNative(); return; }
  if (Date.parse(session.expiresAt) <= Date.now()) {
    await stopBackgroundLocation();
    await SecureStore.setItemAsync(STATUS_KEY, 'Open the app to renew background sharing.');
    return;
  }
  if (error) { await SecureStore.setItemAsync(STATUS_KEY, 'Background GPS could not update. Open the app to check location access.'); return; }
  const fix = newestBackgroundFix(data?.locations || []);
  // Delayed/offline batches are discarded, rather than uploaded with fresh timestamps.
  if (!fix) return;
  const location: DeviceLocation = { deviceId: session.deviceId, latitude: fix.coords.latitude, longitude: fix.coords.longitude,
    accuracy: fix.coords.accuracy, speed: fix.coords.speed ?? null, heading: fix.coords.heading ?? null, timestamp: new Date(fix.timestamp).toISOString() };
  if (generation !== sessionGeneration) return;
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15_000);
  uploads.add(controller);
  try {
    const response = await fetch(`${session.serverUrl}/api/devices/background-location`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` }, body: JSON.stringify(location), signal: controller.signal });
    if ([401, 403, 410].includes(response.status)) { await stopBackgroundLocation(); await SecureStore.setItemAsync(STATUS_KEY, 'Open the app to resume background sharing for your group.'); return; }
    if (!response.ok) throw new Error('Location upload failed.');
    if (generation !== sessionGeneration) return;
    await SecureStore.deleteItemAsync(STATUS_KEY);
    for (const listener of listeners) listener({ ownerId: session.ownerId, location });
  } catch {
    if (generation === sessionGeneration) await SecureStore.setItemAsync(STATUS_KEY, 'Waiting for a connection. Old GPS fixes will not be replayed.');
  }
  finally { clearTimeout(timeout); uploads.delete(controller); }
});

export async function requestBackgroundLocationAccess() {
  if (!supported() || !await TaskManager.isAvailableAsync()) throw new Error('Background GPS requires the updated installed Within Limits app.');
  if (!(await Location.getForegroundPermissionsAsync()).granted) throw new Error('Enable location sharing before background GPS.');
  if ((await Location.getBackgroundPermissionsAsync()).granted) return;
  if (Platform.OS === 'android') {
    const accepted = await new Promise<boolean>(resolve => Alert.alert('Share GPS during your trip',
      'Background GPS keeps your position visible to your connected group while the screen is locked. On the next settings screen, select “Allow all the time”. Android shows an ongoing notification while tracking.',
      [{ text: 'Cancel', style: 'cancel', onPress: () => resolve(false) }, { text: 'Continue', onPress: () => resolve(true) }], { cancelable: true, onDismiss: () => resolve(false) }));
    if (!accepted) throw new Error('Foreground location sharing remains available.');
  }
  if (!(await Location.requestBackgroundPermissionsAsync()).granted) throw new Error('Allow background location access in Settings to share GPS while the screen is locked.');
}

export function syncBackgroundLocation(profile: DeviceProfile, connected: boolean): Promise<BackgroundStatus> {
  if (!supported()) return Promise.resolve({ state: 'requires-build', message: 'Background GPS needs the updated installed app.' });
  return serialize(async () => {
    if (!profile.backgroundGpsEnabled || !connected || profile.sharingEnabled === false) {
      await stopCurrent();
      return { state: 'off', message: connected ? 'Enable background GPS to keep sharing while the screen is locked.' : 'Background GPS starts when you join a group.' };
    }
    if (!await TaskManager.isAvailableAsync()) return { state: 'requires-build', message: 'Install the updated app to use background GPS.' };
    if (!(await Location.getBackgroundPermissionsAsync()).granted || !await Location.hasServicesEnabledAsync()) {
      await stopCurrent();
      return { state: 'needs-permission', message: 'Background GPS needs location access in Settings. Foreground sharing remains available.' };
    }
    let session = await readSession();
    const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    if (!started || !reusableBackgroundSession(session, profile.deviceId, profile.ownerId, SERVER_URL)) {
      await stopCurrent();
      const credential = await api<{ token: string; expiresAt: string }>('/api/devices/background/start', { deviceId: profile.deviceId });
      session = { deviceId: profile.deviceId, ownerId: profile.ownerId, serverUrl: SERVER_URL, token: credential.token, expiresAt: credential.expiresAt };
      if (!validBackgroundSession(session) || Date.parse(session.expiresAt) <= Date.now()) throw new Error('Could not obtain a valid background GPS session. Reopen the app to retry.');
      await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
    }
    try {
      if (!await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK)) await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
        accuracy: Location.Accuracy.High, timeInterval: 10_000, distanceInterval: 0,
        deferredUpdatesInterval: 15_000, deferredUpdatesDistance: 0, pausesUpdatesAutomatically: false,
        activityType: Location.ActivityType.Fitness, showsBackgroundLocationIndicator: true,
        foregroundService: { notificationTitle: 'Within Limits · Group GPS', notificationBody: 'Sharing your position with your connected group.', killServiceOnDestroy: true },
      });
      const problem = await SecureStore.getItemAsync(STATUS_KEY);
      return problem ? { state: 'error', message: problem }
        : { state: 'active', message: 'GPS sharing continues while the screen is locked. Open the app daily to keep your trip session active.' };
    } catch (error) {
      await stopCurrent();
      throw error;
    }
  });
}
