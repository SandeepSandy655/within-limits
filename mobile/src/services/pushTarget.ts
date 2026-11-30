export function pushTarget(data: Record<string, unknown>, deviceId: string) {
  if (data.deviceId !== deviceId) return null;
  if (data.kind === 'chat-message') return '/chat';
  if (data.kind === 'connection-request') return '/requests';
  return '/notifications';
}
