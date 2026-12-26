// Optional Worker backup format. The original messages.json stays as a base;
// updates are overlaid by immutable message ID, including edits to old blockers.
import { Buffer } from 'node:buffer';

export const basePath = /^data\/groups\/([^/]+)\/messages\.json$/u;
export const dayPath = /^data\/groups\/([^/]+)\/messages\/(\d{4}-\d{2}-\d{2}|legacy)\/(\d+)\.json$/u;

function pathFor(groupId, msg) {
  if (!Number.isSafeInteger(msg?.id) || msg.id <= 0) throw Error('Invalid message ID in backup');
  const t = Date.parse(msg.createdAt);
  const day = Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : 'legacy';
  // Keep even very busy days bounded. All edits to the same ID use its
  // original creation date. No extra copy of the historical base is needed.
  return 'data/groups/' + groupId + '/messages/' + day + '/' + Math.floor((msg.id - 1) / 64) + '.json';
}

function decode(groupId, path, bytes) {
  const list = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!Array.isArray(list) || !list.length || list.length > 64) throw Error('Invalid message day file');
  const ids = new Set();
  for (const msg of list) {
    if (pathFor(groupId, msg) !== path || ids.has(msg.id)) throw Error('Invalid message day entry');
    ids.add(msg.id);
  }
  return list;
}

export function queueMessageDays(fs, groupId, updates) {
  const changes = new Map();
  for (const msg of updates) {
    const path = pathFor(groupId, msg);
    if (!changes.has(path)) {
      const prior = fs.existsSync(path) ? decode(groupId, path, fs.readFileSync(path)) : [];
      changes.set(path, new Map(prior.map(m => [m.id, m])));
    }
    changes.get(path).set(msg.id, msg);
  }
  for (const [path, items] of changes) {
    fs.writeFileSync(path, JSON.stringify([...items.values()].sort((a,b) => a.id - b.id)) + '\n');
  }
}

export function stageBackupFile(fs, path, bytes) {
  const match = dayPath.exec(path);
  if (!match) return fs.writeFileSync(path, bytes);
  const groupId = match[1];
  // Restore queue is ordered by path: messages.json always precedes messages/.
  if (!fs.existsSync('data/groups/' + groupId + '/messages.json')) throw Error('Missing message backup base');
  const messages = decode(groupId, path, bytes);
  fs.upsertGroupMessages(groupId, messages);
  fs.writeFileSync(path, bytes);
}
