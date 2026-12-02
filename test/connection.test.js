import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolveConfig } from '../lib/config.js';
import { createConnection } from '../lib/connection.js';
import { createPluginVault } from '../lib/vault.js';
import { startMockAuthServer, createFakeCredentials, createFakeMcp, waitFor } from './helpers.js';

async function setup(overrides = {}) {
  const mock = await startMockAuthServer(overrides.server);
  let config;
  try {
    config = resolveConfig({ issuer: mock.base, openBrowser: false, authTimeoutMs: 10000, requestTimeoutMs: 3000, ...overrides.config });
  } catch (error) {
    // 配置报错时先关掉 mock 服务，否则测试进程会挂住而不是直接失败。
    mock.close();
    throw error;
  }
  const credentials = createFakeCredentials();
  const mcp = createFakeMcp();
  const logs = [];
  const vault = createPluginVault(credentials, config, 'web');
  let offset = 0;
  const create = () => createConnection({
    config,
    vault,
    fetchImpl: fetch,
    now: () => Date.now() + offset,
    log: { info: (t) => logs.push(t), warn: (t) => logs.push(t) },
    registerMcp: (ref) => mcp.register(config.serverName, { url: config.resource, headers: { Authorization: `Bearer \${credential:${ref}}` } }),
  });
  const connection = create();
  const accessToken = () => [...credentials.values.values()][0];
  const advanceRetry = () => { offset += 300_000; };
  return {
    mock, config, credentials, mcp, logs, vault, connection, create, accessToken, advanceRetry,
    done: () => { connection.dispose(); mock.close(); },
  };
}

/** 模拟用户在浏览器里同意授权：带着授权码和 state 访问回调地址。 */
async function approve(authorizeUrl, code = 'code-1') {
  const url = new URL(authorizeUrl);
  const redirect = new URL(url.searchParams.get('redirect_uri'));
  redirect.searchParams.set('code', code);
  redirect.searchParams.set('state', url.searchParams.get('state'));
  return fetch(redirect);
}

test('完整流程：授权 → 换令牌 → 注册 MCP → 状态 connected', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    assert.equal(started.state, 'pending');
    const url = new URL(started.pending.authorizeUrl);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('scope'), 'mcp');
    assert.equal(url.searchParams.get('client_id'), 'client-1');
    assert.equal(url.searchParams.get('resource'), env.config.resource);
    assert.equal(env.mock.state.registrations[0].client_name, env.config.clientName);
    assert.equal(env.mock.state.registrations[0].token_endpoint_auth_method, 'none');
    assert.equal(env.mcp.calls.length, 0, '授权完成前不应注册 MCP');

    assert.equal((await approve(started.pending.authorizeUrl)).status, 200);
    await waitFor(() => env.connection.status().state === 'connected');

    const exchange = env.mock.state.tokenRequests[0];
    assert.equal(exchange.grant_type, 'authorization_code');
    assert.equal(createHash('sha256').update(exchange.code_verifier).digest('base64url'), url.searchParams.get('code_challenge'));
    assert.equal(env.accessToken(), 'access-1');
    assert.equal(env.mcp.calls.length, 1);
    const { tokenRef } = await env.vault.readGrant();
    assert.ok(tokenRef.startsWith(`${env.config.tokenRef}_`));
    assert.equal(env.mcp.calls[0].spec.headers.Authorization, `Bearer \${credential:${tokenRef}}`);
    assert.equal(env.connection.status().pending, undefined);
  } finally {
    env.done();
  }
});

test('已连接时 begin 不重新授权，force 才会', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    assert.equal((await env.connection.begin()).state, 'connected');
    assert.equal(env.mock.state.registrations.length, 1);
    assert.equal((await env.connection.begin({ force: true })).state, 'pending');
    assert.equal(env.mock.state.registrations.length, 1, '回调端口相同，应复用 client_id');
  } finally {
    env.done();
  }
});

test('用户拒绝授权：回到 disconnected 并带错误码，不注册 MCP', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    const url = new URL(started.pending.authorizeUrl);
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    redirect.searchParams.set('error', 'access_denied');
    redirect.searchParams.set('state', url.searchParams.get('state'));
    await fetch(redirect);
    await waitFor(() => env.connection.status().state === 'disconnected');
    assert.equal(env.connection.status().lastError.code, 'authorization_denied');
    assert.equal(env.mcp.calls.length, 0);
  } finally {
    env.done();
  }
});

