const test = require("node:test");
const assert = require("node:assert/strict");
const { controller, controllerWithSettings, peripheral, connect, deferred, flush } = require("./controller-fixture.cjs");

function openSignals(app, repeats = false) {
  app.get("signals").open = true;
  app.get("signalHistoryPanel").open = true;
  app.get("showRepeats").checked = repeats;
  app.get("signals").dispatchEvent(new Event("toggle"));
  return () => app.get("signalLog").textContent;
}

test("只開波形都會畫出指令，展開文字紀錄先顯示之前嘅寫入", async () => {
  const peer = peripheral("PT 浮窗");
  const app = controllerWithSettings({ brakeMs: 0 }, peer.device);
  const popup = app.get("signals");
  const history = app.get("signalHistoryPanel");
  popup.open = true;
  popup.dispatchEvent(new Event("toggle"));
  await connect(app, peer);
  app.step();
  app.down("前進");
  await app.clock.advance(12);
  app.up("前進");
  await app.clock.advance(180);
  assert.match(app.get("scopePlot").innerHTML, /0x05.*前進（步進）/);
  assert.doesNotMatch(app.get("signalLog").textContent, /交畀藍牙/);
  history.open = true;
  history.dispatchEvent(new Event("toggle"));
  await app.clock.advance(80);
  assert.match(app.get("signalLog").textContent, /0x05 前進 · 步進/);
});

test("只有實際呼叫藍牙先有寫入紀錄，單步時間可同模擬裝置逐筆對照", async () => {
  const peer = peripheral("PT 記錄");
  const app = controllerWithSettings({ brakeMs: 0 }, peer.device);
  const writes = [];
  peer.onWrite = (val) => { writes.push([app.clock.now, val]); };
  const log = openSignals(app, true);
  await connect(app, peer);
  app.step();
  await app.clock.advance(200);
  app.down("原地左轉");
  await app.clock.advance(10);
  app.up("原地左轉");
  await app.clock.advance(120);
  await flush();
  app.get("signals").dispatchEvent(new Event("toggle"));
  await app.clock.advance(80);
  const rows = log().split("\n").filter((line) => line.includes("交畀藍牙")).reverse();
  const displayed = rows.map((line) => {
    const [, seconds, hex] = line.match(/^([\d.]+)s .*?交畀藍牙 · (0x[\dA-F]+)/);
    return [Math.round(Number(seconds) * 1000), Number(hex)];
  });
  assert.ok(displayed.length > 2);
  assert.deepEqual(displayed, writes.slice(0, displayed.length));
  assert.match(log(), /撳低 · 原地左轉/);
  assert.match(log(), /放手 · 原地左轉/);
  assert.match(log(), /0x06 原地左轉/);
  assert.match(app.get("signalSpan").textContent, /原地左轉 → 停輪 · 交出指令相隔 70 ms/);
  assert.match(log(), /心跳/);
  app.get("showRepeats").checked = false;
  app.get("showRepeats").dispatchEvent(new Event("change"));
  await app.clock.advance(32_000);
  assert.match(log(), /0x06 原地左轉 · 步進/);
  assert.doesNotMatch(log(), /心跳/);
});

test("離線撳掣記為輸入；被取代嘅輸出唔冒充已經交畀藍牙", async () => {
  const peer = peripheral("PT 延遲");
  const app = controller(peer.device);
  const log = openSignals(app);
  app.down("原地左轉");
  app.up("原地左轉");
  await app.clock.advance(100);
  assert.match(log(), /撳低 · 原地左轉/);
  assert.doesNotMatch(log(), /交畀藍牙/);
  await connect(app, peer);
  const gate = deferred();
  peer.onWrite = (val) => { if (val === 0x40) return gate.promise; };
  app.down("M4 正轉");
  await app.clock.until(() => peer.bytes.includes(0x40));
  app.down("前進");
  app.up("前進");
  await app.clock.advance(100);
  gate.resolve();
  await app.clock.advance(100);
  assert.match(log(), /網頁目標 · 0x45 前進 · M4 正轉/);
  assert.match(log(), /交畀藍牙 · 0x40 停輪 · M4 正轉/);
  assert.doesNotMatch(log(), /交畀藍牙 · 0x45/);
});

test("每次改用另一種藍牙寫法獨立顯示結果", async () => {
  const peer = peripheral("PT 後備寫入");
  const app = controller(peer.device);
  const log = openSignals(app);
  await connect(app, peer);
  peer.onWrite = (val, method) => {
    if (val === 0x80 && method === "writeValueWithResponse") throw new Error("not supported");
  };
  app.down("M4 反轉");
  await app.clock.advance(100);
  assert.match(log(), /0x80 停輪 · M4 反轉[^\n]*有回覆 · 寫入失敗/);
  assert.match(log(), /0x80 停輪 · M4 反轉[^\n]*轉用其他寫法／一般寫入 · 寫入完成/);
  const graph = app.get("scopePlot").innerHTML;
  assert.match(graph, /停輪 · M4 反轉 · 寫入失敗/);
  assert.match(graph, /停輪 · M4 反轉（轉用其他寫法） · 寫入完成/);
});

