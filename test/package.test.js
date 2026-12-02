import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('lib 的运行时代码不静态导入外部包', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const libDir = join(root, 'lib');
  const files = (await readdir(libDir)).filter((file) => file.endsWith('.js'));

  for (const file of files) {
    const source = await readFile(join(libDir, file), 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('.') || specifier.startsWith('node:'),
        `${file} 静态导入了外部包 ${specifier}：缺 node_modules 时整个插件会加载失败，应改为惰性 import 加本地兜底`,
      );
    }
  }

  // 外部包只允许通过 await import() 惰性加载，npm 装不上也不能让插件加载失败。
  assert.deepEqual(pkg.dependencies ?? {}, {}, '运行时依赖不得放进 dependencies');
  assert.equal(
    pkg.optionalDependencies?.['@deepseek-ai/schemastery'],
    '~3.18.4',
    'schemastery 应为 optionalDependency，缺失时降级为无配置校验',
  );
});