test('重启后：访问令牌过期则用刷新令牌换新，并轮换刷新令牌', async () => {
  const env = await setup();
  try {
    await env.vault.saveGrant({ issuer: env.config.issuer, clientId: 'client-9', redirectUri: 'http://127.0.0.1:1/callback', port: 1, refreshToken: 'refresh-old', expiresAt: Date.now() - 1000, scope: 'mcp', tokenRef: 'TEST_OLD', accessToken: 'access-old' });
    await env.vault.publishAccessToken('access-old', 'TEST_OLD');
    await env.connection.restore();
    assert.equal(env.connection.status().state, 'connected');
    const request = env.mock.state.tokenRequests[0];
    assert.equal(request.grant_type, 'refresh_token');
    assert.equal(request.refresh_token, 'refresh-old');
    assert.equal(request.client_id, 'client-9');
    assert.equal(env.accessToken(), 'access-1');
    assert.equal((await env.vault.readGrant()).refreshToken, 'refresh-1');
    assert.equal((await env.vault.readGrant()).tokenRef, 'TEST_OLD', '升级后沿用已有授权的引用');
    assert.equal(env.mcp.calls.length, 1);
  } finally {
    env.done();
  }
});

test('重启后：访问令牌仍有效则不请求网络', async () => {
  const env = await setup();
  try {
    await env.vault.saveGrant({ issuer: env.config.issuer, clientId: 'c', redirectUri: 'r', port: 1, refreshToken: 'r1', expiresAt: Date.now() + 3600_000, scope: 'mcp', tokenRef: 'TEST_LIVE', accessToken: 'access-live' });
    await env.connection.restore();
    assert.equal(env.connection.status().state, 'connected');
    assert.equal(env.mock.state.tokenRequests.length, 0);
  } finally {
    env.done();
  }
});

test('刷新令牌被服务端拒绝：进入 reauth-required，注销 MCP，保留 client_id', async () => {
  const env = await setup();
  try {
    await env.vault.saveGrant({ issuer: env.config.issuer, clientId: 'client-9', redirectUri: 'r', port: 1, refreshToken: 'dead', expiresAt: Date.now() - 1000, scope: 'mcp', tokenRef: 'TEST_STALE', accessToken: 'stale' });
    await env.vault.publishAccessToken('stale', 'TEST_STALE');
    env.mock.state.refreshFails = true;
    await env.connection.restore();
    assert.equal(env.connection.status().state, 'reauth-required');
    assert.equal(env.mcp.calls.length, 0);
    assert.equal(env.accessToken(), undefined);
    const grant = await env.vault.readGrant();
    assert.equal(grant.clientId, 'client-9');
    assert.equal(grant.refreshToken, undefined);
  } finally {
    env.done();
  }
});

test('断开连接：吊销令牌、注销 MCP、清空本地凭据', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    const result = await env.connection.disconnect();
    assert.equal(result.revoked, true);
    assert.equal(env.mock.state.revocations[0].token, 'refresh-1');
    assert.equal(env.mcp.calls[0].active, false);
    assert.equal(env.accessToken(), undefined);
    assert.equal((await env.vault.readGrant()).disconnected, true);
    assert.equal(env.connection.status().state, 'disconnected');
  } finally {
    env.done();
  }
});

test('服务端吊销失败时保留清理任务，恢复后重试旧授权', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    env.mock.state.revocationFails = true;
    const forced = await env.connection.begin({ force: true });
    await approve(forced.pending.authorizeUrl, 'code-2');
    await waitFor(() => env.mock.state.tokenRequests.length === 2);
    assert.deepEqual(
      (await env.vault.readGrant()).cleanup.revocations.map(({ token }) => token),
      ['refresh-1'],
    );

    const forcedAgain = await env.connection.begin({ force: true });
    await approve(forcedAgain.pending.authorizeUrl, 'code-3');
    await waitFor(() => env.mock.state.tokenRequests.length === 3);
    assert.deepEqual(
      (await env.vault.readGrant()).cleanup.revocations.map(({ token }) => token),
      ['refresh-1', 'refresh-2'],
    );

    const attempts = env.mock.state.revocations.length;
    env.mock.state.revocationFails = false;
    await env.connection.restore();
    assert.equal(env.mock.state.revocations.length, attempts, '恢复不能绕过重试退避');
    env.advanceRetry();
    await env.connection.restore();
    await waitFor(async () => (await env.vault.readGrant()).cleanup === undefined);
    assert.ok(env.mock.state.revocations.length >= 3);
    assert.deepEqual(
      env.mock.state.revocations.slice(-2).map(({ token }) => token).sort(),
      ['refresh-1', 'refresh-2'],
    );
  } finally {
    env.done();
  }
});

