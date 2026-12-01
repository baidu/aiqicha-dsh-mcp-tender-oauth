import { AiqichaAuthError } from './errors.js';

const MAX_BODY_BYTES = 256 * 1024;

/**
 * 允许的 URL：https，或指向本机回环的 http（本地联调和测试用）。
 * 用于校验从元数据里读出的端点，避免被引导到明文或内网地址。
 */
export function assertSecureUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AiqichaAuthError('bad_url', `${label} 不是合法的 URL`, { cause: error });
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new AiqichaAuthError('insecure_url', `${label} 必须使用 https`);
  }
  return url;
}

/**
 * 带超时与体积上限的请求，响应按 JSON 解析。
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number, signal?: AbortSignal }} [init]
 * @returns {Promise<{ status: number, ok: boolean, body: any }>}
 */
export async function requestJson(fetchImpl, url, init = {}) {
  const { timeoutMs = 15000, signal, ...rest } = init;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  let response;
  try {
    response = await fetchImpl(url, { ...rest, signal: combined, redirect: 'error' });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const reason = timeout.aborted ? '请求超时' : '网络请求失败';
    throw new AiqichaAuthError('network', `${reason}：${new URL(url).host}`, { cause: error });
  }
  const text = await readLimited(response, MAX_BODY_BYTES);
  let body = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, ok: response.ok, body };
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return '';
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new AiqichaAuthError('response_too_large', '服务端响应体过大');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 把 OAuth 错误体转成不包含服务端自由文本的安全说明。 */
export function oauthErrorMessage(body, status) {
  const code = typeof body?.error === 'string' ? body.error : `http_${status}`;
  return { code, text: code };
}
