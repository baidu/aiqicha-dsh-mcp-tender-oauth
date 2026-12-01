// 业务相关的默认值集中在这里，其余模块不含任何具体服务地址。
// 企业工商、法律专家插件与本插件结构相同，只替换这个文件里的取值。

export const PLUGIN_NAME = 'aiqicha-dsh-mcp-tender-oauth';

export const DEFAULTS = Object.freeze({
  /** OAuth 授权服务地址，元数据从 {issuer}/.well-known/oauth-authorization-server 读取。 */
  issuer: 'https://agent.aiqicha.com',
  /** 受保护的 MCP 端点（招投标）。 */
  resource: 'https://agent.aiqicha.com/mcp/aqc-tender',
  /** 动态注册时自报的客户端名，服务端按它匹配母接入方。 */
  clientName: 'DeepSeek Harness - 爱企查 MCP',
  scope: 'mcp',
  /** 注册到 mcpManager 的服务名，模型可见工具名形如 mcp__aiqicha_tender__<tool>。 */
  serverName: 'aiqicha_tender',
  /** 独立授权访问令牌的凭据引用前缀。 */
  tokenRef: 'AIQICHA_TENDER_MCP_ACCESS_TOKEN',
  /** 本机回调端口，0 优先沿用上次端口，否则随机。 */
  callbackPort: 0,
  /** 授权记录（刷新令牌等）在凭据提供方中的 id 段。 */
  grantId: 'aqc-tender',
});

export const TOOL_NAMES = Object.freeze({
  connect: 'aiqicha_tender_connect',
  status: 'aiqicha_tender_status',
  disconnect: 'aiqicha_tender_disconnect',
});

/** 面向用户和模型的产品称呼，用于工具描述与提示文案。 */
export const PRODUCT = Object.freeze({
  label: '爱企查·招投标',
  summary: '招标、中标、采购意向与拟在建标讯的检索，公告详情，以及企业的招投标记录查询',
});
