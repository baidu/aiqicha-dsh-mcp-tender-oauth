import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';
import { resolveConfig } from '../lib/config.js';
import { DEFAULTS, TOOL_NAMES } from '../lib/constants.js';
import { createPluginVault, isSharedConfig } from '../lib/vault.js';
import { createFakeCredentials, createFakeMcp, startMockAuthServer, waitFor } from './helpers.js';

function loadPlugin(credentials, mcpManager, profileName, overrides = {}) {
  const tools = new Map();
  const dispose = [];
  const logs = [];
  apply({
    credentials,
    mcpManager,
    logger: { info: (text) => logs.push(text), warn: (text) => logs.push(text) },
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
  }, resolveConfig({ openBrowser: false, autoConnect: false, ...overrides }));
  return {
    logs,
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

/** 取授权记录：租约和授权同用 grant 类型，授权记录的键不带 -authorize 后缀。 */
function grantEntry(credentials) {
  const entry = [...credentials.records.entries()]
    .find(([key, record]) => record.kind === 'grant' && !key.endsWith('-authorize'));
  assert.ok(entry, '未找到授权记录');
  return entry;
}

test('服务名不影响共享授权，显式回调端口隔离授权', () => {
  assert.equal(isSharedConfig(resolveConfig({ serverName: 'custom' }), 'web'), true);
  assert.equal(isSharedConfig(resolveConfig({ callbackPort: 51020 }), 'web'), false);
});

test('凭据写入省略可选字段，拒绝非法值并保留不更新语义', async () => {
  const vault = createPluginVault(createFakeCredentials(), resolveConfig({}), 'desktop');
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
  const original = resolveConfig({ callbackPort: 51020 });
  const first = createPluginVault(credentials, original, 'web');
  await first.saveGrant({ issuer: original.issuer, refreshToken: 'first' });
  for (const [config, profile] of [
    [resolveConfig({ ...original, resource: 'https://example.test/mcp' }), 'web'],
    [resolveConfig({ ...original, callbackPort: 51021 }), 'web'],
    [original, 'desktop'],
  ]) {
    const other = createPluginVault(credentials, config, profile);
    assert.notEqual(other.key, first.key);
    assert.equal(await other.readGrant(), undefined);
  }
  const renamed = createPluginVault(credentials, resolveConfig({ ...original, serverName: 'other' }), 'web');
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
  // 只剩手动连接时登记过的发起权租约（已释放，leaseUntil 为 0），授权记录已清空。
  const remaining = [...credentials.records.entries()];
  assert.equal(remaining.length, 1);
  assert.match(remaining[0][0], /-authorize$/);
  assert.deepEqual(remaining[0][1], { kind: 'grant', payload: { v: 1, leaseUntil: 0 } });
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
  const record = grantEntry(credentials)[1].payload;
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
  const grantKey = grantEntry(credentials)[0];
  await credentials.modifyRecord(grantKey, (record) => record);
  await waitFor(() => active().length === 3);
  assert.equal(manager.calls.length, registrationsBeforeRepeat);

  await credentials.modifyRecord(grantKey, (record) => ({ ...record, payload: { ...record.payload, expiresAt: 0 } }));
  await waitFor(() => [...credentials.values.values()].join() === 'access-2');
  await expectState(plugins, 'connected');
  assert.equal(auth.state.tokenRequests.filter((request) => request.grant_type === 'refresh_token').length, 1);
  assert.deepEqual([...credentials.values.values()], ['access-2']);
  assert.equal(manager.calls.length, registrationsBeforeRepeat, '共享刷新不注销或重新注册任一 MCP');
  assert.ok(active().every(({ spec }) => spec.headers.Authorization === firstHeader));
  assert.deepEqual(credentials.records.get(grantKey).payload.retiredRefs ?? [], []);

  await approve(await late.connect({ force: true }));
  await expectState(plugins, 'connected');
  await waitFor(() => [...credentials.values.values()].join() === 'access-3');
  await waitFor(() => active().length === 3 && active().every(({ spec }) => spec.headers.Authorization !== firstHeader));
  assert.equal((await first.disconnect()).revoked, true);
  await expectState(plugins, 'disconnected');
  assert.equal(active().length, 0);
  assert.equal(credentials.values.size, 0);
  assert.deepEqual(auth.state.revocations.map(({ token }) => token), ['refresh-2', 'refresh-3']);
  // grant 的墓碑记录之外，还留着手动/自动连接登记过的发起权租约。
  const tombstone = grantEntry(credentials)[1].payload;
  assert.equal(tombstone.disconnected, true);
  assert.equal(tombstone.refreshToken, undefined);
  assert.equal(tombstone.tokenRef, undefined);
  assert.equal(tombstone.accessToken, undefined);
});

test('激活时无有效授权自动发起授权', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const plugin = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'first' });
  t.after(plugin.dispose);

  const started = await waitFor(async () => {
    const snapshot = await plugin.status();
    return snapshot.state === 'pending' ? snapshot : undefined;
  });
  assert.equal(auth.state.registrations.length, 1);
  assert.equal(auth.state.tokenRequests.length, 0);
  assert.match(started.authorizeUrl, /code_challenge_method=S256/);

  await approve({ state: started.state, authorizeUrl: started.authorizeUrl });
  await waitFor(async () => (await plugin.status()).state === 'connected');
  assert.equal(manager.calls.filter((entry) => entry.active).length, 1);
});

