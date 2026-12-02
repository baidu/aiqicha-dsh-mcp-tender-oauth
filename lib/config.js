import { DEFAULTS } from './constants.js';
import { loadOptional, recordDegradation } from './optional.js';

/**
 * 运行期默认值。schema 只负责校验和设置页描述，真正生效的默认值在这里：
 * 这样即使 `@deepseek-ai/schemastery` 解析不到（插件目录没装依赖），
 * `apply()` 仍能拿到完整配置，而不是整个条目在 import 阶段就失败。
 */
export const CONFIG_DEFAULTS = Object.freeze({
  issuer: DEFAULTS.issuer,
  resource: DEFAULTS.resource,
  clientName: DEFAULTS.clientName,
  scope: DEFAULTS.scope,
  serverName: DEFAULTS.serverName,
  tokenRef: DEFAULTS.tokenRef,
  callbackPort: DEFAULTS.callbackPort,
  openBrowser: true,
  autoConnect: true,
  authTimeoutMs: 300000,
  refreshSkewSec: 120,
  requestTimeoutMs: 15000,
});

/**
 * 配置 schema。schemastery 是可选依赖：拿不到就退回 `undefined`，
 * 此时 DSH 不做配置校验、把原始 config 传进来，由 CONFIG_DEFAULTS 补齐。
 *
 * 不放在顶层静态 import 的原因：静态 import 失败会让整个插件
 * `ERR_MODULE_NOT_FOUND`，插件页只会显示「启用失败」，工具一个都注册不上。
 * 同理，建 schema 的过程也必须在保护范围内：版本升级改了导出形态时只降级，不抛错。
 */
function buildConfigSchema(z) {
  if (typeof z?.object !== 'function') {
    return undefined;
  }
  return z.object({
    issuer: z.string().default(DEFAULTS.issuer).description('OAuth 授权服务地址'),
    resource: z.string().default(DEFAULTS.resource).description('受保护的 MCP 端点'),
    clientName: z.string().default(DEFAULTS.clientName).description('动态注册时自报的客户端名'),
    scope: z.string().default(DEFAULTS.scope).description('申请的权限范围'),
    serverName: z.string().default(DEFAULTS.serverName).description('注册到 MCP 管理器的服务名'),
    tokenRef: z.string().default(DEFAULTS.tokenRef).description('独立授权访问令牌的凭据引用前缀'),
    callbackPort: z.number().min(0).max(65535).default(DEFAULTS.callbackPort)
      .description('本机回调端口，0 优先沿用上次端口，否则随机，非零使用独立授权'),
    openBrowser: z.boolean().default(true).description('发起授权时是否尝试自动打开浏览器'),
    autoConnect: z.boolean().default(true).description('插件激活时若尚未连接，自动发起授权并打开浏览器'),
    authTimeoutMs: z.number().min(10000).default(300000).description('等待用户完成授权的最长时间（毫秒）'),
    refreshSkewSec: z.number().min(0).default(120).description('访问令牌到期前多少秒开始刷新'),
    requestTimeoutMs: z.number().min(1000).default(15000).description('单次网络请求的超时（毫秒）'),
  });
}

/**
 * 有 schemastery 时是完整 schema，否则为 `undefined`（降级为纯对象配置）。
 * 缺依赖时保持 `undefined` 而不是导出普通函数：宿主会把导出的 Config 当 schema 处理。
 */
export const Config = await loadOptional({
  specifier: '@deepseek-ai/schemastery',
  pick: (module) => buildConfigSchema(module.default),
  fallback: undefined,
  reason: '设置页不做配置校验，仍按默认值加用户配置运行',
});

/**
 * 得到插件实际使用的完整配置。插件代码和测试都走这里，
 * 有没有 schemastery 结果都是「默认值 + 用户覆盖」；显式写成 `undefined` 的字段沿用默认值。
 * schema 校验本身抛错（用户填了非法值）时降级为原始配置，不连带让插件启用失败。
 */
export function resolveConfig(raw = {}) {
  const input = raw ?? {};
  let parsed = input;
  if (Config !== undefined) {
    try {
      parsed = Config(input);
    } catch (error) {
      recordDegradation(`插件配置未通过校验（${error?.message ?? error}），已按默认值运行`);
      parsed = input;
    }
  }
  const overrides = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
  return { ...CONFIG_DEFAULTS, ...overrides };
}
