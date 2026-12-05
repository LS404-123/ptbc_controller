const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const html = readFileSync(join(__dirname, "../index.html"), "utf8");
const worker = readFileSync(join(__dirname, "../sw.js"), "utf8");
const scope = "https://demo.test/ptbc/";
const index = `${scope}index.html`;
const otherCache = "other-project-v1";
const previousCache = "ptbc-a01-v24";
const pageResponse = (body = html, options = {}) => new Response(body, {
  headers: { "Content-Type": "text/html; charset=utf-8" }, ...options,
});
const imageResponse = (body, type = "image/png") => new Response(body, {
  headers: { "Content-Type": type },
});

function mockWorker(timers = { setTimeout, clearTimeout }) {
  const handlers = new Map();
  const caches = new Map([
    [otherCache, new Map([[`${scope}foreign.png`, new Response("foreign cache")]])],
    [previousCache, new Map([[index, pageResponse()]])],
  ]);
  const types = { json: "application/json", svg: "image/svg+xml", jpg: "image/jpeg", png: "image/png" };
  let network = (url) => url === index ? pageResponse() : imageResponse("precache", types[url.split(".").at(-1)]);
  let activated = false;
  const workerContext = {
    Request, Response, URL, AbortController, ...timers,
    self: {
      registration: { scope },
      addEventListener: (type, handle) => handlers.set(type, handle),
      skipWaiting: async () => { activated = true; },
      clients: { claim: async () => {} },
    },
    caches: {
      open: async (name) => {
        if (!caches.has(name)) caches.set(name, new Map());
        const cache = caches.get(name);
        return {
          put: async (key, response) => { cache.set(key, response.clone()); },
        };
      },
      keys: async () => [...caches.keys()],
      delete: async (name) => caches.delete(name),
      match: async (key, { cacheName }) => {
        return caches.get(cacheName)?.get(key.url ?? key)?.clone();
      },
    },
    fetch: async (url, options) => network(url.url ?? url, options),
  };
  vm.runInNewContext(worker, workerContext);
  return {
    caches,
    get activated() { return activated; },
    setNetwork(next) { network = next; },
    dispatch(type, url, options) {
      let result;
      const capture = (promise) => { result = promise; };
      handlers.get(type)({
        request: url ? new Request(url, options) : undefined,
        waitUntil: capture,
        respondWith: capture,
      });
      return result;
    },
  };
}

test("只清自己的舊快取，並且只接管白名單資源", async () => {
  const sw = mockWorker();
  await sw.dispatch("install");
  await sw.dispatch("activate");
  assert.equal(sw.activated, true);
  assert.equal(sw.caches.has(previousCache), false);
  assert.equal(sw.caches.has(otherCache), true);
  sw.setNetwork((url) => new Response(`network: ${url}`));
  assert.equal(await (await sw.dispatch("fetch", `${scope}gengar_bg.png`)).text(), "precache");
  const foreignAsset = `${scope}foreign.png`;
  assert.equal(sw.dispatch("fetch", foreignAsset), undefined);
  assert.equal(sw.dispatch("fetch", `${scope}index.html`, { method: "POST" }), undefined);
  assert.equal(sw.dispatch("fetch", "https://demo.test/other/index.html"), undefined);
});

test("同一路徑的圖檔與 manifest 改版後，離線保留最近一次有效內容", async () => {
  const sw = mockWorker();
  await sw.dispatch("install");
  await sw.dispatch("activate");
  const icon = `${scope}icon.svg`;
  const manifest = `${scope}manifest.json`;
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(await (await sw.dispatch("fetch", icon)).text(), "precache");
  assert.equal(await (await sw.dispatch("fetch", manifest)).text(), "precache");

  sw.setNetwork((url, options) => {
    assert.equal(options.cache, "no-cache");
    return url === icon
      ? imageResponse("current svg", "image/svg+xml")
      : new Response('{"name":"Current"}', { headers: { "Content-Type": "application/manifest+json" } });
  });
  assert.equal(await (await sw.dispatch("fetch", icon)).text(), "current svg");
  assert.equal(await (await sw.dispatch("fetch", manifest)).text(), '{"name":"Current"}');

  sw.setNetwork(() => pageResponse("<html>部署錯誤頁</html>"));
  assert.equal(await (await sw.dispatch("fetch", icon)).text(), "current svg");
  assert.equal(await (await sw.dispatch("fetch", manifest)).text(), '{"name":"Current"}');
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(await (await sw.dispatch("fetch", icon)).text(), "current svg");
  assert.equal(await (await sw.dispatch("fetch", manifest)).text(), '{"name":"Current"}');
});

