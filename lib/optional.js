/**
 * 可选依赖的惰性加载。插件以「克隆即用」为目标：没装依赖、依赖版本不兼容、
 * 包损坏或导出形态变化，都只能降级到本地等价实现，绝不能让插件加载失败。
 *
 * 降级原因记在这里，由 `apply()` 通过宿主 logger 告知用户，避免静默降级。
 */
const notices = [];

export function recordDegradation(text) {
  if (!notices.includes(text)) {
    notices.push(text);
  }
}

/** 本次进程里发生过的降级说明，顺序与发生顺序一致。 */
export function degradationNotices() {
  return [...notices];
}

/**
 * 取可选依赖的一个导出。`pick` 返回 `undefined` 视为导出形态不符合预期，
 * 与加载失败一样降级到 `fallback`；只有「包不存在」属于预期情况，不记录说明。
 */
export async function loadOptional({ specifier, pick, fallback, reason }) {
  try {
    const picked = pick(await import(specifier));
    if (picked !== undefined) {
      return picked;
    }
    recordDegradation(`${specifier} 的导出与预期不符，${reason}`);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') {
      recordDegradation(`${specifier} 加载失败（${error?.message ?? error}），${reason}`);
    }
  }
  return fallback;
}
