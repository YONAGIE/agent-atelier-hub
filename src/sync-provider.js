/**
 * Unified Bidirectional Storage & Sync Outlet (Ports & Adapters).
 *
 * Every persistence/backup target — local folder, GitHub private repo, generic HTTP storage gateway
 * (Cloudflare R2 / S3 / Aliyun OSS / WebDAV / Postgres bridge), or custom programmatic driver —
 * plugs into Hub through this single 4-method `SyncProvider` contract:
 *   1. inspect()                          -> { emptyRepo, hasGroups, hasAccounts, hasData, head, files: [{ path, sha, size }] }
 *   2. readFile(shaOrRef, filePath?)      -> Uint8Array
 *   3. pushFiles(files, { expectedHead }) -> { changed, uploaded, deleted, head }
 *   4. withExpectedHead(expectedHead, fn) -> Promise<T>
 */

import { GitHubSync, GitHubError, isDataFile, normalizeSyncRetries } from './github-sync.js';

const encoder = new TextEncoder();
const defaultMaxRetries = 3;
const defaultRetryDelayMs = 400;
const maxRetryDelayMs = 4_000;
const maxBatchFiles = 40;
const maxBatchBytes = 24 * 1024 * 1024;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const sha256Pattern = /^[0-9a-f]{64}$/i;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function sha256HexBytes(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readStreamBytes(response, limit) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new SyncProviderError('读取远端文件', undefined, '文件大小超出单次同步限制');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export class SyncProviderError extends Error {
  constructor(operation, status, detail, driver = 'sync') {
    const parts = [operation + '失败'];
    if (status) parts.push(`HTTP ${status}`);
    if (detail) parts.push(detail);
    super(parts.join('：'));
    this.name = 'SyncProviderError';
    this.status = status;
    this.driver = driver;
  }
}

export class LocalSyncProvider {
  constructor(env = {}, options = {}) {
    this.driver = 'local';
    this.label = (options.label || env.SYNC_LABEL || '本地存储').trim() || '本地存储';
    this.target = 'local';
    this.displayTarget = '仅本地存储';
    this.digestAlgorithm = 'sha256';
    this.enabled = false;
    this.repo = null;
    this.branch = '';
    this.maxRetries = normalizeSyncRetries(options.maxRetries ?? env.SYNC_RETRIES ?? env.GITHUB_SYNC_RETRIES, defaultMaxRetries);
  }

  setMaxRetries(value) {
    this.maxRetries = normalizeSyncRetries(value, defaultMaxRetries);
    return this.maxRetries;
  }

  getDescriptor() {
    return {
      driver: this.driver,
      label: this.label,
      target: this.target,
      displayTarget: this.displayTarget,
      digestAlgorithm: this.digestAlgorithm,
      enabled: false,
      repo: null,
      branch: '',
    };
  }

  async withExpectedHead(_expectedHead, fn) {
    return fn();
  }

  async inspect() {
    return { emptyRepo: true, hasGroups: false, hasAccounts: false, hasData: false, head: null, files: [] };
  }

  async readFile() {
    throw new SyncProviderError('读取远端文件', 400, '当前为本地存储模式，未绑定远端存储出口', 'local');
  }

  async pushFiles() {
    return { changed: 0, uploaded: 0, deleted: 0, head: null };
  }
}

/**
 * Universal HTTP Remote Storage Driver (`SYNC_DRIVER=http`).
 *
 * Allows connecting Agent Atelier Hub to ANY external storage backend (Cloudflare R2, S3,
 * Aliyun OSS, Tencent COS, WebDAV gateway, PostgreSQL/MySQL, self-hosted API) by implementing
 * just 3 standard HTTP endpoints on `SYNC_HTTP_URL`:
 *   1. GET  <baseUrl>/snapshot?namespace=<ns>
 *      -> 200 JSON { head: string|null, files: [{ path: "data/...", sha: "<sha256>", size: number }] }
 *   2. GET  <baseUrl>/files?path=<encodedPath>&namespace=<ns>[&sha=<sha>]
 *      -> 200 raw bytes (application/octet-stream)
 *   3. POST <baseUrl>/commit
 *      body: { namespace, expectedHead?, changes: [{ path, op: "upsert"|"delete", sha?, contentBase64? }] }
 *      -> 200 JSON { head: string|null, changed: number, uploaded?: number, deleted?: number }
 *      -> 409 JSON { code: "remote_head_changed", remoteHead?: string|null, error?: string }
 */
export class HttpSyncProvider {
  #token;
  #endpoint;
  #namespace;
  #fetch;
  #retryDelayMs;
  #scopedExpectedHead = undefined;

  constructor(env = {}, options = {}) {
    const rawUrl = (options.endpoint ?? options.url ?? env.SYNC_HTTP_URL ?? '').trim();
    this.#endpoint = rawUrl.replace(/\/+$/, '');
    this.#token = (options.token ?? env.SYNC_HTTP_TOKEN ?? '').trim();
    this.#namespace = (options.namespace ?? env.SYNC_HTTP_NAMESPACE ?? 'default').trim() || 'default';
    this.#fetch = typeof options.fetch === 'function'
      ? options.fetch
      : ((input, init) => globalThis.fetch(input, init));
    this.maxRetries = normalizeSyncRetries(
      options.maxRetries ?? env.SYNC_RETRIES ?? env.GITHUB_SYNC_RETRIES,
      defaultMaxRetries,
    );
    this.#retryDelayMs = Math.max(0, Math.min(maxRetryDelayMs, Number(options.retryDelayMs ?? defaultRetryDelayMs) || 0));

    if (this.#endpoint) {
      let parsed;
      try {
        parsed = new URL(this.#endpoint);
      } catch {
        throw new Error('通用 HTTP 远端存储地址 SYNC_HTTP_URL 格式无效。');
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('通用 HTTP 远端存储地址仅支持 http:// 或 https:// 协议。');
      }
      if (parsed.username || parsed.password) {
        throw new Error('SYNC_HTTP_URL 不能内嵌账号密码，请改用 SYNC_HTTP_TOKEN 传递凭证。');
      }
    }

    this.driver = 'http';
    this.label = (options.label || env.SYNC_LABEL || 'HTTP 远端存储').trim() || 'HTTP 远端存储';
    this.enabled = Boolean(this.#endpoint);
    this.digestAlgorithm = 'sha256';
    this.target = this.enabled ? `http:${this.#endpoint}#${this.#namespace}` : 'http:unconfigured';
    this.displayTarget = this.enabled
      ? (this.#namespace !== 'default' ? `${this.#endpoint} (${this.#namespace})` : this.#endpoint)
      : '未配置地址';
    this.repo = null;
    this.branch = this.#namespace;
  }

  setMaxRetries(value) {
    this.maxRetries = normalizeSyncRetries(value, defaultMaxRetries);
    return this.maxRetries;
  }

  getDescriptor() {
    return {
      driver: this.driver,
      label: this.label,
      target: this.target,
      displayTarget: this.displayTarget,
      digestAlgorithm: this.digestAlgorithm,
      enabled: this.enabled,
      repo: null,
      branch: this.#namespace,
    };
  }

  async withExpectedHead(expectedHead, fn) {
    const prev = this.#scopedExpectedHead;
    this.#scopedExpectedHead = expectedHead;
    try {
      return await fn();
    } finally {
      this.#scopedExpectedHead = prev;
    }
  }

  async #request(subPath, operation, options = {}) {
    if (!this.enabled) throw new SyncProviderError(operation, 400, '未配置 SYNC_HTTP_URL', 'http');
    const { method = 'GET', body, accept = 'application/json' } = options;
    const totalAttempts = 1 + this.maxRetries;
    const doFetch = this.#fetch;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      let request;
      try {
        const headers = {
          Accept: accept,
          'User-Agent': 'agent-atelier-hub',
          'X-Hub-Sync-Protocol': '1',
          'X-Hub-Sync-Namespace': this.#namespace,
        };
        if (this.#token) headers.Authorization = 'Bearer ' + this.#token;
        if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
        request = new Request(this.#endpoint + subPath, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        throw new SyncProviderError(operation, undefined, error?.message || '无法创建请求', 'http');
      }

      let response;
      try {
        response = await doFetch(request);
      } catch (error) {
        const message = String(error?.message || '');
        const detail = request.signal.aborted ? '连接超时' : '上游远端存储连接失败';
        const isLast = attempt >= totalAttempts - 1;
        if (!isLast && !/subrequest|request context|different request|different io/i.test(message)) {
          const delay = Math.min(maxRetryDelayMs, this.#retryDelayMs * (2 ** attempt));
          if (delay > 0) await sleepMs(delay);
          continue;
        }
        const retryNote = attempt > 0 ? `，已自动重试 ${attempt} 次` : '';
        throw new SyncProviderError(operation, undefined, `${detail}${retryNote}`, 'http');
      }

      if (!response.ok) {
        const rawErr = await response.text().catch(() => '');
        let errJson = null;
        try { errJson = rawErr ? JSON.parse(rawErr) : null; } catch { errJson = null; }
        if (response.status === 409 && errJson?.code === 'remote_head_changed') {
          throw Object.assign(
            new SyncProviderError(operation, 409, errJson.error || '远端存储版本已变化，请刷新冲突摘要后重试', 'http'),
            { code: 'remote_head_changed', remoteHead: errJson.remoteHead ?? null },
          );
        }
        const isLast = attempt >= totalAttempts - 1;
        if (!isLast && retryableStatuses.has(response.status)) {
          const delay = Math.min(maxRetryDelayMs, this.#retryDelayMs * (2 ** attempt));
          if (delay > 0) await sleepMs(delay);
          continue;
        }
        const detail = errJson?.error || (attempt > 0 ? `已自动重试 ${attempt} 次` : '');
        throw new SyncProviderError(operation, response.status, detail, 'http');
      }
      return response;
    }
  }

  async inspect() {
    const qs = `?namespace=${encodeURIComponent(this.#namespace)}`;
    const response = await this.#request('/snapshot' + qs, '读取远端存储快照');
    let data;
    try {
      data = await response.json();
    } catch {
      throw new SyncProviderError('读取远端存储快照', undefined, '返回 JSON 无效', 'http');
    }
    const rawFiles = Array.isArray(data?.files) ? data.files : [];
    const files = [];
    for (const item of rawFiles) {
      if (!item || !isDataFile(item.path)) continue;
      const sha = typeof item.sha === 'string' && sha256Pattern.test(item.sha) ? item.sha.toLowerCase() : String(item.sha || '').trim();
      if (!sha) continue;
      const parsedSize = (item.size !== undefined && item.size !== null && item.size !== '')
        ? Number(item.size)
        : null;
      files.push({
        path: item.path,
        sha,
        size: (parsedSize !== null && Number.isInteger(parsedSize) && parsedSize >= 0) ? parsedSize : null,
      });
    }
    const head = data?.head ? String(data.head) : null;
    const emptyRepo = Boolean(data?.empty ?? (!head && files.length === 0));
    const hasGroups = files.some((f) => /^data\/groups\/[^/]+\/meta\.json$/u.test(f.path));
    const hasAccounts = files.some((f) => f.path === 'data/accounts.json');
    return {
      emptyRepo,
      hasGroups,
      hasAccounts,
      hasData: hasGroups || hasAccounts,
      head,
      files,
    };
  }

  async listFiles() {
    return (await this.inspect()).files;
  }

  async readFile(shaOrRef, maybePath = null) {
    const refPath = (typeof shaOrRef === 'object' && shaOrRef !== null) ? shaOrRef.path : maybePath;
    const refSha = (typeof shaOrRef === 'object' && shaOrRef !== null) ? shaOrRef.sha : shaOrRef;
    if (!refPath || !isDataFile(refPath)) {
      throw new SyncProviderError('读取远端文件', 400, '远端文件路径无效', 'http');
    }
    const params = new URLSearchParams({ path: refPath, namespace: this.#namespace });
    if (refSha) params.set('sha', String(refSha));
    const response = await this.#request(`/files?${params.toString()}`, '读取远端文件', {
      accept: 'application/octet-stream, */*',
    });
    return readStreamBytes(response, maxBatchBytes);
  }

  async pushFiles(files, options = {}) {
    if (!Array.isArray(files) || files.length > maxBatchFiles) {
      throw new SyncProviderError('推送远端存储', 400, `单次同步最多可处理 ${maxBatchFiles} 个文件`, 'http');
    }
    if (files.length === 0) return { changed: 0, uploaded: 0, deleted: 0 };

    const expectedHead = options && Object.prototype.hasOwnProperty.call(options, 'expectedHead')
      ? options.expectedHead
      : this.#scopedExpectedHead;
    const hasExpectedHead = expectedHead !== undefined;

    const seen = new Set();
    const changes = [];
    let totalBytes = 0;
    let uploaded = 0;
    let deleted = 0;

    for (const { path, bytes } of files) {
      if (!isDataFile(path) || seen.has(path)) {
        throw new SyncProviderError('推送远端存储', 400, '同步文件路径无效或重复', 'http');
      }
      seen.add(path);
      if (bytes === null) {
        changes.push({ path, op: 'delete' });
        deleted += 1;
        continue;
      }
      const content = typeof bytes === 'string' ? encoder.encode(bytes) : bytes;
      if (!(content instanceof Uint8Array)) {
        throw new SyncProviderError('推送远端存储', 400, '同步文件格式无效', 'http');
      }
      totalBytes += content.length;
      if (totalBytes > maxBatchBytes) {
        throw new SyncProviderError('推送远端存储', 413, '单次同步文件总大小超出限制', 'http');
      }
      const sha = await sha256HexBytes(content);
      changes.push({
        path,
        op: 'upsert',
        sha,
        size: content.length,
        contentBase64: bytesToBase64(content),
      });
      uploaded += 1;
    }

    const payload = {
      namespace: this.#namespace,
      changes,
      ...(hasExpectedHead ? { expectedHead: expectedHead ?? null } : {}),
    };
    const response = await this.#request('/commit', '提交远端存储变更', {
      method: 'POST',
      body: payload,
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new SyncProviderError('提交远端存储变更', undefined, '返回 JSON 无效', 'http');
    }
    return {
      changed: Number.isFinite(Number(result?.changed)) ? Number(result.changed) : changes.length,
      uploaded: Number.isFinite(Number(result?.uploaded)) ? Number(result.uploaded) : uploaded,
      deleted: Number.isFinite(Number(result?.deleted)) ? Number(result.deleted) : deleted,
      head: result?.head ? String(result.head) : null,
    };
  }
}

const driverRegistry = new Map([
  ['local', (env, options) => new LocalSyncProvider(env, options)],
  ['github', (env, options) => new GitHubSync(env, options)],
  ['http', (env, options) => new HttpSyncProvider(env, options)],
]);

export function registerSyncDriver(name, factory) {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean || !/^[a-z][a-z0-9_-]{1,31}$/.test(clean) || clean === 'auto') {
    throw new Error('存储驱动名称无效（仅支持 2~32 位小写字母、数字、下划线或短横线，且不能为 auto）。');
  }
  if (typeof factory !== 'function') {
    throw new Error('存储驱动工厂必须为函数。');
  }
  driverRegistry.set(clean, factory);
}

export function listSyncDrivers() {
  return [...driverRegistry.keys()];
}

export function validateSyncProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('自定义存储驱动对象无效。');
  }
  for (const method of ['inspect', 'readFile', 'pushFiles']) {
    if (typeof provider[method] !== 'function') {
      throw new Error(`存储驱动缺少必需方法：${method}()`);
    }
  }
  if (!provider.driver) provider.driver = 'custom';
  if (!provider.label) provider.label = `自定义存储 (${provider.driver})`;
  if (!provider.target) provider.target = `${provider.driver}:default`;
  if (!provider.displayTarget) provider.displayTarget = provider.target;
  if (!provider.digestAlgorithm) provider.digestAlgorithm = 'sha256';
  if (typeof provider.enabled !== 'boolean') provider.enabled = provider.driver !== 'local';
  if (!Number.isInteger(provider.maxRetries)) provider.maxRetries = defaultMaxRetries;
  if (typeof provider.setMaxRetries !== 'function') {
    provider.setMaxRetries = (val) => {
      provider.maxRetries = normalizeSyncRetries(val, defaultMaxRetries);
      return provider.maxRetries;
    };
  }
  if (typeof provider.withExpectedHead !== 'function') {
    provider.withExpectedHead = async (_expectedHead, fn) => fn();
  }
  if (typeof provider.getDescriptor !== 'function') {
    provider.getDescriptor = () => ({
      driver: provider.driver,
      label: provider.label,
      target: provider.target,
      displayTarget: provider.displayTarget,
      digestAlgorithm: provider.digestAlgorithm,
      enabled: Boolean(provider.enabled),
      repo: provider.repo || null,
      branch: provider.branch || '',
    });
  }
  return provider;
}

export function createSyncProvider(env = {}, options = {}) {
  if (options.syncProvider) {
    return validateSyncProvider(options.syncProvider);
  }
  const requested = String(options.driver ?? env.SYNC_DRIVER ?? 'auto').trim().toLowerCase() || 'auto';
  let chosen = requested;
  if (chosen === 'auto') {
    if ((options.endpoint || options.url || env.SYNC_HTTP_URL || '').trim()) {
      chosen = 'http';
    } else if ((env.GITHUB_SYNC_REPO || '').trim() && (env.GITHUB_TOKEN || '').trim()) {
      chosen = 'github';
    } else {
      chosen = 'local';
    }
  }
  const factory = driverRegistry.get(chosen);
  if (!factory) {
    throw new Error(`不支持的存储驱动 SYNC_DRIVER="${chosen}"，可用驱动：${listSyncDrivers().join(', ')}`);
  }
  return validateSyncProvider(factory(env, options));
}

export { GitHubSync, GitHubError, isDataFile, normalizeSyncRetries };
