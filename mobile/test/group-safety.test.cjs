const test = require('node:test');
const assert = require('node:assert/strict');

test('four total devices fill the host, pending requests reserve spaces and expired requests release them', async () => {
  const { groupCapacity } = await import('../src/services/pairing.ts');
  const now = Date.now();
  const connection = (requesterId, status = 'accepted', expiresAt = new Date(now + 10000).toISOString()) => ({
    _id: requesterId, requesterId, receiverId: 'host', status, expiresAt, createdAt: new Date(now).toISOString(), rangeMeters: 1000,
  });
  const links = [connection('a'), connection('b'), connection('c', 'pending')];
  const full = groupCapacity(links, 'host', now);
  assert.equal(full.full, true); assert.equal(full.occupied, 4); assert.equal(full.joined, 2); assert.equal(full.pending, 1);
  assert.equal(groupCapacity(links, 'host', now + 10001).full, false);
  assert.equal(groupCapacity(links, 'a', now).memberConnection.requesterId, 'a');
  assert.equal(groupCapacity(links, 'c', now).memberConnection.status, 'pending');
  assert.equal(groupCapacity(links, 'c', now + 10001).memberConnection, undefined);
});

test('Map and Nearby retain distant and last-known positions without claiming stale distance is live', async () => {
  const { visibleGroupDevices } = await import('../src/services/locationFormat.ts');
  const now = Date.now(), timestamp = new Date(now).toISOString();
  const self = { deviceId: 'host', latitude: 0, longitude: 0, accuracy: 10, timestamp };
  const peer = (id, meters, rangeMeters = 1000, extra = {}) => ({ deviceId: id, deviceName: id,
    location: { type: 'Point', coordinates: [0, meters / 6371000 * 180 / Math.PI] }, status: 'online',
    sharingEnabled: true, accuracy: 10, locationUpdatedAt: timestamp, rangeState: 'within-range', rangeMeters, ...extra });
  const peers = [peer('near', 500), peer('outside-one-km', 1500), peer('inside-two-km', 1500, 2000), peer('far', 10000, 2000)];
  const shown = visibleGroupDevices(peers, self, true, now);
  assert.equal(shown.length, 4);
  assert.equal(shown.find((peer) => peer.deviceId === 'far').rangeState, 'out-of-range');
  assert.equal(shown.find((peer) => peer.deviceId === 'inside-two-km').rangeState, 'within-range');
  assert.ok(visibleGroupDevices(peers, { ...self, latitude: 0.2 }, true, now).every((peer) => peer.rangeState === 'out-of-range'));
  for (const extra of [{ status: 'offline' }, { accuracy: 150 }, { accuracy: -1 }, { accuracy: null },
    { locationUpdatedAt: new Date(now - 90001).toISOString() }, { locationUpdatedAt: new Date(now + 1).toISOString() }]) {
    const [shown] = visibleGroupDevices([peer('known', 100, 1000, extra)], self, true, now);
    assert.ok(shown.location); assert.equal(shown.distance, null); assert.equal(shown.rangeState, 'unavailable');
  }
  for (const own of [null, { ...self, accuracy: null }, { ...self, timestamp: 'invalid' }]) {
    const shown = visibleGroupDevices(peers, own, true, now);
    assert.equal(shown.length, 4); assert.ok(shown.every((peer) => peer.distance === null));
  }
  assert.ok(visibleGroupDevices(peers, self, false, now).every((peer) => peer.stale && peer.distance === null));
  for (const extra of [{ sharingEnabled: false }, { location: null }, { location: { coordinates: [0, 91] } }]) {
    assert.deepEqual(visibleGroupDevices([peer('hidden', 100, 1000, extra)], self, true, now), []);
  }
});

test('notification taps only navigate within the signed-in device session', async () => {
  const { pushTarget } = await import('../src/services/pushTarget.ts');
  assert.equal(pushTarget({ deviceId: 'own', kind: 'chat-message' }, 'own'), '/chat');
  assert.equal(pushTarget({ deviceId: 'own', kind: 'connection-request' }, 'own'), '/requests');
  assert.equal(pushTarget({ deviceId: 'own', kind: 'out-of-range', url: 'https://untrusted.test' }, 'own'), '/notifications');
  assert.equal(pushTarget({ deviceId: 'old-account', kind: 'chat-message' }, 'own'), null);
});
