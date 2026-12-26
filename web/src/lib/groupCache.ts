import type { GroupDetail, GroupSummary } from '@/types/hub';

const DB_NAME = 'agent_atelier_hub_cache_v1';
const STORE_NAME = 'kv';
const MAX_MEM_GROUPS = 30;
const MAX_IDB_MESSAGES = 60;

interface CachedGroupList {
  savedAt: number;
  groups: GroupSummary[];
}

interface CachedGroupEntry {
  savedAt: number;
  detail: GroupDetail;
}

class HubGroupCache {
  private namespace = 'default';
  private epoch = 0;

  get generation() {
    return this.epoch;
  }
  private memGroups = new Map<string, GroupDetail>();
  private memGroupList: GroupSummary[] | null = null;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  setNamespace(ns: string) {
    const clean = String(ns || 'default');
    if (this.namespace !== clean) {
      this.epoch++;
      this.namespace = clean;
      this.memGroups.clear();
      this.memGroupList = null;
    }
  }

  private nsKey(raw: string): string {
    return `${this.namespace}::${raw}`;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      return Promise.resolve(null);
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = window.indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME);
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  private async idbGet<T>(key: string): Promise<T | null> {
    const db = await this.openDb();
    if (!db) return null;
    return new Promise<T | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  private idbPut(key: string, value: unknown): void {
    void this.openDb().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(value, key);
      } catch {
        // Ignore quota / private-mode write errors
      }
    });
  }

  private trimDetailForIdb(detail: GroupDetail): GroupDetail {
    const msgs = detail.messages || [];
    if (msgs.length <= MAX_IDB_MESSAGES) return detail;
    const sliced = msgs.slice(-MAX_IDB_MESSAGES);
    return {
      ...detail,
      messages: sliced,
      hasMoreMessages: true,
      oldestMessageId: sliced[0]?.id ?? detail.oldestMessageId,
    };
  }

  getGroupMem(key: string): GroupDetail | null {
    const hit = this.memGroups.get(key);
    if (!hit) return null;
    // Touch LRU
    this.memGroups.delete(key);
    this.memGroups.set(key, hit);
    return hit;
  }

  setGroup(key: string, detail: GroupDetail): void {
    this.memGroups.delete(key);
    this.memGroups.set(key, detail);
    while (this.memGroups.size > MAX_MEM_GROUPS) {
      const oldest = this.memGroups.keys().next().value;
      if (oldest === undefined) break;
      this.memGroups.delete(oldest);
    }
    const payload: CachedGroupEntry = {
      savedAt: Date.now(),
      detail: this.trimDetailForIdb(detail),
    };
    this.idbPut(this.nsKey(`group:${key}`), payload);
  }

  patchGroupMem(
    key: string,
    updater: (prev: GroupDetail) => GroupDetail,
    opts?: { persist?: boolean },
  ): GroupDetail | null {
    const prev = this.getGroupMem(key);
    if (!prev) return null;
    const next = updater(prev);
    if (opts?.persist === false) {
      this.memGroups.delete(key);
      this.memGroups.set(key, next);
      return next;
    }
    this.setGroup(key, next);
    return next;
  }

  deleteGroup(key: string): void {
    this.memGroups.delete(key);
    void this.openDb().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(this.nsKey(`group:${key}`));
      } catch {
        // Ignore
      }
    });
  }

  async loadGroupFromIdb(key: string): Promise<GroupDetail | null> {
    const mem = this.getGroupMem(key);
    if (mem) return mem;
    const epoch = this.epoch;
    const entry = await this.idbGet<CachedGroupEntry>(this.nsKey(`group:${key}`));
    if (epoch !== this.epoch || !entry?.detail?.meta?.id) return null;
    // Hydrate L1 only if still absent
    if (!this.memGroups.has(key)) {
      this.memGroups.set(key, entry.detail);
    }
    return this.memGroups.get(key) || entry.detail;
  }

  getGroupListMem(): GroupSummary[] | null {
    return this.memGroupList;
  }

  saveGroupList(groups: GroupSummary[]): void {
    this.memGroupList = groups;
    const payload: CachedGroupList = {
      savedAt: Date.now(),
      groups,
    };
    this.idbPut(this.nsKey('groups_list'), payload);
  }

  async loadGroupListFromIdb(): Promise<GroupSummary[] | null> {
    if (this.memGroupList) return this.memGroupList;
    const epoch = this.epoch;
    const entry = await this.idbGet<CachedGroupList>(this.nsKey('groups_list'));
    if (epoch !== this.epoch || !entry?.groups || !Array.isArray(entry.groups)) return null;
    if (!this.memGroupList) this.memGroupList = entry.groups;
    return entry.groups;
  }

  async clearAll(): Promise<void> {
    this.epoch++;
    this.memGroups.clear();
    this.memGroupList = null;
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export const groupCache = new HubGroupCache();
