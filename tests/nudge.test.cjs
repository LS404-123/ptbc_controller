const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const version = html.match(/id="controllerVersion">([^<]+)</)[1];

function controller({ supportsFast = true, confirmed = () => 0, fast = () => 0, userAgent = "測試瀏覽器" } = {}) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const writes = [];
  const schedule = (callback, delay, interval = 0) => {
    const id = ++nextTimer;
    timers.set(id, { at: now + delay, callback, interval });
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
      now = Math.max(now, timer.at);
      if (timer.interval) timers.set(id, { ...timer, at: now + timer.interval });
      timer.callback();
      await flush();
    }
    now = end;
  };

  const element = () => ({
    style: { setProperty(name, value) { this[name] = value; } }, dataset: {}, listeners: {},
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild() {}, querySelectorAll() { return []; }, focus() {}, select() {},
    addEventListener(name, callback, options) {
      this.listeners[name] = callback;
      if (name === "touchstart") this.touchStartPassive = options?.passive;
    },
  });
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const button = element();
  const write = (byte, method, latency) => {
    writes.push([now, byte, method]);
    const delay = latency(byte);
    return delay ? new Promise((resolve) => schedule(resolve, delay)) : Promise.resolve();
  };
  const char = {
    ...element(),
    properties: { write: true, writeWithoutResponse: supportsFast, notify: true },
    startNotifications: async () => {},
    writeValueWithResponse: ([byte]) => write(byte, "confirmed", confirmed),
    writeValueWithoutResponse: ([byte]) => write(byte, "fast", fast),
  };
  const device = { ...element(), gatt: { connect: async () => ({
    getPrimaryService: async () => ({ getCharacteristic: async () => char }),
  }) } };
  getElementById("controllerVersion").textContent = version;
  const context = vm.createContext({
    char, button,
    document: {
      getElementById, body: element(), documentElement: element(), createElement: element,
      querySelectorAll: () => [], addEventListener() {},
    },
    navigator: { userAgent, bluetooth: { requestDevice: async () => device } },
    window: { navigator: {}, matchMedia: () => ({ matches: false }), addEventListener() {} },
    localStorage: { getItem: () => null },
    performance: { now: () => now, timeOrigin: 0 },
    setTimeout: schedule, clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, ms), clearInterval: (id) => timers.delete(id),
  });
  const run = (code) => vm.runInContext(code, context);
  run(script);
  run("txChar = char; uiSettings.nudgeMs = 20; bindHoldButton(button, 'forward', () => 5, activeDrive, true)");
  return {
    advance, run, writes, touchStartPassive: button.touchStartPassive,
    m3Button(id, mode, pulseMs = 20) {
      const make = run("(id, mode, pulseMs) => makeM3Btn(id, id === 'm3p' ? 'm3n' : 'm3p', () => keyMap[id], { mode, pulseMs }, id)");
      const btn = make(id, mode, pulseMs);
      return (type) => {
        const event = new Event(type, { cancelable: true });
        Object.defineProperty(event, "timeStamp", { value: now });
        btn.listeners[type]?.(event);
        return event.defaultPrevented;
      };
    },
    stall(ms) { now += ms; },
    notify(value) {
      char.value = value;
      char.listeners.characteristicvaluechanged({ target: char });
    },
    pointer(type, pointerType = "mouse") {
      button.listeners[type]({ type, pointerType, timeStamp: now, preventDefault() {} });
    },
    touchStart(cancelable = true) {
      const event = new Event("touchstart", { cancelable });
      button.listeners.touchstart?.(event);
      return event.defaultPrevented;
    },
  };
}

test("Android 的 M3 正反轉都從藍牙寫入起計 20 ms，停止時保留車輪和 M4", async () => {
  for (const [id, bits] of [["m3p", 0x10], ["m3n", 0x20]]) {
    const app = controller({ userAgent: "Android", confirmed: () => 80 });
    app.run("activeDrive.set('forward', 5); activeAux.set('m4p', 64); sendByte(computeMasks().combined)");
    const press = app.m3Button(id, "pulse");
    await app.advance(3);
    press("pointerdown");
    assert.equal(press("touchstart"), true);
    await app.advance(3);
    press("pointerup");
    await app.advance(95);
    assert.deepEqual(app.writes, [[0, 0x45, "confirmed"], [80, 0x45 | bits, "fast"], [100, 0x45, "fast"]]);
    assert.match(app.run("bleReport()"), /M3 脈衝 m3[pn] 圖表 .*設定 20 ms，寫入間隔 20\.0 ms/);
  }
});

