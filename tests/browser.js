import {
  ZipWriter,
  BlobWriter,
  BlobReader,
  ZipReader,
} from "../vendor/zip-2.8.11.js";
import { WorkerRPC } from "../js/rpc.js";
import * as db from "../js/db.js";
import { DEFAULTS, VERSION, validateBackup, restoreBook } from "../js/core.js";
import { Reader } from "../js/reader.js";
const out = document.getElementById("results"),
  results = [];
const assert = (value, message = "assertion failed") => {
  if (!value) throw Error(message);
};
async function test(name, fn) {
  const start = performance.now();
  try {
    await fn();
    results.push({
      name,
      passed: true,
      ms: Math.round(performance.now() - start),
    });
  } catch (e) {
    results.push({ name, passed: false, error: e.stack });
  }
  out.textContent = JSON.stringify(
    {
      passed: results.filter((x) => x.passed).length,
      failed: results.filter((x) => !x.passed).length,
      results,
    },
    null,
    2,
  );
}
async function image(w, h, color) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "white";
  ctx.font = "60px sans-serif";
  ctx.fillText(`${w} × ${h}`, 40, 100);
  return new Promise((r) => canvas.toBlob(r, "image/png"));
}
async function zip(pages, options = {}) {
  const writer = new ZipWriter(new BlobWriter(), options);
  for (const [name, blob] of pages)
    await writer.add(name, new BlobReader(blob));
  return writer.close();
}
document.getElementById("run").onclick = async () => {
  document.getElementById("run").disabled = true;
  const database = await db.openDB(
    "manga-bookshelf-test-" + crypto.randomUUID(),
  );
  const files = [],
    rpc = new WorkerRPC();
  let data, book, reader;
  const png = await image(800, 1200, "#405c36"),
    land = await image(1200, 800, "#51384e");
  const file = new File(
    [
      await zip(
        [
          ["sub/10.png", png],
          ["sub/2.png", png],
          ["cover.png", land],
          ["__MACOSX/1.png", png],
        ],
        { zip64: true },
      ),
    ],
    "fixture.zip",
  );
  const newName = () => {
    const name = crypto.randomUUID() + ".zip";
    files.push(name);
    return name;
  };
  const name = newName();
  await test("Worker: ZIP64取込・自然順・原本のSHA-256完全一致", async () => {
    data = await rpc.call("import", { file, name });
    const expected = [
      ...new Uint8Array(
        await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
      ),
    ]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    assert(data.hash === expected);
    assert(data.pages.length === 3);
    assert(
      data.pages.findIndex((p) => p.name === "sub/2.png") <
        data.pages.findIndex((p) => p.name === "sub/10.png"),
    );
    const saved = await db.original(name);
    assert(saved.size === file.size);
    const savedHash = await crypto.subtle.digest(
      "SHA-256",
      await saved.arrayBuffer(),
    );
    assert(
      new Uint8Array(savedHash).every(
        (x, i) => x === parseInt(expected.slice(i * 2, i * 2 + 2), 16),
      ),
    );
  });
  await test("改名した同一ZIPの重複判定", async () => {
    const other = await rpc.call("import", {
      file: new File([file], "renamed.zip"),
      name: newName(),
    });
    assert(other.hash === data.hash);
  });
  await test("空ZIP・壊れたZIP・暗号化ZIPを拒否", async () => {
    for (const blob of [
      await zip([]),
      new Blob(["bad"]),
      await zip([["1.png", png]], { password: "secret" }),
    ]) {
      let failed = false;
      try {
        await rpc.call("import", { file: blob, name: newName() });
      } catch (e) {
        failed = true;
      }
      assert(failed);
    }
  });
  await test("Worker: 中断要求・未完了ファイルの復旧", async () => {
    const name = newName(),
      id = crypto.randomUUID();
    await db.put("importJournal", { id, storageName: name });
    const payload = new File(
      [file, new Uint8Array(8 * 1024 * 1024)],
      "cancel.zip",
    );
    const promise = rpc.call("import", { file: payload, name }, () =>
      rpc.cancel(promise.id),
    );
    let aborted = false;
    try {
      await promise;
    } catch (e) {
      aborted = e.name === "AbortError";
    }
    assert(aborted);
    await db.recover();
    assert(!(await db.read("importJournal", id)));
    try {
      await db.original(name);
      throw Error("残骸が残っています");
    } catch (e) {
      assert(e.name === "NotFoundError");
    }
  });
  await test("確定済み原本をジャーナル復旧で削除しない", async () => {
    book = {
      hash: data.hash,
      title: "テスト漫画",
      filename: "fixture.zip",
      storageName: name,
      bytes: file.size,
      pages: data.pages,
      position: 0,
      progress: 0,
      status: "unread",
      favorite: false,
      added: Date.now(),
      lastRead: 0,
    };
    await db.put("books", book);
    const id = crypto.randomUUID();
    await db.put("importJournal", { id, storageName: name });
    await db.recover();
    assert((await db.original(name)).size === file.size);
  });
  await test("復元JSON: 同一ハッシュ・保留復元・不正JSON時に変更しない", async () => {
    const b = {
      hash: book.hash,
      title: "復元タイトル",
      position: 2,
      progress: 100,
      status: "read",
      favorite: true,
      lastRead: 1,
    };
    const pending = { ...b, hash: "b".repeat(64) };
    const valid = validateBackup({
      schemaVersion: 1,
      settings: DEFAULTS,
      books: [b, pending],
    });
    await db.transaction(["books", "pendingRestore"], (s) => {
      s.books.put(restoreBook(book, valid.books[0]));
      s.pendingRestore.put(pending);
    });
    assert((await db.read("books", book.hash)).title === "復元タイトル");
    assert((await db.read("pendingRestore", pending.hash)).favorite);
    let failed = false;
    try {
      validateBackup({ ...valid, books: [{ ...b, position: -1 }] });
    } catch {
      failed = true;
    }
    assert(failed);
    assert((await db.read("books", book.hash)).position === 2);
  });
  await test("実DOMビューアー: 単ページ・見開き・拡大右上・世代制御・進捗保存", async () => {
    const text = await (await fetch("../index.html")).text();
    const doc = new DOMParser().parseFromString(text, "text/html");
    for (const id of ["reader", "thumbDialog"])
      document.body.append(doc.getElementById(id));
    let errs = [];
    reader = new Reader({
      settings: { ...DEFAULTS, before: 0, after: 0 },
      onSettings: () => {},
      onClose: () => {},
      onError: (e) => errs.push(e),
    });
    await reader.open({ ...book });
    assert(reader.group.start === 0);
    reader.zoom = 2;
    await reader.show(1);
    assert(reader.zoom === 2);
    assert(
      Math.abs(
        reader.pan.x - Math.min(0, reader.stage.clientWidth - reader.drawW),
      ) < 1,
    );
    assert(
      reader.pan.y ===
        (reader.drawH > reader.stage.clientHeight
          ? 0
          : (reader.stage.clientHeight - reader.drawH) / 2),
    );
    reader.settings[reader.orientation()] = "spread";
    await reader.show(2);
    assert(reader.group.start <= 2 && reader.group.end >= 2);
    await Promise.all([reader.show(0), reader.show(2)]);
    assert(reader.position <= 2 && reader.group.end >= 2);
    await reader.saveQueue;
    assert((await db.read("books", book.hash)).status === "read");
    reader.thumbsOpen();
    reader.thumbsClose();
    assert(document.getElementById("thumbList").children.length === 0);
    assert(!errs.length);
    await reader.close();
    assert(reader.cache.size === 0);
  });
  await test("DBトランザクション失敗時のロールバック・既存情報保持", async () => {
    let failed = false;
    try {
      await db.transaction(["books"], (s) => {
        s.books.put({ ...book, title: "変更されない" });
        s.books.add(book);
      });
    } catch {
      failed = true;
    }
    assert(failed);
    assert((await db.read("books", book.hash)).title !== "変更されない");
  });
  await test("削除ジャーナルと原本・管理情報の後始末", async () => {
    await db.deleteBooks([book]);
    assert(!(await db.read("books", book.hash)));
    assert((await db.read("importJournal")).length === 0);
    try {
      await db.original(name);
      throw Error("原本が残っています");
    } catch (e) {
      assert(e.name === "NotFoundError");
    }
  });
  rpc.terminate();
  if (reader?.active) await reader.close();
  for (const f of files) await db.removeOriginal(f);
  database.close();
  indexedDB.deleteDatabase(database.name);
  out.textContent += "\n\nテスト用データの後始末完了。バージョン " + VERSION;
  document.getElementById("run").disabled = false;
};
