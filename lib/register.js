import { AiqichaAuthError } from './errors.js';
import { requestJson, oauthErrorMessage } from './http.js';

/**
 * 动态客户端注册（RFC 7591），注册为不带密钥的公开客户端。
 * 服务端按 client_name 匹配母接入方，并校验回调地址。
 * @returns {Promise<string>} client_id
 */
export async function registerClient(fetchImpl, endpoint, { clientName, redirectUri, scope }, options = {}) {
  const { status, ok, body } = await requestJson(fetchImpl, endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    }),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  if (!ok) {
    const { code, text } = oauthErrorMessage(body, status);
    throw new AiqichaAuthError('registration_failed', `客户端注册被拒绝：${text}`, { detail: { code, status } });
  }
  if (typeof body?.client_id !== 'string' || body.client_id === '') {
    throw new AiqichaAuthError('registration_failed', '客户端注册响应缺少 client_id');
  }
  return body.client_id;
}
