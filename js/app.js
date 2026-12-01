import {
  VERSION,
  DEFAULTS,
  visibleBooks,
  bytes,
  validateBackup,
  validateSettings,
  restoreBook,
  statusChange,
} from "./core.js";
import * as db from "./db.js";
import { WorkerRPC } from "./rpc.js";
import { Reader } from "./reader.js";
const $ = (id) => document.getElementById(id),
  states = { unread: "未読", reading: "読書途中", read: "読了" };
let books = [],
  settings = { ...DEFAULTS },
  selected = new Set(),
  selectMode = false,
  filter = "all",
  desc = false,
  importing = false,
  mutating = false,
  reader,
  registration,
  importRPC,
  importCall,
  cancelled = false,
  managed,
  ready = false;
let releaseLock,
  updating = false;
function error(e) {
  const message = e?.message || String(e);
  showMessage("エラー", message);
  console.error(e);
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 6000);
}
function showMessage(title, body) {
  $("messageTitle").textContent = title;
  $("messageBody").textContent = body;
  if (!$("messageDialog").open) $("messageDialog").showModal();
}
function busy() {
  return importing || mutating || reader?.active;
}
function enabled() {
  if (!ready) throw Error("この環境ではまだ保存操作を利用できません");
  if (importing || mutating || updating)
    throw Error("処理が完了するまでお待ちください");
}
async function reload() {
  books = await db.read("books");
  render();
}
function current() {
  return visibleBooks(books, {
    query: $("search").value,
    filter,
    sort: $("sort").value,
    desc,
  });
}
function render() {
  const list = $("bookList"),
    fragment = document.createDocumentFragment(),
    filtered = current();
  $("shelfSummary").textContent =
    `${books.length}冊 · 原本ZIP ${bytes(books.reduce((s, b) => s + b.bytes, 0))}`;
  $("resultCount").textContent =
    `${filtered.length}冊${$("search").value ? " が見つかりました" : ""}`;
  $("empty").hidden = filtered.length > 0;
  $("selectionBar").hidden = !selectMode;
  $("selectMode").textContent = selectMode ? "選択を終了" : "複数選択";
  $("selectedCount").textContent = selected.size + "冊選択";
  for (const b of filtered) {
    const row = document.createElement("div");
    row.className = "book-row" + (selected.has(b.hash) ? " selected" : "");
    row.setAttribute("role", "listitem");
    if (selectMode) {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = selected.has(b.hash);
      check.setAttribute("aria-label", b.title + "を選択");
      check.onchange = () => toggleSelection(b.hash);
      row.append(check);
    }
    const open = document.createElement("button");
    open.className = "book-open";
    const title = document.createElement("span");
    title.className = "book-title";
    title.textContent = (b.favorite ? "★ " : "") + b.title;
    const meta = document.createElement("span");
    meta.className = "book-meta";
    for (const text of [bytes(b.bytes), states[b.status], `${b.progress}%`]) {
      const span = document.createElement("span");
      span.textContent = text;
      meta.append(span);
    }
    const progress = document.createElement("span");
    progress.className = "book-progress";
    progress.setAttribute("role", "progressbar");
    progress.setAttribute("aria-label", "読書進捗");
    progress.setAttribute("aria-valuenow", b.progress);
    progress.setAttribute("aria-valuemin", "0");
    progress.setAttribute("aria-valuemax", "100");
    const fill = document.createElement("span");
    fill.style.width = b.progress + "%";
    progress.append(fill);
    open.append(title, meta, progress);
    let timer,
      suppress = false,
      start;
    const clear = () => clearTimeout(timer);
    open.onpointerdown = (e) => {
      if (e.button !== 0) return;
      suppress = false;
      start = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        suppress = true;
        manage(b);
      }, 550);
    };
    open.onpointermove = (e) => {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10)
        clear();
    };
    open.onpointerup = clear;
    open.onpointercancel = clear;
    open.oncontextmenu = (e) => {
      e.preventDefault();
      clear();
      suppress = true;
      manage(b);
    };
    open.onclick = () => {
      if (suppress) {
        suppress = false;
        return;
      }
      if (selectMode) toggleSelection(b.hash);
      else openBook(b);
    };
    const menu = document.createElement("button");
    menu.className = "row-manage";
    menu.textContent = "管理";
    menu.setAttribute("aria-label", b.title + "を管理");
    menu.onclick = () => manage(b);
    row.append(open, menu);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
}
function toggleSelection(hash) {
  selected.has(hash) ? selected.delete(hash) : selected.add(hash);
  render();
}
async function openBook(b) {
  try {
    enabled();
    await reader.open({ ...b });
  } catch (e) {
    error(e);
    if (reader.active) await reader.close();
  }
}
function manage(b) {
  try {
    enabled();
    managed = b;
    $("manageTitle").textContent = b.title;
    $("manageDialog").showModal();
  } catch (e) {
    error(e);
  }
}
async function saveSettings(value) {
  settings = validateSettings(value);
  reader.settings = settings;
  try {
    await db.put("settings", { id: "reader", value: settings });
  } catch (e) {
    error(e);
  }
}
async function applyAction(action, targets) {
  enabled();
  if (!targets.length) return;
  if (action === "export") {
    await exports(targets);
    return;
  }
  if (action === "info") {
    const b = targets[0];
    showMessage(
      "ファイル情報",
      `タイトル: ${b.title}\n元ファイル: ${b.filename}\nZIP容量: ${bytes(b.bytes)} (${b.bytes} bytes)\n画像数: ${b.pages.length}\n登録日時: ${new Date(b.added).toLocaleString("ja-JP")}\n最終閲覧: ${b.lastRead ? new Date(b.lastRead).toLocaleString("ja-JP") : "なし"}\n現在位置: ${b.position + 1}\nSHA-256: ${b.hash}\n原本ZIPは変更されていません。`,
    );
    return;
  }
  if (action === "delete") {
    if (
      !confirm(
        `${targets.length}冊をこの端末の本棚から削除します。保存済み原本ZIPと管理情報を削除します。元の取り込みファイルは削除しません。続行しますか？`,
      )
    )
      return;
    mutating = true;
    try {
      await db.deleteBooks(targets);
      selected.clear();
    } finally {
      mutating = false;
      await reload();
    }
    return;
  }
  if (action === "title") {
    const value = prompt("タイトル（1〜1000文字）", targets[0].title);
    if (value === null) return;
    if (!value.trim() || value.length > 1000)
      throw Error("タイトルは1〜1000文字で入力してください");
    await db.put("books", { ...targets[0], title: value.trim() });
  } else if (action === "reread" || action === "reset") {
    if (
      !confirm(
        action === "reread"
          ? "先頭から読み直し、進捗を再計算しますか？"
          : "読書位置と進捗を未読・先頭に戻しますか？",
      )
    )
      return;
    const b = statusChange(targets[0], "unread");
    await db.put("books", b);
    await reload();
    if (action === "reread") await openBook(b);
    return;
  } else {
    if (
      ["unread", "read"].includes(action) &&
      !confirm(
        `${targets.length}冊を「${states[action]}」に変更しますか？${action === "unread" ? "読書位置も先頭に戻ります。" : ""}`,
      )
    )
      return;
    const changed = targets.map((b) =>
      ["unread", "read"].includes(action)
        ? statusChange(b, action)
        : {
            ...b,
            favorite:
              action === "unfavorite"
                ? false
                : action === "favorite-toggle"
                  ? !b.favorite
                  : true,
          },
    );
    await db.transaction(["books"], (s) =>
      changed.forEach((b) => s.books.put(b)),
    );
  }
  await reload();
}
async function exports(targets) {
  $("exportList").replaceChildren();
  for (const b of targets) {
    const button = document.createElement("button");
    button.textContent = b.filename;
    button.onclick = async () => {
      try {
        button.disabled = true;
        const file = await db.original(b.storageName);
        download(file, safeName(b.filename));
        button.textContent = b.filename + "（保存操作を開始）";
      } catch (e) {
        error(e);
      } finally {
        button.disabled = false;
      }
    };
    $("exportList").append(button);
  }
  $("exportDialog").showModal();
}
function safeName(name) {
  return (
    name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 200) || "comic.zip"
  );
}
const downloadURLs = new Set();
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  downloadURLs.add(url);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    downloadURLs.delete(url);
  }, 120000);
}
async function importFiles(files) {
  enabled();
  if (reader.active) throw Error("本棚に戻って取り込んでください");
  importing = true;
  cancelled = false;
  $("importPanel").hidden = false;
  $("zipInput").disabled = true;
  $("cancelImport").disabled = false;
  const results = [];
  importRPC = new WorkerRPC();
  try {
    for (let i = 0; i < files.length; i++) {
      if (cancelled) {
        for (const f of files.slice(i))
          results.push({ name: f.name, status: "中断", reason: "未処理" });
        break;
      }
      const file = files[i];
      $("importName").textContent = file.name;
      $("importRemaining").textContent =
        `残り${files.length - i}冊（このファイルを含む）`;
      $("importProgress").value = 0;
      const id = crypto.randomUUID(),
        storageName = id + ".zip";
      let journal = false,
        committed = false;
      try {
        if (!/\.zip$/i.test(file.name))
          throw Error("ZIPファイルのみ取り込めます");
        const estimate = await navigator.storage.estimate();
        if (
          Number.isFinite(estimate.quota) &&
          Number.isFinite(estimate.usage) &&
          file.size > estimate.quota - estimate.usage
        )
          throw Error("推定保存容量が不足しています。空きを確認してください");
        await db.put("importJournal", { id, storageName, type: "import" });
        journal = true;
        importCall = importRPC.call(
          "import",
          { file, name: storageName },
          (p) => {
            $("importProgress").value = p;
            $("importRemaining").textContent =
              `残り${files.length - i}冊 · ${p < 1 ? "コピー・SHA-256計算中" : "ZIPの構造と画像一覧を確認中"}`;
          },
        );
        const data = await importCall;
        if (cancelled) throw new DOMException("中断しました", "AbortError");
        if (await db.read("books", data.hash)) {
          results.push({
            name: file.name,
            status: "重複",
            reason: "同一SHA-256の原本を登録済み",
          });
          continue;
        }
        let b = {
          hash: data.hash,
          storageName,
          filename: file.name,
          title: file.name.replace(/\.zip$/i, ""),
          bytes: data.bytes,
          pages: data.pages,
          added: Date.now(),
          lastRead: 0,
          position: 0,
          progress: 0,
          status: "unread",
          favorite: false,
        };
        const restored = await db.read("pendingRestore", b.hash);
        if (restored) b = restoreBook(b, restored);
        await db.commitImport(b, id);
        committed = true;
        results.push({
          name: file.name,
          status: "成功",
          reason: `${b.pages.length}ページ${restored ? "・保留情報を復元" : ""}`,
        });
      } catch (e) {
        results.push({
          name: file.name,
          status: e.name === "AbortError" ? "中断" : "失敗",
          reason:
            e.name === "QuotaExceededError"
              ? "容量不足で保存できませんでした"
              : e.message,
        });
      } finally {
        if (journal && !committed) {
          try {
            await db.removeOriginal(storageName);
            await db.remove("importJournal", id);
          } catch (e) {
            results.push({
              name: file.name,
              status: "後始末保留",
              reason: e.message + "（次回起動時に再試行）",
            });
          }
        }
        importCall = null;
      }
      await reload();
    }
  } finally {
    importRPC.terminate();
    importRPC = null;
    importing = false;
    $("importPanel").hidden = true;
    $("zipInput").disabled = false;
    $("zipInput").value = "";
    await reload();
    const count = (status) => results.filter((r) => r.status === status).length;
    showMessage(
      "取り込み結果",
      `成功 ${count("成功")} / 重複 ${count("重複")} / 失敗 ${count("失敗")} / 中断 ${count("中断")}\n\n` +
        results.map((r) => `${r.status}: ${r.name}\n${r.reason}`).join("\n\n") +
        "\n\n元ファイルは削除していません。保存を確認し、原本は別の場所にも保管してください。",
    );
  }
}
async function storageInfo() {
  const estimate = await navigator.storage.estimate(),
    persisted = navigator.storage.persisted
      ? await navigator.storage.persisted()
      : null;
  const pending = await db.read("pendingRestore");
  const management = new Blob([JSON.stringify({ books, settings, pending })])
    .size;
  const remaining =
    Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage)
      ? Math.max(0, estimate.quota - estimate.usage)
      : NaN;
  $("storageInfo").textContent =
    `登録冊数: ${books.length}冊\nZIP合計: ${bytes(books.reduce((s, b) => s + b.bytes, 0))}\n管理データ: 約${bytes(management)}（JSON換算推定・DB内部領域を除く）\nサイト全体使用量: ${bytes(estimate.usage)}（推定）\n推定残り容量: ${bytes(remaining)}\n永続ストレージ: ${persisted === null ? "確認API非対応" : persisted ? "許可済み" : "未許可"}${remaining < Math.max(104857600, (estimate.quota || 0) * 0.1) ? "\n注意: 推定残り容量が少なくなっています。" : ""}\n※Storage APIの推定値で、端末の正確な空き容量ではありません。`;
  $("pendingCount").textContent = `保留中の復元情報: ${pending.length}冊`;
}
async function settingsOpen() {
  for (const k of ["portrait", "landscape", "before", "after"])
    $(k).value = settings[k];
  $("updateStatus").textContent =
    `バージョン ${VERSION}${registration?.waiting ? " · 更新が待機中です" : ""}`;
  $("applyUpdate").disabled = !registration?.waiting || busy();
  $("checkUpdate").disabled = !!reader.active || importing;
  $("settingsDialog").showModal();
  await storageInfo();
}
async function backup() {
  enabled();
  const pending = await db.read("pendingRestore");
  const all = new Map(pending.map((b) => [b.hash, b]));
  for (const b of books) all.set(b.hash, b);
  const records = [...all.values()].map(
    ({ hash, title, position, progress, status, favorite, lastRead }) => ({
      hash,
      title,
      position,
      progress,
      status,
      favorite,
      lastRead,
    }),
  );
  download(
    new Blob(
      [
        JSON.stringify(
          {
            schemaVersion: 1,
            createdAt: new Date().toISOString(),
            settings,
            books: records,
          },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    ),
    "manga-bookshelf-" + new Date().toISOString().slice(0, 10) + ".json",
  );
}
async function restore(file) {
  enabled();
  if (reader.active) throw Error("本棚に戻ってから復元してください");
  if (file.size > 32 * 1024 * 1024) throw Error("JSONが32 MiBを超えています");
  const data = validateBackup(JSON.parse(await file.text()));
  const existing = new Map(books.map((b) => [b.hash, b]));
  const matches = data.books.filter((b) => existing.has(b.hash)).length;
  if (
    !confirm(
      `管理情報を復元します。一致する${matches}冊のタイトル・進捗・状態・お気に入りと共通設定を上書きします。未登録${data.books.length - matches}冊は保留します。原本ZIPは変更しません。続行しますか？`,
    )
  )
    return;
  mutating = true;
  try {
    await db.transaction(["books", "settings", "pendingRestore"], (s) => {
      for (const record of data.books) {
        const b = existing.get(record.hash);
        if (b) {
          s.books.put(restoreBook(b, record));
          s.pendingRestore.delete(record.hash);
        } else s.pendingRestore.put(record);
      }
      s.settings.put({ id: "reader", value: data.settings });
    });
    settings = data.settings;
    reader.settings = settings;
    await reload();
    await storageInfo();
    toast("管理情報を復元しました");
  } finally {
    mutating = false;
  }
}
async function swSetup() {
  if (!("serviceWorker" in navigator)) {
    $("updateStatus").textContent =
      "Service Worker非対応: オフライン起動は利用できません";
    return;
  }
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "QUERY_BUSY")
      e.source.postMessage({
        type: "BUSY_REPLY",
        token: e.data.token,
        busy: busy(),
      });
  });
  let switching = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (switching || !navigator.serviceWorker.controller) return;
    switching = true;
    if (busy()) {
      toast(
        "新しいアプリが有効になりました。本棚に戻ってから再起動してください。",
      );
      return;
    }
    location.reload();
  });
  registration = await navigator.serviceWorker.register("./sw.js", {
    updateViaCache: "none",
  });
  if (registration.waiting) $("applyUpdate").disabled = busy();
  registration.addEventListener("updatefound", () => {
    const w = registration.installing;
    w?.addEventListener("statechange", () => {
      if (w.state === "installed" && navigator.serviceWorker.controller) {
        $("updateStatus").textContent =
          `バージョン ${VERSION} · 新版が待機中です`;
        $("applyUpdate").disabled = busy();
      }
    });
  });
}
async function init() {
  try {
    if (!window.isSecureContext)
      throw Error("HTTPSまたはlocalhostで開いてください");
    if (
      !indexedDB ||
      !navigator.storage?.getDirectory ||
      !navigator.storage?.estimate ||
      !window.Worker
    )
      throw Error(
        "必要なOPFS・IndexedDB・Worker・Storage APIに対応していません。現行ブラウザの通常モードで開いてください",
      );
    if (navigator.locks) {
      let locked = false;
      const acquired = new Promise((resolve, reject) => {
        navigator.locks
          .request(
            "manga-bookshelf-session",
            { ifAvailable: true },
            async (lock) => {
              if (!lock) {
                resolve(false);
                return;
              }
              locked = true;
              resolve(true);
              await new Promise((r) => (releaseLock = r));
            },
          )
          .catch(reject);
      });
      if (!(await acquired))
        throw Error(
          "別のタブで本棚を開いています。データ保全のため、そちらを閉じて再読み込みしてください",
        );
    } else
      throw Error(
        "安全な同時保存制御に必要なWeb Locks APIがありません。ブラウザを更新してください",
      );
    await db.openDB();
    await db.originals();
    const recovered = await db.recover();
    settings = validateSettings(
      (await db.read("settings", "reader"))?.value || DEFAULTS,
    );
    reader = new Reader({
      settings,
      onSettings: saveSettings,
      onClose: () => reload().catch(error),
      onError: error,
    });
    ready = true;
    await reload();
    if (recovered)
      toast(`中断された保存処理${recovered}件の後始末を完了しました`);
    await swSetup();
  } catch (e) {
    $("fatal").textContent = e.message;
    $("fatal").hidden = false;
    $("zipInput").disabled = !ready;
    error(e);
  }
}
$("appVersion").textContent = `漫画本棚 ${VERSION} · この端末内で動作`;
for (const id of ["search", "sort"])
  $(id).addEventListener(id === "search" ? "input" : "change", render);
