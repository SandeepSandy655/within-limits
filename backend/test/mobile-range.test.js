const test = require('node:test');
const assert = require('node:assert/strict');
const { requireConnectionRange, assessConnectionRange, requireNearbyJoin } = require('../src/services/mobileRange');
const now = Date.now();
const phone = (meters = 0, extra = {}) => ({ location: { coordinates: [0, meters / 6371000 * 180 / Math.PI] },
  status: 'online', sharingEnabled: true, accuracy: 10, locationUpdatedAt: new Date(now).toISOString(), ...extra });

test('joining uses 100 metres independently of group radius and accounts for GPS uncertainty', () => {
  assert.ok(requireNearbyJoin(phone(), phone(50), now) < 51);
  assert.throws(() => requireNearbyJoin(phone(), phone(90), now), /within 100 m/);
  assert.throws(() => requireNearbyJoin(phone(), phone(100000), now), /within 100 m/);
  for (const extra of [{ accuracy: 51 }, { accuracy: null }, { status: 'offline' }, { sharingEnabled: false },
    { locationUpdatedAt: new Date(now - 30001).toISOString() }, { location: null }]) {
    assert.throws(() => requireNearbyJoin(phone(0, extra), phone(), now), /live GPS/);
    assert.throws(() => requireNearbyJoin(phone(), phone(0, extra), now), /live GPS/);
  }
});

test('invitations accept radii from 1 to 5 km, including intermediate slider values', () => {
  for (const meters of [1000, 1100, 2000, 2500, 4900, 5000]) assert.equal(requireConnectionRange(meters), meters);
  for (const meters of [undefined, null, 0, -1, 999, 5001, 10000, 2500.5, '1000', true, NaN, Infinity]) assert.throws(() => requireConnectionRange(meters), /Choose a group radius/);
});

test('the host-selected radius detects a device 10 km away in both directions', () => {
  assert.equal(assessConnectionRange(phone(), phone(900), 1000, now).rangeState, 'within-range');
  assert.equal(assessConnectionRange(phone(), phone(1500), 1000, now).rangeState, 'out-of-range');
  assert.equal(assessConnectionRange(phone(), phone(1500), 2000, now).rangeState, 'within-range');
  assert.equal(assessConnectionRange(phone(), phone(2400), 2500, now).rangeState, 'within-range');
  assert.equal(assessConnectionRange(phone(), phone(2600), 2500, now).rangeState, 'out-of-range');
  assert.equal(assessConnectionRange(phone(), phone(4900), 5000, now).rangeState, 'within-range');
  for (const range of [1000, 2500, 5000]) {
    assert.equal(assessConnectionRange(phone(), phone(10000), range, now).rangeState, 'out-of-range');
    assert.equal(assessConnectionRange(phone(10000), phone(), range, now).rangeState, 'out-of-range');
  }
  assert.equal(assessConnectionRange(phone(10000), phone(10100), 1000, now).rangeState, 'within-range');
});

test('unreliable, paused or stale GPS cannot establish range or trigger a distance alert', () => {
  const invalid = [
    { status: 'offline' }, { sharingEnabled: false }, { accuracy: null }, { accuracy: -1 }, { accuracy: 101 },
    { locationUpdatedAt: null }, { locationUpdatedAt: 'invalid' },
    { locationUpdatedAt: new Date(now - 90001).toISOString() }, { locationUpdatedAt: new Date(now + 1).toISOString() },
    { location: null }, { location: { coordinates: [0, 91] } }, { location: { coordinates: [181, 0] } },
    { location: { coordinates: [null, 0] } }, { location: { coordinates: ['0', 0] } },
  ];
  for (const extra of invalid) {
    const result = assessConnectionRange(phone(), phone(10000, extra), 1000, now);
    assert.equal(result.rangeState, 'unavailable', JSON.stringify(extra));
    assert.equal(result.distanceMeters, null);
    assert.equal(assessConnectionRange(phone(10000, extra), phone(), 1000, now).rangeState, 'unavailable');
  }
});
