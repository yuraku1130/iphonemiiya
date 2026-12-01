import { LIMITS } from "./core.js";
export function dimensions(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength),
    s = (p, n) => String.fromCharCode(...data.subarray(p, p + n));
  let w, h;
  if (data.length >= 24 && v.getUint32(0) === 0x89504e47) {
    w = v.getUint32(16);
    h = v.getUint32(20);
  } else if (data[0] === 255 && data[1] === 216) {
    let p = 2;
    while (p + 4 < data.length) {
      if (data[p] !== 255) {
        p++;
        continue;
      }
      let m = data[p + 1];
      p += 2;
      if (
        m === 216 ||
        m === 217 ||
        m === 0 ||
        m === 1 ||
        (m >= 208 && m <= 215)
      )
        continue;
      let len = v.getUint16(p);
      if (len < 2) break;
      if (
        [
          192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
        ].includes(m) &&
        p + 7 <= data.length
      ) {
        h = v.getUint16(p + 3);
        w = v.getUint16(p + 5);
        break;
      }
      p += len;
    }
  } else if (s(0, 4) === "RIFF" && s(8, 4) === "WEBP") {
    const type = s(12, 4);
    if (type === "VP8X" && data.length >= 30) {
      w = 1 + data[24] + (data[25] << 8) + (data[26] << 16);
      h = 1 + data[27] + (data[28] << 8) + (data[29] << 16);
    } else if (type === "VP8 " && data.length >= 30) {
      w = v.getUint16(26, true) & 16383;
      h = v.getUint16(28, true) & 16383;
    } else if (type === "VP8L" && data.length >= 25) {
      let bits = v.getUint32(21, true);
      w = (bits & 16383) + 1;
      h = ((bits >>> 14) & 16383) + 1;
    }
  } else if (s(4, 4) === "ftyp") {
    // AVIF ispe properties can precede compressed image data.
    for (let p = 4; p + 16 <= data.length; p++)
      if (s(p, 4) === "ispe") {
        const aw = v.getUint32(p + 8),
          ah = v.getUint32(p + 12);
        w = Math.max(w || 0, aw);
        h = Math.max(h || 0, ah);
      }
  }
  if (!w || !h)
    throw Error("画像の寸法を安全に確認できません（ヘッダー不正または未対応）");
  if (w > LIMITS.axis || h > LIMITS.axis || w * h > LIMITS.pixels)
    throw Error(
      `画像の安全上限（48 Miピクセル・一辺${LIMITS.axis}px）を超えています`,
    );
  return { width: w, height: h };
}
export async function decodeBlob(blob) {
  const size = dimensions(
    new Uint8Array(await blob.slice(0, 1048576).arrayBuffer()),
  );
  const url = URL.createObjectURL(blob),
    img = new Image();
  try {
    img.src = url;
    await img.decode();
    if (
      !img.naturalWidth ||
      img.naturalWidth * img.naturalHeight > LIMITS.pixels
    )
      throw Error("画像のデコード寸法が安全上限を超えています");
    return {
      url,
      img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      cost:
        Math.max(
          size.width * size.height,
          img.naturalWidth * img.naturalHeight,
        ) *
          4 +
        blob.size,
    };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw Error("画像を表示できません: " + e.message);
  }
}