test("M3 轉向會取消輪候中的舊脈衝，其他馬達的排隊指令亦不會重開舊方向", async () => {
  const app = controller({ confirmed: () => 80 });
  const forward = app.m3Button("m3p", "pulse");
  const reverse = app.m3Button("m3n", "pulse");
  app.run("pumpTx()");
  forward("pointerdown");
  app.run("activeAux.set('m4p', 64); sendByte(computeMasks().combined, true, true)");
  reverse("pointerdown");
  await app.advance(180);
  assert.ok(app.writes.every(([, byte]) => !(byte & 0x10)));
  const start = app.writes.find(([_, byte]) => byte === 0x60);
  assert.ok(start);
  assert.ok(app.writes.some(([at, byte]) => at === start[0] + 20 && byte === 0x40));
});

test("M3 鎖定在第二下停止，按住短撳沿用 70 ms 保底，長撳放手即停", async () => {
  const app = controller({ userAgent: "Android" });
  const toggle = app.m3Button("m3p", "toggle");
  const hold = app.m3Button("m3n", "hold");
  toggle("pointerdown");
  assert.equal(toggle("touchstart"), true);
  toggle("pointerup");
  await app.advance(30);
  toggle("pointerdown");
  await app.advance(5);
  hold("pointerdown");
  assert.equal(hold("touchstart"), true);
  await app.advance(5);
  hold("pointerup");
  await app.advance(90);
  hold("pointerdown");
  await app.advance(100);
  hold("pointerup");
  const changes = app.writes.filter(([, byte], i, all) => !i || byte !== all[i - 1][1]);
  assert.deepEqual(changes.map(([at, byte]) => [at, byte]), [
    [0, 0x10], [30, 0], [35, 0x20], [105, 0], [130, 0x20], [230, 0],
  ]);
});

test("M3 的藍牙寫入卡住時，診斷保留 20 ms 到期及較遲的停止時間", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 0x10 ? 210 : 0 });
  app.m3Button("m3p", "pulse")("pointerdown");
  await app.advance(210);
  assert.deepEqual(app.writes, [[0, 0x10, "confirmed"], [210, 0, "confirmed"]]);
  const report = app.run("bleReport()");
  assert.match(report, /M3 脈衝 m3p 計時到期，預定 \+20\.0 ms，計時偏差 0\.0 ms，寫入中=true/);
  assert.match(report, /設定 20 ms，寫入間隔 210\.0 ms，超出 190\.0 ms/);
});

test("Android 微動處理可取消觸控，短按只送一次方向", async () => {
  const app = controller({ userAgent: "Mozilla/5.0 (Linux; Android 10) Chrome/158.0.0.0 Mobile" });
  assert.equal(app.touchStartPassive, false);
  assert.equal(app.touchStart(), false);
  app.run("nudgeMode = true; uiSettings.brakeMs = 0");
  assert.equal(app.touchStart(false), false);
  assert.equal(app.touchStart(), true);
  assert.match(app.run("bleReport()"), /Android forward touchstart，允許取消=true，已取消預設手勢=true/);
  assert.deepEqual(app.writes, []);
  app.pointer("pointerdown", "touch");
  await app.advance(5);
  app.pointer("pointerup", "touch");
  await app.advance(220);
  assert.deepEqual(app.writes, [[0, 5, "fast"], [20, 0, "fast"], [65, 0, "fast"]]);
});

