// 通过 `node --import` 加载：把 `@deepseek-ai/*` 解析到导出形态不对的假模块，
// 模拟依赖升级改了 API、包损坏等「装上了但用不了」的情况。
import { register } from 'node:module';

const stubs = {
  '@deepseek-ai/schemastery': 'export default {};',
  '@deepseek-ai/dsh-tools': 'export const defineTool = 42;',
  '@deepseek-ai/dsh-credentials': 'export const credentialKey = null;',
};

const hooks = `
const stubs = ${JSON.stringify(stubs)};
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(stubs, specifier)) {
    return { url: 'stub:' + specifier, shortCircuit: true };
  }
  if (specifier.startsWith('@deepseek-ai/')) {
    const error = new Error('Cannot find package ' + specifier);
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith('stub:')) {
    return { format: 'module', shortCircuit: true, source: stubs[url.slice('stub:'.length)] };
  }
  return next(url, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(hooks)}`);
