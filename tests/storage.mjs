import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import {
  ZipWriter,
  BlobWriter,
  BlobReader,
  TextReader,
  configure,
} from "../vendor/zip-2.8.11.js";
import * as db from "../js/db.js";
import { restoreBook } from "../js/core.js";
configure({ useWebWorkers: false });

// Test-only OPFS adapter: bounded synthetic fixtures, no access to user files.
export async function storageTests(test) {
  const disk = new Map();
  let quota = false;
  const dir = {
    async getDirectoryHandle() {
      return this;
    },
    async getFileHandle(name, { create = false } = {}) {
      if (!disk.has(name)) {
        if (!create) throw new DOMException("Missing", "NotFoundError");
        disk.set(name, new Blob());
      }
      return {
        async getFile() {
          return disk.get(name);
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(chunk) {
              if (quota) throw new DOMException("Full", "QuotaExceededError");
              chunks.push(chunk);
            },
            async close() {
              disk.set(name, new Blob(chunks));
            },
            async abort() {
              chunks.length = 0;
            },
          };
        },
      };
    },
    async removeEntry(name) {
      if (!disk.delete(name))
        throw new DOMException("Missing", "NotFoundError");
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { storage: { getDirectory: async () => dir } },
    configurable: true,
  });
  globalThis.self = globalThis;
  const callbacks = new Map();
  let next = 0;
  globalThis.postMessage = (message) => {
    const callback = callbacks.get(message.id);
    if (!callback) return;
    if ("progress" in message) {
      callback.progress?.(message.progress);
      return;
    }
    callbacks.delete(message.id);
    if (message.error) {
      const e = Error(message.error.message);
      e.name = message.error.name;
      callback.reject(e);
    } else callback.resolve(message.result);
  };
  await import("../js/worker.js");
  function call(type, data = {}, progress) {
    const id = ++next;
    const promise = new Promise((resolve, reject) => {
      callbacks.set(id, { resolve, reject, progress });
      self.onmessage({ data: { id, type, ...data } });
    });
    promise.id = id;
    return promise;
  }
  const database = await db.openDB("unit-storage");
  async function zip(names, options = {}) {
    const w = new ZipWriter(new BlobWriter(), options);
    for (const name of names)
      await w.add(name, new TextReader("test image bytes"));
    return w.close();
  }
  const fixture = await zip(["sub/10.jpg", "sub/2.jpg", "__MACOSX/1.jpg"], {
    zip64: true,
  });
  let data, book;
  await test("Worker取込: 1 MiB以下の分割読取・全体ArrayBuffer禁止・ZIP64・原本一致", async () => {
    class GuardedBlob extends Blob {
      async arrayBuffer() {
        throw Error("Whole-file arrayBuffer forbidden");
      }
      slice(start, end, type) {
        assert(end - start <= 1048576);
        return super.slice(start, end, type);
      }
    }
    const file = new GuardedBlob([fixture]);
    data = await call("import", { file, name: "fixture.zip" });
    const saved = await db.original("fixture.zip");
    assert.equal(saved.size, fixture.size);
    assert.equal(
      data.hash,
      createHash("sha256")
        .update(new Uint8Array(await fixture.arrayBuffer()))
        .digest("hex"),
    );
    assert.deepEqual(
      new Uint8Array(await saved.arrayBuffer()),
      new Uint8Array(await fixture.arrayBuffer()),
    );
    assert.deepEqual(
      data.pages.map((p) => p.name),
      ["sub/2.jpg", "sub/10.jpg"],
    );
  });
  await test("複数MiBの原本コピー: 全体読取禁止と増分ハッシュ", async () => {
    const writer = new ZipWriter(new BlobWriter(), { level: 0 });
    const content = new Uint8Array(5 * 1024 * 1024 + 67);
    for (let i = 0; i < content.length; i++) content[i] = i % 251;
    await writer.add("large.jpg", new BlobReader(new Blob([content])));
    const archive = await writer.close();
    let reads = 0;
    class GuardedBlob extends Blob {
      async arrayBuffer() {
        throw Error("Whole-file arrayBuffer forbidden");
      }
      slice(start, end, type) {
        assert(end - start <= 1048576);
        reads++;
        return super.slice(start, end, type);
      }
    }
    const imported = await call("import", {
      file: new GuardedBlob([archive]),
      name: "large.zip",
    });
    assert(reads >= 6);
    assert.equal(imported.bytes, archive.size);
    assert.equal(
      imported.hash,
      createHash("sha256")
        .update(new Uint8Array(await archive.arrayBuffer()))
        .digest("hex"),
    );
    await db.removeOriginal("large.zip");
  });
  await test("Worker重複判定: 同一バイトの改名ファイルのSHA-256一致", async () => {
    const other = await call("import", {
      file: new File([fixture], "other.zip"),
      name: "other.zip",
    });
    assert.equal(data.hash, other.hash);
  });
  await test("Worker: 空・破損・暗号化ZIPと非対応圧縮を拒否", async () => {
    await assert.rejects(
      call("import", { file: await zip([]), name: "empty.zip" }),
      /対応画像/,
    );
    await assert.rejects(
      call("import", { file: new Blob(["bad"]), name: "bad.zip" }),
    );
    await assert.rejects(
      call("import", {
        file: await zip(["1.jpg"], { password: "secret" }),
        name: "encrypted.zip",
      }),
      /暗号化/,
    );
    const bytes = new Uint8Array(await fixture.arrayBuffer());
    for (let i = 0; i < bytes.length - 12; i++)
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 1 &&
        bytes[i + 3] === 2
      ) {
        bytes[i + 10] = 99;
        bytes[i + 11] = 0;
      }
    await assert.rejects(
      call("import", { file: new Blob([bytes]), name: "unsupported.zip" }),
      /非対応/,
    );
  });
  await test("Worker: 指定エントリのみ展開・CRC不一致を表示可能なエラーで返す", async () => {
    await call("open", { file: fixture });
    const image = await call("extract", { index: data.pages[0].index });
    assert.equal(await image.text(), "test image bytes");
    await call("close");
    const bytes = new Uint8Array(await fixture.arrayBuffer());
    for (let i = 0; i < bytes.length - 20; i++)
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 1 &&
        bytes[i + 3] === 2
      )
        bytes[i + 16] ^= 1;
    await call("open", { file: new Blob([bytes]) });
    await assert.rejects(call("extract", { index: 0 }));
    await call("close");
  });
  await test("中断・ジャーナル復旧: 未確定データのみ削除", async () => {
    await db.put("importJournal", { id: "cancel", storageName: "cancel.zip" });
    const input = new Blob([fixture, new Uint8Array(3 * 1024 * 1024)]);
    const request = call("import", { file: input, name: "cancel.zip" }, () =>
      self.onmessage({ data: { type: "cancel", target: request.id } }),
    );
    await assert.rejects(request, (e) => e.name === "AbortError");
    assert.equal(await db.recover(), 1);
    assert.equal(disk.has("cancel.zip"), false);
    assert.equal((await db.read("importJournal")).length, 0);
  });
  await test("容量不足例外: 未完了原本の後始末・既存本の保持", async () => {
    book = {
      hash: data.hash,
      title: "本",
      filename: "fixture.zip",
      storageName: "fixture.zip",
      bytes: fixture.size,
      pages: data.pages,
      position: 0,
      progress: 0,
      status: "unread",
      favorite: false,
      added: 1,
      lastRead: 0,
    };
    await db.put("books", book);
    await db.put("importJournal", { id: "quota", storageName: "quota.zip" });
    quota = true;
    await assert.rejects(
      call("import", { file: fixture, name: "quota.zip" }),
      (e) => e.name === "QuotaExceededError",
    );
    quota = false;
    await db.recover();
    assert.equal(disk.has("quota.zip"), false);
    assert.equal((await db.read("books", book.hash)).title, "本");
    assert(disk.has("fixture.zip"));
  });
  await test("確定後にジャーナルが残っても原本を保全する", async () => {
    await db.put("importJournal", { id: "done", storageName: "fixture.zip" });
    await db.recover();
    assert(disk.has("fixture.zip"));
    assert(await db.read("books", book.hash));
  });
  await test("DB確定: 本・ジャーナル・保留復元を同時にコミット", async () => {
    const b = { ...book, hash: "c".repeat(64), storageName: "committed.zip" };
    await db.put("importJournal", { id: "commit", storageName: b.storageName });
    await db.put("pendingRestore", { hash: b.hash, title: "保留" });
    await db.commitImport(b, "commit");
    assert(await db.read("books", b.hash));
    assert.equal(await db.read("importJournal", "commit"), undefined);
    assert.equal(await db.read("pendingRestore", b.hash), undefined);
  });
  await test("DB失敗: トランザクション全体をロールバック", async () => {
    await assert.rejects(
      db.transaction(["books"], (s) => {
        s.books.put({ ...book, title: "変更" });
        s.books.add(book);
      }),
    );
    assert.equal((await db.read("books", book.hash)).title, "本");
  });
  await test("保留復元: ハッシュで照合・ページ範囲へ補正・確定と同時に消費", async () => {
    const record = {
      hash: "d".repeat(64),
      title: "復元",
      position: 99,
      progress: 100,
      status: "read",
      favorite: true,
      lastRead: 2,
    };
    await db.put("pendingRestore", record);
    const restored = restoreBook(
      { ...book, hash: record.hash, storageName: "restored.zip" },
      await db.read("pendingRestore", record.hash),
    );
    await db.commitImport(restored, "none");
    assert.equal((await db.read("books", record.hash)).position, 1);
    assert.equal((await db.read("books", record.hash)).favorite, true);
    assert.equal(await db.read("pendingRestore", record.hash), undefined);
  });
  await test("削除復旧: DB削除確定後に残った原本を次回掃除", async () => {
    await db.transaction(["books", "importJournal"], (s) => {
      s.books.delete(book.hash);
      s.importJournal.put({
        id: "delete",
        storageName: book.storageName,
        type: "delete",
      });
    });
    await db.recover();
    assert.equal(disk.has("fixture.zip"), false);
    assert.equal(await db.read("books", book.hash), undefined);
  });
  database.close();
  await new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(database.name);
    r.onsuccess = resolve;
    r.onerror = () => reject(r.error);
  });
}
