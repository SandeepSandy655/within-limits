const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function loadService({ platform = 'android', expoGo = false, granted = true, token, failRemove = false } = {}) {
  const calls = [], statuses = [], listeners = {};
  const sdk = {
    AndroidImportance: { HIGH: 4 },
    setNotificationChannelAsync: async () => calls.push('channel'),
    getPermissionsAsync: async () => ({ granted, canAskAgain: !granted }),
    requestPermissionsAsync: async () => { calls.push('permission'); return { granted }; },
    getExpoPushTokenAsync: async () => { calls.push('token'); return token ? token : { data: 'ExpoPushToken[fixture_1234567890]' }; },
    setNotificationHandler: () => {},
    getLastNotificationResponseAsync: async () => null,
    clearLastNotificationResponseAsync: async () => calls.push('clear'),
    dismissAllNotificationsAsync: async () => calls.push('dismiss'),
  };
  for (const name of ['addNotificationReceivedListener','addNotificationResponseReceivedListener','addPushTokenListener']) {
    sdk[name] = (listener) => { listeners[name] = listener; return { remove: () => delete listeners[name] }; };
  }
  const modules = {
    'expo-constants': { __esModule: true, default: { executionEnvironment: expoGo ? 'storeClient' : 'standalone', expoConfig: { extra: { eas: { projectId: 'fixture' } } } }, ExecutionEnvironment: { StoreClient: 'storeClient' } },
    'react-native': { Platform: { OS: platform }, AppState: { addEventListener: (_, fn) => { listeners.resume = fn; return { remove: () => delete listeners.resume }; } } },
    './api': { api: async (url, body) => {
      calls.push([url, JSON.parse(JSON.stringify(body))]);
      if (failRemove && url.endsWith('/remove')) throw new Error('Backend offline');
    } },
    './pushTarget': { pushTarget: () => '/chat' },
  };
  const file = path.join(__dirname, '../src/services/pushNotifications.ts');
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: (name) => {
    if (name === 'expo-notifications') { calls.push('load-sdk'); return sdk; }
    assert.ok(name in modules, `Unexpected import ${name}`); return modules[name];
  } }, { filename: file });
  const start = () => exports.startPushNotifications('own', { onStatus: (message) => statuses.push(message), onReceive: () => {}, onOpen: () => {} });
  return { service: exports, start, calls, statuses, listeners };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('web and Expo Go never import the unavailable push SDK', async () => {
  for (const options of [{ platform: 'web' }, { expoGo: true }]) {
    const context = loadService(options); context.start(); await flush();
    await context.service.stopPushNotificationsForLogout();
    assert.equal(context.calls.length, 0); assert.match(context.statuses[0], /installed app build/);
  }
});
test('Android configures a channel before registration, refreshes tokens, and unregisters before logout', async () => {
  const context = loadService(); context.start(); await flush();
  assert.ok(context.calls.indexOf('channel') < context.calls.indexOf('token'));
  assert.ok(context.calls.some((call) => call[0] === '/api/notifications/push-token' && call[1].deviceId === 'own'));
  context.listeners.addPushTokenListener(); await flush();
  assert.equal(context.calls.filter((call) => call[0] === '/api/notifications/push-token').length, 2);
  await context.service.stopPushNotificationsForLogout();
  assert.ok(context.calls.some((call) => call[0] === '/api/notifications/push-token/remove'));
  assert.ok(context.calls.includes('dismiss')); assert.deepEqual(Object.keys(context.listeners), []);
});
test('denied notification permission removes any prior registration and does not fetch a token', async () => {
  const context = loadService({ granted: false }); context.start(); await flush();
  assert.equal(context.calls.includes('token'), false);
  assert.ok(context.calls.some((call) => call[0] === '/api/notifications/push-token/remove'));
  assert.match(context.statuses.at(-1), /Notifications are off/);
});
test('logout during token lookup cannot register the old account afterwards', async () => {
  let resolve;
  const token = new Promise((done) => { resolve = done; });
  const context = loadService({ token }); context.start(); await flush();
  const logout = context.service.stopPushNotificationsForLogout();
  resolve({ data: 'ExpoPushToken[fixture_1234567890]' }); await logout;
  assert.equal(context.calls.some((call) => call[0] === '/api/notifications/push-token'), false);
});

test('a failed token removal restores listeners for the account that remains signed in', async () => {
  const context = loadService({ failRemove: true }); context.start(); await flush();
  await assert.rejects(context.service.stopPushNotificationsForLogout(), /Backend offline/);
  await flush();
  assert.equal(typeof context.listeners.resume, 'function');
  assert.equal(typeof context.listeners.addNotificationReceivedListener, 'function');
});
