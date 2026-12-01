/** 插件内可预期失败的统一类型。message 不得包含令牌、授权码或 client_secret。 */
export class AiqichaAuthError extends Error {
  /**
   * @param {string} code 稳定的机器可读码，如 discovery_failed、state_mismatch。
   * @param {string} message 面向使用者的中文说明。
   * @param {{ cause?: unknown, detail?: Record<string, unknown> }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AiqichaAuthError';
    this.code = code;
    this.detail = options.detail;
  }
}

/** 取出可以安全展示的错误摘要。 */
export function describeError(error) {
  if (error instanceof AiqichaAuthError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    return { code: 'unexpected', message: error.message };
  }
  return { code: 'unexpected', message: String(error) };
}
