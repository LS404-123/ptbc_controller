const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const html = readFileSync(join(__dirname, "../index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const flush = () => new Promise((resolve) => setImmediate(resolve));
const pending = () => new Promise(() => {});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function mockClock() {
  let now = 0;
  let handle = 0;
  const timers = new Map();
  const schedule = (callback, delay, repeat = false) => {
    timers.set(++handle, { callback, delay, repeat, due: now + delay });
    return handle;
  };
  const cancel = (id) => timers.delete(id);

  async function advance(ms) {
    const end = now + ms;
    await flush();
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
      if (!next || next[1].due > end) break;
      const [id, task] = next;
      now = Math.max(now, task.due);
      if (task.repeat) task.due += task.delay;
      else timers.delete(id);
      task.callback();
      await flush();
    }
    now = end;
  }

  async function until(predicate) {
    const deadline = now + 10_000;
    while (!predicate() && now < deadline) await advance(10);
    assert.ok(predicate(), "事件未在模擬時間內完成");
  }

  return {
    advance, until,
    stall: (ms) => { now += ms; },
    get now() { return now; },
    globals: {
      performance: { now: () => now },
      setTimeout: schedule,
      clearTimeout: cancel,
      setInterval: (callback, delay) => schedule(callback, delay, true),
      clearInterval: cancel,
    },
  };
}

class Element extends EventTarget {
  children = [];
  dataset = {};
  style = {};
  textContent = "";
  disabled = false;
  classes = new Set();
  classList = {
    add: (...names) => names.forEach((name) => this.classes.add(name)),
    remove: (...names) => names.forEach((name) => this.classes.delete(name)),
    contains: (name) => this.classes.has(name),
    toggle: (name, enabled = !this.classes.has(name)) => {
      if (enabled) this.classes.add(name);
      else this.classes.delete(name);
      return enabled;
    },
  };
  get innerHTML() { return this.markup ?? ""; }
  set innerHTML(text) {
    this.children = [];
    this.markup = text;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  querySelectorAll(selector) {
    if (selector === ".map-row") return [];
    if (selector === "[data-fast]") return descendants(this).filter((el) => el.dataset.fast !== undefined);
    throw new Error(`Unsupported mock selector: ${selector}`);
  }
  setPointerCapture() {}
}

function descendants(element) {
  return element.children.flatMap((child) => [child, ...descendants(child)]);
}

function controller(...devices) {
  return controllerWithSettings({}, ...devices);
}

function controllerWithSettings(settings, ...devices) {
  const elements = new Map();
  const storage = new Map([["ptbc_a01_ui_v1", JSON.stringify(settings)]]);
  const choices = [];
  const clock = mockClock();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  get("settingsDialog").hidden = true;
  const document = Object.assign(new EventTarget(), {
    body: new Element(),
    createElement: () => new Element(),
    getElementById: get,
    querySelectorAll: () => descendants(get("stage")).filter((el) => el.classes.has("active")),
  });
  const navigator = {
    bluetooth: {
      async requestDevice() {
        const device = devices[choices.length];
        assert.ok(device, "模擬裝置選擇次數超出預期");
        choices.push(device.name);
        return device;
      },
    },
  };
  const window = Object.assign(new EventTarget(), { navigator, matchMedia: () => ({}) });
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  vm.runInNewContext(script, { document, navigator, window, localStorage, ...clock.globals });

  function button(label) {
    const el = descendants(get("stage")).find((node) =>
      (node.textContent || node.innerHTML).includes(label));
    assert.ok(el, `找不到控制鍵 ${label}`);
    return el;
  }

  function click(el) {
    const node = typeof el === "string" ? get(el) : el;
    if (node.disabled) return;
    const event = Object.assign(new Event("click", { cancelable: true }), { detail: 0 });
    node.dispatchEvent(event);
    return node.onclick?.(event);
  }

  function pointer(label, type, pointerId = 1) {
    const el = button(label);
    if (!el.disabled) {
      const event = Object.assign(new Event(type, { cancelable: true }), { pointerId, button: 0 });
      el.dispatchEvent(event);
    }
    return el;
  }

  return {
    clock, get, choices, click, button, navigator,
    down: (label, pointerId) => pointer(label, "pointerdown", pointerId),
    up: (label, pointerId) => pointer(label, "pointerup", pointerId),
    cancel: (label, id) => pointer(label, "pointercancel", id),
    lostCapture: (label, id) => pointer(label, "lostpointercapture", id),
    step: () => click(button("步進")),
    blur: () => window.dispatchEvent(new Event("blur")),
  };
}

function peripheral(name) {
  const trace = [];
  const device = Object.assign(new EventTarget(), { name });
  const peer = { device, trace, get bytes() { return trace.filter((item) => Number.isInteger(item)); } };
  const write = (method) => async (data) => {
    const byte = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, 1)[0];
    trace.push(byte);
    await peer.onWrite?.(byte, method);
  };
  const characteristic = Object.assign(new EventTarget(), {
    properties: { write: true, writeWithoutResponse: true, notify: true },
    async startNotifications() {
      await peer.beforeNotifications?.();
      return this;
    },
    writeValueWithResponse: write("writeValueWithResponse"),
    writeValueWithoutResponse: write("writeValueWithoutResponse"),
    writeValue: write("writeValue"),
  });
  peer.characteristic = characteristic;
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    async getPrimaryService() {
      await peer.beforeService?.();
      return { getCharacteristic: async () => {
        await peer.beforeCharacteristic?.();
        return characteristic;
      } };
    },
    disconnect() {
      trace.push("disconnect");
      peer.drop();
    },
  };
  peer.drop = () => {
    device.gatt.connected = false;
    device.dispatchEvent(new Event("gattserverdisconnected"));
  };
  return peer;
}

async function connect(app, peer) {
  const connecting = app.click("btnConn");
  await app.clock.until(() => peer.bytes.includes(0));
  await connecting;
}

module.exports = { controller, controllerWithSettings, peripheral, connect, deferred, flush, pending };
