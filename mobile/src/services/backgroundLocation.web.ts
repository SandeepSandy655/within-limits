import type { DeviceProfile } from './deviceStorage';
import type { DeviceLocation } from './locationService';
import type { BackgroundStatus } from './backgroundLocationPolicy';
export async function stopBackgroundLocation() {}
export function subscribeBackgroundLocations(_listener: (event: { ownerId: string; location: DeviceLocation }) => void) { return () => {}; }
export async function requestBackgroundLocationAccess() { throw new Error('Background GPS requires the installed Within Limits app.'); }
export async function syncBackgroundLocation(_profile: DeviceProfile, _connected: boolean): Promise<BackgroundStatus> {
  return { state: 'requires-build', message: 'Background GPS is available in the updated installed app.' };
}
