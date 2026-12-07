const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function controller({ supportsFast = true, confirmed = () => 0 } = {}) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const writes = [];
  const schedule = (callback, delay) => {
    const id = ++nextTimer;
    timers.set(id, { at: now + delay, callback });
    return id;
  };
  const flush = () => new Promise(setImmediate);
  const advance = async (ms) => {
    const end = now + ms;
    await flush();
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      timers.delete(id);
      now = timer.at;
      timer.callback();
      await flush();
    }
    now = end;
  };

  const element = () => ({
    style: {}, dataset: {}, listeners: {},
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild() {}, querySelectorAll() { return []; },
    addEventListener(name, callback) { this.listeners[name] = callback; },
  });
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const button = element();
  const char = {
    properties: { writeWithoutResponse: supportsFast },
    writeValueWithResponse: ([byte]) => {
      writes.push([now, byte, "confirmed"]);
      const delay = confirmed(byte);
      return delay ? new Promise((resolve) => schedule(resolve, delay)) : Promise.resolve();
    },
    writeValueWithoutResponse: async ([byte]) => { writes.push([now, byte, "fast"]); },
  };
  const context = vm.createContext({
    char, button,
    document: {
      getElementById, body: element(), createElement: element,
      querySelectorAll: () => [], addEventListener() {},
    },
    navigator: {},
    window: { navigator: {}, matchMedia: () => ({ matches: false }), addEventListener() {} },
    localStorage: { getItem: () => null },
    performance: { now: () => now, timeOrigin: 0 },
    setTimeout: schedule, clearTimeout: (id) => timers.delete(id),
  });
  const run = (code) => vm.runInContext(code, context);
  run(script);
  run("txChar = char; uiSettings.nudgeMs = 20; bindHoldButton(button, 'forward', () => 5, activeDrive, true)");
  return {
    advance, run, writes,
    pointer(type) { button.listeners[type]({ type, timeStamp: now, preventDefault() {} }); },
  };
}

test("微動優先用無回覆寫入，短撳仍在 20 ms 發出煞車", async () => {
  const app = controller({ confirmed: (byte) => byte === 5 ? 240 : 0 });
  await app.run("pumpTx()");
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(5);
  app.pointer("pointerup");
  await app.advance(15);
  assert.deepEqual(app.writes, [[0, 0, "confirmed"], [0, 5, "fast"], [20, 10, "fast"]]);
  await app.advance(15);
  assert.deepEqual(app.writes.at(-1), [35, 0, "fast"]);
});

test("微動等候在途寫入，從方向指令送出開始計時", async () => {
  const app = controller({ confirmed: () => 100 });
  app.run("pumpTx(); nudgeMode = true");
  await app.advance(5);
  app.pointer("pointerdown");
  await app.advance(5);
  app.pointer("pointerup");
  await app.advance(110);
  assert.deepEqual(app.writes, [[0, 0, "confirmed"], [100, 5, "fast"], [120, 10, "fast"]]);
});

test("裝置只可確認寫入時，停輪延誤後直接停止", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 ? 240 : 0 });
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(240);
  assert.deepEqual(app.writes, [[0, 5, "confirmed"], [240, 0, "confirmed"]]);
});

test("逾時的方向指令不會改用其他方式補送", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 ? 900 : 0 });
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(900);
  assert.deepEqual(app.writes, [[0, 5, "confirmed"], [825, 0, "confirmed"]]);
});

test("取消仍在等候的微動，不會送出舊方向", async () => {
  const app = controller({ confirmed: () => 100 });
  app.run("pumpTx(); nudgeMode = true");
  await app.advance(5);
  app.pointer("pointerdown");
  app.pointer("pointercancel");
  await app.advance(120);
  assert.deepEqual(app.writes.map(([, byte]) => byte), [0, 0]);
});
