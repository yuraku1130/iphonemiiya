let db;
export async function openDB(name = "manga-bookshelf") {
  db = await new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => {
      for (const name of [
        "books",
        "settings",
        "pendingRestore",
        "importJournal",
      ])
        if (!r.result.objectStoreNames.contains(name))
          r.result.createObjectStore(name, {
            keyPath:
              name === "books" || name === "pendingRestore" ? "hash" : "id",
          });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(Error("別のタブを閉じて再起動してください"));
  });
  db.onversionchange = () => {
    db.close();
    globalThis.dispatchEvent?.(new Event("database-upgrade-needed"));
  };
  return db;
}
export function transaction(names, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, "readwrite");
    try {
      action(Object.fromEntries(names.map((n) => [n, tx.objectStore(n)])));
    } catch (e) {
      tx.abort();
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || Error("保存を中断しました"));
  });
}
export function read(store, key) {
  return new Promise((resolve, reject) => {
    const r = db
      .transaction(store)
      .objectStore(store)
      [key === undefined ? "getAll" : "get"](key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export const put = (store, value) =>
  transaction([store], (s) => s[store].put(value));
export const remove = (store, key) =>
  transaction([store], (s) => s[store].delete(key));
export async function originals() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(
    "originals",
    { create: true },
  );
}
export async function original(name) {
  return (await (await originals()).getFileHandle(name)).getFile();
}
export async function removeOriginal(name) {
  try {
    await (await originals()).removeEntry(name);
  } catch (e) {
    if (e.name !== "NotFoundError") throw e;
  }
}
export async function recover() {
  const [books, journals] = await Promise.all([
    read("books"),
    read("importJournal"),
  ]);
  const names = new Set(books.map((b) => b.storageName));
  for (const j of journals) {
    if (!names.has(j.storageName)) await removeOriginal(j.storageName);
    await remove("importJournal", j.id);
  }
  return journals.length;
}
export async function commitImport(book, id) {
  await transaction(["books", "importJournal", "pendingRestore"], (s) => {
    s.books.add(book);
    s.importJournal.delete(id);
    s.pendingRestore.delete(book.hash);
  });
}
export async function deleteBooks(books) {
  for (const book of books) {
    const id = crypto.randomUUID();
    await transaction(["books", "importJournal"], (s) => {
      s.importJournal.put({
        id,
        storageName: book.storageName,
        type: "delete",
      });
      s.books.delete(book.hash);
    });
    await removeOriginal(book.storageName);
    await remove("importJournal", id);
  }
}