test('本地引用清理失败时保留引用，恢复后重试', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    const unset = env.credentials.unset;
    env.credentials.unset = async () => {
      throw new Error('test unset failure');
    };
    const { tokenRef } = await env.vault.readGrant();
    const first = await env.connection.disconnect();
    assert.equal(first.referencesCleared, false);
    assert.deepEqual((await env.vault.readGrant()).cleanup.references, [tokenRef]);
    env.credentials.unset = unset;
    env.advanceRetry();
    await env.connection.restore();
    assert.equal((await env.vault.readGrant()).cleanup, undefined);
    await env.connection.disconnect();
    assert.equal((await env.vault.readGrant()).disconnected, true);
  } finally {
    env.done();
  }
});

test('独立授权写入新令牌后，延迟的旧清理只删除旧引用', async (t) => {
  const env = await setup();
  const second = env.create();
  t.after(env.done);
  t.after(second.dispose);
  const started = await env.connection.begin();
  await approve(started.pending.authorizeUrl);
  await waitFor(() => env.connection.status().state === 'connected');
  const { tokenRef: oldRef } = await env.vault.readGrant();
  const unset = env.credentials.unset;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let clearing = false;
  env.credentials.unset = async (ref) => {
    clearing = true;
    await blocked;
    return unset(ref);
  };

  const disconnecting = env.connection.disconnect();
  try {
    await waitFor(() => clearing);
    const forced = await second.begin({ force: true });
    await approve(forced.pending.authorizeUrl, 'code-2');
    await waitFor(() => second.status().state === 'connected');
    assert.notEqual((await env.vault.readGrant()).tokenRef, oldRef);
  } finally {
    release();
    await disconnecting;
  }
  assert.equal((await env.vault.readGrant()).refreshToken, 'refresh-2');
  assert.deepEqual([...env.credentials.values.values()], ['access-2']);
});

test('断开完成后迟到的访问令牌写入会被清理', async (t) => {
  const env = await setup();
  const second = env.create();
  t.after(env.done);
  t.after(second.dispose);
  await approve((await env.connection.begin()).pending.authorizeUrl);
  await waitFor(() => env.connection.status().state === 'connected');
  const { tokenRef } = await env.vault.readGrant();
  await env.credentials.unset(tokenRef);
  const set = env.credentials.set;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let publishing = false;
  env.credentials.set = async (ref, value) => {
    publishing = true;
    await blocked;
    await set(ref, value);
  };

  const restoring = second.restore();
  try {
    await waitFor(() => publishing);
    assert.equal((await env.connection.disconnect()).referencesCleared, true);
  } finally {
    release();
    await restoring;
  }
  assert.equal(env.credentials.values.has(tokenRef), false);
  assert.equal(second.status().state, 'disconnected');
});

test('清理操作超过初始租约时由 heartbeat 保持 owner', async () => {
  const env = await setup({ config: { requestTimeoutMs: 1000 } });
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    const unset = env.credentials.unset;
    env.credentials.unset = async (ref) => {
      await new Promise((resolve) => setTimeout(resolve, 4500));
      return unset(ref);
    };

    const result = await env.connection.disconnect();
    assert.equal(result.claimed, true);
    assert.equal(result.referencesCleared, true);
    assert.equal(result.revoked, true);
    assert.equal((await env.vault.readGrant()).disconnected, true);
  } finally {
    env.done();
  }
});

test('heartbeat 丢失 owner 后旧流程不误报完成，恢复可继续清理', async () => {
  const env = await setup({ config: { requestTimeoutMs: 1000 } });
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');

    const modifyRecord = env.credentials.modifyRecord.bind(env.credentials);
    let modifyCalls = 0;
    let rejectWrites = false;
    env.credentials.modifyRecord = (key, mutate) => {
      modifyCalls += 1;
      if (rejectWrites) {
        return Promise.reject(new Error('test lease write failure'));
      }
      const result = modifyRecord(key, mutate);
      if (modifyCalls === 3) {
        rejectWrites = true;
      }
      return result;
    };

    const unset = env.credentials.unset;
    let delayed = true;
    env.credentials.unset = async (ref) => {
      if (delayed) {
        delayed = false;
        await new Promise((resolve) => setTimeout(resolve, 4500));
      }
      return unset(ref);
    };

    const result = await env.connection.disconnect();
    assert.equal(result.claimed, false);
    assert.ok((await env.vault.readGrant()).cleanup);

    rejectWrites = false;
    await env.connection.restore();
    await waitFor(async () => (await env.vault.readGrant()).cleanup === undefined);
  } finally {
    env.done();
  }
});

