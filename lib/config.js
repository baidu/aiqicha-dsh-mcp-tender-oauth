import z from '@deepseek-ai/schemastery';
import { DEFAULTS } from './constants.js';

/** 插件配置。取值默认来自 constants.js，部署时可在 profile 的 patch 里覆盖。 */
export const Config = z.object({
  issuer: z.string().default(DEFAULTS.issuer).description('OAuth 授权服务地址'),
  resource: z.string().default(DEFAULTS.resource).description('受保护的 MCP 端点'),
  clientName: z.string().default(DEFAULTS.clientName).description('动态注册时自报的客户端名'),
  scope: z.string().default(DEFAULTS.scope).description('申请的权限范围'),
  serverName: z.string().default(DEFAULTS.serverName).description('注册到 MCP 管理器的服务名'),
  tokenRef: z.string().default(DEFAULTS.tokenRef).description('独立授权访问令牌的凭据引用前缀'),
  callbackPort: z.number().min(0).max(65535).default(DEFAULTS.callbackPort)
    .description('本机回调端口，0 优先沿用上次端口，否则随机，非零使用独立授权'),
  openBrowser: z.boolean().default(true).description('发起授权时是否尝试自动打开浏览器'),
  authTimeoutMs: z.number().min(10000).default(300000).description('等待用户完成授权的最长时间（毫秒）'),
  refreshSkewSec: z.number().min(0).default(120).description('访问令牌到期前多少秒开始刷新'),
  requestTimeoutMs: z.number().min(1000).default(15000).description('单次网络请求的超时（毫秒）'),
});
