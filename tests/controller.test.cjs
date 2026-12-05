const assert = require("node:assert/strict");
const test = require("node:test");
const { controller, peripheral, connect, deferred, flush, pending } = require("./controller-fixture.cjs");

test("寫入卡住且累積多筆動作時，失焦急停優先寫零且不重試舊動作", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  app.click("btnMode");
  await app.clock.advance(30);
  const blocked = pending();
  peer.onWrite = (byte) => byte ? blocked : undefined;
  app.down("Bit 0");
  await app.clock.until(() => peer.bytes.includes(1));
  ["Bit 2", "Bit 4", "Bit 6", "Bit 1", "Bit 3", "Bit 5"].forEach((label, index) =>
    app.down(label, index + 2));
  await flush();
  assert.deepEqual(peer.bytes.filter(Boolean), [1]);

  const stoppedAt = peer.bytes.length;
  app.blur();
  await app.clock.until(() => peer.bytes.length > stoppedAt);
  assert.equal(peer.bytes[stoppedAt], 0);
  await app.clock.advance(4000);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
});

test("慢線期間已按放的方向和機構不會在放手後補跑", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  const firstWrite = deferred();
  peer.onWrite = (byte) => byte === 0x40 ? firstWrite.promise : undefined;
  app.down("M4 正轉");
  await app.clock.until(() => peer.bytes.includes(0x40));
  app.down("▲ 前進", 2);
  app.up("▲ 前進", 2);
  await app.clock.advance(100);
  app.down("原地右轉", 3);
  app.up("原地右轉", 3);
  app.up("M4 正轉");
  await app.clock.advance(300);
  assert.deepEqual(peer.bytes.filter(Boolean), [0x40]);

  const releasedAt = peer.bytes.length;
  firstWrite.resolve();
  await app.clock.until(() => peer.bytes.length > releasedAt);
  await app.clock.advance(400);
  assert.equal(peer.bytes[releasedAt], 0);
  assert.deepEqual(peer.bytes.slice(releasedAt).filter(Boolean), []);
});

test("按住前進中開啟步進，放手仍會停止", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  app.down("▲ 前進");
  await app.clock.until(() => peer.bytes.includes(5));
  const releasedAt = peer.bytes.length;
  app.step();
  app.up("▲ 前進");
  await app.clock.until(() => peer.bytes.slice(releasedAt).includes(0));
  const stoppedAt = peer.bytes.length;
  await app.clock.advance(400);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
});

test("在步進停頓期間停用步進，按住的手指不會觸發下一步", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  app.step();
  app.down("▲ 前進");
  await app.clock.until(() => peer.bytes.includes(5));
  const firstStep = peer.bytes.lastIndexOf(5);
  await app.clock.until(() => peer.bytes.slice(firstStep + 1).includes(0));
  const stoppedAt = peer.bytes.length;
  app.step();
  await app.clock.advance(400);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
});

test("離線按放及按住跨重連都不重播，連線後重新按下仍可前進", async () => {
  const first = peripheral("PT A");
  const second = peripheral("PT B");
  const app = controller(first.device, second.device);
  app.down("▲ 前進");
  app.up("▲ 前進");
  await connect(app, first);
  await app.clock.advance(300);
  assert.ok(first.bytes.every((byte) => byte === 0));
  first.drop();
  const service = deferred();
  second.beforeService = () => service.promise;
  app.down("▲ 前進");
  const reconnecting = app.click("btnConn");
  await flush();
  app.down("M3 正轉", 2);
  service.resolve();
  await app.clock.until(() => second.bytes.includes(0));
  await reconnecting;
  await app.clock.advance(300);
  app.up("▲ 前進");
  app.up("M3 正轉", 2);
  await app.clock.advance(150);
  assert.ok(second.bytes.every((byte) => byte === 0));
  app.down("▲ 前進");
  await app.clock.until(() => second.bytes.includes(5));
});

for (const duringStop of [false, true]) {
  const action = duringStop ? "急停" : "初始連線";
  test(`${action}的零寫入先完成，再送有效的新動作`, async () => {
    const peer = peripheral("PT A");
    const app = controller(peer.device);
    const motion = deferred();
    const zero = deferred();
    if (duringStop) await connect(app, peer);
    peer.onWrite = (byte) => {
      if (byte === 0) return zero.promise;
      if (byte === 5) return motion.promise;
    };
    if (duringStop) {
      app.down("▲ 前進");
      await app.clock.until(() => peer.bytes.includes(5));
    }

    const stoppedAt = peer.bytes.length;
    if (duringStop) app.down("■ 急停");
    const connecting = duringStop ? undefined : app.click("btnConn");
    if (!duringStop) await app.clock.until(() => peer.bytes.length > stoppedAt);
    app.down("M4 正轉", 2);
    await app.clock.advance(100);
    app.up("M4 正轉", 2);
    await app.clock.advance(200);
    if (duringStop) {
      assert.equal(peer.bytes.length, stoppedAt);
      app.down("▼ 後退", 3);
      motion.resolve();
    }

    await app.clock.until(() => peer.bytes.length > stoppedAt);
    await app.clock.advance(100);
    assert.deepEqual(peer.bytes.slice(stoppedAt), [0]);
    zero.resolve();
    if (!duringStop) {
      await app.clock.advance(200);
      assert.deepEqual(peer.bytes.filter(Boolean), []);
      app.down("▼ 後退", 3);
    }
    await connecting;
    await app.clock.until(() => peer.bytes.slice(stoppedAt).includes(10));
    assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0 || byte === 10));
  });
}

