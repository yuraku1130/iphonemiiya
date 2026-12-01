import assert from "node:assert/strict";
import * as db from "../js/db.js";
import { Reader } from "../js/reader.js";
import { DEFAULTS } from "../js/core.js";
class Element {
  constructor() {
    this.style = {};
    this.children = [];
    this.events = {};
    this.hidden = true;
    this.clientWidth = 390;
    this.clientHeight = 844;
    this.value = "";
    this.classList = { add() {}, remove() {} };
  }
  append(...elements) {
    this.children.push(...elements);
  }
  replaceChildren(...elements) {
    this.children = [];
    for (const e of elements)
      this.children.push(...(e.fragment ? e.children : [e]));
  }
  addEventListener(type, fn) {
    this.events[type] = fn;
  }
  setPointerCapture() {}
  getBoundingClientRect() {
    return { left: this.left || 0, top: this.top || 0 };
  }
  close() {
    this.open = false;
  }
  showModal() {
    this.open = true;
  }
  querySelector() {
    return null;
  }
}
export async function readerTests(test) {
  const elements = new Map(),
    listeners = {};
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  globalThis.document = {
    getElementById: get,
    body: new Element(),
    createElement: () => new Element(),
    createDocumentFragment: () =>
      Object.assign(new Element(), { fragment: true }),
    addEventListener: (type, fn) => (listeners[type] = fn),
    querySelector: () => null,
  };
  globalThis.window = {
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  const database = await db.openDB("reader-test");
  await test("ビューアー: 先読みを現在ページが引き継ぐ場合と不要処理の中断", async () => {
    const blobData = new Uint8Array(24),
      v = new DataView(blobData.buffer);
    v.setUint32(0, 0x89504e47);
    v.setUint32(16, 800);
    v.setUint32(20, 1200);
    globalThis.Image = class {
      constructor() {
        this.style = {};
        this.naturalWidth = 800;
        this.naturalHeight = 1200;
      }
      async decode() {}
    };
    const rr = new Reader({
      settings: { ...DEFAULTS },
      onSettings: () => {},
      onClose: () => {},
      onError: () => {},
    });
    rr.active = true;
    rr.book = { pages: [{ index: 0 }] };
    rr.generation = 1;
    let release,
      calls = 0;
    const wait = new Promise((r) => (release = r));
    rr.rpc = {
      call: async () => {
        calls++;
        await wait;
        return new Blob([blobData]);
      },
      terminate() {},
    };
    const first = rr.load(0, () => rr.generation === 1);
    rr.generation = 2;
    const second = rr.load(0, () => rr.generation === 2);
    assert.equal(first, second);
    release();
    await second;
    assert.equal(calls, 1);
    for (const item of rr.cache.values()) rr.dispose(item);
    rr.cache.clear();
    await assert.rejects(
      rr.load(0, () => false),
      (e) => e.name === "AbortError",
    );
    assert.equal(calls, 1);
    assert.equal(rr.prefetchScale, 1);
    await rr.close();
    delete globalThis.Image;
  });
  const book = {
    hash: "e".repeat(64),
    title: "テスト",
    pages: [{}, {}, {}, {}],
    position: 0,
    status: "unread",
    progress: 0,
    lastRead: 0,
  };
  const errors = [],
    r = new Reader({
      settings: { ...DEFAULTS, before: 0, after: 0 },
      onSettings: () => {},
      onClose: () => {},
      onError: (e) => errors.push(e),
    });
  r.active = true;
  r.book = { ...book };
  r.errorPosition = null;
  r.load = async (i) => ({
    url: "blob:test-" + i,
    img: Object.assign(new Element(), { src: "blob:test-" + i }),
    width: i === 2 ? 1200 : 800,
    height: i === 2 ? 800 : 1200,
    cost: 1,
  });
  r.prefetch = () => {};
  await test("ビューアー: 成功した表示だけ進捗確定・最終ページで読了", async () => {
    await r.show(0);
    await r.saveQueue;
    assert.equal((await db.read("books", book.hash)).status, "reading");
    await r.show(3);
    await r.saveQueue;
    assert.equal((await db.read("books", book.hash)).progress, 100);
    assert.equal((await db.read("books", book.hash)).status, "read");
    const g = r.generation;
    r.move(1);
    assert.equal(r.generation, g);
  });
  await test("ビューアー: 次画像準備中は現在のDOMを保持・古い要求は破棄", async () => {
    await r.show(0);
    const old = r.canvas.children[0],
      baseLoad = r.load;
    let resolve;
    const delay = new Promise((r) => (resolve = r));
    r.load = (i) => (i === 1 ? delay : baseLoad(i));
    const first = r.show(1);
    assert.equal(r.canvas.children[0], old);
    await r.show(2);
    resolve(await baseLoad(1));
    await first;
    assert.equal(r.position, 2);
    assert.equal(r.canvas.children[0].src, "blob:test-2");
    r.load = baseLoad;
  });
  await test("ビューアー: 拡大率を維持し次・前とも右上、収まる軸は中央", async () => {
    r.zoom = 2;
    await r.show(0);
    assert.equal(r.pan.x, 390 - r.drawW);
    assert.equal(r.pan.y, 0);
    await r.show(2);
    assert.equal(r.zoom, 2);
    assert.equal(r.pan.x, 390 - r.drawW);
    assert.equal(r.pan.y, (844 - r.drawH) / 2);
    await r.show(1);
    assert.equal(r.zoom, 2);
    assert.equal(r.pan.x, 390 - r.drawW);
    assert.equal(r.pan.y, 0);
  });
  await test("ビューアー: 見開き・方向の左右配置・回転時のページ包含", async () => {
    r.zoom = 1;
    r.settings.portrait = "spread";
    await r.show(1);
    assert.equal(r.group.start, 1);
    assert.equal(r.group.end, 1);
    r.settings.firstSolo = false;
    await r.show(1);
    assert.equal(r.group.start, 0);
    assert.equal(r.group.end, 1);
    assert.equal(r.canvas.children[0].src, "blob:test-1");
    r.settings.direction = "ltr";
    await r.show(1);
    assert.equal(r.canvas.children[0].src, "blob:test-0");
    r.stage.clientWidth = 844;
    r.stage.clientHeight = 390;
    r.settings.landscape = "single";
    await r.show(1);
    assert.equal(r.position, 1);
    r.settings.landscape = "spread";
    await r.show(1);
    assert(r.group.start <= 1 && r.group.end >= 1);
  });
  await test("ビューアー: 画像エラーでも現在画像を保持し位置を保存しない", async () => {
    r.settings.landscape = "single";
    await r.show(0);
    await r.saveQueue;
    const current = r.canvas.children[0],
      baseLoad = r.load;
    r.load = async () => {
      throw Error("破損画像");
    };
    await r.show(1);
    assert.equal(r.canvas.children[0], current);
    assert.equal(r.errorPosition, 1);
    assert.equal(get("readerError").hidden, false);
    assert.equal((await db.read("books", book.hash)).position, 0);
    r.load = baseLoad;
    await r.show(2);
    assert.equal(get("readerError").hidden, true);
    assert.equal(r.position, 2);
  });
  await test("ビューアー: 中央メニュー・左右余白タップ・左右スワイプ・拡大ドラッグ優先", async () => {
    r.stage.clientWidth = 390;
    r.stage.clientHeight = 844;
    r.settings.portrait = "single";
    r.settings.direction = "rtl";
    r.zoom = 1;
    await r.show(0);
    get("readerMenu").hidden = true;
    r.tap(195);
    assert.equal(get("readerMenu").hidden, false);
    r.tap(195);
    assert.equal(get("readerMenu").hidden, true);
    const moves = [],
      move = r.move;
    r.move = (d) => moves.push(d);
    r.tap(5);
    r.tap(385);
    assert.deepEqual(moves, [1, -1]);
    moves.length = 0;
    const event = (id, x, y = 300) => ({
      pointerId: id,
      button: 0,
      clientX: x,
      clientY: y,
      type: "pointerup",
    });
    const gesture = (from, to) => {
      r.stage.events.pointerdown(event(1, from));
      r.stage.events.pointermove(event(1, to));
      r.stage.events.pointerup(event(1, to));
    };
    gesture(50, 150);
    assert.deepEqual(moves, [1]);
    moves.length = 0;
    r.zoom = 2;
    r.layout(true);
    gesture(50, 150);
    assert.deepEqual(moves, []);
    r.move = move;
  });
  await test("ビューアー: ピンチ縮小は縦持ちで横幅、横持ちで高さを下限にする", async () => {
    const event = (id, x) => ({
      pointerId: id, button: 0, clientX: x, clientY: 300,
      type: "pointerup",
    });
    for (const scenario of [
      { vw: 390, vh: 844, width: 800, height: 2400, size: "fit" },
      { vw: 844, vh: 390, width: 800, height: 1200, size: "fit" },
      { vw: 844, vh: 390, width: 1600, height: 1200, size: "fit" },
      { vw: 844, vh: 390, width: 2400, height: 800, size: "fit" },
      { vw: 844, vh: 390, width: 800, height: 1200, size: "width" },
      { vw: 844, vh: 390, width: 800, height: 1200, size: "custom" },
      { vw: 390, vh: 844, width: 1600, height: 1200, size: "fit" },
      { vw: 390, vh: 844, width: 800, height: 1200, size: "width" },
      { vw: 390, vh: 844, width: 800, height: 1200, size: "custom" },
    ]) {
      r.stage.clientWidth = scenario.vw;
      r.stage.clientHeight = scenario.vh;
      r.natural = { width: scenario.width, height: scenario.height };
      r.settings.size = scenario.size;
      r.settings.width = 10;
      r.zoom = 20;
      r.layout(true);
      r.stage.events.pointerdown(event(1, 100));
      r.stage.events.pointerdown(event(2, 300));
      r.stage.events.pointermove(event(2, 101));
      const landscape = scenario.vw > scenario.vh;
      const extent = () => landscape ? r.drawH : r.drawW;
      const limit = landscape ? scenario.vh : scenario.vw;
      assert(Math.abs(extent() - limit) < 1e-8);
      if (landscape) {
        assert(Math.abs(r.pan.y) < 1e-8);
        if (scenario.width < scenario.height) assert(r.drawW < scenario.vw);
      } else assert(Math.abs(r.pan.x) < 1e-8);
      assert(Math.abs(r.drawH / r.drawW - scenario.height / scenario.width) < 1e-8);
      r.stage.events.pointermove(event(2, 100));
      assert(Math.abs(extent() - limit) < 1e-8);
      r.stage.events.pointermove(event(2, 200));
      assert(extent() >= limit);
      r.stage.events.pointerup(event(2, 200));
      r.stage.events.pointerup(event(1, 100));
    }
    r.stage.clientWidth = 390;
    r.stage.clientHeight = 844;
    r.settings.size = "fit";
    r.settings.width = 100;
    await r.show(0);
  });
  await test("ビューアー: 安全領域で表示位置がずれてもピンチの中心を維持", async () => {
    r.stage.left = 30;
    r.stage.top = 78;
    r.zoom = 2;
    r.pan = { x: -100, y: -100 };
    r.layout();
    const event = (id, x) => ({
      pointerId: id, button: 0, clientX: x + 30, clientY: 378,
      type: "pointerup",
    });
    r.stage.events.pointerdown(event(1, 100));
    r.stage.events.pointerdown(event(2, 200));
    r.stage.events.pointermove(event(2, 250));
    assert.equal(r.zoom, 3);
    assert.equal(r.pan.x, -200);
    assert.equal(r.pan.y, -300);
    r.stage.events.pointerup(event(2, 250));
    r.stage.events.pointerup(event(1, 100));
    r.stage.left = 0;
    r.stage.top = 0;
  });
  await test("ビューアー: ピンチ倍率・リセット・閲覧終了時に画像DOMを解放", async () => {
    r.zoom = 1;
    r.layout(true);
    const event = (id, x, y) => ({
      pointerId: id,
      button: 0,
      clientX: x,
      clientY: y,
      type: "pointerup",
    });
    r.stage.events.pointerdown(event(1, 100, 300));
    r.stage.events.pointerdown(event(2, 200, 300));
    r.stage.events.pointermove(event(2, 300, 300));
    assert.equal(r.zoom, 2);
    r.stage.events.pointerup(event(2, 300, 300));
    r.stage.events.pointerup(event(1, 100, 300));
    get("resetZoom").onclick();
    assert.equal(r.zoom, 1);
    await r.close();
    assert.equal(r.canvas.children.length, 0);
    assert.equal(r.cache.size, 0);
    assert.equal(r.natural, null);
    assert.equal(errors.length, 0);
  });
  database.close();
  await new Promise((resolve) => {
    indexedDB.deleteDatabase(database.name).onsuccess = resolve;
  });
  delete globalThis.document;
  delete globalThis.window;
}
