import { partError, readParts } from './backup-parts.js';
import { basePath } from './message-days.js';

// Parse one top-level object at a time. Brackets inside strings, escapes,
// nested values and UTF-8 characters crossing a physical boundary are valid.
function messageReader() {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let phase = 'start', depth = 0, quoted = false, escaped = false, fragment = '';
  const invalid = () => partError('备份中的消息数组格式无效');
  return function* consume(bytes) {
    const text = decoder.decode(bytes, { stream: Boolean(bytes) });
    let begin = depth ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (!depth) {
        if (c === '\n' || c === ' ' || c === '\r' || c === '\t') continue;
        if (phase === 'start' && c === '[') phase = 'first';
        else if ((phase === 'first' || phase === 'comma') && c === ']') phase = 'done';
        else if (phase === 'comma' && c === ',') phase = 'next';
        else if ((phase === 'first' || phase === 'next') && c === '{') { begin = i; depth = 1; }
        else throw invalid();
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        const message = JSON.parse(fragment + text.slice(begin, i + 1));
        if (!Number.isSafeInteger(message.id) || message.id <= 0) throw invalid();
        yield message;
        phase = 'comma';
        fragment = '';
        begin = -1;
      }
    }
    if (begin >= 0) fragment += text.slice(begin);
    if (fragment.length > 2 * 1024 * 1024 || (!bytes && phase !== 'done')) throw invalid();
  };
}

export async function restoreParts(provider, manifest, refs, incoming) {
  const { path, size, sha256 } = manifest;
  const base = basePath.exec(path);
  const source = readParts(provider, manifest, refs);
  // Only touch the incoming scope. The live swap is gated by the final hash.
  if (incoming.scope !== 'incoming') throw partError('恢复必须使用隔离区');
  if (base) {
    incoming.writeFileSync(path, '[]\n');
    const consume = messageReader();
    let pending = [], last = 0;
    for await (const bytes of source) {
      for (const msg of consume(bytes)) {
        if (msg.id <= last) throw partError('备份中的消息编号重复或乱序');
        last = msg.id;
        pending.push(msg);
        if (pending.length === 128) {
          incoming.upsertGroupMessages(base[1], pending);
          pending = [];
        }
      }
    }
    for (const _ of consume()) throw partError('备份尾部有未处理消息');
    if (pending.length) incoming.upsertGroupMessages(base[1], pending);
    return;
  }
  const sql = incoming.sql;
  sql.exec("DELETE FROM files WHERE scope='incoming' AND path=?", path);
  sql.exec("INSERT INTO files(scope,path,size,digest) VALUES('incoming',?,?,?)", path, size, sha256);
  let n = 0;
  for await (const bytes of source) {
    for (let start = 0; start < bytes.length; start += 256 * 1024) {
      const b = bytes.subarray(start, start + 256 * 1024);
      sql.exec("INSERT INTO chunks(scope,path,part,bytes) VALUES('incoming',?,?,?)",
        path, n++, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
  }
  const meta = /^data\/groups\/([^/]+)\/meta\.json$/.exec(path);
  if (meta) sql.exec("INSERT OR IGNORE INTO group_index(scope, group_id) VALUES('incoming',?)", meta[1]);
}