$("sortDirection").onclick = () => {
  desc = !desc;
  $("sortDirection").textContent = desc ? "降順" : "昇順";
  $("sortDirection").setAttribute(
    "aria-label",
    desc ? "昇順にする" : "降順にする",
  );
  render();
};
$("filters").onclick = (e) => {
  if (!e.target.dataset.filter) return;
  filter = e.target.dataset.filter;
  for (const button of $("filters").children)
    button.setAttribute("aria-pressed", button === e.target ? "true" : "false");
  render();
};
$("selectMode").onclick = () => {
  selectMode = !selectMode;
  selected.clear();
  render();
};
$("selectAll").onclick = () => {
  current().forEach((b) => selected.add(b.hash));
  render();
};
document.querySelectorAll("[data-bulk]").forEach(
  (b) =>
    (b.onclick = () =>
      applyAction(
        b.dataset.bulk,
        books.filter((x) => selected.has(x.hash)),
      ).catch(error)),
);
$("closeManage").onclick = () => $("manageDialog").close();
document.querySelectorAll("[data-action]").forEach(
  (b) =>
    (b.onclick = () => {
      $("manageDialog").close();
      applyAction(
        b.dataset.action === "favorite" ? "favorite-toggle" : b.dataset.action,
        [managed],
      ).catch(error);
    }),
);
$("closeExport").onclick = () => $("exportDialog").close();
$("zipInput").onchange = (e) => {
  if (e.target.files.length) importFiles([...e.target.files]).catch(error);
};
$("cancelImport").onclick = () => {
  cancelled = true;
  $("cancelImport").disabled = true;
  if (importCall) importRPC.cancel(importCall.id);
};
$("openSettings").onclick = () => {
  if (!ready) {
    error("初期化が完了していません");
    return;
  }
  settingsOpen().catch(error);
};
$("readerSettings").onclick = () => settingsOpen().catch(error);
$("closeSettings").onclick = () => $("settingsDialog").close();
for (const k of ["portrait", "landscape", "before", "after"])
  $(k).onchange = (e) => {
    const val = ["before", "after"].includes(k)
      ? Math.max(0, Math.min(10, Math.round(+e.target.value || 0)))
      : e.target.value;
    $(k).value = val;
    saveSettings({ ...settings, [k]: val });
    if (reader.active && ["portrait", "landscape"].includes(k))
      reader.show(reader.position);
  };