test('短寿命令牌按半个生命周期调度刷新，不立即自旋', async () => {
  const env = await setup({ server: { lifetimeSec: 1 }, config: { refreshSkewSec: 120 } });
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(env.mock.state.tokenRequests.filter((request) => request.grant_type === 'refresh_token').length, 0);
  } finally {
    env.done();
  }
});

test('刷新请求完成前断开不会发布迟到访问令牌', async () => {
  const env = await setup({ server: { tokenDelayMs: 100 } });
  try {
    await env.vault.saveGrant({
      issuer: env.config.issuer,
      clientId: 'client-9',
      redirectUri: 'r',
      port: 1,
      refreshToken: 'refresh-old',
      expiresAt: Date.now() - 1000,
      scope: 'mcp',
      tokenRef: 'TEST_OLD',
      accessToken: 'access-old',
    });
    await env.vault.publishAccessToken('access-old', 'TEST_OLD');
    const restoring = env.connection.restore();
    await waitFor(() => env.mock.state.tokenRequests.length === 1);
    const disconnected = await env.connection.disconnect();
    await restoring;

    assert.equal(disconnected.revoked, true);
    assert.equal(env.mock.state.tokenRequests.length, 1);
    assert.equal(env.accessToken(), undefined);
    assert.equal((await env.vault.readGrant()).disconnected, true);
    assert.equal(env.mcp.calls.length, 0);
  } finally {
    env.done();
  }
});

test('连续刷新沿用授权引用，不重新注册 MCP，并清理历史退休引用', async (t) => {
  const env = await setup();
  t.after(env.done);
  await approve((await env.connection.begin()).pending.authorizeUrl);
  await waitFor(() => env.connection.status().state === 'connected');
  const { tokenRef } = await env.vault.readGrant();
  const header = env.mcp.calls[0].spec.headers.Authorization;
  await env.vault.publishAccessToken('obsolete', 'TEST_RETIRED');
  await env.vault.updateGrant((grant) => ({ ...grant, retiredRefs: ['TEST_RETIRED'] }));

  for (const rotation of [2, 3]) {
    await env.vault.updateGrant((grant) => ({ ...grant, expiresAt: 0 }));
    await env.connection.restore();
    const grant = await env.vault.readGrant();
    assert.equal(grant.tokenRef, tokenRef);
    assert.equal(grant.accessToken, `access-${rotation}`);
    assert.equal(grant.refreshToken, `refresh-${rotation}`);
    assert.equal(grant.retiredRefs, undefined);
    assert.deepEqual([...env.credentials.values.entries()], [[tokenRef, `access-${rotation}`]]);
    assert.equal(env.mcp.calls.length, 1);
    assert.equal(env.mcp.calls[0].active, true);
    assert.equal(env.mcp.calls[0].spec.headers.Authorization, header);
  }
  assert.equal(env.mock.state.tokenRequests.filter((request) => request.grant_type === 'refresh_token').length, 2);
});

for (const disposeDuringPublish of [false, true]) {
  test(`迟到的旧令牌发布修正为同一引用的最新值${disposeDuringPublish ? '，卸载后也完成修正' : ''}`, async (t) => {
    const env = await setup();
    const second = env.create();
    t.after(env.done);
    t.after(second.dispose);
    await approve((await env.connection.begin()).pending.authorizeUrl);
    await waitFor(() => env.connection.status().state === 'connected');
    const { tokenRef } = await env.vault.readGrant();
    await env.credentials.unset(tokenRef);
    const set = env.credentials.set;
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    let publishing = false;
    env.credentials.set = async (ref, value) => {
      if (value === 'access-1') {
        publishing = true;
        await blocked;
      }
      return set(ref, value);
    };

    const restoring = second.restore();
    try {
      await waitFor(() => publishing);
      await env.vault.updateGrant((grant) => ({ ...grant, expiresAt: 0 }));
      await env.connection.restore();
      assert.equal((await env.vault.readGrant()).tokenRef, tokenRef);
      assert.equal(await env.vault.readAccessToken(tokenRef), 'access-2');
      if (disposeDuringPublish) {
        second.dispose();
      }
    } finally {
      release();
      await restoring;
    }
    assert.deepEqual([...env.credentials.values.entries()], [[tokenRef, 'access-2']]);
    assert.equal((await env.vault.readGrant()).refreshToken, 'refresh-2');
    assert.equal(env.mcp.calls.filter((entry) => entry.active).length, disposeDuringPublish ? 1 : 2);
  });
}

