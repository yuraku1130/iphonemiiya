import { WorkerRPC } from "./rpc.js";
import { original, put } from "./db.js";
import {
  DEFAULTS,
  LIMITS,
  groupAt,
  baseSize,
  anchor,
  clampPan,
  readingProgress,
} from "./core.js";
import { decodeBlob } from "./images.js";
const $ = (id) => document.getElementById(id);
export class Reader {
  constructor({ settings, onSettings, onClose, onError }) {
    this.settings = settings;
    this.onSettings = onSettings;
    this.onClose = onClose;
    this.onError = onError;
    this.cache = new Map();
    this.meta = new Map();
    this.loads = new Map();
    this.queue = Promise.resolve();
    this.generation = 0;
    this.zoom = 1;
    this.points = new Map();
    this.prefetchScale = 1;
    this.view = $("reader");
    this.canvas = $("pages");
    this.stage = $("viewport");
    this.bind();
  }
  orientation() {
    return this.stage.clientWidth > this.stage.clientHeight
      ? "landscape"
      : "portrait";
  }
  async open(book) {
    this.book = book;
    this.active = true;
    this.generation++;
    this.rpc = new WorkerRPC();
    this.view.hidden = false;
    document.body.classList.add("reading");
    $("readerMenu").hidden = true;
    this.zoom = 1;
    this.position = book.position;
    this.group = null;
    this.errorPosition = null;
    await this.rpc.call("open", { file: await original(book.storageName) });
    await this.show(book.position);
  }
  async close() {
    this.active = false;
    this.generation++;
    this.thumbsClose();
    this.rpc?.terminate();
    this.rpc = null;
    for (const item of this.cache.values()) this.dispose(item);
    this.cache.clear();
    this.loads.clear();
    this.meta.clear();
    this.canvas.replaceChildren();
    this.natural = null;
    this.pan = null;
    this.prefetchScale = 1;
    this.queue = Promise.resolve();
    this.view.hidden = true;
    document.body.classList.remove("reading");
    await this.saveQueue;
    this.book = null;
    this.onClose();
  }
  dispose(item) {
    URL.revokeObjectURL(item.url);
    item.img.src = "";
  }
  load(i, valid = () => true) {
    if (this.cache.has(i)) {
      const item = this.cache.get(i);
      this.cache.delete(i);
      this.cache.set(i, item);
      return Promise.resolve(item);
    }
    if (this.loads.has(i)) {
      const pending = this.loads.get(i);
      pending.validators.push(valid);
      return pending;
    }
    const rpc = this.rpc,
      book = this.book;
    const request = this.queue
      .catch(() => {})
      .then(async () => {
        if (!request.validators.some((check) => check()))
          throw new DOMException("不要な画像準備を中断しました", "AbortError");
        if (!this.active || rpc !== this.rpc) throw Error("閲覧を終了しました");
        const blob = await rpc.call("extract", { index: book.pages[i].index });
        const item = await decodeBlob(blob);
        if (
          !this.active ||
          rpc !== this.rpc ||
          !request.validators.some((check) => check())
        ) {
          this.dispose(item);
          throw new DOMException("不要な画像準備を中断しました", "AbortError");
        }
        this.cache.set(i, item);
        this.meta.set(i, { width: item.width, height: item.height });
        return item;
      });
    this.queue = request.then(
      () => {},
      () => {},
    );
    this.loads.set(i, request);
    request.validators = [valid];
    request.then(
      () => {
        if (this.loads.get(i) === request) this.loads.delete(i);
      },
      (e) => {
        if (this.loads.get(i) === request) {
          this.loads.delete(i);
          if (e.name !== "AbortError") {
            this.prefetchScale = 0;
            const keep = new Set(this.currentIndices());
            for (const [page, item] of this.cache)
              if (!keep.has(page)) {
                this.dispose(item);
                this.cache.delete(page);
              }
          }
        }
      },
    );
    return request;
  }
  trim(protect = []) {
    const keep = new Set(protect);
    let total = [...this.cache.values()].reduce((s, x) => s + x.cost, 0);
    for (const [i, item] of this.cache) {
      if (total <= LIMITS.cacheBytes) break;
      if (!keep.has(i)) {
        total -= item.cost;
        this.dispose(item);
        this.cache.delete(i);
      }
    }
    if (total > LIMITS.cacheBytes) this.prefetchScale = 0;
  }
  async wide(i, gen = this.generation) {
    if (this.meta.has(i)) {
      let m = this.meta.get(i);
      return m.width > m.height;
    }
    const rpc = this.rpc;
    try {
      let m = await this.load(i, () => gen === this.generation);
      this.trim(this.currentIndices());
      return m.width > m.height;
    } catch (e) {
      if (this.active && rpc === this.rpc && e.name !== "AbortError") {
        this.meta.set(i, { width: 1, height: 1, error: e.message });
      }
      return false;
    }
  }
  currentIndices() {
    if (!this.group) return [];
    return Array.from(
      { length: this.group.end - this.group.start + 1 },
      (_, i) => this.group.start + i,
    );
  }
  async show(target) {
    if (!this.active) return;
    target = Math.max(0, Math.min(this.book.pages.length - 1, target));
    const gen = ++this.generation;
    this.target = target;
    $("readerBusy").hidden = false;
    $("readerBusy").textContent = "ページを準備中…";
    let group;
    try {
      group =
        this.settings[this.orientation()] === "spread"
          ? await groupAt(
              target,
              this.book.pages.length,
              (i) => {
                if (gen !== this.generation)
                  throw Error("表示要求を更新しました");
                return this.wide(i, gen);
              },
              this.settings,
            )
          : { start: target, end: target, previous: target - 1 };
      if (gen !== this.generation) return;
      const ids = Array.from(
        { length: group.end - group.start + 1 },
        (_, i) => group.start + i,
      );
      const items = [];
      for (const i of ids)
        items.push(await this.load(i, () => gen === this.generation));
      if (gen !== this.generation) return;
      const physical =
        this.settings.direction === "rtl" ? [...items].reverse() : items;
      const h = Math.max(...items.map((x) => x.height));
      this.natural = {
        width: items.reduce((s, x) => s + (x.width * h) / x.height, 0),
        height: h,
      };
      const fragment = document.createDocumentFragment();
      for (const item of physical) {
        const img = item.img;
        img.alt = "";
        img.draggable = false;
        img.style.width =
          ((item.width * h) / item.height / this.natural.width) * 100 + "%";
        fragment.append(img);
      }
      this.canvas.replaceChildren(fragment);
      this.group = group;
      this.position = group.start;
      this.errorPosition = null;
      $("readerError").hidden = true;
      this.layout(true);
      this.updateMenu();
      this.trim(ids);
      const b = this.book;
      b.position = group.start;
      b.progress = readingProgress(group.end, b.pages.length);
      b.status = group.end === b.pages.length - 1 ? "read" : "reading";
      b.lastRead = Date.now();
      const snapshot = { ...b };
      this.saveQueue = (this.saveQueue || Promise.resolve())
        .catch(() => {})
        .then(() => put("books", snapshot));
      this.saveQueue.catch((e) =>
        this.onError("読書位置を保存できません: " + e.message),
      );
      this.prefetch(gen);
    } catch (e) {
      if (gen !== this.generation) return;
      this.errorPosition = target;
      this.position = target;
      $("readerErrorText").textContent =
        `${target + 1}ページ: ${e.message}。前後のページへ移動できます。`;
      $("readerError").hidden = false;
      $("readerMenu").hidden = false;
      this.updateMenu();
    } finally {
      if (gen === this.generation) $("readerBusy").hidden = true;
    }
  }
  async prefetch(gen) {
    const current = this.group;
    const targets = [];
    for (
      let n = 1;
      n <=
      Math.max(this.settings.before, this.settings.after) * this.prefetchScale;
      n++
    ) {
      if (n <= this.settings.after && current.end + n < this.book.pages.length)
        targets.push(current.end + n);
      if (n <= this.settings.before && current.start - n >= 0)
        targets.push(current.start - n);
    }
    for (const i of targets) {
      await new Promise((r) => setTimeout(r, 30));
      if (gen !== this.generation || !this.active) return;
      try {
        await this.load(i, () => gen === this.generation);
        this.trim(this.currentIndices());
      } catch (e) {
        if (this.active && gen === this.generation && e.name !== "AbortError")
          this.meta.set(i, { width: 1, height: 1, error: e.message });
        break;
      }
    }
  }
  move(delta) {
    if (!this.active) return;
    let target;
    if (this.errorPosition !== null) target = this.errorPosition + delta;
    else if (delta > 0)
      target = this.group ? this.group.end + 1 : this.position + 1;
    else target = this.group?.previous ?? this.position - 1;
    if (target < 0 || target >= this.book.pages.length) return;
    this.show(target);
  }
  layout(reset = false) {
    if (!this.natural) return;
    const vw = this.stage.clientWidth,
      vh = this.stage.clientHeight;
    const base = baseSize(
      vw,
      vh,
      this.natural.width,
      this.natural.height,
      this.settings.size,
      this.settings.width,
    );
    this.drawW = base.width * this.zoom;
    this.drawH = base.height * this.zoom;
    if (reset || !this.pan)
      this.pan = anchor(vw, vh, this.drawW, this.drawH, this.zoom > 1.001);
    this.pan = clampPan(this.pan.x, this.pan.y, vw, vh, this.drawW, this.drawH);
    this.canvas.style.width = this.drawW + "px";
    this.canvas.style.height = this.drawH + "px";
    this.canvas.style.transform = `translate(${this.pan.x}px,${this.pan.y}px)`;
  }
  updateMenu() {
    $("readerTitle").textContent = this.book.title;
    $("pageCount").textContent =
      `${this.position + 1}${this.group && this.errorPosition === null && this.group.end > this.position ? "–" + (this.group.end + 1) : ""} / ${this.book.pages.length}`;
    for (const id of ["pageRange", "pageNumber"]) {
      $(id).max = this.book.pages.length;
      $(id).value = this.position + 1;
    }
    $("readerMode").value = this.settings[this.orientation()];
    $("sizeMode").value = this.settings.size;
    $("customWidth").value = this.settings.width;
    $("direction").value = this.settings.direction;
    $("firstSolo").checked = this.settings.firstSolo;
  }
  change(key, value) {
    this.settings[key] = value;
    this.onSettings(this.settings);
    if (
      ["portrait", "landscape", "direction", "offset", "firstSolo"].includes(
        key,
      )
    )
      this.show(this.position);
    else this.layout(true);
  }
  tap(x) {
    if (!$("readerMenu").hidden) {
      $("readerMenu").hidden = true;
      return;
    }
    const ratio = x / this.stage.clientWidth;
    if (ratio > 0.33 && ratio < 0.67) {
      $("readerMenu").hidden = false;
      return;
    }
    this.move(ratio < 0.33 === (this.settings.direction === "rtl") ? 1 : -1);
  }
  bind() {
    $("backShelf").onclick = () => this.close().catch(this.onError);
    $("closeMenu").onclick = () => {
      $("readerMenu").hidden = true;
    };
    $("prevPage").onclick = () => this.move(-1);
    $("nextPage").onclick = () => this.move(1);
    $("errorPrev").onclick = () => this.move(-1);
    $("errorNext").onclick = () => this.move(1);
    $("pageRange").onchange = (e) => this.show(+e.target.value - 1);
    $("jumpForm").onsubmit = (e) => {
      e.preventDefault();
      this.show(+$("pageNumber").value - 1);
    };
    $("readerMode").onchange = (e) =>
      this.change(this.orientation(), e.target.value);
    $("sizeMode").onchange = (e) => this.change("size", e.target.value);
    $("customWidth").onchange = (e) =>
      this.change("width", Math.max(10, Math.min(100, +e.target.value || 100)));
    $("direction").onchange = (e) => this.change("direction", e.target.value);
    $("firstSolo").onchange = (e) => this.change("firstSolo", e.target.checked);
    $("shiftSpread").onclick = () =>
      this.change("offset", 1 - this.settings.offset);
    $("resetZoom").onclick = () => {
      this.zoom = 1;
      this.layout(true);
    };
    $("showThumbs").onclick = () => this.thumbsOpen();
    $("closeThumbs").onclick = () => this.thumbsClose();
    window.addEventListener("resize", () => {
      if (this.active) {
        this.thumbsClose();
        this.show(this.position);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (
        !this.active ||
        /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) ||
        document.querySelector("dialog[open]")
      )
        return;
      if (e.key === "Escape") {
        $("readerMenu").hidden = !$("readerMenu").hidden;
      }
      if (e.key === "ArrowLeft")
        this.move(this.settings.direction === "rtl" ? 1 : -1);
      if (e.key === "ArrowRight")
        this.move(this.settings.direction === "rtl" ? -1 : 1);
    });
    this.stage.addEventListener("contextmenu", (e) => e.preventDefault());
    const localPointer = (e) => {
      const rect = this.stage.getBoundingClientRect();
      return {
        pointerId: e.pointerId,
        button: e.button,
        type: e.type,
        clientX: e.clientX - rect.left,
        clientY: e.clientY - rect.top,
      };
    };
    this.stage.addEventListener("pointerdown", (e) => {
      e = localPointer(e);
      if (e.button !== 0) return;
      this.stage.setPointerCapture(e.pointerId);
      this.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.points.size === 1) {
        this.gesture = {
          startX: e.clientX,
          startY: e.clientY,
          x: e.clientX,
          y: e.clientY,
          time: Date.now(),
          moved: 0,
          pinch: false,
        };
      }
      if (this.points.size === 2) {
        const p = [...this.points.values()];
        this.pinch = {
          distance: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y),
          zoom: this.zoom,
          pan: { ...this.pan },
          mid: { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 },
        };
        this.gesture.pinch = true;
      }
    });
    this.stage.addEventListener("pointermove", (e) => {
      e = localPointer(e);
      if (!this.points.has(e.pointerId) || !this.pan) return;
      this.points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const g = this.gesture;
      g.moved = Math.max(
        g.moved,
        Math.hypot(e.clientX - g.startX, e.clientY - g.startY),
      );
      if (this.points.size === 2 && this.pinch) {
        const p = [...this.points.values()],
          pin = this.pinch;
        const minZoom = this.orientation() === "landscape"
          ? this.stage.clientHeight / (this.drawH / this.zoom)
          : this.stage.clientWidth / (this.drawW / this.zoom);
        const zoom = Math.max(
          minZoom,
          Math.min(
            Math.max(8, minZoom),
            (pin.zoom * Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y)) /
              pin.distance,
          ),
        );
        const factor = zoom / pin.zoom;
        this.zoom = zoom;
        this.pan = {
          x: (p[0].x + p[1].x) / 2 - (pin.mid.x - pin.pan.x) * factor,
          y: (p[0].y + p[1].y) / 2 - (pin.mid.y - pin.pan.y) * factor,
        };
        this.layout();
      } else if (
        !g.pinch &&
        (this.zoom > 1.001 ||
          this.drawW > this.stage.clientWidth + 1 ||
          this.drawH > this.stage.clientHeight + 1)
      ) {
        this.pan.x += e.clientX - g.x;
        this.pan.y += e.clientY - g.y;
        this.layout();
      }
      g.x = e.clientX;
      g.y = e.clientY;
    });
    const up = (e) => {
      e = localPointer(e);
      if (!this.points.has(e.pointerId)) return;
      this.points.delete(e.pointerId);
      if (this.points.size) return;
      const g = this.gesture;
      if (e.type === "pointercancel" || g.pinch) return;
      const dx = e.clientX - g.startX,
        dy = e.clientY - g.startY;
      if (g.moved < 12 && Date.now() - g.time < 600) this.tap(e.clientX);
      else if (
        this.zoom <= 1.001 &&
        this.drawW <= this.stage.clientWidth + 1 &&
        this.drawH <= this.stage.clientHeight + 1 &&
        Math.abs(dx) > 45 &&
        Math.abs(dx) > Math.abs(dy) * 1.3
      )
        this.move(dx > 0 === (this.settings.direction === "rtl") ? 1 : -1);
    };
    this.stage.addEventListener("pointerup", up);
    this.stage.addEventListener("pointercancel", up);
  }
  thumbsOpen() {
    this.thumbsClose();
    $("thumbDialog").showModal();
    this.thumbGeneration = (this.thumbGeneration || 0) + 1;
    const gen = this.thumbGeneration;
    const list = $("thumbList");
    this.thumbURLs = [];
    this.thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting) {
            this.thumbObserver.unobserve(entry.target);
            this.thumbnail(entry.target, +entry.target.dataset.page, gen);
          }
      },
      { root: list, rootMargin: "120px" },
    );
    for (let i = 0; i < this.book.pages.length; i++) {
      const btn = document.createElement("button");
      btn.className = "thumb";
      btn.dataset.page = i;
      btn.textContent = String(i + 1);
      btn.onclick = () => {
        this.thumbsClose();
        this.show(i);
      };
      list.append(btn);
      this.thumbObserver.observe(btn);
    }
    list
      .querySelector(`[data-page="${this.position}"]`)
      ?.scrollIntoView({ block: "center" });
  }
  async thumbnail(btn, i, gen) {
    try {
      if (gen !== this.thumbGeneration) return;
      const item = await this.load(i, () => gen === this.thumbGeneration);
      if (gen !== this.thumbGeneration) return;
      const c = document.createElement("canvas");
      c.width = 100;
      c.height = Math.max(1, Math.round((100 * item.height) / item.width));
      if (c.height > 200) c.height = 200;
      const ctx = c.getContext("2d");
      const fit = Math.min(c.width / item.width, c.height / item.height);
      ctx.drawImage(item.img, 0, 0, item.width * fit, item.height * fit);
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.65));
      c.width = c.height = 0;
      if (gen !== this.thumbGeneration || !blob) return;
      const url = URL.createObjectURL(blob);
      this.thumbURLs.push(url);
      const img = document.createElement("img");
      img.src = url;
      img.alt = `${i + 1}ページ`;
      btn.prepend(img);
      this.trim(this.currentIndices());
    } catch (e) {
      if (gen === this.thumbGeneration && e.name !== "AbortError") {
        btn.title = e.message;
        btn.textContent = `${i + 1}（画像エラー）`;
      }
    }
  }
  thumbsClose() {
    this.thumbGeneration = (this.thumbGeneration || 0) + 1;
    this.thumbObserver?.disconnect();
    for (const u of this.thumbURLs || []) URL.revokeObjectURL(u);
    this.thumbURLs = [];
    $("thumbList").replaceChildren();
    $("thumbDialog").close();
  }
}
