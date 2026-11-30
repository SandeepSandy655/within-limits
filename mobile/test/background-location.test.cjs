const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const policy = require('../src/services/backgroundLocationPolicy.ts');
const SESSION = 'wl.background-location.session.v1';
const STATUS = 'wl.background-location.status.v1';
const profile = { deviceId: 'own', ownerId: 'owner', sharingEnabled: true, backgroundGpsEnabled: true };
const serverUrl = 'http://fixture.local:5000';
const session = (extra = {}) => ({ ...profile, serverUrl, token: `WLBG.${'a'.repeat(43)}`, expiresAt: new Date(Date.now() + 24 * 3600000).toISOString(), ...extra });
const fix = (extra = {}) => ({ timestamp: Date.now(), coords: { latitude: 12.97, longitude: 77.59, accuracy: 5, speed: 1, heading: 90 }, ...extra });

function loadService({ expoGo = false, storage = new Map(), started = false } = {}) {
  const calls = [], tasks = new Map();
  const state = { started, permission: true, services: true, available: true, failStop: false, uploadStatus: 200, upload: null, registrations: 0 };
  const location = {
    Accuracy: { High: 4 }, ActivityType: { Fitness: 3 },
    hasStartedLocationUpdatesAsync: async () => state.started,
    stopLocationUpdatesAsync: async () => { calls.push('stop-native'); if (state.failStop) throw new Error('Native stop failed'); state.started = false; },
    startLocationUpdatesAsync: async (name, options) => { calls.push(['start-native', options]); state.started = true; },
    getForegroundPermissionsAsync: async () => ({ granted: true }),
    getBackgroundPermissionsAsync: async () => ({ granted: state.permission }),
    requestBackgroundPermissionsAsync: async () => ({ granted: state.permission }),
    hasServicesEnabledAsync: async () => state.services,
  };
  const modules = {
    'expo-location': location,
    'expo-task-manager': { isAvailableAsync: async () => state.available, isTaskDefined: name => tasks.has(name), defineTask: (name, execute) => tasks.set(name, execute) },
    'expo-secure-store': { getItemAsync: async key => storage.get(key) || null, setItemAsync: async (key, value) => storage.set(key, value), deleteItemAsync: async key => storage.delete(key) },
    'expo-constants': { __esModule: true, default: { executionEnvironment: expoGo ? 'storeClient' : 'standalone' }, ExecutionEnvironment: { StoreClient: 'storeClient' } },
    'react-native': { Platform: { OS: 'android' }, Alert: { alert: (_, __, buttons) => buttons[1].onPress() } },
    './api': { api: async (url, body) => { calls.push([url, body]); state.registrations++; return session({ token: `WLBG.${state.registrations === 1 ? 'a'.repeat(43) : 'b'.repeat(43)}` }); } },
    './serverConfig': { SERVER_URL: serverUrl },
    './backgroundLocationPolicy': policy,
  };
  const file = path.join(__dirname, '../src/services/backgroundLocation.ts');
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, AbortController, setTimeout, clearTimeout, require: name => {
    assert.ok(name in modules, `Unexpected import: ${name}`); return modules[name];
  }, fetch: async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    if (url.endsWith('/background-location/stop')) return { ok: true, status: 200 };
    if (state.upload) return state.upload(options);
    return { ok: state.uploadStatus === 200, status: state.uploadStatus };
  } }, { filename: file });
  return { service: exports, calls, state, storage, tasks,
    execute: (locations = [fix()]) => tasks.get(exports.BACKGROUND_LOCATION_TASK)({ data: { locations } }) };
}

test('background policy rejects stale, malformed and future fixes and isolates stored sessions', () => {
  const now = Date.now(), newest = fix({ timestamp: now });
  assert.equal(policy.newestBackgroundFix([fix({ timestamp: now - 40000 }), newest, fix({ timestamp: now - 5000 })], now), newest);
  for (const invalid of [fix({ timestamp: now - 30001 }), fix({ timestamp: now + 5001 }), fix({ timestamp: NaN }), fix({ coords: { latitude: 91, longitude: 0 } })]) assert.equal(policy.newestBackgroundFix([invalid], now), null);
  const current = session(); assert.equal(policy.validBackgroundSession(current), true);
  assert.equal(policy.validBackgroundSession({ ...current, token: 'unscoped-token' }), false);
  assert.equal(policy.reusableBackgroundSession(current, 'own', 'owner', serverUrl), true);
  for (const [deviceId, ownerId, url] of [['other', 'owner', serverUrl], ['own', 'other', serverUrl], ['own', 'owner', 'https://other.local']]) assert.equal(policy.reusableBackgroundSession(current, deviceId, ownerId, url), false);
  assert.equal(policy.reusableBackgroundSession(session({ expiresAt: new Date(now + 3599000).toISOString() }), 'own', 'owner', serverUrl, now), false);
});

