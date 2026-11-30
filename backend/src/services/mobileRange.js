const GROUP_RADIUS_MIN_METERS = 1000;
const GROUP_RADIUS_MAX_METERS = 5000;
const LOCATION_MAX_AGE_MS = 90_000;
const LOCATION_MAX_ACCURACY_METERS = 100;
const JOIN_DISTANCE_METERS = 100;
const JOIN_MAX_AGE_MS = 30_000;

function requireConnectionRange(value) {
  if (!Number.isInteger(value) || value < GROUP_RADIUS_MIN_METERS || value > GROUP_RADIUS_MAX_METERS) {
    throw new Error("Choose a group radius between 1 km and 5 km before sharing an invitation.");
  }
  return value;
}

function freshPoint(device, now) {
  const coordinates = device?.location?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2) return null;
  const [longitude, latitude] = coordinates;
  const age = device.locationUpdatedAt ? now - new Date(device.locationUpdatedAt).getTime() : NaN;
  if (device.sharingEnabled !== true || (device.status !== "online" && device.backgroundTracking !== true)
    || !Number.isFinite(longitude) || Math.abs(longitude) > 180
    || !Number.isFinite(latitude) || Math.abs(latitude) > 90
    || !Number.isFinite(age) || age < 0 || age > LOCATION_MAX_AGE_MS
    || !Number.isFinite(device.accuracy) || device.accuracy < 0 || device.accuracy > LOCATION_MAX_ACCURACY_METERS) return null;
  return { latitude, longitude };
}

function distanceMeters(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const a = Math.sin(radians(second.latitude - first.latitude) / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude))
    * Math.sin(radians(second.longitude - first.longitude) / 2) ** 2;
  const bounded = Math.min(1, Math.max(0, a));
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded));
}

function assessConnectionRange(first, second, rangeMeters, now = Date.now()) {
  const range = requireConnectionRange(rangeMeters);
  const start = freshPoint(first, now), end = freshPoint(second, now);
  if (!start || !end) return { rangeState: "unavailable", distanceMeters: null, rangeMeters: range };
  const distance = distanceMeters(start, end);
  return { rangeState: distance > range ? "out-of-range" : "within-range", distanceMeters: distance, rangeMeters: range };
}

function requireNearbyJoin(host, member, now = Date.now()) {
  const start = freshPoint(host, now), end = freshPoint(member, now);
  if (!start || !end || [host, member].some((device) => device.status !== "online" ||
    now - new Date(device.locationUpdatedAt).getTime() > JOIN_MAX_AGE_MS || device.accuracy > 50)) {
    throw new Error("Both phones need live GPS with accuracy within 50 m. Keep both apps open nearby and try again.");
  }
  const distance = distanceMeters(start, end);
  // Include uncertainty so a coarse GPS fix cannot establish a nearby join.
  if (distance + host.accuracy + member.accuracy > JOIN_DISTANCE_METERS) {
    throw new Error(`Move within ${JOIN_DISTANCE_METERS} m of your host to join. Stay together until the host approves.`);
  }
  return distance;
}

module.exports = { GROUP_RADIUS_MIN_METERS, GROUP_RADIUS_MAX_METERS, requireConnectionRange, assessConnectionRange, distanceMeters,
  freshPoint, requireNearbyJoin, JOIN_DISTANCE_METERS };
