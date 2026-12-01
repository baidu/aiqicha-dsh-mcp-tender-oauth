import { spawn } from 'node:child_process';
import { Config } from './config.js';
import { PLUGIN_NAME } from './constants.js';
import { createConnection } from './connection.js';
import { createPluginVault, isSharedConfig, usesSharedDefaults } from './vault.js';
import { buildTools } from './tools.js';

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

export function apply(ctx, config) {
  const logger = ctx.logger;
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
}
