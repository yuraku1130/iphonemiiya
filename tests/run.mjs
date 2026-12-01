import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as core from "../js/core.js";
import { SHA256 } from "../js/sha256.js";
import { dimensions } from "../js/images.js";
import {
  ZipReader,
  ZipWriter,
  BlobReader,
  BlobWriter,
  TextReader,
  configure,
} from "../vendor/zip-2.8.11.js";
configure({ useWebWorkers: false });
const results = [];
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
}
await test("増分SHA-256: 既知値・ランダム入力・ブロック境界・1 MiB分割", () => {
  for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 127, 1024, 1048576, 2097169]) {
    const data = randomBytes(n),
      expected = createHash("sha256").update(data).digest("hex");
    for (const size of [1, 17, 64, 1048576]) {
      const hash = new SHA256();
      for (let i = 0; i < data.length; i += size)
        hash.update(data.subarray(i, i + size));
      assert.equal(hash.digest(), expected);
    }
  }
  assert.equal(
    new SHA256().update(new TextEncoder().encode("abc")).digest(),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
await test("自然順・同順位の決定性・ZIP対象画像", () => {
  const values = ["10.jpg", "2.jpg", "01.jpg", "1.jpg"];
  const first = [...values].sort(core.natural);
  assert.deepEqual(first, ["01.jpg", "1.jpg", "2.jpg", "10.jpg"]);
  assert.deepEqual([...values.reverse()].sort(core.natural), first);
  assert(core.imagePath("sub/PAGE.AVIF"));
  assert(!core.imagePath("__MACOSX/1.jpg"));
  assert(!core.imagePath("sub/.DS_Store"));
  assert(!core.imagePath("x.svg"));
});
await test("見開き: 表紙・横長・余り・組み合わせ変更・回転時の現在ページ包含", async () => {
  const wide = async (i) => i === 3;
  const expected = [
    [0, 0],
    [1, 2],
    [3, 3],
    [4, 5],
    [6, 6],
  ];
  for (let i = 0; i < 7; i++) {
    const g = await core.groupAt(i, 7, wide);
    assert.deepEqual(
      [g.start, g.end],
      expected.find(([a, b]) => a <= i && i <= b),
    );
  }
  const shifted = await core.groupAt(2, 7, wide, {
    firstSolo: true,
    offset: 1,
  });
  assert.deepEqual([shifted.start, shifted.end], [2, 2]);
  const noCover = await core.groupAt(1, 3, async () => false, {
    firstSolo: false,
  });
  assert.deepEqual([noCover.start, noCover.end], [0, 1]);
});
await test("拡大維持の右上アンカー: はみ出す軸・収まる軸・見開き", () => {
  assert.deepEqual(core.anchor(390, 844, 780, 1600, true), { x: -390, y: 0 });
  assert.deepEqual(core.anchor(390, 844, 780, 400, true), { x: -390, y: 222 });
  assert.deepEqual(core.anchor(390, 844, 200, 1600, true), { x: 95, y: 0 });
  assert.deepEqual(core.anchor(390, 844, 200, 400, false), { x: 95, y: 222 });
  assert.deepEqual(core.clampPan(100, -999, 390, 844, 780, 1600), {
    x: 0,
    y: -756,
  });
  const size = core.baseSize(390, 844, 800, 1200, "contain", 100);
  assert.equal(size.width, 390);
  assert.equal(size.height, 585);
  assert.equal(core.baseSize(390, 844, 800, 1200, "custom", 50).width, 195);
});
const hash = "a".repeat(64),
  book = {
    hash,
    title: "漫画2",
    position: 5,
    progress: 30,
    status: "reading",
    favorite: true,
    lastRead: 1,
    pages: Array(10).fill({}),
  };
await test("進捗・手動状態・再読の整合性", () => {
  assert.equal(core.readingProgress(3, 10), 40);
  assert.equal(core.readingProgress(9, 10), 100);
  const unread = core.statusChange(book, "unread");
  assert.equal(unread.position, 0);
  assert.equal(unread.progress, 0);
  assert.equal(core.statusChange(book, "read").position, 5);
  assert.equal(core.statusChange(book, "read").progress, 100);
});
await test("検索・すべての並べ替え・フィルター", () => {
  const other = {
    ...book,
    hash: "b".repeat(64),
    title: "漫画10",
    favorite: false,
    status: "unread",
    bytes: 10,
    added: 10,
    lastRead: 10,
    progress: 0,
  };
  assert.equal(core.visibleBooks([other, book])[0], book);
  assert.equal(core.visibleBooks([other, book], { query: "画2" }).length, 1);
  assert.equal(
    core.visibleBooks([other, book], { filter: "favorite" }).length,
    1,
  );
  assert.equal(
    core.visibleBooks([other, book], { filter: "unread" })[0],
    other,
  );
  for (const sort of ["bytes", "added", "lastRead", "progress"]) {
    const asc = core.visibleBooks([other, book], { sort });
    assert.deepEqual(
      core.visibleBooks([other, book], { sort, desc: true }),
      asc.reverse(),
    );
  }
});
await test("JSON復元: 全項目の型・範囲・重複・スキーマ・未知フィールドを検証", () => {
  const valid = { schemaVersion: 1, settings: core.DEFAULTS, books: [book] };
  assert.equal(core.validateBackup(valid).books[0].hash, hash);
  for (const update of [
    { hash: "../../x" },
    { position: -1 },
    { position: 1.1 },
    { progress: 101 },
    { status: "evil" },
    { favorite: 1 },
    { lastRead: -1 },
    { title: "" },
    { status: "unread", progress: 30 },
  ])
    assert.throws(() =>
      core.validateBackup({ ...valid, books: [{ ...book, ...update }] }),
    );
  assert.throws(() => core.validateBackup({ ...valid, schemaVersion: 2 }));
  assert.throws(() => core.validateBackup({ ...valid, books: [book, book] }));
  assert.throws(() =>
    core.validateBackup({ ...valid, settings: { before: 11 } }),
  );
  assert.equal(
    core.restoreBook({ ...book, pages: [{}, {}] }, book).position,
    1,
  );
});
await test("画像寸法: PNG・JPEG・WebP・AVIFとピクセル上限", () => {
  const png = new Uint8Array(24),
    v = new DataView(png.buffer);
  v.setUint32(0, 0x89504e47);
  v.setUint32(16, 800);
  v.setUint32(20, 1200);
  assert.deepEqual(dimensions(png), { width: 800, height: 1200 });
  v.setUint32(16, 16385);
  assert.throws(() => dimensions(png));
  const jpg = Uint8Array.from([
    255, 216, 255, 192, 0, 17, 8, 4, 176, 3, 32, 3, 1, 17, 0, 2, 17, 0, 3, 17,
    0,
  ]);
  assert.deepEqual(dimensions(jpg), { width: 800, height: 1200 });
  const webp = new Uint8Array(30);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
  webp[24] = 31;
  webp[25] = 3;
  webp[27] = 175;
  webp[28] = 4;
  assert.deepEqual(dimensions(webp), { width: 800, height: 1200 });
  const avif = new Uint8Array(32),
    av = new DataView(avif.buffer);
  avif.set(new TextEncoder().encode("ftyp"), 4);
  avif.set(new TextEncoder().encode("ispe"), 16);
  av.setUint32(24, 800);
  av.setUint32(28, 1200);
  assert.deepEqual(dimensions(avif), { width: 800, height: 1200 });
  assert.throws(() => dimensions(new Uint8Array(3)));
});
await test("同梱ZIPライブラリ: Deflate・サブフォルダ・ZIP64・CRCエラー", async () => {
  const out = new BlobWriter();
  const writer = new ZipWriter(out, { zip64: true });
  await writer.add("sub/10.jpg", new TextReader("ten"));
  await writer.add("sub/2.jpg", new TextReader("two"));
  await writer.add("__MACOSX/1.jpg", new TextReader("ignored"));
  const blob = await writer.close();
  const reader = new ZipReader(new BlobReader(blob));
  const entries = await reader.getEntries();
  assert.deepEqual(
    core.pageEntries(entries).map((e) => e.filename),
    ["sub/2.jpg", "sub/10.jpg"],
  );
  assert.equal(
    await entries[0].getData(
      new (await import("../vendor/zip-2.8.11.js")).TextWriter(),
      { checkSignature: true },
    ),
    "ten",
  );
  await reader.close();
  assert(blob.size > 0);
  await assert.rejects(async () => {
    const r = new ZipReader(new BlobReader(new Blob(["invalid"])));
    await r.getEntries();
  });
});
await test("PWAシェル: 全キャッシュ資産の存在・ローカルURL・バージョン一致", async () => {
  const sw = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  const match = sw.match(/const ASSETS\s*=\s*(\[[\s\S]*?\]);/);
  const assets = JSON.parse(
    match[1].replaceAll("'", '"').replace(/,\s*\]/, "]"),
  );
  for (const asset of assets) {
    assert(!/^https?:/.test(asset));
    await readFile(
      new URL("../" + (asset === "./" ? "index.html" : asset), import.meta.url),
    );
  }
  assert.equal(sw.match(/VERSION\s*=\s*['"]([^'"]+)/)[1], core.VERSION);
  const html = await readFile(
    new URL("../index.html", import.meta.url),
    "utf8",
  );
  assert(!html.includes("onclick="));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const file of ["app", "reader"]) {
    const js = await readFile(
      new URL("../js/" + file + ".js", import.meta.url),
      "utf8",
    );
    for (const m of js.matchAll(/\$\(["']([^"']+)["']\)/g))
      assert(ids.includes(m[1]), "Missing DOM id " + m[1]);
  }
});
await (await import("./storage.mjs")).storageTests(test);
await (await import("./sw.mjs")).swTests(test);
await (await import("./reader.mjs")).readerTests(test);
export const report = {
  passed: results.filter((r) => r.passed).length,
  failed: results.filter((r) => !r.passed).length,
  results,
};
console.log(JSON.stringify(report, null, 2));
if (report.failed) throw Error(`${report.failed} tests failed`);
