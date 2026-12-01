import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, Config } from '../lib/index.js';
import { DEFAULTS, TOOL_NAMES } from '../lib/constants.js';
import { createPluginVault, isSharedConfig } from '../lib/vault.js';
import { createFakeCredentials, createFakeMcp, startMockAuthServer, waitFor } from './helpers.js';

function loadPlugin(credentials, mcpManager, profileName, overrides = {}) {
  const tools = new Map();
  const dispose = [];
  apply({
    credentials,
    mcpManager,
    get: (name, strict) => {
      assert.equal(name, 'profileContext');
      assert.equal(strict, false);
      return profileName === undefined ? undefined : { name: profileName };
    },
    tools: { register: (tool) => tools.set(tool.name, tool) },
    on: (event, listener) => {
      assert.equal(event, 'credentials/record-updated');
      dispose.push(credentials.onRecordUpdated(listener));
    },
    effect: (setup) => dispose.push(setup()),
  }, Config({ openBrowser: false, ...overrides }));
  return {
    connect: (args = {}) => tools.get(TOOL_NAMES.connect).execute(args),
    status: () => tools.get(TOOL_NAMES.status).execute({}),
    disconnect: () => tools.get(TOOL_NAMES.disconnect).execute({}),
    dispose: () => dispose.forEach((cleanup) => cleanup()),
  };
}

async function approve(authorization) {
  assert.equal(authorization.state, 'pending');
  const url = new URL(authorization.authorizeUrl);
  const callback = new URL(url.searchParams.get('redirect_uri'));
  callback.searchParams.set('code', 'mock-code');
  callback.searchParams.set('state', url.searchParams.get('state'));
  assert.equal((await fetch(callback)).status, 200);
}

async function expectState(plugins, expected) {
  await waitFor(async () => (await Promise.all(plugins.map((plugin) => plugin.status())))
    .every((snapshot) => snapshot.state === expected));
}

test('服务名不影响共享授权，显式回调端口隔离授权', () => {
  assert.equal(isSharedConfig(Config({ serverName: 'custom' }), 'web'), true);
  assert.equal(isSharedConfig(Config({ callbackPort: 51020 }), 'web'), false);
});

test('凭据写入省略可选字段，拒绝非法值并保留不更新语义', async () => {
  const vault = createPluginVault(createFakeCredentials(), Config({}), 'desktop');
  const cleanup = { references: [], revocations: [], owner: undefined };
  await vault.saveGrant({ revision: 'initial', cleanup });
  assert.deepEqual((await vault.readGrant()).cleanup, { references: [], revocations: [] });
  const updated = await vault.updateGrant((grant) => ({ ...grant, cleanup: undefined }));
  assert.equal(Object.hasOwn(updated, 'cleanup'), false);
  assert.deepEqual(await vault.updateGrant(() => undefined), updated);
  await assert.rejects(vault.updateGrant((grant) => ({ ...grant, revision: Symbol('invalid') })), /必须是 JSON 值/);
  assert.deepEqual(await vault.readGrant(), updated);
});

test('独立授权记录按授权配置与 profile 分开', async () => {
  const credentials = createFakeCredentials();
  const original = Config({ callbackPort: 51020 });
  const first = createPluginVault(credentials, original, 'web');
  await first.saveGrant({ issuer: original.issuer, refreshToken: 'first' });
  for (const [config, profile] of [
    [Config({ ...original, resource: 'https://example.test/mcp' }), 'web'],
    [Config({ ...original, callbackPort: 51021 }), 'web'],
    [original, 'desktop'],
  ]) {
    const other = createPluginVault(credentials, config, profile);
    assert.notEqual(other.key, first.key);
    assert.equal(await other.readGrant(), undefined);
  }
  const renamed = createPluginVault(credentials, Config({ ...original, serverName: 'other' }), 'web');
  assert.equal((await renamed.readGrant()).refreshToken, 'first');
});