test('the installed app registers its headless task and renews scoped credentials without prompting on resume', async () => {
  const context = loadService(); assert.equal(context.tasks.size, 1);
  assert.equal((await context.service.syncBackgroundLocation(profile, true)).state, 'active');
  const options = context.calls.find(call => call[0] === 'start-native')[1];
  assert.equal(options.distanceInterval, 0, 'A stationary host still needs fresh GPS');
  assert.equal(options.foregroundService.killServiceOnDestroy, true);
  assert.equal(JSON.parse(context.storage.get(SESSION)).ownerId, 'owner');
  await context.service.syncBackgroundLocation(profile, true); assert.equal(context.state.registrations, 1);
  context.storage.set(SESSION, JSON.stringify(session({ expiresAt: new Date(Date.now() + 1000).toISOString() })));
  await context.service.syncBackgroundLocation(profile, true); assert.equal(context.state.registrations, 2);
  await context.service.stopBackgroundLocation(); assert.equal(context.storage.has(SESSION), false);
});

test('Expo Go, missing permission and disconnected groups cannot start background sharing', async () => {
  const go = loadService({ expoGo: true }); assert.equal(go.tasks.size, 0);
  assert.equal((await go.service.syncBackgroundLocation(profile, true)).state, 'requires-build');
  const context = loadService(); context.state.permission = false;
  assert.equal((await context.service.syncBackgroundLocation(profile, true)).state, 'needs-permission');
  context.state.permission = true;
  assert.equal((await context.service.syncBackgroundLocation(profile, false)).state, 'off');
  assert.equal(context.state.registrations, 0);
});

test('headless GPS keeps observation timestamps and discards offline batches', async () => {
  const storage = new Map([[SESSION, JSON.stringify(session())]]);
  const context = loadService({ storage, started: true }), received = [];
  const stopListening = context.service.subscribeBackgroundLocations(event => received.push(event));
  await context.execute([fix({ timestamp: Date.now() - 60000 })]); assert.equal(context.calls.length, 0);
  const current = fix(); await context.execute([current]);
  const uploaded = context.calls.find(call => typeof call[0] === 'string' && call[0].endsWith('/background-location'))[1];
  assert.equal(uploaded.timestamp, new Date(current.timestamp).toISOString()); assert.equal(uploaded.deviceId, 'own');
  assert.equal(received[0].ownerId, 'owner'); stopListening(); await context.service.stopBackgroundLocation();
});

test('expired or revoked background credentials stop tracking and ask for a foreground renewal', async () => {
  for (const expired of [true, false]) {
    const storage = new Map([[SESSION, JSON.stringify(session(expired ? { expiresAt: new Date(Date.now() - 1).toISOString() } : {}))]]);
    const context = loadService({ storage, started: true }); context.state.uploadStatus = 401;
    await context.execute();
    assert.equal(storage.has(SESSION), false); assert.equal(context.state.started, false);
    assert.match(storage.get(STATUS), /Open the app/);
    const previous = context.calls.length; await context.execute(); assert.equal(context.calls.length, previous);
  }
});

test('account changes revoke the previous owner before starting a new background task', async () => {
  const context = loadService(); await context.service.syncBackgroundLocation(profile, true);
  await context.service.syncBackgroundLocation({ ...profile, ownerId: 'new-owner' }, true);
  assert.equal(JSON.parse(context.storage.get(SESSION)).ownerId, 'new-owner');
  const revoke = context.calls.findIndex(call => typeof call[0] === 'string' && call[0].endsWith('/background-location/stop'));
  const second = context.calls.findLastIndex(call => call[0] === '/api/devices/background/start');
  assert.ok(revoke >= 0 && revoke < second);
  await context.service.stopBackgroundLocation();
});

test('stopping during an upload aborts the request and cannot restore an old session or error', async () => {
  const context = loadService(); await context.service.syncBackgroundLocation(profile, true);
  let uploading;
  const started = new Promise(resolve => { uploading = resolve; });
  context.state.upload = options => new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new Error('Aborted'))); uploading(); });
  const upload = context.execute(); await started;
  await Promise.all([context.service.stopBackgroundLocation(), upload]);
  assert.equal(context.storage.has(SESSION), false); assert.equal(context.storage.has(STATUS), false);
  assert.equal(context.state.started, false);
});

test('local credentials and server access are cleared even if the native stop reports an error', async () => {
  const context = loadService(); await context.service.syncBackgroundLocation(profile, true); context.state.failStop = true;
  await assert.rejects(context.service.stopBackgroundLocation(), /Native stop failed/);
  assert.equal(context.storage.has(SESSION), false);
  assert.ok(context.calls.some(call => typeof call[0] === 'string' && call[0].endsWith('/background-location/stop')));
});
