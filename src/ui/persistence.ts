/**
 * Персистентность демо (Д7): дамп SQLite в IndexedDB после каждой мутации,
 * восстановление при старте. Без IndexedDB (приватное окно) — деградация
 * в память с плашкой.
 */

const DB_NAME = 'analytics-demo';
const STORE = 'sqlite-dump';
const KEY = 'db';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveDump(dump: Uint8Array): Promise<void> {
  const conn = await idb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = conn.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(dump, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    conn.close();
  }
}

export async function loadDump(): Promise<Uint8Array | null> {
  const conn = await idb();
  try {
    return await new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = conn.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve((req.result as Uint8Array) ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    conn.close();
  }
}

export async function clearDump(): Promise<void> {
  const conn = await idb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = conn.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    conn.close();
  }
}

export const persistenceAvailable = typeof indexedDB !== 'undefined';
