import { createServer } from 'node:http';
import { AiqichaAuthError } from './errors.js';

export const CALLBACK_PATH = '/callback';

function page(title, message) {
  const safe = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safe(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;color:#222">
<h2>${safe(title)}</h2><p>${safe(message)}</p></body></html>`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve(server.address().port);
    });
  });
}

/**
 * 在本机回环地址上等待一次授权回调。
 * 只接受 GET /callback；state 不符的请求直接拒绝并继续等待，不会消耗这次授权。
 * @param {{ port?: number, expectedState: string, timeoutMs: number }} options
 * @returns {Promise<{ port: number, redirectUri: string, result: Promise<{ code: string }>, close: () => void }>}
 */
export async function startCallbackServer({ port = 0, expectedState, timeoutMs }) {
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  result.catch(() => {});

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reply = (status, title, message) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page(title, message));
    };
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      reply(404, '地址不存在', '这里只用于接收爱企查的授权结果。');
      return;
    }
    if (url.searchParams.get('state') !== expectedState) {
      reply(400, '授权请求无效', '请回到应用重新发起授权。');
      return;
    }
    const denied = url.searchParams.get('error');
    if (denied !== null) {
      reply(200, '授权未完成', '你已取消授权或授权被拒绝，可以关闭此页面。');
      settle.reject(new AiqichaAuthError('authorization_denied', `授权被拒绝：${denied}`));
      return;
    }
    const code = url.searchParams.get('code');
    if (code === null || code === '') {
      reply(400, '授权请求无效', '回调中缺少授权码。');
      return;
    }
    reply(200, '授权成功', '已连接爱企查，可以关闭此页面回到应用。');
    settle.resolve({ code });
  });

  let boundPort;
  try {
    boundPort = await listen(server, port);
  } catch (error) {
    if (port === 0 || error?.code !== 'EADDRINUSE') {
      throw new AiqichaAuthError('callback_listen_failed', '无法启动本机回调监听', { cause: error });
    }
    boundPort = await listen(server, 0);
  }

  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };
  const timer = setTimeout(() => {
    settle.reject(new AiqichaAuthError('authorization_timeout', '等待授权超时，请重新发起'));
  }, timeoutMs);
  timer.unref();
  result.then(close, close);

  const cancel = () => settle.reject(new AiqichaAuthError('authorization_cancelled', '授权已取消'));

  return { port: boundPort, redirectUri: `http://127.0.0.1:${boundPort}${CALLBACK_PATH}`, result, close, cancel };
}
