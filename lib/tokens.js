import { AiqichaAuthError } from './errors.js';
import { requestJson, oauthErrorMessage } from './http.js';

function form(values) {
  return new URLSearchParams(values).toString();
}

/** 令牌端点的响应统一成 { accessToken, refreshToken?, expiresAt, scope } ；expiresAt 为毫秒时间戳。 */
function normalizeTokens(body, now) {
  if (typeof body?.access_token !== 'string' || body.access_token === '') {
    throw new AiqichaAuthError('token_invalid', '令牌响应缺少 access_token');
  }
  const lifetime = Number(body.expires_in);
  if (!Number.isFinite(lifetime) || lifetime <= 0) {
    throw new AiqichaAuthError('token_invalid', '令牌响应缺少有效的 expires_in');
  }
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : undefined,
    expiresAt: now() + lifetime * 1000,
    scope: typeof body.scope === 'string' ? body.scope : undefined,
  };
}

async function postToken(fetchImpl, endpoint, values, options, failureCode) {
  const { status, ok, body } = await requestJson(fetchImpl, endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form(values),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  if (!ok) {
    const { code, text } = oauthErrorMessage(body, status);
    // invalid_grant 表示授权已失效，调用方据此要求重新授权。
    const mapped = code === 'invalid_grant' ? 'grant_revoked' : failureCode;
    throw new AiqichaAuthError(mapped, `令牌请求被拒绝：${text}`, { detail: { code, status } });
  }
  return normalizeTokens(body, options.now ?? Date.now);
}

/** 授权码换令牌。 */
export function exchangeCode(fetchImpl, endpoint, { clientId, code, verifier, redirectUri }, options = {}) {
  return postToken(
    fetchImpl,
    endpoint,
    { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri },
    options,
    'token_exchange_failed',
  );
}

/** 刷新令牌换新的访问令牌；服务端不轮换刷新令牌时，沿用旧值。 */
export async function refreshTokens(fetchImpl, endpoint, { clientId, refreshToken }, options = {}) {
  const next = await postToken(
    fetchImpl,
    endpoint,
    { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken },
    options,
    'token_refresh_failed',
  );
  return { ...next, refreshToken: next.refreshToken ?? refreshToken };
}

/** 尽力吊销令牌（RFC 7009）。失败不抛出，由调用方照常清理本地凭据。 */
export async function revokeToken(fetchImpl, endpoint, { clientId, token, hint }, options = {}) {
  if (endpoint === undefined) {
    return false;
  }
  try {
    const { ok } = await requestJson(fetchImpl, endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form({ client_id: clientId, token, token_type_hint: hint }),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    return ok;
  } catch {
    return false;
  }
}
