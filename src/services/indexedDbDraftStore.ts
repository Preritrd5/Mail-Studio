/**
 * Account-scoped IndexedDB store for local UI drafts & non-sensitive metadata.
 * Strict security rules:
 * - Never stores authentication tokens, passwords, Supabase keys, or bulk recipient lists.
 * - Scoped by authenticated userId and enforces TTL expiration.
 * - Cleared cleanly upon administrator logout.
 */

const DB_NAME = 'snpsunexus_mail_studio_local';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface StoredEntry<T = unknown> {
  key: string;
  userId: string;
  value: T;
  updatedAt: number;
  expiresAt: number;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      resolve(null);
      return;
    }
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex('by_user', 'userId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export const IndexedDbDraftStore = {
  async saveDraft<T>(userId: string, scopeKey: string, value: T, ttlMs = DEFAULT_TTL_MS): Promise<void> {
    if (!userId || !scopeKey) return;
    const db = await openDraftDb();
    if (!db) return;

    const now = Date.now();
    const entry: StoredEntry<T> = {
      key: `${userId}:${scopeKey}`,
      userId,
      value,
      updatedAt: now,
      expiresAt: now + ttlMs,
    };

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },

  async loadDraft<T>(userId: string, scopeKey: string): Promise<{ value: T; updatedAt: number } | null> {
    if (!userId || !scopeKey) return null;
    const db = await openDraftDb();
    if (!db) return null;

    const fullKey = `${userId}:${scopeKey}`;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(fullKey);
        req.onsuccess = () => {
          const res = req.result as StoredEntry<T> | undefined;
          if (!res) {
            resolve(null);
            return;
          }
          if (res.expiresAt && Date.now() > res.expiresAt) {
            store.delete(fullKey);
            resolve(null);
            return;
          }
          resolve({ value: res.value, updatedAt: res.updatedAt });
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  },

  async removeDraft(userId: string, scopeKey: string): Promise<void> {
    if (!userId || !scopeKey) return;
    const db = await openDraftDb();
    if (!db) return;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(`${userId}:${scopeKey}`);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },

  async clearAccountDrafts(userId?: string | null): Promise<void> {
    const db = await openDraftDb();
    if (!db) return;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        if (!userId) {
          store.clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          return;
        }
        const index = store.index('by_user');
        const req = index.openCursor(IDBKeyRange.only(userId));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  },
};
