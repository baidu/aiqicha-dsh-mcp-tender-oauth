import { defineTool } from '@deepseek-ai/dsh-tools';
import { PRODUCT, TOOL_NAMES } from './constants.js';

const STATE_TEXT = {
  disconnected: `尚未连接${PRODUCT.label}。`,
  pending: '正在等待你在浏览器里完成授权。',
  connected: `已连接${PRODUCT.label}，可以直接使用 ${PRODUCT.summary}相关工具。`,
  'reauth-required': '授权已失效，需要重新连接。',
};

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    state: { type: 'string', required: true, enum: Object.keys(STATE_TEXT) },
    message: { type: 'string', required: true },
    authorizeUrl: { type: 'string' },
    expiresAt: { type: 'string' },
    scope: { type: 'string' },
    error: { type: 'string' },
  },
};

const render = (_args, value) => [{ type: 'text', text: value.message }];

function toView(snapshot, shared) {
  let message = STATE_TEXT[snapshot.state];
  const view = { state: snapshot.state };
  if (snapshot.pending !== undefined) {
    view.authorizeUrl = snapshot.pending.authorizeUrl;
    message += `请打开这个地址完成授权：${snapshot.pending.authorizeUrl} 。完成后再查询连接状态。`;
    if (shared) {
      message += '本次授权适用于当前 DSH profile 的爱企查·企业工商、法律专家和招投标。';
    }
  }
  if (snapshot.expiresAt !== undefined) {
    view.expiresAt = new Date(snapshot.expiresAt).toISOString();
  }
  if (snapshot.scope !== undefined) {
    view.scope = snapshot.scope;
  }
  if (snapshot.lastError !== undefined) {
    view.error = snapshot.lastError.message;
    message += `最近一次错误：${snapshot.lastError.message}`;
  }
  return { ...view, message };
}

/**
 * 三个对话内工具：发起连接、查看状态、断开连接。
 * @param {ReturnType<typeof import('./connection.js').createConnection>} connection
 */
export function buildTools(connection, shared = false) {
  const connectedProducts = shared ? '当前 DSH profile 的爱企查·企业工商、法律专家和招投标' : PRODUCT.label;
  return [
    defineTool({
      name: TOOL_NAMES.connect,
      description:
        `连接${PRODUCT.label}（${PRODUCT.summary}）。会生成授权地址并尝试在浏览器中打开，用户在浏览器登录并同意后即完成连接，期间不要重复调用。` +
        '已经连接时不会重新授权，除非 force 为 true。',
      parameters: {
        force: { type: 'boolean', description: '已连接时是否仍然重新授权，默认 false。' },
      },
      output: { schema: OUTPUT_SCHEMA, render },
      async execute(args) {
        return toView(await connection.begin({ force: args.force === true }), shared);
      },
    }),
    defineTool({
      name: TOOL_NAMES.status,
      description: `查看${PRODUCT.label}的连接状态：未连接、等待授权、已连接或需要重新授权。`,
      parameters: {},
      output: { schema: OUTPUT_SCHEMA, render },
      async execute() {
        return toView(connection.status(), shared);
      },
    }),
    defineTool({
      name: TOOL_NAMES.disconnect,
      description: `断开${connectedProducts}。撤销服务端授权并清除本机保存的令牌，之后需要重新授权。`,
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            revoked: { type: 'boolean', required: true },
            referencesCleared: { type: 'boolean', required: true },
            message: { type: 'string', required: true },
          },
        },
        render,
      },
      async execute() {
        const { revoked, referencesCleared } = await connection.disconnect();
        let message;
        if (revoked && referencesCleared) {
          message = `已断开${connectedProducts}，服务端授权已撤销，本机凭据已清除。`;
        } else if (revoked) {
          message = `已断开${connectedProducts}，服务端授权已撤销，但本机凭据清理未完成。`;
        } else if (referencesCleared) {
          message = `已断开${connectedProducts}，本机凭据已清除，服务端授权未能确认撤销。`;
        } else {
          message = `已断开${connectedProducts}，服务端授权和本机凭据清理均未完成。`;
        }
        return { revoked, referencesCleared, message };
      },
    }),
  ];
}