test("SW 不改也能收到新版 HTML，離線會讀最後正確版本", async () => {
  const sw = mockWorker();
  await sw.dispatch("install");
  await sw.dispatch("activate");
  const changed = html.replace("PTBC A01 · Gengar", "PTBC A01 · HTML 更新");
  let checked;
  sw.setNetwork((url, options) => {
    checked = [url, options.cache];
    return pageResponse(changed);
  });
  assert.equal(await (await sw.dispatch("fetch", `${scope}?from=home`)).text(), changed);
  assert.deepEqual(checked, [index, "no-cache"]);
  for (const response of [
    pageResponse("<html>錯誤頁</html>", { status: 503 }),
    pageResponse("<html>友善錯誤頁</html>"),
    pageResponse(changed.replace(/<\/html>\s*$/, "")),
    new Response(changed, { headers: { "Content-Type": "text/plain" } }),
  ]) {
    sw.setNetwork(() => response);
    assert.equal(await (await sw.dispatch("fetch", index)).text(), changed);
  }
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(await (await sw.dispatch("fetch", scope)).text(), changed);
  assert.equal(await (await sw.dispatch("fetch", `${index}?from=shortcut`)).text(), changed);
});

test("下載到不完整 HTML 時，本次 SW 安裝不會啟用或清除舊快取", async () => {
  const sw = mockWorker();
  sw.setNetwork(() => pageResponse(html.replace(/<\/body>\s*<\/html>\s*$/, "")));
  await assert.rejects(sw.dispatch("install"), /Invalid controller page/);
  assert.equal(sw.activated, false);
  assert.equal(sw.caches.has(previousCache), true);
});

test("首次接管不誤報，更新只在未連線時可提示和手動重開", async () => {
  const buttons = [{ hidden: true }, { hidden: true }];
  const document = new EventTarget();
  document.querySelectorAll = () => buttons;
  const serialize = (source) => source.slice(source.indexOf("<html"));
  document.documentElement = { outerHTML: serialize(html).replace(/\s*<\/body>\s*<\/html>\s*$/, "</body></html>") };
  const serviceWorker = new EventTarget();
  serviceWorker.register = async () => {};
  const window = new EventTarget();
  const btnConn = { disabled: false };
  let reloads = 0;
  let network = html;
  const ctx = vm.createContext({
    window, document, btnConn, navigator: { serviceWorker },
    DOMParser: class {
      parseFromString(source) { return { documentElement: { outerHTML: serialize(source).trimEnd() } }; }
    },
    fetch: async () => pageResponse(network),
    location: { reload: () => { reloads++; } },
    setInterval: () => {},
  });
  const snapshot = html.slice(html.indexOf("function controllerMarkup"), html.indexOf("const SVC_UUID"));
  const notice = html.slice(html.indexOf("const updateButtons"), html.lastIndexOf("</script>"));
  vm.runInContext(`let connection = null;\n${snapshot}\n${notice}`, ctx);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await flush();
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  await flush();
  assert.ok(buttons.every((button) => button.hidden));

  vm.runInContext("connection = {}; onControllerConnectionChange();", ctx);
  network = html.replace("PTBC A01 · Gengar", "PTBC A01 · HTML 更新");
  window.dispatchEvent(new Event("focus"));
  await flush();
  assert.ok(buttons.every((button) => button.hidden));
  vm.runInContext("connection.closing = true; onControllerConnectionChange();", ctx);
  assert.ok(buttons.every((button) => button.hidden));
  vm.runInContext("connection = null; onControllerConnectionChange();", ctx);
  await flush();
  assert.ok(buttons.every((button) => !button.hidden));
  vm.runInContext("connection = {};", ctx);
  buttons[0].onclick();
  assert.equal(reloads, 0);
  vm.runInContext("connection = null; onControllerConnectionChange();", ctx);
  await flush();

  network = html;
  window.dispatchEvent(new Event("focus"));
  await flush();
  assert.ok(buttons.every((button) => button.hidden));
  network = html.replace("renderStage();\n\nconst updateButtons", "renderStage();\n// JS 更新\nconst updateButtons");
  assert.notEqual(network, html);
  window.dispatchEvent(new Event("online"));
  await flush();
  assert.ok(buttons.every((button) => !button.hidden));
  buttons[1].onclick();
  buttons[0].onclick();
  assert.equal(reloads, 1);
  assert.equal(btnConn.disabled, true);
  assert.ok(buttons.every((button) => button.disabled));
});

