import { webcrypto } from 'node:crypto';

const cryptoApi = globalThis.crypto || webcrypto;
const defaultGitHubOrigin = 'https://api.github.com';
const apiVersion = '2022-11-28';
const maxBatchFiles = 12;
const maxBatchBytes = 24 * 1024 * 1024;
const shaPattern = /^[a-f0-9]{40}$/u;
const encoder = new TextEncoder();

export class GitHubError extends Error {
  constructor(operation, status, detail) {
    const reason = [status ? `HTTP ${status}` : '', detail || ''].filter(Boolean).join('：');
    super(reason ? `GitHub ${operation}失败（${reason}）。` : `GitHub ${operation}失败。`);
    this.status = status;
  }
}

const keepFilePath = 'data/.hub-keep';
const keepFileBytes = encoder.encode('Agent Atelier Hub data directory\n');

export function isDataFile(path) {
  return typeof path === 'string' && path.startsWith('data/') && !path.endsWith('.tmp') &&
    path !== keepFilePath &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\\0]/u.test(part));
}

function base64(bytes) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  const chunks = [];
  const chunkSize = 16383; // A multiple of three avoids padding in the middle.
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
  }
  return chunks.join('');
}

async function gitBlobSha(bytes) {
  const prefix = encoder.encode(`blob ${bytes.length}\0`);
  const content = new Uint8Array(prefix.length + bytes.length);
  content.set(prefix);
  content.set(bytes, prefix.length);
  const digest = new Uint8Array(await cryptoApi.subtle.digest('SHA-1', content));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function checkedSha(value, operation) {
  if (!shaPattern.test(value ?? '')) throw new GitHubError(operation);
  return value;
}

async function readBytes(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new Error('GitHub 文件超出同步大小限制。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function encodeContentPath(filePath) {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

const defaultMaxRetries = 3;
const maxAllowedRetries = 10;
const defaultRetryDelayMs = 600;
const maxRetryDelayMs = 5000;
const retryableStatuses = new Set([429, 500, 502, 503, 504, 520, 522, 524]);

export function normalizeSyncRetries(value, fallback = defaultMaxRetries) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(maxAllowedRetries, Math.trunc(num)));
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export class GitHubSync {
  #token;
  #repoPath;
  #reference;
  #origin;
  #fetch;
  #retryDelayMs;
  #scopedExpectedHead = undefined;

  constructor(env = {}, options = {}) {
    this.repo = (env.GITHUB_SYNC_REPO ?? '').trim();
    this.branch = (env.GITHUB_SYNC_BRANCH ?? 'main').trim() || 'main';
    this.#token = (env.GITHUB_TOKEN ?? '').trim();
    this.#origin = (options.origin || env.GITHUB_API_ORIGIN || defaultGitHubOrigin).replace(/\/+$/, '');
    // IMPORTANT: Never call globalThis.fetch as a method on `this` (`this.#fetch(...)`),
    // because Cloudflare Workers (`workerd`) rejects non-global `this` with `TypeError: Illegal invocation`.
    this.#fetch = typeof options.fetch === 'function'
      ? options.fetch
      : ((input, init) => globalThis.fetch(input, init));
    this.maxRetries = normalizeSyncRetries(options.maxRetries ?? env.SYNC_RETRIES ?? env.GITHUB_SYNC_RETRIES, defaultMaxRetries);
    this.#retryDelayMs = Math.max(0, Math.min(maxRetryDelayMs, Number(options.retryDelayMs ?? defaultRetryDelayMs) || 0));
    this.enabled = Boolean(this.repo && this.branch && this.#token);
    this.driver = 'github';
    this.label = (options.label || env.SYNC_LABEL || 'GitHub 私库').trim() || 'GitHub 私库';
    this.digestAlgorithm = 'git-sha1';
    this.target = this.enabled ? `github:${this.repo}@${this.branch}` : 'github:unconfigured';
    this.displayTarget = this.repo ? `${this.repo} (${this.branch})` : '未配置仓库';

    if (this.repo && !/^[\w.-]+\/[\w.-]+$/u.test(this.repo)) {
      throw new Error('GitHub 同步仓库配置无效，格式应为 owner/repo。');
    }
    const branchParts = this.branch.split('/');
    if (branchParts.some(part => !part || part === '.' || part === '..')) {
      throw new Error('GitHub 同步分支配置无效。');
    }
    this.#repoPath = '/repos/' + this.repo.split('/').map(encodeURIComponent).join('/');
    this.#reference = 'heads/' + branchParts.map(encodeURIComponent).join('/');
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
      repo: this.repo || null,
      branch: this.branch || '',
    };
  }

  async #request(path, operation, options = {}) {
    if (!this.enabled) throw new Error('GitHub 同步缺少仓库或令牌配置。');
    const { method = 'GET', body, accept = 'application/vnd.github+json' } = options;
    const totalAttempts = 1 + this.maxRetries;
    const doFetch = this.#fetch;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      let request;
      try {
        request = new Request(this.#origin + this.#repoPath + path, {
          method,
          headers: {
            Authorization: 'Bearer ' + this.#token,
            Accept: accept,
            'User-Agent': 'agent-atelier-hub',
            'X-GitHub-Api-Version': apiVersion,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        const message = String(error?.message || '');
        const detail = /timeout|AbortSignal/i.test(message) ? '无法建立请求超时控制' :
          /redirect/i.test(message) ? '重定向设置无效' :
          /header/i.test(message) ? '请求头无效' : '无法创建请求';
        throw new GitHubError(operation, undefined, detail);
      }

      let response;
      try {
        response = await doFetch(request);
      } catch (error) {
        const message = String(error?.message || '');
        const detail = request.signal.aborted ? '连接超时' :
          /illegal invocation/i.test(message) ? '运行环境 fetch 调用异常' :
          /request context|different request|different io/i.test(message) ? '请求上下文已结束' :
          /subrequest/i.test(message) ? '子请求数量超限' : '上游连接失败';
        const isLast = attempt >= totalAttempts - 1;
        if (!isLast && !/subrequest|request context|different request|different io/i.test(message)) {
          const delay = Math.min(maxRetryDelayMs, this.#retryDelayMs * (2 ** attempt));
          if (delay > 0) await sleepMs(delay);
          continue;
        }
        const retryNote = attempt > 0 ? `，已自动重试 ${attempt} 次` : '';
        throw new GitHubError(operation, undefined, `${detail}${retryNote}`);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const isLast = attempt >= totalAttempts - 1;
        if (!isLast && retryableStatuses.has(response.status)) {
          const delay = Math.min(maxRetryDelayMs, this.#retryDelayMs * (2 ** attempt));
          if (delay > 0) await sleepMs(delay);
          continue;
        }
        const retryNote = attempt > 0 ? `已自动重试 ${attempt} 次` : '';
        throw new GitHubError(operation, response.status, retryNote);
      }
      return response;
    }
  }

  async #json(path, operation, options) {
    const response = await this.#request(path, operation, options);
    try {
      return await response.json();
    } catch {
      throw new GitHubError(operation, undefined, '返回内容无法解析');
    }
  }

  async #verifyPrivateRepo() {
    // Always re-verify repository visibility against GitHub API on every inspect/write batch
    // and fail-closed whenever metadata is missing, ambiguous, public, or non-private (e.g. Enterprise internal).
    const repoInfo = await this.#json('', '验证私有仓库');
    const visibility = typeof repoInfo?.visibility === 'string' ? repoInfo.visibility.trim().toLowerCase() : null;
    if (visibility && visibility !== 'private') {
      throw new GitHubError(
        '校验私有仓库',
        403,
        `检测到目标仓库可见性为 ${repoInfo.visibility}（非 Private 私有库），已为保护群聊隐私拒绝同步；请改用私有（Private）仓库`,
      );
    }
    if (!repoInfo || typeof repoInfo !== 'object' || repoInfo.private !== true) {
      if (repoInfo?.private === false) {
        throw new GitHubError(
          '校验私有仓库',
          403,
          '检测到目标仓库为公开仓库（Public），已为保护群聊隐私拒绝同步；请改用私有（Private）仓库',
        );
      }
      throw new GitHubError(
        '校验私有仓库',
        403,
        '无法确认目标仓库为私有（Private）仓库，已拒绝同步以防隐私泄漏',
      );
    }
    if (repoInfo.permissions && repoInfo.permissions.push === false) {
      throw new GitHubError('验证仓库写入权限', 403, '令牌缺少 Contents 写入权限');
    }
    return repoInfo;
  }

  async #classifyMissingRef(refStatus) {
    // 1. Verify repository existence, private visibility (fail-closed), and token permission first.
    const repoInfo = await this.#verifyPrivateRepo();
    const defaultBranch = repoInfo?.default_branch || 'main';

    // 2. HTTP 409 on /git/ref explicitly indicates a 0-commit empty repository.
    if (refStatus === 409) {
      return { emptyRepo: true, head: null, root: null, files: [], defaultBranch };
    }

    // 3. HTTP 404 on /git/ref can be either a 0-commit repo OR a typo in GITHUB_SYNC_BRANCH.
    // Check whether the repository already has any branch/commit.
    const branches = await this.#json('/branches?per_page=1', '检查仓库分支');
    if (Array.isArray(branches) && branches.length === 0) {
      return { emptyRepo: true, head: null, root: null, files: [], defaultBranch };
    }

    throw new GitHubError(
      '定位同步分支',
      404,
      `分支 "${this.branch}" 不存在（仓库默认分支为 "${defaultBranch}"），请检查 GITHUB_SYNC_BRANCH 配置`
    );
  }

  async #snapshot() {
    let reference;
    try {
      reference = await this.#json('/git/ref/' + this.#reference, '读取分支');
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) {
        return this.#classifyMissingRef(error.status);
      }
      throw error;
    }

    if (!shaPattern.test(reference?.object?.sha ?? '')) {
      throw new GitHubError('读取分支', undefined, '返回内容缺少有效提交');
    }
    const head = reference.object.sha;
    const commit = await this.#json('/git/commits/' + head, '读取提交');
    const root = checkedSha(commit.tree?.sha, '读取提交');
    const tree = await this.#json('/git/trees/' + root, '读取仓库目录');
    if (tree.truncated || !Array.isArray(tree.tree)) throw new GitHubError('读取仓库目录');
    const nonDataEntries = tree.tree
      .filter(item => item.path !== 'data' && item.sha && item.mode && item.type)
      .map(item => ({ path: item.path, mode: item.mode, type: item.type, sha: item.sha }));
    const dataDir = tree.tree.find(item => item.path === 'data' && item.type === 'tree');
    if (!dataDir) return { emptyRepo: false, head, root, nonDataEntries, files: [] };

    const dataSha = checkedSha(dataDir.sha, '读取数据目录');
    const dataTree = await this.#json('/git/trees/' + dataSha + '?recursive=1', '读取数据目录');
    if (dataTree.truncated || !Array.isArray(dataTree.tree)) {
      throw new Error('GitHub 数据目录读取不完整，无法安全完成同步。');
    }
    const files = dataTree.tree
      .filter(item => item.type === 'blob' && (item.mode === '100644' || item.mode === '100755'))
      .map(item => ({ path: 'data/' + item.path, sha: checkedSha(item.sha, '读取数据目录'), size: item.size, mode: item.mode }))
      .filter(file => isDataFile(file.path));
    return { emptyRepo: false, head, root, nonDataEntries, files };
  }

  async inspect() {
    await this.#verifyPrivateRepo();
    const snap = await this.#snapshot();
    const files = snap.files.map(({ path, sha, size }) => ({ path, sha, size }));
    const hasGroups = files.some(file => /^data\/groups\/[^/]+\/meta\.json$/u.test(file.path));
    const hasAccounts = files.some(file => file.path === 'data/accounts.json');
    return {
      emptyRepo: snap.emptyRepo,
      hasGroups,
      hasAccounts,
      hasData: hasGroups || hasAccounts,
      head: snap.head || null,
      files,
    };
  }

  async listFiles() {
    return (await this.#snapshot()).files.map(({ path, sha, size }) => ({ path, sha, size }));
  }

  async readFile(shaOrRef) {
    const sha = (typeof shaOrRef === 'object' && shaOrRef !== null) ? shaOrRef.sha : shaOrRef;
    checkedSha(sha, '读取文件');
    const response = await this.#request('/git/blobs/' + sha, '读取文件', {
      accept: 'application/vnd.github.raw+json',
    });
    return readBytes(response, maxBatchBytes);
  }

  async #bootstrapEmptyBranch(firstPath, contentBytes) {
    // GitHub Git Data API cannot create trees/commits on a 0-commit repository;
    // the Contents API creates the initial commit and branch atomically.
    const bootstrapPath = firstPath || 'data/.hub-initialized';
    const bootstrapBytes = contentBytes ?? encoder.encode('Agent Atelier Hub data repository\n');
    await this.#json('/contents/' + encodeContentPath(bootstrapPath), '初始化空私库', {
      method: 'PUT',
      body: {
        message: 'Initialize Agent Atelier Hub data repository',
        content: base64(bootstrapBytes),
        branch: this.branch,
      },
    });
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

  async pushFiles(files, options = {}) {
    if (!Array.isArray(files) || files.length > maxBatchFiles) {
      throw new Error(`单次 GitHub 同步最多可处理 ${maxBatchFiles} 个文件。`);
    }
    if (files.length === 0) return { changed: 0, uploaded: 0, deleted: 0 };
    await this.#verifyPrivateRepo();

    const expectedHead = options && Object.prototype.hasOwnProperty.call(options, 'expectedHead')
      ? options.expectedHead
      : this.#scopedExpectedHead;
    const hasExpectedHead = expectedHead !== undefined;

    const desired = new Map();
    let size = 0;
    for (const { path, bytes } of files) {
      if (!isDataFile(path) || desired.has(path)) throw new Error('GitHub 同步文件路径无效或重复。');
      const content = typeof bytes === 'string' ? encoder.encode(bytes) : bytes;
      if (content !== null && !(content instanceof Uint8Array)) throw new Error('GitHub 同步文件格式无效。');
      size += content?.length ?? 0;
      if (size > maxBatchBytes) throw new Error('单次 GitHub 同步文件总大小超出限制。');
      desired.set(path, { content, sha: content === null ? null : await gitBlobSha(content) });
    }

    let uploaded = 0;
    let bootstrapped = 0;
    const uploadedBlobs = new Set();
    let snapshot = await this.#snapshot();
    if (hasExpectedHead && (snapshot.head || null) !== (expectedHead || null)) {
      throw Object.assign(
        new GitHubError('校验远端提交版本', 409, '远端分支已出现新提交，请刷新冲突摘要后重新确认'),
        { code: 'remote_head_changed', remoteHead: snapshot.head || null },
      );
    }
    if (snapshot.emptyRepo) {
      const firstUpload = [...desired.entries()].find(([, entry]) => entry.content !== null);
      if (!firstUpload) return { changed: 0, uploaded: 0, deleted: 0 };
      const [firstPath, firstEntry] = firstUpload;
      await this.#bootstrapEmptyBranch(firstPath, firstEntry.content);
      uploaded += 1;
      bootstrapped = 1;
      uploadedBlobs.add(firstEntry.sha);
      snapshot = await this.#snapshot();
      if (snapshot.emptyRepo) {
        throw new GitHubError('初始化空私库', undefined, '分支创建后仍无法读取');
      }
      if (desired.size === 1) {
        return { changed: 1, uploaded, deleted: 0, head: snapshot.head };
      }
    }

    for (let attempt = 0; ; attempt++) {
      const existing = new Map(snapshot.files.map(file => [file.path, file]));
      const knownBlobs = new Set(snapshot.files.map(file => file.sha));
      const changes = [];
      let deletedCount = 0;
      for (const [path, { content, sha }] of desired) {
        const old = existing.get(path);
        if (sha === (old?.sha ?? null)) continue;
        if (sha === null) {
          if (!old) continue;
          changes.push({ path, mode: old.mode ?? '100644', type: 'blob', sha: null });
          deletedCount++;
          continue;
        }
        if (!knownBlobs.has(sha) && !uploadedBlobs.has(sha)) {
          const uploadedBlob = await this.#json('/git/blobs', '上传文件', {
            method: 'POST', body: { content: base64(content), encoding: 'base64' },
          });
          if (uploadedBlob.sha !== sha) throw new GitHubError('校验已上传文件');
          uploadedBlobs.add(sha);
          uploaded++;
        }
        changes.push({ path, mode: old?.mode ?? '100644', type: 'blob', sha });
      }
      if (changes.length === 0) return { changed: bootstrapped, uploaded, deleted: 0, head: snapshot.head };

      let treePayload;
      if (deletedCount > 0) {
        // Rebuild the root tree without base_tree so deleting all files under nested directories
        // (including dissolving the last group) never hits GitHub's empty-tree / base_tree 404 edge case.
        const nextFiles = new Map(existing);
        for (const change of changes) {
          if (change.sha === null) nextFiles.delete(change.path);
          else nextFiles.set(change.path, change);
        }
        const rebuilt = [
          ...(snapshot.nonDataEntries || []),
          ...[...nextFiles.values()].map(({ path: p, mode, sha }) => ({
            path: p, mode: mode || '100644', type: 'blob', sha,
          })),
        ];
        if (rebuilt.length === 0) {
          const keepSha = await gitBlobSha(keepFileBytes);
          const uploadedKeep = await this.#json('/git/blobs', '上传占位文件', {
            method: 'POST', body: { content: base64(keepFileBytes), encoding: 'base64' },
          });
          if (uploadedKeep.sha !== keepSha) throw new GitHubError('校验占位文件');
          rebuilt.push({ path: keepFilePath, mode: '100644', type: 'blob', sha: keepSha });
        }
        treePayload = { tree: rebuilt };
      } else {
        treePayload = { base_tree: snapshot.root, tree: changes };
      }

      const tree = await this.#json('/git/trees', '更新数据目录', {
        method: 'POST', body: treePayload,
      });
      const commit = await this.#json('/git/commits', '创建同步提交', {
        method: 'POST',
        body: {
          message: 'Sync Agent Atelier Hub data',
          tree: checkedSha(tree.sha, '更新数据目录'),
          parents: [snapshot.head],
        },
      });
      const nextHead = checkedSha(commit.sha, '创建同步提交');
      try {
        await this.#json('/git/refs/' + this.#reference, '保存同步提交', {
          method: 'PATCH', body: { sha: nextHead, force: false },
        });
        return { changed: changes.length + bootstrapped, uploaded, deleted: deletedCount, head: nextHead };
      } catch (error) {
        if (hasExpectedHead) {
          if ([409, 422].includes(error.status)) {
            throw Object.assign(
              new GitHubError('保存同步提交', 409, '提交前远端分支已出现新提交，旧确认已失效'),
              { code: 'remote_head_changed' },
            );
          }
          throw error;
        }
        if (attempt !== 0 || ![409, 422].includes(error.status)) throw error;
        await this.#verifyPrivateRepo();
        const latest = await this.#snapshot();
        if (latest.head === snapshot.head) throw error;
        snapshot = latest;
      }
    }
  }
}
