import { discoverServer } from './discovery.js';
import { createPkcePair, createState } from './pkce.js';
import { startCallbackServer } from './callback.js';
import { registerClient } from './register.js';
import { exchangeCode } from './tokens.js';

/**
 * 发起一次授权码 + PKCE 流程：读元数据、起本机回调、必要时动态注册、拼出授权地址。
 * 返回授权地址和一个会在用户完成授权后兑现的 completion。
 * @param {{ fetchImpl: typeof fetch, config: any, grant?: any, now: () => number, signal?: AbortSignal }} deps
 */
export async function startAuthorization({ fetchImpl, config, grant, now, signal }) {
  const net = { timeoutMs: config.requestTimeoutMs, signal };
  const server = await discoverServer(fetchImpl, config.issuer, net);
  const pkce = createPkcePair();
  const state = createState();
  const callback = await startCallbackServer({
    port: config.callbackPort || grant?.port || 0,
    expectedState: state,
    timeoutMs: config.authTimeoutMs,
  });

  let clientId;
  try {
    // 回调地址与上次注册时一致才复用 client_id，否则重新注册。
    const reusable =
      grant?.clientId !== undefined &&
      grant.issuer === server.issuer &&
      grant.redirectUri === callback.redirectUri;
    clientId =
      reusable
        ? grant.clientId
        : await registerClient(
            fetchImpl,
            server.registrationEndpoint,
            { clientName: config.clientName, redirectUri: callback.redirectUri, scope: config.scope },
            net,
          );
  } catch (error) {
    callback.close();
    throw error;
  }

  const url = new URL(server.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', callback.redirectUri);
  url.searchParams.set('scope', config.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', pkce.challenge);
  url.searchParams.set('code_challenge_method', pkce.method);
  url.searchParams.set('resource', config.resource);

  const completion = callback.result.then(async ({ code }) => {
    const tokens = await exchangeCode(
      fetchImpl,
      server.tokenEndpoint,
      { clientId, code, verifier: pkce.verifier, redirectUri: callback.redirectUri },
      { ...net, now },
    );
    return { server, clientId, redirectUri: callback.redirectUri, port: callback.port, tokens };
  });
  completion.catch(() => {});

  return {
    authorizeUrl: url.href,
    expiresAt: now() + config.authTimeoutMs,
    completion,
    cancel: callback.cancel,
  };
}