$("requestPersist").onclick = async () => {
  try {
    if (!navigator.storage.persist)
      throw Error("永続化要求APIに対応していません");
    const ok = await navigator.storage.persist();
    await storageInfo();
    toast(
      ok
        ? "永続ストレージが許可されました。別途バックアップも続けてください。"
        : "永続ストレージは許可されませんでした。",
    );
  } catch (e) {
    error(e);
  }
};
$("backup").onclick = () => backup().catch(error);
$("restoreInput").onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (f) restore(f).catch(error);
};
$("checkUpdate").onclick = async () => {
  try {
    if (busy())
      throw Error("本棚に戻り、取り込みを完了してから確認してください");
    if (!registration) throw Error("Service Workerが利用できません");
    await registration.update();
    $("updateStatus").textContent =
      `バージョン ${VERSION} · ${registration.waiting ? "新版が待機中です" : "更新確認を実行しました（インストール中の場合はお待ちください）"}`;
    $("applyUpdate").disabled = !registration.waiting;
  } catch (e) {
    toast("更新を確認できません。現在の版を維持します。" + e.message);
  }
};
$("applyUpdate").onclick = async () => {
  if (busy() || !registration?.waiting) return;
  updating = true;
  $("applyUpdate").disabled = true;
  const channel = new MessageChannel();
  channel.port1.onmessage = (e) => {
    if (e.data.error) {
      updating = false;
      $("applyUpdate").disabled = false;
      error(e.data.error);
    }
  };
  setTimeout(() => {
    updating = false;
    $("applyUpdate").disabled = !registration?.waiting;
  }, 10000);
  registration.waiting.postMessage({ type: "APPLY_UPDATE" }, [channel.port2]);
};
window.addEventListener("beforeunload", (e) => {
  if (importing || mutating) {
    e.preventDefault();
    e.returnValue = "";
  }
});
window.addEventListener("pagehide", (e) => {
  if (!e.persisted) releaseLock?.();
});
init();

window.addEventListener("database-upgrade-needed", () => {
  ready = false;
  $("fatal").textContent =
    "別の画面からDB更新を要求されました。原本は保持しています。処理を終了してアプリを開き直してください。";
  $("fatal").hidden = false;
});