test('已连接时再次激活不重复授权', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const first = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'first' });
  t.after(first.dispose);
  const started = await waitFor(async () => {
    const snapshot = await first.status();
    return snapshot.state === 'pending' ? snapshot : undefined;
  });
  await approve({ state: started.state, authorizeUrl: started.authorizeUrl });
  await expectState([first], 'connected');
  const registrations = auth.state.registrations.length;

  const second = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'second' });
  t.after(second.dispose);
  await expectState([first, second], 'connected');
  assert.equal(auth.state.registrations.length, registrations);
  assert.equal(auth.state.tokenRequests.length, 1);
});

test('多个共享插件同时激活只发起一次授权', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const plugins = ['first', 'second', 'third'].map((serverName) => {
    const plugin = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName });
    t.after(plugin.dispose);
    return plugin;
  });

  const started = await waitFor(async () => {
    const snapshots = await Promise.all(plugins.map((plugin) => plugin.status()));
    return snapshots.find((snapshot) => snapshot.state === 'pending');
  });
  assert.equal(auth.state.registrations.length, 1);

  await approve({ state: started.state, authorizeUrl: started.authorizeUrl });
  await expectState(plugins, 'connected');
  const active = manager.calls.filter((entry) => entry.active);
  assert.equal(active.length, 3);
  assert.equal(new Set(active.map((entry) => entry.spec.headers.Authorization)).size, 1);
});

test('自动授权取消后释放发起权，其他插件可以再次发起', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const first = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'first' });
  await waitFor(async () => (await first.status()).state === 'pending');
  first.dispose();
  await waitFor(() => [...credentials.records.entries()]
    .some(([key, record]) => key.endsWith('-authorize') && record.payload.leaseUntil === 0));

  const second = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'second' });
  t.after(second.dispose);
  const started = await waitFor(async () => {
    const snapshot = await second.status();
    return snapshot.state === 'pending' ? snapshot : undefined;
  });
  assert.equal(auth.state.registrations.length, 2);

  await approve({ state: started.state, authorizeUrl: started.authorizeUrl });
  await waitFor(async () => (await second.status()).state === 'connected');
});

test('手动连接也登记发起权，随后激活的插件不重复授权', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  const first = loadPlugin(credentials, manager, 'web', { serverName: 'first' });
  t.after(first.dispose);

  const started = await first.connect();
  assert.equal(started.state, 'pending');
  assert.equal(auth.state.registrations.length, 1);

  const second = loadPlugin(credentials, manager, 'web', { autoConnect: true, serverName: 'second' });
  t.after(second.dispose);
  await waitFor(() => second.logs.some((text) => text.includes('跳过本次自动授权')));
  assert.equal(auth.state.registrations.length, 1, '自动激活应被手动连接持有的发起权挡住');
  assert.equal((await second.status()).state, 'disconnected');

  await approve(started);
  await expectState([first, second], 'connected');
  assert.equal(auth.state.tokenRequests.length, 1);
});

test('发起权被占用时手动连接仍可发起，便于用户自行恢复', async (t) => {
  const auth = await startMockAuthServer({ issuer: DEFAULTS.issuer });
  t.after(auth.close);
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    return localFetch(url.origin === DEFAULTS.issuer ? `${auth.base}${url.pathname}` : input, options);
  });
  const credentials = createFakeCredentials();
  const manager = createFakeMcp();
  // 模拟上一个进程异常退出留下的、尚未过期的发起权。
  const vault = createPluginVault(credentials, resolveConfig({}), 'web');
  assert.equal(await vault.claimAuthorization('stale-owner', 600000), true);

  const plugin = loadPlugin(credentials, manager, 'web', { serverName: 'first' });
  t.after(plugin.dispose);
  const started = await plugin.connect();

  assert.equal(started.state, 'pending');
  assert.equal(started.error, undefined);
  await approve(started);
  await expectState([plugin], 'connected');
});

test('发起权租约只用 credentials 支持的记录类型', async () => {
  const credentials = createFakeCredentials();
  const vault = createPluginVault(credentials, resolveConfig({}), 'web');

  assert.equal(await vault.claimAuthorization('owner', 60000), true);
  const [[key, record]] = [...credentials.records.entries()];
  assert.match(key, /-authorize$/);
  // credentials-local 只认识 api-key 和 grant；其他 kind 会让整个 DSH 启动失败。
  assert.equal(record.kind, 'grant');
  assert.equal(record.payload.owner, 'owner');

  assert.equal(await vault.claimAuthorization('other', 60000), false, '未过期的租约不能被抢占');
  await vault.releaseAuthorization('owner');
  assert.deepEqual(credentials.records.get(key), { kind: 'grant', payload: { v: 1, leaseUntil: 0 } });
  assert.equal(await vault.claimAuthorization('other', 60000), true, '释放后其他插件可以发起');
});