test("Android 觸控步進維持按住連發，iPad 觸控和滑鼠沿用原有步進", async () => {
  const cases = [
    { userAgent: "Mozilla/5.0 (Linux; Android 10) SamsungBrowser/29.0", pointerType: "touch", preventTouch: true },
    { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", pointerType: "touch", preventTouch: false },
    { userAgent: "Mozilla/5.0 (Linux; Android 10) Chrome/158.0.0.0 Mobile", pointerType: "mouse" },
  ];
  for (const { userAgent, pointerType, preventTouch } of cases) {
    const app = controller({ userAgent });
    app.run("stepMode = true; uiSettings.brakeMs = 0; uiSettings.stepPauseMs = 110");
    app.pointer("pointerdown", pointerType);
    if (pointerType === "touch") assert.equal(app.touchStart(), preventTouch);
    assert.deepEqual(app.writes, [[0, 5, "fast"]]);
    await app.advance(190);
    app.pointer("pointerup", pointerType);
    await app.advance(220);
    assert.deepEqual(app.writes, [
      [0, 5, "fast"], [70, 0, "fast"], [115, 0, "fast"],
      [180, 5, "fast"], [250, 0, "fast"], [295, 0, "fast"],
    ]);
  }
});

test("固定時間尺可比對步進目標，超出圖表仍顯示實際時間", () => {
  const app = controller();
  app.run(`
    stepMode = true;
    recordSignalWrite(5, 0, 0, { label: "步進 forward", duration: 70 });
    recordSignalWrite(10, 70);
    recordSignalWrite(0, 480.5);
    renderSignalChart();
  `);
  const rows = app.run("signalRows.innerHTML");
  const targetX = app.run("signalChart.style['--target-x']");
  assert.equal(app.run("signalTarget.textContent"), "預期 70 ms");
  assert.equal(app.run("signalScale.textContent"), "300 ms");
  assert.equal(parseFloat(targetX), 70 / 300 * 100);
  assert.ok(rows.includes(`width:${targetX}`));
  assert.match(rows, /410\.5 ms/);
  assert.match(rows, /class="over-scale" style="width:100%"/);
  assert.match(rows, /0x00<\/code>[\s\S]*?class="signal-duration">—<\/td>\s*<td class="signal-track"><\/td>/);
  app.run("stepMode = false; nudgeMode = true; renderSignalChart()");
  assert.equal(app.run("signalTarget.textContent"), "預期 20 ms");
  assert.match(app.run("signalRows.innerHTML"), /<small>預期 70 ms<\/small>/);
});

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

test("步進等候停止心跳寫入後才倒數 70 ms，期間不重送方向指令", async () => {
  let directions = 0;
  const app = controller({
    supportsFast: false,
    confirmed: (byte) => {
      if (byte === 0) return 90;
      if (byte === 5) return ++directions === 1 ? 35 : 200;
      return 0;
    },
  });
  await app.run("btnConn.onclick()");
  app.run("stepMode = true; uiSettings.stepMs = 70; uiSettings.brakeMs = 15");
  await app.advance(10);
  app.pointer("pointerdown");
  await app.advance(5);
  app.pointer("pointerup");
  await app.advance(240);
  assert.deepEqual(app.writes, [
    [10, 0, "confirmed"], [100, 5, "confirmed"], [170, 10, "confirmed"], [185, 0, "confirmed"],
  ]);
  assert.equal(directions, 1);
});

test("步進按住會再行一步，在停頓時放開便不再起步", async () => {
  const app = controller();
  app.run("stepMode = true; uiSettings.stepMs = 70; uiSettings.brakeMs = 15; uiSettings.stepPauseMs = 110");
  app.pointer("pointerdown");
  await app.advance(290);
  app.pointer("pointerup");
  await app.advance(230);
  assert.deepEqual(app.writes.filter(([, byte]) => byte !== 0), [
    [0, 5, "fast"], [70, 10, "fast"], [195, 5, "fast"], [265, 10, "fast"],
  ]);
});

test("步進在方向寫入前取消觸控，不會送出舊方向", async () => {
  const app = controller({ confirmed: () => 100 });
  app.run("pumpTx(); stepMode = true");
  await app.advance(5);
  app.pointer("pointerdown");
  app.pointer("pointercancel");
  await app.advance(240);
  assert.ok(app.writes.every(([, byte]) => byte === 0));
});

test("步進超過原定煞車時段後才可寫入，直接送出停止", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 ? 140 : 0 });
  app.run("stepMode = true; uiSettings.stepMs = 70; uiSettings.brakeMs = 15");
  app.pointer("pointerdown");
  await app.advance(5);
  app.pointer("pointerup");
  await app.advance(140);
  assert.deepEqual(app.writes, [[0, 5, "confirmed"], [140, 0, "confirmed"]]);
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
  const report = app.run("bleReport()");
  assert.match(report, /失敗 Error BLE write timeout，耗時 800\.0 ms/);
  assert.match(report, /逾時後才完成，耗時 900\.0 ms/);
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

