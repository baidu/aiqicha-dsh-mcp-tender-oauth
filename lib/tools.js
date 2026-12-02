import { PRODUCT, TOOL_NAMES } from './constants.js';
import { loadOptional } from './optional.js';

/**
 * 把插件参数/输出规格整理成 JSON Schema（兜底实现用）。
 * 规格里写在属性上的 `required: true` 要提到对象层。
 */
function normalizeObjectSchema(spec) {
  if (spec === undefined || spec === null || spec.type !== 'object') {
    return spec;
  }
  const required = new Set(Array.isArray(spec.required) ? spec.required : []);
  const properties = {};
  for (const [key, value] of Object.entries(spec.properties ?? {})) {
    const { required: isRequired, ...rest } = value ?? {};
    properties[key] = rest;
    if (isRequired === true) {
      required.add(key);
    }
  }
  return {
    ...spec,
    properties,
    ...(required.size === 0 ? {} : { required: [...required] }),
  };
}

/**
 * 工具参数：本文件的写法是「属性名 -> 规格」的简表，兜底实现要把它包成
 * `{ type: 'object', properties }`；已经是完整 object schema 的原样整理。
 */
function parametersToJsonSchema(parameters = {}) {
  if (parameters.type === 'object') {
    return normalizeObjectSchema(parameters);
  }
  return normalizeObjectSchema({ type: 'object', properties: parameters, additionalProperties: false });
}

/** schemastery 不可用时的 `defineTool` 等价实现，产出的对象形状与宿主一致。 */
function localDefineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: parametersToJsonSchema(options.parameters ?? {}),
    output: {
      schema: normalizeObjectSchema(options.output?.schema),
      render: options.output?.render,
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    async execute(args, exec) {
      return options.execute(args ?? {}, exec);
    },
  };
}

/**
 * `defineTool` 来自 `@deepseek-ai/dsh-tools`（peer 依赖）。插件目录没装依赖时
 * 静态 import 会让整个插件加载失败，所以这里惰性加载并退回本地实现：
 * 有依赖时行为完全不变，没有依赖时工具照样能注册。
 */
const defineTool = await loadOptional({
  specifier: '@deepseek-ai/dsh-tools',
  pick: (module) => (typeof module.defineTool === 'function' ? module.defineTool : undefined),
  fallback: localDefineTool,
  reason: '工具改用本地等价定义注册',
});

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
