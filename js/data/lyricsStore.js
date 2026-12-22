// Lyrics kept on the phone (IndexedDB), so a song's lyrics open instantly the
// next time, also with no signal. One record per song id:
//   { savedAt, full, hit: { id, plain, synced, instrumental, duration } | null, rejected: [ids] }
// full: looked up with the song's real tags and length (a "nothing found" is only
// trusted then). rejected: lyrics the user marked as wrong for this song.
// Wherever storage isn't available, every call quietly does nothing.

const DB_NAME = "nubeplayer-lyrics";
const STORE = "songs";
let dbPromise = null;

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

export async function readSavedLyrics(itemId) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE).objectStore(STORE).get(itemId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveLyrics(itemId, record) {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(record, itemId);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    } catch {
      resolve();
    }
  });
}