test("連線後首次心跳不會重送 20 ms 的微動並卡住停止", async () => {
  let directions = 0;
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 && ++directions > 1 ? 200 : 0 });
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true; uiSettings.brakeMs = 0");
  await app.advance(1);
  app.pointer("pointerdown");
  await app.advance(220);
  assert.deepEqual(app.writes.slice(0, 2), [[1, 5, "confirmed"], [21, 0, "confirmed"]]);
  assert.equal(directions, 1);
  assert.match(app.run("bleReport()"), /設定 20 ms，寫入間隔 20\.0 ms，超出 0\.0 ms/);
});

test("反向煞車期間的心跳不會阻礙最終的 0x00", async () => {
  let brakes = 0;
  const app = controller({ fast: (byte) => byte === 10 && ++brakes > 1 ? 200 : 0 });
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true");
  await app.advance(81);
  app.pointer("pointerdown");
  await app.advance(200);
  assert.deepEqual(app.writes.filter(([at]) => at >= 81).slice(0, 3), [
    [81, 5, "fast"], [101, 10, "fast"], [116, 0, "fast"],
  ]);
  assert.equal(brakes, 1);
});

test("長微動保留心跳，方向指令最多每 100 ms 重送一次", async () => {
  const app = controller();
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true; uiSettings.nudgeMs = 250; uiSettings.brakeMs = 0");
  app.pointer("pointerdown");
  await app.advance(250);
  const directions = app.writes.filter(([, byte]) => byte === 5);
  assert.equal(directions.length, 3);
  assert.ok(directions.slice(1).every(([at], i) => at - directions[i][0] >= 100));
  assert.deepEqual(app.writes.at(-1), [250, 0, "fast"]);
});

test("診斷可分辨準時到期、慢寫入和實收通知，斷線後仍可複製", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 ? 240 : 0 });
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(240);
  app.notify(new DataView(Uint8Array.of(0, 0xAB, 0xCD, 0).buffer, 1, 2));
  app.run("cleanup(); navigator.clipboard = { writeText: async (text) => { globalThis.copied = text; } }");
  await app.run("document.getElementById('btnCopyBleLog').onclick()");
  const report = app.run("copied");
  assert.ok(report.startsWith(`PTBC ${version} 藍牙診斷 | 控制器（Web Bluetooth）`));
  assert.match(report, /\+0\.0 ms .*0x05 writeValueWithResponse（操作佇列） 開始，排入至寫入 0\.0 ms，按鍵至寫入 0\.0 ms/);
  assert.match(report, /\+20\.0 ms .*計時偏差 0\.0 ms，寫入中=true/);
  assert.match(report, /\+240\.0 ms .*0x00 writeValueWithResponse（操作佇列） 開始，排入至寫入 220\.0 ms/);
  assert.match(report, /設定 20 ms，寫入間隔 240\.0 ms，超出 220\.0 ms/);
  assert.match(report, /裝置通知（2 B）0xAB 0xCD/);
  assert.match(report, /藍牙連線結束/);
});

test("瀏覽器延後執行定時器時，診斷顯示計時偏差", async () => {
  const app = controller();
  app.run("nudgeMode = true; uiSettings.brakeMs = 0");
  app.pointer("pointerdown");
  await app.advance(0);
  app.stall(200);
  await app.advance(0);
  assert.match(app.run("bleReport()"), /計時偏差 180\.0 ms，寫入中=false/);
  assert.deepEqual(app.writes.at(-1), [200, 0, "fast"]);
});

test("實機時序：20 ms 微動的寫入回呼先於遲到的計時器，錯過煞車時段便直接停止", async () => {
  const app = controller();
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true; uiSettings.brakeMs = 10");
  app.pointer("pointerdown");
  // 藍牙完成回呼可在主執行緒恢復時先於積壓的定時器執行。
  app.stall(192.9);
  await app.advance(0);
  assert.deepEqual(app.writes, [[0, 5, "fast"], [192.9, 0, "fast"]]);
  const report = app.run("bleReport()");
  assert.match(report, /writeValueWithoutResponse.*完成，耗時 192\.9 ms/);
  assert.match(report, /已從藍牙方法返回，呼叫本身耗時 0\.0 ms/);
  assert.match(report, /期間 10 ms 控制迴圈執行 1 次/);
  assert.match(report, /計時偏差 172\.9 ms，寫入中=false/);
  assert.match(report, /煞車時段已過/);
});

