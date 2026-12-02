import assert from 'node:assert/strict';
import { createServer } from 'node:http';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 本机模拟的授权服务：元数据、动态注册、令牌、吊销，并记录收到的请求。 */
export async function startMockAuthServer(options = {}) {
  const state = {
    registrations: [],
    tokenRequests: [],
    revocations: [],
    lifetimeSec: options.lifetimeSec ?? 3600,
    refreshFails: false,
    revocationFails: false,
    rotation: 0,
  };
  let base = '';
  const server = createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, base);
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: options.issuer ?? base,
        authorization_endpoint: `${base}/oauth2/authorize`,
        token_endpoint: `${base}/oauth2/token`,
        registration_endpoint: `${base}/oauth2/register`,
        revocation_endpoint: `${base}/oauth2/revoke`,
        code_challenge_methods_supported: options.methods ?? ['S256'],
      });
    }
    const raw = await readBody(req);
    if (req.method === 'POST' && url.pathname === '/oauth2/register') {
      const body = JSON.parse(raw);
      state.registrations.push(body);
      return json(201, { client_id: `client-${state.registrations.length}` });
    }
    if (req.method === 'POST' && url.pathname === '/oauth2/token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      state.tokenRequests.push(form);
      if (options.tokenDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.tokenDelayMs));
      }
      if (form.grant_type === 'refresh_token' && state.refreshFails) {
        return json(400, { error: 'invalid_grant', error_description: 'refresh token revoked' });
      }
      state.rotation += 1;
      return json(200, {
        access_token: `access-${state.rotation}`,
        refresh_token: `refresh-${state.rotation}`,
        expires_in: state.lifetimeSec,
        scope: 'mcp',
        token_type: 'Bearer',
      });
    }
    if (req.method === 'POST' && url.pathname === '/oauth2/revoke') {
      state.revocations.push(Object.fromEntries(new URLSearchParams(raw)));
      if (options.revocationDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.revocationDelayMs));
      }
      return json(state.revocationFails ? 503 : 200, {});
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    state,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** credentials-local 认识的记录类型；其他 kind 会让宿主启动失败。 */
const RECORD_KINDS = new Set(['api-key', 'grant']);

/** 内存版凭据提供方，只实现插件用到的方法。 */
export function createFakeCredentials() {
  const records = new Map();
  const values = new Map();
  let operations = Promise.resolve();
  const listeners = new Set();
  const notify = (key) => listeners.forEach((listener) => listener(key));
  // 与 credentials-local 一致，引用与记录写入共用队列，嵌套写入会死锁。
  const enqueue = (operation) => {
    const write = operations.then(operation);
    operations = write.catch(() => {});
    return write;
  };
  return {
    records,
    values,
    onRecordUpdated(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async resolve(ref) {
      return values.has(ref) ? { value: values.get(ref), source: 'test' } : undefined;
    },
    async set(ref, value) {
      await enqueue(() => values.set(ref, value));
    },
    async unset(ref) {
      await enqueue(() => values.delete(ref));
    },
    async readRecord(key) {
      return records.get(key);
    },
    modifyRecord(key, mutate) {
      return enqueue(async () => {
        const next = await mutate(records.get(key));
        if (next !== undefined) {
          // credentials-local 先严格校验，再把记录序列化到磁盘。
          assert.ok(RECORD_KINDS.has(next.kind), `凭据记录 kind "${next.kind}" 必须是 api-key 或 grant`);
          assert.deepEqual(next.payload, JSON.parse(JSON.stringify(next.payload)), '凭据 payload 必须是 JSON 值');
          records.set(key, next);
          notify(key);
        }
        return records.get(key);
      });
    },
    async deleteRecord(key) {
      if (records.delete(key)) {
        notify(key);
      }
    },
  };
}

/** 记录注册与注销的 mcpManager 替身。 */
export function createFakeMcp() {
  const calls = [];
  return {
    calls,
    register(name, spec) {
      const entry = { name, spec, active: true };
      calls.push(entry);
      return () => {
        entry.active = false;
      };
    },
  };
}

export async function waitFor(check, { timeoutMs = 3000, stepMs = 10 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error('waitFor 超时');
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}
