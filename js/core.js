export const VERSION = "1.0.4";
export const LIMITS = Object.freeze({
  entryBytes: 64 * 1024 * 1024,
  pixels: 48 * 1024 * 1024,
  axis: 16384,
  entries: 50000,
  cacheBytes: 96 * 1024 * 1024,
});
export const DEFAULTS = Object.freeze({
  portrait: "single",
  landscape: "single",
  direction: "rtl",
  firstSolo: true,
  offset: 0,
  size: "contain",
  width: 100,
  before: 3,
  after: 3,
});
const collator = new Intl.Collator("ja", {
  numeric: true,
  sensitivity: "base",
});
export function natural(a, b) {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
export function imagePath(name) {
  const parts = name.replaceAll("\\", "/").split("/");
  return (
    !parts.some((p) => p === "__MACOSX" || p === ".DS_Store") &&
    /\.(jpe?g|png|webp|avif)$/i.test(name)
  );
}
export function pageEntries(entries) {
  return entries
    .map((e, index) => ({ ...e, index }))
    .filter((e) => !e.directory && imagePath(e.filename))
    .sort((a, b) => natural(a.filename, b.filename) || a.index - b.index);
}
export function visibleBooks(
  books,
  { query = "", filter = "all", sort = "title", desc = false } = {},
) {
  return books
    .filter(
      (b) =>
        b.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()) &&
        (filter === "all" ||
          (filter === "favorite" ? b.favorite : b.status === filter)),
    )
    .sort((a, b) => {
      let c =
        sort === "title"
          ? natural(a.title, b.title)
          : (a[sort] || 0) - (b[sort] || 0);
      return (desc ? -1 : 1) * (c || natural(a.hash, b.hash));
    });
}
export function readingProgress(last, total) {
  return total ? Math.round(((last + 1) / total) * 100) : 0;
}
export function anchor(viewW, viewH, width, height, zoomed) {
  return {
    x:
      width <= viewW
        ? (viewW - width) / 2
        : zoomed
          ? viewW - width
          : (viewW - width) / 2,
    y:
      height <= viewH
        ? (viewH - height) / 2
        : zoomed
          ? 0
          : (viewH - height) / 2,
  };
}
export function clampPan(x, y, vw, vh, w, h) {
  return {
    x: w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, x)),
    y: h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, y)),
  };
}
export function baseSize(vw, vh, w, h, mode, percent) {
  let s =
    mode === "contain"
      ? Math.min(vw / w, vh / h)
      : (vw / w) * (mode === "custom" ? percent / 100 : 1);
  return { width: w * s, height: h * s };
}
// Deterministic groups, with dimensions resolved lazily by the caller.
export async function groupAt(
  target,
  count,
  wide,
  { firstSolo = true, offset = 0 } = {},
) {
  let i = 0,
    previous = null;
  while (i < count) {
    let size = 1;
    if (
      !((firstSolo && i === 0) || (offset && i === (firstSolo ? 1 : 0))) &&
      i + 1 < count &&
      !(await wide(i)) &&
      !(await wide(i + 1))
    )
      size = 2;
    const g = { start: i, end: i + size - 1, previous };
    if (target <= g.end) return g;
    previous = i;
    i += size;
  }
  return { start: count - 1, end: count - 1, previous };
}
export function validateSettings(s) {
  if (!s || typeof s !== "object" || Array.isArray(s))
    throw Error("設定の形式が不正です");
  const out = { ...DEFAULTS };
  for (const k of ["portrait", "landscape"])
    if (k in s) {
      if (!["single", "spread"].includes(s[k]))
        throw Error("表示モードが不正です");
      out[k] = s[k];
    }
  for (const [k, values] of [
    ["direction", ["rtl", "ltr"]],
    ["size", ["contain", "width", "custom"]],
  ])
    if (k in s) {
      if (!values.includes(s[k])) throw Error("設定値が不正です: " + k);
      out[k] = s[k];
    }
  for (const [k, min, max] of [
    ["width", 10, 100],
    ["before", 0, 10],
    ["after", 0, 10],
    ["offset", 0, 1],
  ])
    if (k in s) {
      if (!Number.isInteger(s[k]) || s[k] < min || s[k] > max)
        throw Error("設定範囲が不正です: " + k);
      out[k] = s[k];
    }
  if ("firstSolo" in s) {
    if (typeof s.firstSolo !== "boolean") throw Error("先頭単独設定が不正です");
    out.firstSolo = s.firstSolo;
  }
  return out;
}
export function validateBackup(data) {
  if (
    !data ||
    data.schemaVersion !== 1 ||
    !Array.isArray(data.books) ||
    data.books.length > 100000
  )
    throw Error("対応していないバックアップ形式です");
  const hashes = new Set();
  const books = data.books.map((b) => {
    if (
      !b ||
      !/^[a-f0-9]{64}$/.test(b.hash) ||
      hashes.has(b.hash) ||
      typeof b.title !== "string" ||
      !b.title.trim() ||
      b.title.length > 1000 ||
      !Number.isSafeInteger(b.position) ||
      b.position < 0 ||
      !Number.isInteger(b.progress) ||
      b.progress < 0 ||
      b.progress > 100 ||
      !["unread", "reading", "read"].includes(b.status) ||
      typeof b.favorite !== "boolean" ||
      !Number.isSafeInteger(b.lastRead) ||
      b.lastRead < 0
    )
      throw Error("管理情報が不正または重複しています");
    if (
      (b.status === "unread" && b.progress !== 0) ||
      (b.status === "read" && b.progress !== 100)
    )
      throw Error("状態と進捗が一致しません");
    hashes.add(b.hash);
    return {
      hash: b.hash,
      title: b.title,
      position: b.position,
      progress: b.progress,
      status: b.status,
      favorite: b.favorite,
      lastRead: b.lastRead,
    };
  });
  return { schemaVersion: 1, settings: validateSettings(data.settings), books };
}
export function restoreBook(book, record) {
  return {
    ...book,
    ...record,
    position: Math.min(record.position, book.pages.length - 1),
  };
}
export function statusChange(b, status) {
  return {
    ...b,
    status,
    progress: status === "unread" ? 0 : status === "read" ? 100 : b.progress,
    position: status === "unread" ? 0 : b.position,
  };
}
export function bytes(n) {
  if (!Number.isFinite(n)) return "取得不可";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < 4) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}
