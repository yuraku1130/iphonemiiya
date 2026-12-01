import { ZipReader, BlobReader, configure } from "../vendor/zip-2.8.11.js";
import { SHA256 } from "./sha256.js";
import { LIMITS, imagePath, natural } from "./core.js";
configure({ useWebWorkers: false, maxWorkers: 1, chunkSize: 65536 });
let archive, entries;
// Bound the central-directory allocation as well as extracted image sizes.
class SafeBlobReader extends BlobReader {
  readUint8Array(offset, length) {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      length > 16 * 1024 * 1024
    )
      throw Error(
        "ZIP構造が不正、または中央ディレクトリが安全上限16 MiBを超えています",
      );
    return super.readUint8Array(offset, length);
  }
}
const cancelled = new Set();
const check = (id) => {
  if (cancelled.has(id))
    throw new DOMException("取り込みを中断しました", "AbortError");
};
async function listing(file, id) {
  const reader = new ZipReader(new SafeBlobReader(file));
  try {
    let pages = [],
      count = 0;
    for await (const e of reader.getEntriesGenerator()) {
      check(id);
      if (++count > LIMITS.entries)
        throw Error(`ZIP項目数が安全上限 ${LIMITS.entries} を超えています`);
      if (e.encrypted) throw Error("暗号化ZIPには対応していません");
      if (!e.directory && imagePath(e.filename)) {
        if (![0, 8].includes(e.compressionMethod))
          throw Error("非対応の圧縮方式: " + e.compressionMethod);
        if (e.uncompressedSize > LIMITS.entryBytes)
          throw Error(`画像1枚の展開上限64 MiBを超えています: ${e.filename}`);
        pages.push({
          name: e.filename,
          index: count - 1,
          bytes: e.uncompressedSize,
        });
      }
    }
    if (!pages.length) throw Error("対応画像がありません");
    pages.sort((a, b) => natural(a.name, b.name) || a.index - b.index);
    return pages;
  } finally {
    await reader.close();
  }
}
async function copy(file, name, id) {
  const dir = await (
    await navigator.storage.getDirectory()
  ).getDirectoryHandle("originals", { create: true });
  const handle = await dir.getFileHandle(name, { create: true });
  const out = await handle.createWritable();
  const hash = new SHA256();
  try {
    for (let p = 0; p < file.size; p += 1048576) {
      check(id);
      const data = new Uint8Array(
        await file.slice(p, p + 1048576).arrayBuffer(),
      );
      hash.update(data);
      await out.write(data);
      postMessage({
        id,
        progress: Math.min(file.size, p + data.length) / file.size,
      });
    }
    check(id);
    await out.close();
    const saved = await handle.getFile();
    if (saved.size !== file.size) throw Error("保存サイズが一致しません");
    const pages = await listing(saved, id);
    return { hash: hash.digest(), pages, bytes: saved.size };
  } catch (e) {
    try {
      await out.abort();
    } catch (abortError) {
      /* close済みの出力は呼出元のジャーナルで削除する */
    }
    throw e;
  }
}
async function extract(index) {
  if (!entries?.[index]) throw Error("ページが見つかりません");
  const chunks = [];
  let size = 0;
  const out = new WritableStream({
    write(chunk) {
      size += chunk.length;
      if (size > LIMITS.entryBytes)
        throw Error("展開画像が安全上限64 MiBを超えています");
      chunks.push(chunk);
    },
  });
  await entries[index].getData(out, { checkSignature: true });
  return new Blob(chunks);
}
self.onmessage = async ({ data }) => {
  const { id, type } = data;
  if (type === "cancel") {
    cancelled.add(data.target);
    return;
  }
  try {
    let result;
    if (type === "import") result = await copy(data.file, data.name, id);
    if (type === "open") {
      await archive?.close();
      archive = new ZipReader(new SafeBlobReader(data.file));
      entries = await archive.getEntries();
      result = true;
    }
    if (type === "extract") result = await extract(data.index);
    if (type === "close") {
      await archive?.close();
      archive = null;
      entries = null;
      result = true;
    }
    postMessage({ id, result });
  } catch (e) {
    postMessage({
      id,
      error: { name: e.name, message: e.message || String(e) },
    });
  } finally {
    cancelled.delete(id);
  }
};
