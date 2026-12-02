import { randomUUID } from 'node:crypto';
import { AiqichaAuthError, describeError } from './errors.js';
import { discoverServer } from './discovery.js';
import { startAuthorization } from './authorize.js';
import { refreshTokens, revokeToken } from './tokens.js';
import { nextTokenRef } from './vault.js';

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 300_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const CLEANUP_BATCH_SIZE = 16;
const REFRESH_DEFERRED = Symbol('refresh-deferred');
const NO_CHANGE = Symbol('no-change');

export function createConnection({ config, vault, fetchImpl, registerMcp, openUrl, log, now = Date.now }) {
  const net = { timeoutMs: config.requestTimeoutMs, now };
  const cleanupLeaseMs = Math.max(net.timeoutMs * 4, 1);
  const cleanupHeartbeatMs = Math.max(Math.floor(cleanupLeaseMs / 3), 1);
  const refreshSkew = config.refreshSkewSec * 1000;
  const authorizeLeaseMs = config.authTimeoutMs + net.timeoutMs * 4;
  let requestController = new AbortController();
  let state = 'disconnected';
  let expiresAt;
  let scope;
  let lastError;
  let pending;
  let pendingRevision;
  let starting;
  let disconnecting;
  let disconnectCount = 0;
  let activeDisconnects = 0;
  const refreshAt = (grant) => Math.min(grant.expiresAt, grant.refreshAt ?? grant.expiresAt - refreshSkew);
  const canSynchronize = (version) => !disposed && activeDisconnects === 0 && disconnectCount === version;
  let unregisterMcp;
  let attachedRef;
  let refreshTimer;
  let cleanupTimer;
  let retryCount = 0;
  let disposed = false;
  let synchronization = Promise.resolve();
  let restorePending = false;

  function requestOptions(signal = requestController.signal) {
    return { ...net, signal };
  }

  function clearTimer() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }

  function clearCleanupTimer() {
    clearTimeout(cleanupTimer);
    cleanupTimer = undefined;
  }

  function scheduleCleanupRetry(delay = RETRY_BASE_MS) {
    if (!disposed && cleanupTimer === undefined) {
      cleanupTimer = setTimeout(() => {
        cleanupTimer = undefined;
        void restore();
      }, Math.min(Math.max(delay, 0), MAX_TIMER_MS));
      cleanupTimer.unref?.();
    }
  }

  function detachMcp() {
    unregisterMcp?.();
    unregisterMcp = undefined;
    attachedRef = undefined;
  }

  function scheduleRefresh(delayMs) {
    clearTimer();
    if (!disposed) {
      refreshTimer = setTimeout(() => void restore(), Math.min(Math.max(delayMs, 0), MAX_TIMER_MS));
      refreshTimer.unref?.();
    }
  }

  function markDisconnected(nextState) {
    clearTimer();
    detachMcp();
    state = nextState;
    expiresAt = undefined;
    scope = undefined;
    retryCount = 0;
  }

  function markConnected(grant, ref) {
    if (attachedRef !== ref || unregisterMcp === undefined) {
      detachMcp();
      unregisterMcp = registerMcp(ref);
      attachedRef = ref;
    }
    state = pending === undefined ? 'connected' : 'pending';
    expiresAt = grant.expiresAt;
    scope = grant.scope;
    lastError = undefined;
    retryCount = 0;
    scheduleRefresh(refreshAt(grant) - now());
  }

  function tokenFields(tokens, tokenRef = nextTokenRef(vault.shared ? undefined : config.tokenRef)) {
    const remaining = tokens.expiresAt - now();
    return {
      refreshAt: tokens.expiresAt - Math.min(refreshSkew, remaining / 2),
      accessToken: tokens.accessToken,
      tokenRef,
    };
  }

  function retireRefs(grant) {
    return [...new Set([...(grant?.retiredRefs ?? []), ...(grant?.tokenRef ? [grant.tokenRef] : [])])];
  }

  async function cleanRetiredRefs(grant, preserveRefs = new Set()) {
    const retiredRefs = (grant?.retiredRefs ?? []).filter((ref) => !preserveRefs.has(ref));
    const cleared = [];
    for (const ref of retiredRefs) {
      if (await clearReference(ref)) {
        cleared.push(ref);
      }
    }
    if (cleared.length > 0) {
      await vault.updateGrant((current) => {
        if (current?.retiredRefs?.some((ref) => cleared.includes(ref))) {
          const remaining = current.retiredRefs.filter((ref) => !cleared.includes(ref));
          return remaining.length === 0
            ? { ...current, retiredRefs: undefined }
            : { ...current, retiredRefs: remaining };
        }
        return undefined;
      });
    }
    return cleared.length === retiredRefs.length;
  }

  async function revokeGrant(grant, serverCache, signal = requestController.signal) {
    const revocation = grant?.token === undefined ? revocationFor(grant) : grant;
    if (revocation === undefined) {
      return false;
    }
    try {
      let server;
      if (serverCache?.has(revocation.issuer)) {
        server = await serverCache.get(revocation.issuer);
      } else {
        const discovery = discoverServer(fetchImpl, revocation.issuer, requestOptions(signal));
        serverCache?.set(revocation.issuer, discovery);
        server = await discovery;
      }
      return await revokeToken(fetchImpl, server.revocationEndpoint, revocation, requestOptions(signal));
    } catch {
      return false;
    }
  }

  function revocationFor(grant) {
    const token = grant?.refreshToken ?? grant?.accessToken;
    if (!token || !grant?.issuer || !grant?.clientId) {
      return undefined;
    }
    return {
      issuer: grant.issuer,
      clientId: grant.clientId,
      token,
      hint: grant.refreshToken ? 'refresh_token' : 'access_token',
    };
  }

  function mergeCleanup(currentCleanup, references, revocations) {
    if (currentCleanup === undefined && references.length === 0 && revocations.length === 0) {
      return undefined;
    }
    const cleanup = currentCleanup ?? { references: [], revocations: [] };
    const cleanupReferences = [...new Set([
      ...cleanup.references,
      ...references,
    ])];
    const revocationByToken = new Map([
      ...cleanup.revocations,
      ...revocations,
    ].map((item) => [item.token, item]));
    const cleanupRevocations = [...revocationByToken.values()];
    const referencesUnchanged = cleanup.references.length === cleanupReferences.length
      && cleanup.references.every((ref, index) => ref === cleanupReferences[index]);
    const revocationsUnchanged = cleanup.revocations.length === cleanupRevocations.length
      && cleanup.revocations.every((item, index) => (
        item.token === cleanupRevocations[index].token
        && item.issuer === cleanupRevocations[index].issuer
        && item.clientId === cleanupRevocations[index].clientId
        && item.hint === cleanupRevocations[index].hint
      ));
    if (referencesUnchanged && revocationsUnchanged) {
      return NO_CHANGE;
    }
    return {
      ...cleanup,
      references: cleanupReferences,
      revocations: cleanupRevocations,
    };
  }

  function mergeCleanupOrKeep(currentCleanup, references, revocations) {
    const cleanup = mergeCleanup(currentCleanup, references, revocations);
    return cleanup === NO_CHANGE ? currentCleanup : cleanup;
  }

  async function queueCleanup(references, revocations) {
    if (references.length === 0 && revocations.length === 0) {
      return true;
    }
    const queued = await vault.updateGrant((current) => {
      if (current === undefined) {
        return undefined;
      }
      const cleanup = mergeCleanup(current.cleanup, references, revocations);
      if (cleanup === NO_CHANGE) {
        return undefined;
      }
      return {
        ...current,
        cleanup,
      };
    });
    if (queued !== undefined) {
      scheduleCleanupRetry();
    }
    return queued !== undefined;
  }

  async function cleanupOrQueue(references, revocations) {
    if (await queueCleanup(references, revocations)) {
      await cleanPending();
      return;
    }
    for (const ref of references) {
      await clearReference(ref);
    }
    for (const revocation of revocations) {
      await revokeGrant(revocation);
    }
  }

  async function cleanPending(owner = randomUUID()) {
    const claimed = await vault.updateGrant((current) => {
      const cleanup = current?.cleanup;
      if (cleanup === undefined) {
        return undefined;
      }
      if (cleanup.owner === owner || Math.max(cleanup.leaseUntil ?? 0, cleanup.retryAt ?? 0) <= now()) {
        return {
          ...current,
          cleanup: { ...cleanup, owner, leaseUntil: now() + cleanupLeaseMs },
        };
      }
      return undefined;
    });
    if (claimed?.cleanup === undefined) {
      clearCleanupTimer();
      return { claimed: true, referencesCleared: true, revoked: true };
    }
    if (claimed.cleanup.owner !== owner) {
      const { leaseUntil = 0, retryAt = 0 } = claimed.cleanup;
      scheduleCleanupRetry(Math.max(leaseUntil, retryAt) - now());
      return { claimed: false, referencesCleared: false, revoked: false };
    }

    const { references, revocations } = claimed.cleanup;
    const batchReferences = references.slice(0, CLEANUP_BATCH_SIZE);
    const batchRevocations = revocations.slice(
      0,
      Math.max(CLEANUP_BATCH_SIZE - batchReferences.length, 0),
    );
    const serverCache = new Map();
    const cleared = [];
    const revoked = [];
    let activeOperation;
    let ownerLost = false;
    let heartbeatBusy = false;

    const renewLease = async () => {
      try {
        const current = await vault.updateGrant((record) => {
          if (
            record?.cleanup?.owner !== owner
            || (record.cleanup.leaseUntil ?? 0) <= now()
          ) {
            return undefined;
          }
          return {
            ...record,
            cleanup: {
              ...record.cleanup,
              leaseUntil: now() + cleanupLeaseMs,
            },
          };
        });
        return current?.cleanup?.owner === owner
          && current.cleanup.leaseUntil > now();
      } catch {
        log?.warn?.('爱企查清理租约续期失败');
        return false;
      }
    };

    const heartbeat = setInterval(() => {
      if (activeOperation === undefined || ownerLost || heartbeatBusy) {
        return;
      }
      const operation = activeOperation;
      heartbeatBusy = true;
      void renewLease()
        .then((owned) => {
          if (!owned && activeOperation === operation) {
            ownerLost = true;
            operation.abort();
          }
        })
        .catch(() => {
          if (activeOperation === operation) {
            ownerLost = true;
            operation.abort();
          }
        })
        .finally(() => {
          heartbeatBusy = false;
        });
    }, cleanupHeartbeatMs);
    heartbeat.unref?.();

    const runOperation = async (operation) => {
      if (ownerLost || !await renewLease()) {
        ownerLost = true;
        return { owned: false, succeeded: false };
      }
      const controller = new AbortController();
      activeOperation = controller;
      try {
        const signal = AbortSignal.any([requestController.signal, controller.signal]);
        const succeeded = await operation(signal);
        const owned = !ownerLost && await renewLease();
        if (!owned) {
          ownerLost = true;
          controller.abort();
        }
        return { owned, succeeded: owned && succeeded };
      } catch {
        const owned = !ownerLost && await renewLease();
        if (!owned) {
          ownerLost = true;
        }
        return { owned, succeeded: false };
      } finally {
        if (activeOperation === controller) {
          activeOperation = undefined;
        }
      }
    };

    const acknowledge = async (reference, token) => {
      let acknowledged = false;
      try {
        const current = await vault.updateGrant((record) => {
          if (
            record?.cleanup?.owner !== owner
            || (record.cleanup.leaseUntil ?? 0) <= now()
          ) {
            return undefined;
          }
          const remainingReferences = reference === undefined
            ? record.cleanup.references
            : record.cleanup.references.filter((item) => item !== reference);
          const remainingRevocations = token === undefined
            ? record.cleanup.revocations
            : record.cleanup.revocations.filter((item) => item.token !== token);
          acknowledged = true;
          if (remainingReferences.length === 0 && remainingRevocations.length === 0) {
            return { ...record, cleanup: undefined };
          }
          return {
            ...record,
            cleanup: {
              ...record.cleanup,
              leaseUntil: now() + cleanupLeaseMs,
              references: remainingReferences,
              revocations: remainingRevocations,
            },
          };
        });
        return acknowledged && (
          current?.cleanup === undefined
          || current.cleanup.owner === owner
        );
      } catch {
        log?.warn?.('爱企查清理任务状态更新失败');
        return false;
      }
    };

    try {
      for (const ref of batchReferences) {
        const result = await runOperation((signal) => clearReference(ref, signal));
        if (!result.owned) {
          break;
        }
        if (result.succeeded && await acknowledge(ref, undefined)) {
          cleared.push(ref);
        }
      }
      if (!ownerLost) {
        for (const revocation of batchRevocations) {
          const result = await runOperation((signal) => revokeGrant(revocation, serverCache, signal));
          if (!result.owned) {
            break;
          }
          if (result.succeeded && await acknowledge(undefined, revocation.token)) {
            revoked.push(revocation.token);
          }
        }
      }
    } finally {
      clearInterval(heartbeat);
    }

    let finished;
    try {
      finished = await vault.updateGrant((current) => {
        if (current?.cleanup?.owner !== owner || (current.cleanup.leaseUntil ?? 0) <= now()) {
          return undefined;
        }
        if (current.cleanup.references.length === 0 && current.cleanup.revocations.length === 0) {
          return { ...current, cleanup: undefined };
        }
        const retryDelay = Math.min((current.cleanup.retryDelay ?? RETRY_BASE_MS / 2) * 2, RETRY_MAX_MS);
        return {
          ...current,
          cleanup: {
            ...current.cleanup,
            leaseUntil: 0,
            retryAt: now() + retryDelay,
            retryDelay,
          },
        };
      });
      if (finished?.cleanup === undefined) {
        clearCleanupTimer();
      } else {
        const { leaseUntil = 0, retryAt = 0 } = finished.cleanup;
        scheduleCleanupRetry(Math.max(leaseUntil, retryAt) - now());
      }
    } catch {
      log?.warn?.('爱企查清理任务最终状态写入失败');
      scheduleCleanupRetry();
    }
    const completed = finished !== undefined
      && (finished.cleanup === undefined || finished.cleanup.owner === owner);
    return {
      claimed: completed && !ownerLost,
      referencesCleared: completed && !ownerLost && cleared.length === references.length,
      revoked: completed && !ownerLost && revoked.length === revocations.length,
    };
  }

  async function clearReference(ref, signal) {
    try {
      if (ref === undefined || signal?.aborted) {
        return false;
      }
      await vault.clearAccessToken(ref);
      return !signal?.aborted;
    } catch {
      log?.warn?.('爱企查访问令牌引用清理失败');
      return false;
    }
  }

  async function releaseRefreshLease(owner) {
    await vault.updateGrant((current) => {
      if (current?.refreshing?.owner !== owner) {
        return undefined;
      }
      const { refreshing, ...grant } = current;
      return grant;
    });
  }

  async function renewRefreshLease(owner) {
    const renewed = await vault.updateGrant((current) => {
      if (current?.refreshing?.owner !== owner) {
        return undefined;
      }
      return {
        ...current,
        refreshing: {
          ...current.refreshing,
          leaseUntil: now() + net.timeoutMs * 3,
        },
      };
    });
    return renewed?.refreshing?.owner === owner;
  }

  async function deferRefresh() {
    const current = await vault.readGrant();
    const remaining = (current?.refreshing?.leaseUntil ?? 0) - now();
    if (remaining > 0) {
      scheduleRefresh(remaining);
    } else if (current?.refreshToken && current.issuer === config.issuer) {
      scheduleRefresh(RETRY_BASE_MS);
    }
    return REFRESH_DEFERRED;
  }

  async function refresh(version) {
    const owner = randomUUID();
    let tokens;
    let previousGrant;
    let rejected;
    let grant;
    let committed = false;
    let rejectedGrant = false;
    const claimed = await vault.updateGrant((current) => {
      if (!canSynchronize(version) || !current?.refreshToken || current.issuer !== config.issuer) {
        return undefined;
      }
      if (current.refreshing?.leaseUntil > now() || refreshAt(current) > now()) {
        return undefined;
      }
      previousGrant = current;
      return {
        ...current,
        refreshing: {
          owner,
          leaseUntil: now() + net.timeoutMs * 3,
        },
      };
    });
    if (claimed?.refreshing?.owner !== owner) {
      if (claimed?.refreshToken && claimed.issuer === config.issuer) {
        return deferRefresh();
      }
      return undefined;
    }

    try {
      const request = requestOptions();
      const server = await discoverServer(fetchImpl, previousGrant.issuer, request);
      if (!await renewRefreshLease(owner)) {
        return deferRefresh();
      }
      tokens = await refreshTokens(
        fetchImpl,
        server.tokenEndpoint,
        { clientId: previousGrant.clientId, refreshToken: previousGrant.refreshToken },
        request,
      );
    } catch (error) {
      if (!(error instanceof AiqichaAuthError) || error.code !== 'grant_revoked') {
        try {
          await releaseRefreshLease(owner);
        } catch {
          // 租约会在超时后自动释放。
        }
        throw error;
      }
      rejected = error;
    }

    if (tokens !== undefined) {
      // 刷新只更换令牌值；授权引用保持不变，避免重新注册 MCP 服务。
      const fields = tokenFields(tokens, previousGrant.tokenRef);
      const issuedRevocation = revocationFor({ ...previousGrant, ...tokens });
      if (!await renewRefreshLease(owner)) {
        await cleanupOrQueue([], issuedRevocation ? [issuedRevocation] : []);
        return deferRefresh();
      }
      const updated = await vault.updateGrant((current) => {
        if (current?.refreshing?.owner !== owner || !canSynchronize(version)) {
          return undefined;
        }
        committed = true;
        const { refreshing, ...grantWithoutLease } = current;
        return {
          ...grantWithoutLease,
          retiredRefs: current.retiredRefs,
          ...fields,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          scope: tokens.scope ?? current.scope,
        };
      });
      grant = updated;
      if (!committed) {
        await cleanupOrQueue([], issuedRevocation ? [issuedRevocation] : []);
        return canSynchronize(version) ? deferRefresh() : undefined;
      }
    }

    if (rejected !== undefined) {
      const updated = await vault.updateGrant((current) => {
        if (current?.refreshing?.owner !== owner || !canSynchronize(version)) {
          return undefined;
        }
        rejectedGrant = true;
        const { accessToken, tokenRef, refreshToken, refreshing, ...identity } = current;
        return {
          ...identity,
          retiredRefs: retireRefs(current),
          expiresAt: 0,
          refreshAt: 0,
        };
      });
      grant = updated;
      if (!rejectedGrant) {
        return canSynchronize(version) ? deferRefresh() : undefined;
      }
      await cleanRetiredRefs(grant);
      lastError = describeError(rejected);
      log?.warn?.(`爱企查授权已失效，需要重新连接：${lastError.code}`);
    }
    return grant;
  }

  async function synchronize(version) {
    if (!canSynchronize(version)) {
      return;
    }
    let grant = await vault.readGrant();
    if (!canSynchronize(version)) {
      return;
    }
    if (grant?.cleanup !== undefined) {
      try {
        await cleanPending();
      } catch (error) {
        scheduleCleanupRetry();
        throw error;
      }
      if (!canSynchronize(version)) {
        return;
      }
      grant = await vault.readGrant();
      if (!canSynchronize(version)) {
        return;
      }
    }
    if (pending !== undefined && grant?.revision !== pendingRevision) {
      pending.cancel();
      pending = undefined;
    }
    if (grant?.disconnected) {
      if (pending === undefined) {
        markDisconnected('disconnected');
      }
      return;
    }
    if (grant?.refreshToken && grant.issuer === config.issuer && refreshAt(grant) <= now()) {
      const refreshed = await refresh(version);
      if (refreshed === REFRESH_DEFERRED) {
        return;
      }
      grant = refreshed;
    }
    if (!canSynchronize(version)) {
      return;
    }
    if (grant?.issuer !== config.issuer) {
      if (pending === undefined) {
        markDisconnected('disconnected');
      }
      return;
    }
    if (!grant.refreshToken) {
      if (pending === undefined) {
        markDisconnected('reauth-required');
      }
      return;
    }

    const ref = grant.tokenRef;
    let published = false;
    try {
      for (;;) {
        if (await vault.readAccessToken(ref) !== grant.accessToken) {
          if (!published && !canSynchronize(version)) {
            return;
          }
          await vault.publishAccessToken(grant.accessToken, ref);
          published = true;
        }
        const current = await vault.readGrant();
        // 重新授权使用新引用，迟到的写入只清理旧引用，不触碰新账号。
        if (current?.tokenRef !== ref) {
          if (!await clearReference(ref)) {
            await queueCleanup([ref], []);
          }
          return;
        }
        if (current.accessToken === grant.accessToken) {
          grant = current;
          break;
        }
        // 刷新复用引用，迟到的写入必须修正为最新值。已写入时即使卸载也要完成修正。
        // set 与 modifyRecord 在 credentials-local 共用队列，不能在互斥回调内嵌套 set。
        grant = current;
      }
      if (grant.publicationPending) {
        await vault.updateGrant((current) => {
          if (current?.tokenRef !== ref || current.accessToken !== grant.accessToken || !current.publicationPending) {
            return undefined;
          }
          const { publicationPending, ...repaired } = current;
          return repaired;
        });
      }
    } catch (error) {
      if (published) {
        // 卸载后的补写失败也留下恢复责任，并通知仍在运行的共享插件接手。
        log?.warn?.('爱企查访问令牌引用修正未完成，需要重新同步');
        try {
          await vault.updateGrant((current) => (current?.tokenRef === ref
            ? { ...current, publicationPending: true }
            : undefined));
        } catch {
          log?.warn?.('爱企查访问令牌引用待发布标记保存失败');
        }
      }
      throw error;
    }
    if (canSynchronize(version)) {
      markConnected(grant, ref);
      await cleanRetiredRefs(grant, new Set([ref]));
    }
  }

  function restore() {
    if (restorePending) {
      return synchronization;
    }
    restorePending = true;
    const version = disconnectCount;
    synchronization = synchronization.then(async () => {
      restorePending = false;
      await synchronize(version);
    }).catch((error) => {
      restorePending = false;
      if (!canSynchronize(version)) {
        return;
      }
      lastError = describeError(error);
      retryCount += 1;
      log?.warn?.(`爱企查授权同步失败，稍后重试：${lastError.code}`);
      if (cleanupTimer === undefined) {
        scheduleRefresh(Math.min(RETRY_BASE_MS * 2 ** (retryCount - 1), RETRY_MAX_MS));
      }
    });
    return synchronization;
  }

  function status() {
    return {
      state,
      expiresAt,
      scope,
      lastError,
      pending: pending === undefined ? undefined : { authorizeUrl: pending.authorizeUrl, expiresAt: pending.expiresAt },
    };
  }

  async function finishAuthorization(flow, grantBefore, version, leaseOwner) {
    try {
      const { server, clientId, redirectUri, port, tokens } = await flow.completion;
      const grant = {
        issuer: server.issuer,
        clientId,
        redirectUri,
        port,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope ?? config.scope,
        ...tokenFields(tokens),
      };
      grant.revision = randomUUID();
      let previousGrant;
      const result = await vault.updateGrant((current) => {
        if (pending !== flow || !canSynchronize(version) || current?.revision !== grantBefore?.revision) {
          return undefined;
        }
        pendingRevision = grant.revision;
        previousGrant = current;
        return { ...grant, retiredRefs: retireRefs(current), cleanup: current?.cleanup };
      });
      if (result?.revision === grant.revision) {
        const previousRevocation = revocationFor(previousGrant);
        if (previousRevocation !== undefined && !await revokeGrant(previousRevocation)) {
          await queueCleanup([], [previousRevocation]);
        }
      } else {
        const revocation = revocationFor(grant);
        await cleanupOrQueue([], revocation === undefined ? [] : [revocation]);
      }
      if (pending === flow) {
        pending = undefined;
        await restore();
        if (state === 'connected') {
          log?.info?.('爱企查授权完成');
        }
      }
    } catch (error) {
      if (pending !== flow) {
        return;
      }
      pending = undefined;
      await restore();
      if (!(error instanceof AiqichaAuthError) || error.code !== 'authorization_cancelled') {
        lastError = describeError(error);
        log?.warn?.(`爱企查授权未完成：${lastError.code}`);
      }
    } finally {
      if (leaseOwner !== undefined) {
        try {
          await vault.releaseAuthorization(leaseOwner);
        } catch {
          // 租约到期后自动失效。
        }
      }
    }
  }

  async function begin({ force = false, auto = false } = {}) {
    if (pending !== undefined) {
      return status();
    }
    if (starting !== undefined) {
      return starting;
    }
    const disconnectVersion = disconnectCount;
    starting = (async () => {
      let leaseOwner;
      try {
        await restore();
        if (disposed || disconnectCount !== disconnectVersion || (state === 'connected' && !force)) {
          return status();
        }
        // 共享授权下同一 profile 只应有一个授权流程在跑。手动连接也登记租约，
        // 避免随后激活的插件重复弹授权页；但租约被别人持有时不阻断手动连接，
        // 否则上一个进程异常退出留下的租约会把用户唯一的恢复手段堵住。
        if (vault.shared) {
          const owner = randomUUID();
          if (await vault.claimAuthorization(owner, authorizeLeaseMs)) {
            leaseOwner = owner;
          } else if (auto && !force) {
            log?.info?.('同一账号下已有爱企查授权正在进行，跳过本次自动授权');
            return status();
          }
        }
        const grant = await vault.readGrant();
        const flow = await startAuthorization({ fetchImpl, config, grant, now, signal: requestController.signal });
        const current = await vault.readGrant();
        if (disposed || disconnectCount !== disconnectVersion || current?.revision !== grant?.revision) {
          flow.cancel();
          await restore();
          return status();
        }
        pendingRevision = grant?.revision;
        pending = flow;
        state = 'pending';
        lastError = undefined;
        void finishAuthorization(flow, grant, disconnectVersion, leaseOwner);
        leaseOwner = undefined;
        if (openUrl !== undefined) {
          try {
            openUrl(flow.authorizeUrl);
          } catch {
            // 用户仍可以手动打开授权地址。
          }
        }
        return status();
      } finally {
        if (leaseOwner !== undefined) {
          try {
            await vault.releaseAuthorization(leaseOwner);
          } catch {
            // 租约到期后自动失效。
          }
        }
        starting = undefined;
      }
    })();
    return starting;
  }

  /** 插件激活时自动发起一次授权；共享授权下由租约保证同一 profile 只发起一次。 */
  function autoConnect() {
    return begin({ auto: true });
  }

  async function disconnect() {
    if (disconnecting !== undefined) {
      return disconnecting;
    }
    disconnectCount += 1;
    activeDisconnects += 1;
    disconnecting = (async () => {
      const flow = pending;
      pending = undefined;
      flow?.cancel();
      markDisconnected('disconnected');
      lastError = undefined;
      const cleanupOwner = randomUUID();
      const marked = await vault.updateGrant((current) => {
        if (current === undefined || current.disconnected) {
          return undefined;
        }
        const revocation = revocationFor(current);
        let cleanup = mergeCleanupOrKeep(
          current.cleanup,
          retireRefs(current),
          revocation === undefined ? [] : [revocation],
        );
        if (cleanup && Math.max(cleanup.leaseUntil ?? 0, cleanup.retryAt ?? 0) <= now()) {
          cleanup = { ...cleanup, owner: cleanupOwner, leaseUntil: now() + cleanupLeaseMs };
        }
        return { revision: randomUUID(), disconnected: true, cleanup };
      });
      return marked?.cleanup === undefined
        ? { claimed: true, referencesCleared: true, revoked: true }
        : cleanPending(cleanupOwner);
    })();
    try {
      return await disconnecting;
    } finally {
      activeDisconnects -= 1;
      disconnecting = undefined;
    }
  }

  function dispose() {
    disposed = true;
    requestController.abort();
    pending?.cancel();
    pending = undefined;
    clearTimer();
    clearCleanupTimer();
    detachMcp();
  }

  return { restore, begin, autoConnect, status, disconnect, dispose };
}
