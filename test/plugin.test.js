import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject } from '../lib/index.js';
import { resolveConfig } from '../lib/config.js';
import { TOOL_NAMES } from '../lib/constants.js';
import { createFakeCredentials, createFakeMcp, startMockAuthServer, waitFor } from './helpers.js';

function fakeCtx() {
  const tools = new Map();
  const effects = [];
  const warnings = [];
  return {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    credentials: createFakeCredentials(),
    mcpManager: createFakeMcp(),
    logger: { info() {}, warn: (text) => warnings.push(text) },
    effect: (fn) => effects.push(fn()),
    registered: tools,
    effects,
    warnings,
  };
}

test('插件声明与工具注册', async () => {
  assert.equal(name, 'aiqicha-dsh-mcp-tender-oauth');
  assert.deepEqual(inject, ['tools', 'credentials', 'mcpManager']);
  const ctx = fakeCtx();
  apply(ctx, resolveConfig({ openBrowser: false, autoConnect: false }));
  assert.deepEqual([...ctx.registered.keys()].sort(), Object.values(TOOL_NAMES).sort());
  ctx.effects.forEach((dispose) => dispose());
});

test('通过工具完成连接、查询状态和断开', async () => {
  const mock = await startMockAuthServer();
  const ctx = fakeCtx();
  try {
    apply(ctx, resolveConfig({ issuer: mock.base, openBrowser: false, autoConnect: false }));
    const status = ctx.registered.get(TOOL_NAMES.status);
    assert.equal((await status.execute({}, {})).state, 'disconnected');

    const started = await ctx.registered.get(TOOL_NAMES.connect).execute({}, {});
    assert.equal(started.state, 'pending');
    assert.match(started.message, /请打开这个地址/);

    const url = new URL(started.authorizeUrl);
    const callback = new URL(url.searchParams.get('redirect_uri'));
    callback.searchParams.set('code', 'c');
    callback.searchParams.set('state', url.searchParams.get('state'));
    await fetch(callback);
    await waitFor(async () => (await status.execute({}, {})).state === 'connected');
    assert.equal(ctx.mcpManager.calls.filter((c) => c.active).length, 1);

    const result = await ctx.registered.get(TOOL_NAMES.disconnect).execute({}, {});
    assert.equal(result.revoked, true);
    assert.equal(result.referencesCleared, true);
    assert.equal((await status.execute({}, {})).state, 'disconnected');
    assert.equal(ctx.mcpManager.calls.filter((c) => c.active).length, 0);
  } finally {
    ctx.effects.forEach((dispose) => dispose());
    mock.close();
  }
});

test('插件卸载时注销 MCP 服务但保留授权记录', async () => {
  const mock = await startMockAuthServer();
  const ctx = fakeCtx();
  try {
    apply(ctx, resolveConfig({ issuer: mock.base, openBrowser: false, autoConnect: false }));
    const started = await ctx.registered.get(TOOL_NAMES.connect).execute({}, {});
    const url = new URL(started.authorizeUrl);
    const callback = new URL(url.searchParams.get('redirect_uri'));
    callback.searchParams.set('code', 'c');
    callback.searchParams.set('state', url.searchParams.get('state'));
    await fetch(callback);
    await waitFor(() => ctx.mcpManager.calls.some((c) => c.active));
    ctx.effects.forEach((dispose) => dispose());
    assert.equal(ctx.mcpManager.calls.filter((c) => c.active).length, 0);
    assert.equal(ctx.credentials.records.size, 1);
  } finally {
    mock.close();
  }
});
