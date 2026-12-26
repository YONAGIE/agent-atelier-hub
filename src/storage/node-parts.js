import fs from 'node:fs';
import {
  PARTS_PREFIX, MAX_BATCH_BYTES, isPart, partError, partPrefix, partPath, sha256,
  splitBytes, makeManifest, parseManifest, readParts,
} from './backup-parts.js';
import { dayPath } from './message-days.js';

const MAX_FILES = 12;

// The on-disk workspace and its conflict summaries always use logical files.
// Persist the physical keys separately so an interrupted upload can later be
// compacted or deleted even when startup deliberately skips remote inspection.
export class NodeBackupParts {
  constructor(paths = []) {
    this.keys = new Set(Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && isPart(p)) : []);
  }

  state(inspection) {
    const parts = inspection?.physicalFiles || this.keys;
    return parts.size ? { syncedPartPaths: [...parts.keys()] } : {};
  }

  adopt(inspection) {
    // A read-only inspection or an aborted restore must not erase the keys
    // of the last successful generation. Only the committed baseline moves.
    this.keys = new Set(inspection.physicalFiles.keys());
  }

  async inspect(provider) {
    const snapshot = await provider.inspect();
    const parts = new Map();
    const dirs = new Set();
    for (const file of snapshot.files) {
      if (dayPath.test(file.path)) {
        throw Error('该快照使用 Worker 每日消息增量备份。请用相同或更新版本的 Worker 恢复，避免遗漏增量消息。');
      }
      if (!file.path.startsWith(PARTS_PREFIX)) continue;
      if (!isPart(file.path) || parts.has(file.path)) throw partError('备份分片路径无效或重复');
      parts.set(file.path, file);
      dirs.add(file.path.slice(0, file.path.lastIndexOf('/') + 1));
    }
    const files = [];
    for (const file of snapshot.files) {
      if (file.path.startsWith(PARTS_PREFIX)) continue;
      if (parts.size && !(file.size > 1024 * 1024) && dirs.has(partPrefix(file.path))) {
        const bytes = await provider.readFile(file.sha, file.path);
        const manifest = parseManifest(file.path, bytes);
        if (manifest) {
          for (const entry of manifest.parts) {
            const part = parts.get(partPath(file.path, entry.sha256));
            if (!part || (Number.isInteger(part.size) && part.size >= 0 && part.size !== entry.size)
              || (provider.digestAlgorithm === 'sha256' && part.sha !== entry.sha256)) {
              throw partError('备份分片缺失或校验失败，已保留本地数据');
            }
          }
          const sha = provider.digestAlgorithm === 'sha256' ? manifest.sha256 : manifest.gitSha;
          files.push({ ...file, sha, size: manifest.size, manifest });
          continue;
        }
      }
      files.push(file);
    }
    return { ...snapshot, files, physicalFiles: parts };
  }

  async stage(provider, inspection, file, target) {
    if (!file.manifest) {
      const bytes = await provider.readFile(file.sha, file.path);
      if (Number.isInteger(file.size) && file.size >= 0 && bytes.byteLength !== file.size) {
        throw Error('远端文件大小不符');
      }
      // No listed parts can mean a truncated snapshot. Never install a raw
      // manifest as if it were messages.json or the original attachment.
      if (parseManifest(file.path, bytes)) throw partError('备份清单缺少对应分片，已中止恢复');
      fs.writeFileSync(target, bytes);
      return sha256(bytes);
    }
    const fd = fs.openSync(target, 'wx');
    try {
      for await (const bytes of readParts(provider, file.manifest, inspection.physicalFiles)) {
        fs.writeFileSync(fd, bytes);
      }
    } finally {
      fs.closeSync(fd);
    }
    return file.manifest.sha256; // readParts has verified both total digests.
  }

  *batches(files) {
    const publish = [];
    const obsolete = [];
    for (const file of files) {
      const keep = new Set();
      if (file.bytes?.length > MAX_BATCH_BYTES) {
        const chunks = [...splitBytes(file.bytes)];
        const manifest = makeManifest(file.path, chunks);
        let batch = [];
        let size = 0;
        for (const bytes of chunks) {
          const path = partPath(file.path, sha256(bytes));
          if (keep.has(path)) continue;
          keep.add(path);
          if (batch.length === MAX_FILES || size + bytes.length > MAX_BATCH_BYTES) {
            yield { payload: batch, checkpoint: true };
            batch = [];
            size = 0;
          }
          batch.push({ path, bytes });
          size += bytes.length;
        }
        if (batch.length) yield { payload: batch, checkpoint: true };
        publish.push({ path: file.path, bytes: manifest });
      } else {
        publish.push(file);
      }
      if (this.keys.size) {
        const prefix = partPrefix(file.path);
        for (const key of this.keys) {
          if (key.startsWith(prefix) && !keep.has(key)) {
            obsolete.push({ path: key, bytes: null });
          }
        }
      }
    }
    // Readers can keep using the old generation until this commit succeeds.
    yield { payload: publish, checkpoint: obsolete.length > 0 };
    for (let i = 0; i < obsolete.length; i += MAX_FILES) {
      yield { payload: obsolete.slice(i, i + MAX_FILES), checkpoint: i + MAX_FILES < obsolete.length };
    }
  }

  record(batch) {
    for (const { path, bytes } of batch) {
      if (!path.startsWith(PARTS_PREFIX)) continue;
      if (bytes === null) this.keys.delete(path);
      else this.keys.add(path);
    }
  }
}