test('卸载后迟到写入的补写失败，活跃实例接手恢复并清除待发布标记', async (t) => {
  const env = await setup();
  const second = env.create();
  t.after(env.done);
  t.after(second.dispose);
  await approve((await env.connection.begin()).pending.authorizeUrl);
  await waitFor(() => env.connection.status().state === 'connected');
  const { tokenRef } = await env.vault.readGrant();
  await env.credentials.unset(tokenRef);
  const set = env.credentials.set;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let publishing = false;
  let failRepair = false;
  env.credentials.set = async (ref, value) => {
    if (value === 'access-1') {
      publishing = true;
      await blocked;
    }
    if (failRepair && value === 'access-2') {
      failRepair = false;
      throw new Error('test repair failure');
    }
    return set(ref, value);
  };
  let handedOff = false;
  t.after(env.credentials.onRecordUpdated((key) => {
    if (key === env.vault.key && env.credentials.records.get(key).payload.publicationPending) {
      handedOff = true;
      void env.connection.restore();
    }
  }));

  const restoring = second.restore();
  try {
    await waitFor(() => publishing);
    await env.vault.updateGrant((grant) => ({ ...grant, expiresAt: 0 }));
    await env.connection.restore();
    second.dispose();
    failRepair = true;
  } finally {
    release();
    await restoring;
  }
  await waitFor(async () => handedOff && await env.vault.readAccessToken(tokenRef) === 'access-2'
    && (await env.vault.readGrant()).publicationPending === undefined);
  assert.equal((await env.vault.readGrant()).tokenRef, tokenRef);
  assert.equal(env.mcp.calls.filter((entry) => entry.active).length, 1);
  assert.ok(env.logs.some((text) => text.includes('引用修正未完成')));
});

test('刷新后凭据发布失败可重试，保留已轮换令牌且不重复刷新', async (t) => {
  const env = await setup();
  t.after(env.done);
  await approve((await env.connection.begin()).pending.authorizeUrl);
  await waitFor(() => env.connection.status().state === 'connected');
  const { tokenRef } = await env.vault.readGrant();
  const set = env.credentials.set;
  env.credentials.set = async () => { throw new Error('test publish failure'); };
  await env.vault.updateGrant((grant) => ({ ...grant, expiresAt: 0 }));
  await env.connection.restore();
  assert.equal((await env.vault.readGrant()).accessToken, 'access-2');
  assert.equal((await env.vault.readGrant()).refreshToken, 'refresh-2');
  assert.equal(await env.vault.readAccessToken(tokenRef), 'access-1');
  assert.ok(env.connection.status().lastError);

  env.credentials.set = set;
  await env.connection.restore();
  assert.equal(await env.vault.readAccessToken(tokenRef), 'access-2');
  assert.equal(env.mock.state.tokenRequests.length, 2);
  assert.equal(env.mcp.calls.length, 1);
  assert.equal(env.connection.status().lastError, undefined);
});

test('日志和错误里不出现令牌、授权码、校验串', async () => {
  const env = await setup();
  try {
    const started = await env.connection.begin();
    await approve(started.pending.authorizeUrl, 'secret-code');
    await waitFor(() => env.connection.status().state === 'connected');
    env.mock.state.refreshFails = true;
    await env.vault.updateGrant((g) => ({ ...g, expiresAt: 0 }));
    await env.connection.restore();
    const text = JSON.stringify([env.logs, env.connection.status()]);
    for (const secret of ['access-1', 'refresh-1', 'secret-code', env.mock.state.tokenRequests[0].code_verifier]) {
      assert.equal(text.includes(secret), false, `输出中不应包含 ${secret}`);
    }
  } finally {
    env.done();
  }
});