test("方向寫入卡住時，分得清 70ms 停輪目標同 145ms 先交出嘅停止指令", async () => {
  const peer = peripheral("PT 慢寫入");
  const app = controller(peer.device);
  const log = openSignals(app);
  await connect(app, peer);
  app.step();
  await app.clock.advance(200);
  const gate = deferred();
  peer.onWrite = (val) => val === 6 ? gate.promise : undefined;
  const t = app.clock.now;
  app.down("原地左轉");
  await app.clock.advance(10);
  app.up("原地左轉");
  await app.clock.advance(135);
  gate.resolve();
  await app.clock.advance(90);
  assert.ok(log().includes(((t + 70) / 1000).toFixed(3) + "s  網頁目標 · 0x00"));
  assert.ok(log().includes(((t + 145) / 1000).toFixed(3) + "s  交畀藍牙 · 0x00"));
  assert.match(app.get("signalSpan").textContent, /145 ms（設定 70 ms）/);
  const graph = app.get("scopePlot").innerHTML;
  assert.match(graph, /<title>放 \+10 ms<\/title>/);
  assert.match(graph, /<title>0x06 · \+0 ms/);
  assert.match(graph, /<title>0x00 · \+145 ms/);
  // 兩條高線共用時間軸；停輪等候令藍牙高線按比例變長。
  const highWidth = (lane) => {
    const [, start, end] = graph.match(new RegExp('data-lane="' + lane + '" d="M[\\d.]+ [\\d.]+H([\\d.]+)V[\\d.]+H([\\d.]+)V'));
    return +end - +start;
  };
  assert.ok(Math.abs(highWidth("sent") / highWidth("target") - 145 / 70) < 0.001);
});

test("收起時保留微動紀錄，打開後可睇返；重連清走上一架車嘅波形", async () => {
  const a = peripheral("PT A"), b = peripheral("PT B");
  const app = controller(a.device, b.device);
  await connect(app, a);
  app.click(app.button("微動"));
  await app.clock.advance(200);
  app.down("原地右轉");
  await app.clock.advance(12);
  app.up("原地右轉");
  await app.clock.advance(200);
  assert.equal(app.get("scopePlot").innerHTML, "");
  openSignals(app);
  await app.clock.advance(80);
  assert.match(app.get("scopePlot").innerHTML, /0x09 · \+0 ms/);
  assert.match(app.get("scopePlot").innerHTML, /0x06 · \+60 ms · 反向煞車/);
  assert.match(app.get("scopePlot").innerHTML, /0x00 · \+75 ms/);
  assert.equal(app.get("scopeAction").textContent, "原地右轉");
  assert.match(app.get("signalSpan").textContent, /原地右轉 → 反向煞車 · 交出指令相隔 60 ms/);
  a.drop();
  await app.clock.advance(80);
  assert.match(app.get("scopeAction").textContent, /已斷線/);
  await connect(app, b);
  await app.clock.advance(100);
  assert.equal(app.get("scopePlot").innerHTML, "");
});

test("離線按掣只畫目標，藍牙行保持空白", async () => {
  const app = controller();
  openSignals(app);
  app.down("前進");
  await app.clock.advance(10);
  app.up("前進");
  await app.clock.advance(180);
  const graph = app.get("scopePlot").innerHTML;
  assert.match(graph, /data-lane="target" d="M/);
  assert.match(graph, /data-lane="sent" d=""/);
  assert.doesNotMatch(graph, /<circle/);
});

test("圖上每筆寫入只標數字，指住 0x0A 仍分得到煞車同後退", async () => {
  const peer = peripheral("PT 煞車");
  const app = controllerWithSettings({ minHoldMs: 0, brakeMs: 15 }, peer.device);
  openSignals(app);
  await connect(app, peer);
  await app.clock.advance(200);
  app.down("前進");
  await app.clock.advance(30);
  app.up("前進");
  await app.clock.advance(160);
  const graph = app.get("scopePlot").innerHTML;
  const numbers = [...graph.matchAll(/<text class="write-number"[^>]*>([^<]*)<\/text>/g)];
  assert.deepEqual(numbers.map((match) => match[1]), ["1", "2", "3"]);
  assert.match(graph, /<title>0x0A · \+30 ms · 反向煞車/);

  app.down("後退");
  await app.clock.advance(100);
  assert.match(app.get("scopePlot").innerHTML, /<title>0x0A · \+\d+ ms · 後退/);
  assert.doesNotMatch(app.get("scopePlot").innerHTML, /反向煞車/);
});

test("停輪同煞車期間機構仍然正轉，兩筆都要標示 M4", async () => {
  const peer = peripheral("PT 複合指令");
  const app = controllerWithSettings({ minHoldMs: 0, brakeMs: 15 }, peer.device);
  openSignals(app);
  await connect(app, peer);
  app.down("M4 正轉", 2);
  await app.clock.until(() => peer.bytes.includes(0x40));
  app.down("前進", 1);
  await app.clock.until(() => peer.bytes.includes(0x45));
  app.up("前進", 1);
  await app.clock.advance(100);
  const graph = app.get("scopePlot").innerHTML;
  assert.match(graph, /<title>0x4A · \+\d+ ms · 反向煞車 · M4 正轉/);
  assert.match(graph, /<title>0x40 · \+\d+ ms · 停輪 · M4 正轉/);
  assert.doesNotMatch(graph, /全停/);
});
