import { AiqichaAuthError } from './errors.js';
import { assertSecureUrl, requestJson } from './http.js';

const WELL_KNOWN = '/.well-known/oauth-authorization-server';

function trimSlash(value) {
  return value.replace(/\/+$/, '');
}

/**
 * 读取授权服务元数据，并校验后续要用到的端点。
 * 只信任配置里的 issuer：元数据里的 issuer 必须与之一致，所有端点必须是 https（回环除外）。
 * @returns {Promise<{
 *   issuer: string,
 *   authorizationEndpoint: string,
 *   tokenEndpoint: string,
 *   registrationEndpoint: string,
 *   revocationEndpoint?: string
 * }>}
 */
export async function discoverServer(fetchImpl, issuer, options = {}) {
  assertSecureUrl(issuer, 'issuer');
  const url = `${trimSlash(issuer)}${WELL_KNOWN}`;
  const { status, ok, body } = await requestJson(fetchImpl, url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  if (!ok || body === null || typeof body !== 'object') {
    throw new AiqichaAuthError('discovery_failed', `读取授权服务元数据失败（HTTP ${status}）`);
  }
  if (typeof body.issuer !== 'string' || trimSlash(body.issuer) !== trimSlash(issuer)) {
    throw new AiqichaAuthError('issuer_mismatch', '授权服务元数据中的 issuer 与配置不一致');
  }
  const methods = body.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes('S256')) {
    throw new AiqichaAuthError('pkce_unsupported', '授权服务未声明支持 PKCE S256');
  }
  const authorizationEndpoint = assertSecureUrl(body.authorization_endpoint, 'authorization_endpoint').href;
  const tokenEndpoint = assertSecureUrl(body.token_endpoint, 'token_endpoint').href;
  if (typeof body.registration_endpoint !== 'string') {
    throw new AiqichaAuthError('registration_unsupported', '授权服务未开放动态客户端注册');
  }
  const registrationEndpoint = assertSecureUrl(body.registration_endpoint, 'registration_endpoint').href;
  const revocationEndpoint =
    typeof body.revocation_endpoint === 'string'
      ? assertSecureUrl(body.revocation_endpoint, 'revocation_endpoint').href
      : undefined;
  return {
    issuer: trimSlash(body.issuer),
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    revocationEndpoint,
  };
}
