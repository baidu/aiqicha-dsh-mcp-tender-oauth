import { spawn } from 'node:child_process';
import { Config, resolveConfig } from './config.js';
import { PLUGIN_NAME } from './constants.js';
import { createConnection } from './connection.js';
import { createPluginVault, isSharedConfig, usesSharedDefaults } from './vault.js';
import { buildTools } from './tools.js';
import { degradationNotices } from './optional.js';

export const name = PLUGIN_NAME;
export const inject = ['tools', 'credentials', 'mcpManager'];
export { Config };

/** 用系统默认程序打开授权地址。参数以数组传入，不经过 shell。 */
function openInBrowser(url) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

export function apply(ctx, rawConfig) {
  // schema 不可用（缺 schemastery）时宿主不做校验，rawConfig 可能是 undefined 或不完整。
  const config = resolveConfig(rawConfig);
  const logger = ctx.logger;
  // 可选依赖降级不影响插件可用，但必须让用户看见，否则配置校验静默失效无法排查。
  for (const notice of degradationNotices()) {
    logger?.warn?.(notice);
  }
  const profileName = ctx.get?.('profileContext', false)?.name;
  if (usesSharedDefaults(config) && !isSharedConfig(config, profileName)) {
    logger?.warn?.('爱企查共享授权不可用：宿主未提供 profile identity');
  }
  const vault = createPluginVault(ctx.credentials, config, profileName);
  const connection = createConnection({
    config,
    vault,
    fetchImpl: globalThis.fetch,
    log: { info: (text) => logger?.info?.(text), warn: (text) => logger?.warn?.(text) },
    openUrl: config.openBrowser ? openInBrowser : undefined,
    registerMcp: (ref) =>
      ctx.mcpManager.register(config.serverName, {
        transport: 'streamable-http',
        url: config.resource,
        headers: { Authorization: `Bearer \${credential:${ref}}` },
      }),
  });

  for (const tool of buildTools(connection, vault.shared)) {
    ctx.tools.register(tool);
  }
  if (vault.shared) {
    ctx.on('credentials/record-updated', (key) => {
      if (key === vault.key) {
        void connection.restore();
      }
    });
  }
  ctx.effect(() => () => connection.dispose());
  void connection.restore();

  // 与企查查插件的 autoConnectOnActivate 对齐：插件激活时若还没有有效授权，
  // 立即发起一次 OAuth 并打开第三方授权页。不阻塞 apply，工具照常注册。
  if (config.autoConnect) {
    void connection
      .autoConnect()
      .then((snapshot) => {
        if (snapshot.state === 'pending') {
          logger?.info?.(`爱企查授权地址：${snapshot.pending?.authorizeUrl}`);
        }
      })
      .catch((error) => logger?.warn?.(`自动发起爱企查授权失败：${error?.message ?? error}`));
  }
}
