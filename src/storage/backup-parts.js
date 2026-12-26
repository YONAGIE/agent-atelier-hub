// The logical path is the commit point. Unreferenced, immutable chunks may be
// present during an interrupted upload and must never be imported as Hub files.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const PARTS_PREFIX = 'data/.hub-parts/v1/';
export const PART_BYTES = 4 * 1024 * 1024;
export const MAX_BATCH_BYTES = 24 * 1024 * 1024;
const format = 'agent-atelier-hub/parts-v1';
const magic = Buffer.from('{"format":"' + format + '"');
const hashPattern = /^[a-f0-9]{64}$/;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const partPrefix = path => PARTS_PREFIX + sha256(path) + '/';
export const partPath = (path, hash) => partPrefix(path) + hash + '.bin';
export const isPart = path => path.startsWith(PARTS_PREFIX)
  && /^[0-9a-f]{64}\/[0-9a-f]{64}\.bin$/.test(path.slice(PARTS_PREFIX.length));
export const partError = message => Object.assign(new Error(message), { code: 'invalid_backup_parts' });

export function partMatches(remote, bytes, hash, algorithm) {
  if (!remote || (Number.isInteger(remote.size) && remote.size >= 0 && remote.size !== bytes.length)) return false;
  if (algorithm === 'sha256') return remote.sha === hash;
  if (algorithm === 'git-sha1') {
    return remote.sha === createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  }
  return true;
}

export function* splitBytes(bytes) {
  for (let offset = 0; offset < bytes.length; offset += PART_BYTES) {
    yield bytes.subarray(offset, offset + PART_BYTES);
  }
}

// Use fixed offsets, including across UTF-8 boundaries. Appending a message
// changes the tail only. Each yield owns its bytes across asynchronous RPCs.
export function* splitPieces(pieces) {
  let block = null, used = 0;
  for (const piece of pieces) {
    for (let from = 0; from < piece.byteLength;) {
      if (!block) block = Buffer.allocUnsafe(PART_BYTES);
      const n = Math.min(PART_BYTES - used, piece.byteLength - from);
      block.set(piece.subarray(from, from + n), used);
      used += n;
      from += n;
      if (used === PART_BYTES) {
        yield block;
        block = null;
        used = 0;
      }
    }
  }
  if (used) yield block.subarray(0, used);
}

export function makeManifest(path, chunks, size = chunks.reduce((n,b) => n + b.byteLength, 0)) {
  const hash = createHash('sha256');
  const git = createHash('sha1').update('blob ' + size + '\0');
  const parts = [];
  for (const bytes of chunks) {
    hash.update(bytes);
    git.update(bytes);
    parts.push({ size: bytes.byteLength, sha256: sha256(bytes) });
  }
  const encoded = Buffer.from(JSON.stringify({ format, path, size, sha256: hash.digest('hex'), gitSha: git.digest('hex'), parts }) + '\n');
  parseManifest(path, encoded);
  return encoded;
}

export function parseManifest(path, bytes) {
  if (!bytes || bytes.byteLength < magic.length ||
      !Buffer.from(bytes.buffer, bytes.byteOffset, magic.length).equals(magic)) return null;
  let m;
  try {
    if (bytes.byteLength > 1024 * 1024) throw Error();
    m = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch { throw partError('备份分片清单损坏'); }
  if (m?.format !== format || m.path !== path || path.startsWith(PARTS_PREFIX) ||
      !Number.isSafeInteger(m.size) || m.size <= MAX_BATCH_BYTES || !hashPattern.test(m.sha256)
      || !/^[a-f0-9]{40}$/.test(m.gitSha) || !Array.isArray(m.parts)
      || m.parts.length !== Math.ceil(m.size / PART_BYTES)
      || m.parts.some((p,i) => !hashPattern.test(p?.sha256) ||
        p.size !== Math.min(PART_BYTES, m.size - i * PART_BYTES))) {
    throw partError('备份分片清单与文件不匹配');
  }
  return m;
}

export async function* readParts(provider, manifest, allPhysicalFiles) {
  const entries = allPhysicalFiles instanceof Map ? allPhysicalFiles :
    new Map(allPhysicalFiles.map(f => [f.path, f]));
  const hash = createHash('sha256');
  const git = createHash('sha1').update('blob ' + manifest.size + '\0');
  let size = 0;
  for (const p of manifest.parts) {
    const path = partPath(manifest.path, p.sha256);
    const entry = entries.get(path);
    if (!entry || (entry.size >= 0 && Number.isInteger(entry.size) && entry.size !== p.size)) {
      throw partError('备份分片缺失或大小不符');
    }
    const bytes = Buffer.from(await provider.readFile(entry.sha, path));
    if (bytes.byteLength !== p.size || sha256(bytes) !== p.sha256) throw partError('备份分片校验失败');
    size += bytes.byteLength;
    hash.update(bytes);
    git.update(bytes);
    yield bytes;
  }
  if (size !== manifest.size || hash.digest('hex') !== manifest.sha256 || git.digest('hex') !== manifest.gitSha) {
    throw partError('分片重组后的备份摘要不符');
  }
}