test("第一個連線尚未就緒時重按，不會開第二個裝置選擇", async () => {
  const first = peripheral("PT A");
  const second = peripheral("PT B");
  const app = controller(first.device, second.device);
  const service = deferred();
  first.beforeService = () => service.promise;
  const connecting = app.click("btnConn");
  await flush();
  const repeated = app.click("btnConn");
  await flush();
  assert.deepEqual(app.choices, ["PT A"]);
  service.resolve();
  await app.clock.until(() => first.bytes.includes(0));
  await Promise.all([connecting, repeated]);
  app.down("▲ 前進");
  await app.clock.until(() => first.bytes.includes(5));
  assert.deepEqual(second.bytes, []);
});

test("A 的舊寫入和遲來斷線事件都不影響 B", async () => {
  const first = peripheral("PT A");
  const second = peripheral("PT B");
  const app = controller(first.device, second.device);
  await connect(app, first);
  const oldWrite = deferred();
  first.onWrite = (byte) => byte ? oldWrite.promise : undefined;
  app.down("▲ 前進");
  await app.clock.until(() => first.bytes.includes(5));
  first.drop();

  await connect(app, second);
  const newWrite = deferred();
  second.onWrite = (byte) => byte === 10 ? newWrite.promise : undefined;
  app.down("▼ 後退");
  await app.clock.until(() => second.bytes.includes(10));

  const inFlightAt = second.bytes.length;
  oldWrite.resolve();
  await flush();
  assert.equal(second.bytes.length, inFlightAt);
  assert.ok(!app.get("rttPill").textContent.includes("0x05"));
  first.drop();
  newWrite.resolve();
  await flush();
  assert.equal(second.device.gatt.connected, true);
  assert.equal(app.get("btnDisc").disabled, false);
  app.down("■ 急停");
  await app.clock.until(() => second.bytes.slice(inFlightAt).includes(0));
});

for (const [hook, operation] of [
  ["beforeService", "尋找服務"],
  ["beforeNotifications", "啟用通知"],
]) {
  test(`A 的${operation}遲到，B 維持連線且繼續接收指令`, async () => {
    const first = peripheral("PT A");
    const second = peripheral("PT B");
    const app = controller(first.device, second.device);
    const late = deferred();
    let started = false;
    first[hook] = () => {
      started = true;
      return late.promise;
    };
    const connecting = app.click("btnConn");
    await flush();
    assert.ok(started);
    first.drop();
    await connect(app, second);
    const stableAt = second.bytes.length;
    await app.clock.advance(400);
    const stableWrites = second.bytes.length - stableAt;
    await app.clock.advance(30);

    const lateAt = second.bytes.length;
    late.resolve();
    await app.clock.advance(400);
    await connecting;
    assert.equal(app.get("status").textContent, "PT B");
    assert.ok(second.bytes.length - lateAt <= stableWrites, "A 的完成流程不應重複啟動心跳");
    app.down("▲ 前進");
    await app.clock.until(() => second.bytes.includes(5));
    assert.deepEqual(first.bytes, []);
  });
}

test("正常手動斷線會先寫零", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  app.down("▲ 前進");
  await app.clock.until(() => peer.bytes.includes(5));
  const motionAt = peer.trace.lastIndexOf(5);
  const disconnecting = app.click("btnDisc");
  await app.clock.until(() => !peer.device.gatt.connected);
  await disconnecting;
  assert.equal(peer.trace[motionAt + 1], 0);
  assert.equal(peer.trace.at(-1), "disconnect");
});

test("寫入阻塞時手動斷線仍有限時，收尾期間不接收動作", async () => {
  const peer = peripheral("PT A");
  const app = controller(peer.device);
  await connect(app, peer);
  const blocked = pending();
  peer.onWrite = () => blocked;
  app.down("▲ 前進");
  await app.clock.until(() => peer.bytes.includes(5));
  const closingAt = peer.trace.length;
  const disconnecting = app.click("btnDisc");
  const mechanism = app.down("M3 正轉", 2);
  assert.ok(!mechanism.classList.contains("active"));
  await app.clock.until(() => !peer.device.gatt.connected);
  await disconnecting;
  assert.equal(peer.trace.at(-1), "disconnect");
  const closingWrites = peer.trace.slice(closingAt, -1);
  assert.ok(closingWrites.includes(0), "斷線收尾期間應嘗試寫零");
  assert.deepEqual(closingWrites.filter(Boolean), []);
});
