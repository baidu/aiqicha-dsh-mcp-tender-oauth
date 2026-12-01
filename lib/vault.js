import { createHash, randomUUID } from 'node:crypto';
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials';
import { DEFAULTS, PLUGIN_NAME } from './constants.js';

const SHARED_FIELDS = [
  'issuer',
  'resource',
  'clientName',
  'scope',
  'tokenRef',
  'callbackPort',
];

export function usesSharedDefaults(config) {
  return SHARED_FIELDS.every((field) => config[field] === DEFAULTS[field]);
}

export function isSharedConfig(config, profileName) {
  return typeof profileName === 'string' && profileName.length > 0 && usesSharedDefaults(config);
}

export function createPluginVault(credentials, config, profileName) {
  const shared = isSharedConfig(config, profileName);
  if (shared) {
    const profileKey = createHash('sha256').update(profileName).digest('hex');
    return createVault({ credentials, pluginName: 'aiqicha-dsh-mcp', grantId: `profile-${profileKey}`, shared });
  }
  const identity = JSON.stringify([profileName ?? null, ...SHARED_FIELDS.map((field) => config[field])]);
  const configKey = createHash('sha256').update(identity).digest('hex');
  return createVault({ credentials, pluginName: PLUGIN_NAME, grantId: `${DEFAULTS.grantId}-${configKey}` });
}

export function nextTokenRef(prefix = 'AIQICHA_DSH_MCP') {
  return `${prefix}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
}

const SCHEMA_VERSION = 1;

function omitUndefinedFields(value) {
  if (Array.isArray(value)) {
    return value.map(omitUndefinedFields);
  }
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .map(([key, field]) => [key, omitUndefinedFields(field)]));
}

function grantRecord(grant) {
  // credentials-local 校验原始 payload，值为 undefined 的可选字段必须省略。
  return { kind: 'grant', payload: omitUndefinedFields({ v: SCHEMA_VERSION, ...grant }) };
}

/**
 * 凭据存取。刷新令牌与客户端信息放在凭据提供方的 grant 记录里，
 * 访问令牌单独以引用名写入，供 mcpManager 的请求头 `${credential:REF}` 取用。
 */
export function createVault({ credentials, pluginName, grantId, shared = false }) {
  const key = credentialKey(pluginName, grantId);

  function parse(record) {
    if (record === undefined || record.kind !== 'grant') {
      return undefined;
    }
    const payload = record.payload;
    if (payload?.v !== SCHEMA_VERSION) {
      return undefined;
    }
    return payload;
  }

  return {
    key,
    shared,

    /** 读取授权记录；记录不存在或格式不识别时返回 undefined。 */
    async readGrant() {
      return parse(await credentials.readRecord(key));
    },

    /** 整体写入授权记录。 */
    async saveGrant(grant) {
      await credentials.modifyRecord(key, async () => grantRecord(grant));
    },

    /**
     * 在互斥区内读改写。mutate 拿到当前记录内容，返回新内容；返回 undefined 表示不改。
     * 刷新令牌必须走这里，避免多进程同时刷新时互相覆盖。
     */
    async updateGrant(mutate) {
      const record = await credentials.modifyRecord(key, async (current) => {
        const next = await mutate(parse(current));
        return next === undefined ? undefined : grantRecord(next);
      });
      return parse(record);
    },

    async readAccessToken(tokenRef) {
      const resolved = await credentials.resolve(credentialRef(tokenRef));
      return resolved?.value;
    },

    async publishAccessToken(token, tokenRef) {
      await credentials.set(credentialRef(tokenRef), token);
    },

    async clearAccessToken(tokenRef) {
      await credentials.unset(credentialRef(tokenRef));
    },
  };
}