test("首次安裝缺一張桌布仍可離線開啟，桌布恢復後會補存", async () => {
  const sw = mockWorker();
  const missing = `${scope}gengar_art2.png`;
  const healthy = `${scope}gengar_art3.png`;
  sw.caches.delete(previousCache);
  sw.caches.get(otherCache).set(missing, imageResponse("other project's wallpaper"));
  sw.setNetwork((url) => {
    if (url === missing) return new Response("missing", { status: 404 });
    if (url === index) return pageResponse();
    if (url.endsWith(".json")) return imageResponse("manifest", "application/manifest+json");
    if (url.endsWith(".svg")) return imageResponse("icon", "image/svg+xml");
    return imageResponse("wallpaper", url.endsWith(".jpg") ? "image/jpeg" : "image/png");
  });
  await sw.dispatch("install");
  await sw.dispatch("activate");
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(sw.activated, true);
  assert.equal(await (await sw.dispatch("fetch", scope)).text(), html);
  assert.equal(await (await sw.dispatch("fetch", healthy)).text(), "wallpaper");
  assert.equal((await sw.dispatch("fetch", missing)).type, "error");
  sw.setNetwork(() => imageResponse("recovered"));
  assert.equal(await (await sw.dispatch("fetch", missing)).text(), "recovered");
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(await (await sw.dispatch("fetch", missing)).text(), "recovered");
});

test("升版時桌布下載卡住會結束等待，保留舊版有效圖片", async () => {
  const sw = mockWorker({ setTimeout: setImmediate, clearTimeout: clearImmediate });
  const image = `${scope}gengar_art2.png`;
  const invalid = `${scope}gengar_art3.png`;
  sw.caches.get(previousCache).set(image, imageResponse("previous wallpaper"));
  sw.caches.get(previousCache).set(invalid, pageResponse("<html>error</html>"));
  const upgraded = html.replace("PTBC A01 · Gengar", "PTBC A01 · Updated");
  let downloadAborted = false;
  sw.setNetwork((url, options) => {
    if (url === image) return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => {
        downloadAborted = true;
        reject(new Error("aborted"));
      }, { once: true });
    });
    if (url === index) return pageResponse(upgraded);
    if (url.endsWith(".json")) return imageResponse("manifest", "application/json");
    if (url.endsWith(".svg")) return imageResponse("icon", "image/svg+xml");
    return new Response("unavailable", { status: 503 });
  });
  await sw.dispatch("install");
  await sw.dispatch("activate");
  sw.setNetwork(() => { throw new TypeError("offline"); });
  assert.equal(downloadAborted, true);
  assert.equal(sw.caches.has(previousCache), false);
  assert.equal(await (await sw.dispatch("fetch", index)).text(), upgraded);
  assert.equal(await (await sw.dispatch("fetch", image)).text(), "previous wallpaper");
  assert.equal((await sw.dispatch("fetch", invalid)).type, "error");
});