test("20 ms 微動晚 6 ms 結束時，只使用剩餘 4 ms 的反向煞車", async () => {
  const app = controller();
  app.run("nudgeMode = true; uiSettings.brakeMs = 10");
  app.pointer("pointerdown");
  await app.advance(0);
  app.stall(26);
  await app.advance(4);
  assert.deepEqual(app.writes, [[0, 5, "fast"], [26, 10, "fast"], [30, 0, "fast"]]);
});

test("反向寫入被拒絕時若煞車時段已完結，不再改用其他方法補送反向", async () => {
  const app = controller({ fast: (byte) => byte === 10 ? 15 : 0 });
  app.run(`
    nudgeMode = true; uiSettings.brakeMs = 10;
    const fast = char.writeValueWithoutResponse;
    char.writeValueWithoutResponse = async (buf) => {
      await fast(buf);
      if (buf[0] === 10) throw new Error("GATT busy");
    };
  `);
  app.pointer("pointerdown");
  await app.advance(100);
  assert.deepEqual(app.writes.filter(([, byte]) => byte === 10), [[20, 10, "fast"]]);
  assert.equal(app.writes.at(-1)[1], 0);
});

test("方向寫入全數失敗時記下原因，且不反轉馬達", async () => {
  const latency = (byte) => { if (byte === 5) throw new Error("GATT busy"); return 0; };
  const app = controller({ fast: latency, confirmed: latency });
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(20);
  assert.deepEqual(app.writes.map(([, byte]) => byte), [5, 5, 0]);
  assert.match(app.run("bleReport()"), /0x05 writeValueWithoutResponse.*失敗 Error GATT busy/);
});

test("持續待機仍可找回上次微動，清除紀錄會一併清空診斷", async () => {
  const app = controller();
  await app.run("btnConn.onclick()");
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(12000);
  assert.match(app.run("bleReport()"), /微動 forward 按下/);
  assert.ok(app.run("idleBleLog.length <= 12 && bleLog.length <= 400"));
  app.run("document.getElementById('btnClearSignal').onclick()");
  assert.doesNotMatch(app.run("bleReport()"), /微動 forward 按下|寫入 #/);
});

test("剪貼簿不可用時顯示同一份可手動複製的快照", async () => {
  const app = controller();
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(35);
  const expected = app.run("bleReport()");
  await app.run("document.getElementById('btnCopyBleLog').onclick()");
  assert.equal(app.run("bleLogText.hidden"), false);
  assert.equal(app.run("bleLogText.value"), expected);
  await app.advance(1000);
  assert.equal(app.run("bleLogText.value"), expected);
});

test("本機接收器保留閒置心跳和完整通知，網頁版沿用原有摘要", async () => {
  const packet = new DataView(Uint8Array.from({ length: 32 }, (_, i) => i).buffer);
  const app = controller();
  app.run("const captured = []; window.ptbcLocalLog = line => captured.push(line)");
  await app.run("btnConn.onclick()");
  await app.advance(1600);
  app.notify(packet);
  assert.ok(app.run("captured.filter(line => line.includes('（心跳）')).length") > 12);
  assert.match(app.run("captured.at(-1)"), /裝置通知（32 B）.*0x1E 0x1F$/);
  app.run("delete window.ptbcLocalLog");
  app.notify(packet);
  assert.match(app.run("bleReport()"), /0x16 0x17 …$/);
});

test("舊連線晚完成的寫入不會解鎖新連線正在等候的寫入", async () => {
  const app = controller({ supportsFast: false, confirmed: (byte) => byte === 5 ? 100 : 200 });
  app.run("nudgeMode = true");
  app.pointer("pointerdown");
  await app.advance(10);
  app.run("cleanup(); txChar = char; sendByte(0, true, true)");
  await app.advance(90);
  assert.equal(app.run("inFlight"), true);
  assert.equal(app.run("ackedByte"), -1);
  await app.advance(110);
  assert.equal(app.run("ackedByte"), 0);
});
