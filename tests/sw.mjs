import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
export async function swTests(test) {
  const code = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  function context({
    busy = false,
    respond = true,
    installFailure = false,
    offline = false,
  } = {}) {
    const handlers = new Map(),
      cache = new Map();
    let skipped = 0,
      claimed = 0;
    const client = {
      id: "window",
      url: "https://example.test/comics/",
      postMessage(m) {
        if (respond)
          handlers.get("message")({
            data: { type: "BUSY_REPLY", token: m.token, busy },
            source: client,
          });
      },
    };
    const self = {
      addEventListener: (type, fn) => handlers.set(type, fn),
      registration: { scope: "https://example.test/comics/" },
      clients: { claim: async () => claimed++, matchAll: async () => [client] },
      skipWaiting: async () => skipped++,
    };
    const c = vm.createContext({
      self,
      caches: {
        open: async (name) => ({
          addAll: async (assets) => {
            if (installFailure) throw Error("offline install");
            for (const asset of assets)
              cache.set(new URL(asset, self.registration.scope).href, {
                asset,
                name,
              });
          },
          match: async (request) =>
            cache.get(
              new URL(
                typeof request === "string" ? request : request.url,
                self.registration.scope,
              ).href,
            ),
        }),
      },
      location: { origin: "https://example.test" },
      URL,
      Response,
      crypto,
      setTimeout: (fn) => {
        fn();
      },
      fetch: async () => {
        if (offline) throw Error("offline");
        return new Response("network");
      },
    });
    vm.runInContext(code, c);
    async function event(type, data = {}) {
      let work;
      handlers.get(type)({
        ...data,
        waitUntil: (p) => (work = p),
        respondWith: (p) => (work = p),
      });
      return work;
    }
    return {
      event,
      cache,
      get skipped() {
        return skipped;
      },
      get claimed() {
        return claimed;
      },
    };
  }
  await test("Service Worker: 初回インストールで全資産を保存・自動skipWaitingなし", async () => {
    const c = context();
    await c.event("install");
    assert(c.cache.size >= 17);
    assert.equal(c.skipped, 0);
    await c.event("activate");
    assert.equal(c.claimed, 1);
  });
  await test("Service Worker: オフライン再起動とサブパスのシェル応答", async () => {
    const c = context({ offline: true });
    await c.event("install");
    const result = await c.event("fetch", {
      request: { method: "GET", url: "https://example.test/comics/js/app.js" },
    });
    assert.equal(result.asset, "./js/app.js");
    const nav = await c.event("fetch", {
      request: {
        method: "GET",
        mode: "navigate",
        url: "https://example.test/comics/unknown",
      },
    });
    assert.equal(nav.asset, "./index.html");
  });
  await test("Service Worker: 閲覧・取込中および無応答タブがあれば更新拒否", async () => {
    for (const options of [{ busy: true }, { respond: false }]) {
      const c = context(options),
        replies = [];
      await c.event("message", {
        data: { type: "APPLY_UPDATE" },
        ports: [{ postMessage: (m) => replies.push(m) }],
      });
      assert.equal(c.skipped, 0);
      assert(replies[0].error);
    }
  });
  await test("Service Worker: 明示操作かつ全タブが安全な場合のみ更新適用", async () => {
    const c = context();
    await c.event("message", { data: { type: "APPLY_UPDATE" }, ports: [] });
    assert.equal(c.skipped, 1);
  });
  await test("Service Worker: 更新インストール失敗は検出され、待機を強制解除しない", async () => {
    const c = context({ installFailure: true });
    await assert.rejects(c.event("install"), /offline install/);
    assert.equal(c.skipped, 0);
  });
}
