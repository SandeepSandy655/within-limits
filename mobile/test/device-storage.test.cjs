const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function loadStorage(user, stored = new Map(), platform = 'android') {
  const auth = { currentUser: user };
  let nextId = 0;
  const modules = {
    '@react-native-async-storage/async-storage': { __esModule: true, default: {
      getItem: async key => stored.get(key) ?? null,
      setItem: async (key, value) => stored.set(key, value),
    } },
    'expo-crypto': { randomUUID: () => String(++nextId) },
    'react-native': { Platform: { OS: platform } },
    './firebaseAuth': { getFirebaseAuth: () => auth },
  };
  const file = path.join(__dirname, '../src/services/deviceStorage.tsx');
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: name => {
    assert.ok(name in modules, `Unexpected import: ${name}`);
    return modules[name];
  } }, { filename: file });
  return { service: exports, auth, stored };
}

test('a new Android device uses the account name and keeps it after restarting', async () => {
  const user = { uid: 'asha', displayName: '  Asha Rao  ' };
  const { service, stored } = loadStorage(user);
  const first = await service.getDeviceProfile();
  assert.equal(first.deviceName, 'Asha Rao');
  const restarted = await loadStorage(user, stored).service.getDeviceProfile();
  assert.equal(restarted.deviceName, 'Asha Rao');
  assert.equal(restarted.deviceId, first.deviceId);
});

test('logging in does not overwrite a customized device name or sharing preference', async () => {
  const stored = new Map([['@within_limits_device_v2:asha', JSON.stringify({
    ownerId: 'asha', deviceId: 'DEV-existing', deviceName: 'Trip leader', sharingEnabled: false,
  })]]);
  const { service } = loadStorage({ uid: 'asha', displayName: 'Asha Rao' }, stored);
  const profile = await service.getDeviceProfile();
  assert.equal(profile.deviceId, 'DEV-existing');
  assert.equal(profile.deviceName, 'Trip leader');
  assert.equal(profile.sharingEnabled, false);
});

test('switching accounts gives each person their own device identity and name', async () => {
  const { service, auth } = loadStorage({ uid: 'asha', displayName: 'Asha Rao' });
  const first = await service.getDeviceProfile();
  auth.currentUser = { uid: 'ravi', displayName: 'Ravi Kumar' };
  const second = await service.getDeviceProfile();
  assert.notEqual(second.deviceId, first.deviceId);
  assert.equal(second.ownerId, 'ravi');
  assert.equal(second.deviceName, 'Ravi Kumar');
  auth.currentUser = null;
  await assert.rejects(service.getDeviceProfile(), /Log in/);
});

test('older accounts without a name still register and provider names respect the name limit', async () => {
  assert.equal((await loadStorage({ uid: 'old' }).service.getDeviceProfile()).deviceName, 'My Android');
  assert.equal((await loadStorage({ uid: 'long', displayName: 'A'.repeat(40) }).service.getDeviceProfile()).deviceName.length, 32);
});
