import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPkcePair, createState } from '../lib/pkce.js';
import { discoverServer } from '../lib/discovery.js';
import { startCallbackServer } from '../lib/callback.js';
import { assertSecureUrl } from '../lib/http.js';
import { startMockAuthServer } from './helpers.js';

test('PKCE 挑战值是校验串的 S256，state 每次不同', () => {
  const pair = createPkcePair();
  const expected = createHash('sha256').update(pair.verifier).digest('base64url');
  assert.equal(pair.challenge, expected);
  assert.equal(pair.method, 'S256');
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.notEqual(createState(), createState());
});

test('assertSecureUrl 只放行 https 和回环 http', () => {
  assert.doesNotThrow(() => assertSecureUrl('https://agent.aiqicha.com', 'x'));
  assert.doesNotThrow(() => assertSecureUrl('http://127.0.0.1:8080', 'x'));
  assert.throws(() => assertSecureUrl('http://example.com', 'x'), { code: 'insecure_url' });
  assert.throws(() => assertSecureUrl('not a url', 'x'), { code: 'bad_url' });
});

test('discoverServer 读取并校验元数据', async () => {
  const mock = await startMockAuthServer();
  try {
    const found = await discoverServer(fetch, mock.base);
    assert.equal(found.tokenEndpoint, `${mock.base}/oauth2/token`);
    assert.equal(found.registrationEndpoint, `${mock.base}/oauth2/register`);
  } finally {
    mock.close();
  }
});

test('discoverServer 拒绝 issuer 不一致、不支持 S256 的服务', async () => {
  const mismatch = await startMockAuthServer({ issuer: 'https://evil.example.com' });
  const noPkce = await startMockAuthServer({ methods: ['plain'] });
  try {
    await assert.rejects(discoverServer(fetch, mismatch.base), { code: 'issuer_mismatch' });
    await assert.rejects(discoverServer(fetch, noPkce.base), { code: 'pkce_unsupported' });
  } finally {
    mismatch.close();
    noPkce.close();
  }
});

test('discoverServer 在服务不可达时给出 network 错误且不泄露细节', async () => {
  await assert.rejects(discoverServer(fetch, 'http://127.0.0.1:1', { timeoutMs: 2000 }), { code: 'network' });
});

test('回调服务：state 不符被拒绝且不消耗授权，正确 state 才兑现', async () => {
  const cb = await startCallbackServer({ expectedState: 'good', timeoutMs: 5000 });
  try {
    const bad = await fetch(`${cb.redirectUri}?code=c1&state=bad`);
    assert.equal(bad.status, 400);
    const wrongPath = await fetch(`http://127.0.0.1:${cb.port}/other?code=c1&state=good`);
    assert.equal(wrongPath.status, 404);
    const ok = await fetch(`${cb.redirectUri}?code=c2&state=good`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await cb.result, { code: 'c2' });
  } finally {
    cb.close();
  }
});

test('回调服务：用户拒绝授权时以 authorization_denied 失败', async () => {
  const cb = await startCallbackServer({ expectedState: 's', timeoutMs: 5000 });
  const outcome = assert.rejects(cb.result, { code: 'authorization_denied' });
  await fetch(`${cb.redirectUri}?error=access_denied&state=s`);
  await outcome;
});

test('回调服务：超时后以 authorization_timeout 失败并释放端口', async () => {
  const cb = await startCallbackServer({ expectedState: 's', timeoutMs: 50 });
  await assert.rejects(cb.result, { code: 'authorization_timeout' });
  await assert.rejects(fetch(cb.redirectUri, { signal: AbortSignal.timeout(500) }));
});

test('回调服务：首选端口被占用时退回随机端口', async () => {
  const first = await startCallbackServer({ expectedState: 's', timeoutMs: 5000 });
  try {
    const second = await startCallbackServer({ port: first.port, expectedState: 's', timeoutMs: 5000 });
    assert.notEqual(second.port, first.port);
    second.close();
  } finally {
    first.close();
  }
});
