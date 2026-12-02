import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const url = (path) => new URL(path, import.meta.url).href;

// 子进程里替换 @deepseek-ai/* 的解析结果，验证依赖缺失或形态不对时插件仍能加载并注册工具。
const script = `
import { apply, Config } from ${JSON.stringify(url('../lib/index.js'))};
import { CONFIG_DEFAULTS, resolveConfig } from ${JSON.stringify(url('../lib/config.js'))};
import { createFakeCredentials, createFakeMcp } from ${JSON.stringify(url('./helpers.js'))};

const tools = new Map();
const effects = [];
const warnings = [];
apply({
  tools: { register: (tool) => tools.set(tool.name, tool) },
  credentials: createFakeCredentials(),
  mcpManager: createFakeMcp(),
  logger: { warn: (text) => warnings.push(text), info: () => {} },
  on: () => {},
  get: () => ({ name: 'web' }),
  effect: (setup) => effects.push(setup()),
}, { autoConnect: false, openBrowser: false });
const statusTool = [...tools.values()].find((tool) => tool.name.endsWith('_status'));
const status = await statusTool.execute({}, {});
effects.forEach((dispose) => dispose());
console.log(JSON.stringify({
  configType: typeof Config,
  tools: [...tools.keys()],
  state: status.state,
  warnings,
  defaults: resolveConfig(undefined),
  expected: CONFIG_DEFAULTS,
  override: resolveConfig({ autoConnect: false, issuer: undefined }),
}));
`;

async function load(loader) {
  const { stdout } = await run(process.execPath, [
    '--import', fileURLToPath(url(loader)),
    '--input-type=module',
    '--eval', script,
  ], { timeout: 20000 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

test('没有 @deepseek-ai/* 依赖时插件照常加载并注册工具', async () => {
  const { TOOL_NAMES } = await import('../lib/constants.js');
  const result = await load('./no-deps-loader.js');

  assert.equal(result.configType, 'undefined');
  assert.deepEqual(result.tools.sort(), Object.values(TOOL_NAMES).sort());
  assert.equal(result.state, 'disconnected');
  assert.deepEqual(result.warnings, [], '缺依赖是预期场景，不应告警');
  assert.deepEqual(result.defaults, result.expected);
  assert.equal(result.override.autoConnect, false);
  assert.equal(result.override.issuer, result.expected.issuer);
});

test('@deepseek-ai/* 导出形态不符时降级并告警，插件仍可用', async () => {
  const { TOOL_NAMES } = await import('../lib/constants.js');
  const result = await load('./bad-deps-loader.js');

  assert.equal(result.configType, 'undefined');
  assert.deepEqual(result.tools.sort(), Object.values(TOOL_NAMES).sort());
  assert.equal(result.state, 'disconnected');
  assert.deepEqual(result.defaults, result.expected);
  for (const specifier of ['schemastery', 'dsh-tools', 'dsh-credentials']) {
    assert.ok(
      result.warnings.some((text) => text.includes(specifier)),
      `应就 ${specifier} 的降级给出告警，实际：${JSON.stringify(result.warnings)}`,
    );
  }
});