test('断开期间完成的共享授权不会写回或注册 MCP', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer, tokenDelayMs: 100 });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const plugin = loadPlugin(credentials, manager, 'web', { serverName: 'first' });
  t.after(plugin.dispose);

  const started = await plugin.connect();
  const callback = approve(started);
  await callback;
  await waitFor(() => auth.state.tokenRequests.length === 1);
  const disconnected = await plugin.disconnect();
  await waitFor(() => auth.state.revocations.length === 1);

  assert.equal(disconnected.revoked, true);
  assert.equal(manager.calls.length, 0);
  assert.equal((await plugin.status()).state, 'disconnected');
  assert.equal(credentials.records.size, 0);
  assert.equal(credentials.values.size, 0);
});

test('旧断开流程不会删除并发完成的新共享授权', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer, revocationDelayMs: 120 });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const first = loadPlugin(credentials, manager, 'web', { serverName: 'first' });
  const second = loadPlugin(credentials, manager, 'web', { serverName: 'second' });
  t.after(first.dispose);
  t.after(second.dispose);

  await approve(await first.connect());
  await expectState([first, second], 'connected');

  const disconnecting = first.disconnect();
  await waitFor(() => auth.state.revocations.length === 1);
  const concurrent = await second.disconnect();
  assert.equal(concurrent.revoked, false);
  await approve(await second.connect({ force: true }));
  await waitFor(() => [...credentials.values.values()].includes('access-2'));
  await disconnecting;

  await waitFor(async () => (await second.status()).state === 'connected');
  const record = [...credentials.records.values()][0].payload;
  assert.equal(record.disconnected, undefined);
  assert.equal(record.refreshToken, 'refresh-2');
  assert.equal((await second.status()).state, 'connected');
});

test('同一 profile 共享授权与轮换，跨 profile 和自定义端点隔离', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const load = (profile, overrides) => {
    const plugin = loadPlugin(credentials, manager, profile, overrides);
    t.after(plugin.dispose);
    return plugin;
  };
  const first = load('web', { serverName: 'first' });
  const second = load('web', { serverName: 'second' });
  const desktop = load('desktop', { serverName: 'desktop' });
  const custom = load('web', { resource: 'https://example.test/mcp', serverName: 'custom' });
  const original = await second.connect();
  assert.match(original.message, /企业工商、法律专家和招投标/);
  await approve(original);
  await expectState([first, second], 'connected');
  assert.equal((await first.connect()).state, 'connected');
  assert.equal((await desktop.status()).state, 'disconnected');
  assert.equal((await custom.status()).state, 'disconnected');
  assert.equal(auth.state.registrations.length, 1);

  const late = load('web', { serverName: 'late' });
  const plugins = [first, second, late];
  await expectState(plugins, 'connected');
  const active = () => manager.calls.filter((entry) => entry.active);
  const firstHeader = active()[0].spec.headers.Authorization;
  assert.equal(active().length, 3);
  assert.ok(active().every(({ spec }) => spec.headers.Authorization === firstHeader));

  const registrationsBeforeRepeat = manager.calls.length;
  const [key] = credentials.records.keys();
  await credentials.modifyRecord(key, (record) => record);
  await waitFor(() => active().length === 3);
  assert.equal(manager.calls.length, registrationsBeforeRepeat);

  await credentials.modifyRecord(key, (record) => ({ ...record, payload: { ...record.payload, expiresAt: 0 } }));
  await waitFor(() => active().length === 3 && active().every(({ spec }) => spec.headers.Authorization !== firstHeader));
  assert.equal(auth.state.tokenRequests.filter((request) => request.grant_type === 'refresh_token').length, 1);
  assert.deepEqual([...credentials.values.values()], ['access-2']);

  await approve(await late.connect({ force: true }));
  await expectState(plugins, 'connected');
  await waitFor(() => [...credentials.values.values()].join() === 'access-3');
  assert.equal((await first.disconnect()).revoked, true);
  await expectState(plugins, 'disconnected');
  assert.equal(active().length, 0);
  assert.equal(credentials.values.size, 0);
  assert.deepEqual(auth.state.revocations.map(({ token }) => token), ['refresh-2', 'refresh-3']);
  assert.equal(credentials.records.size, 1);
  const tombstone = [...credentials.records.values()][0].payload;
  assert.equal(tombstone.disconnected, true);
  assert.equal(tombstone.refreshToken, undefined);
  assert.equal(tombstone.tokenRef, undefined);
  assert.equal(tombstone.accessToken, undefined);
});
