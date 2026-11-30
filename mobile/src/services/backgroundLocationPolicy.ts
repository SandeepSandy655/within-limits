export type BackgroundSession = { deviceId: string; ownerId: string; serverUrl: string; token: string; expiresAt: string };
export type BackgroundStatus = { state: 'off' | 'active' | 'needs-permission' | 'requires-build' | 'error'; message: string };
export type NativeFix = { timestamp: number; coords: { latitude: number; longitude: number; accuracy: number | null; speed?: number | null; heading?: number | null } };

export function validBackgroundSession(value: unknown): value is BackgroundSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as BackgroundSession;
  return typeof session.deviceId === 'string' && session.deviceId.length > 0 && typeof session.ownerId === 'string' && session.ownerId.length > 0
    && typeof session.serverUrl === 'string' && /^https?:\/\/[^\s]+$/.test(session.serverUrl)
    && typeof session.token === 'string' && /^WLBG\.[A-Za-z0-9_-]{43}$/.test(session.token)
    && Number.isFinite(Date.parse(session.expiresAt));
}

export function newestBackgroundFix(locations: NativeFix[], now = Date.now()) {
  return locations.filter(fix => Number.isFinite(fix.timestamp) && now - fix.timestamp >= -5000 && now - fix.timestamp <= 30_000
    && Number.isFinite(fix.coords?.latitude) && Math.abs(fix.coords.latitude) <= 90
    && Number.isFinite(fix.coords?.longitude) && Math.abs(fix.coords.longitude) <= 180)
    .sort((a, b) => b.timestamp - a.timestamp)[0] || null;
}

export function reusableBackgroundSession(session: BackgroundSession | null, deviceId: string, ownerId: string, serverUrl: string, now = Date.now()) {
  return !!session && session.deviceId === deviceId && session.ownerId === ownerId && session.serverUrl === serverUrl && Date.parse(session.expiresAt) - now > 3600_000;
}
