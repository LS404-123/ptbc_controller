const assert = require("node:assert/strict");
const test = require("node:test");
const { connect, controllerWithSettings, deferred, flush, peripheral } = require("./controller-fixture.cjs");

async function linked(settings = {}, legacy = false) {
  const peer = peripheral("PT pulse");
  const app = controllerWithSettings(settings, peer.device);
  const writes = [];
  if (legacy) {
    delete peer.characteristic.writeValueWithResponse;
    delete peer.characteristic.writeValueWithoutResponse;
  }
  peer.onWrite = (byte, method) => {
    writes.push({ byte, method, at: app.clock.now });
    return peer.respond?.(byte);
  };
  await connect(app, peer);
  await app.clock.advance(70);
  return { app, peer, writes };
}

for (const [method, fastWrite, legacy] of [
  ["writeValueWithResponse", false, false],
  ["writeValueWithoutResponse", true, false],
  ["writeValue", false, true],
]) {
  test(`微動快速點按以 ${method} 送出一次完整 130ms，保留 M4`, async () => {
    const { app, peer, writes } = await linked({ nudgeMs: 130, brakeMs: 15, fastWrite }, legacy);
    app.click(app.button("微動"));
    app.down("M4 正轉", 2);
    await app.clock.until(() => peer.bytes.includes(0x40));
    await app.clock.advance(90);

    const start = writes.length;
    app.down("▲ 前進", 1);
    app.up("▲ 前進", 1);
    assert.equal(writes[start]?.byte, 0x45);
    await app.clock.advance(129);
    assert.deepEqual(peer.bytes.slice(start), [0x45]);
    await app.clock.advance(1);
    const direction = writes[start];
    assert.equal(direction.method, method);
    const canBrake = method === "writeValueWithResponse";
    assert.equal(writes[start + 1].byte, canBrake ? 0x4a : 0x40);
    assert.equal(writes[start + 1].at - direction.at, 130);
    if (canBrake) {
      assert.equal(writes[start + 1].method, method);
      await app.clock.advance(14);
      assert.deepEqual(peer.bytes.slice(start), [0x45, 0x4a]);
      await app.clock.advance(1);
    }
    const neutralIndex = start + (canBrake ? 2 : 1);
    const neutral = writes[neutralIndex];
    assert.equal(neutral.byte, 0x40);
    assert.equal(neutral.at - direction.at, canBrake ? 145 : 130);
    await app.clock.advance(250);
    assert.ok(peer.bytes.slice(neutralIndex).every((byte) => byte === 0x40));
  });
}

test("按住微動只前進一次", async () => {
  const { app, peer } = await linked();
  app.click(app.button("微動"));
  const start = peer.bytes.length;
  app.down("▲ 前進");
  await app.clock.advance(500);
  assert.deepEqual(peer.bytes.slice(start).filter(Boolean), [0x05, 0x0a]);
  assert.equal(peer.bytes[start + 2], 0);
});

test("步進按住等在途寫入，單步計時由實際送方向開始", async () => {
  const { app, peer, writes } = await linked({ stepMs: 70, brakeMs: 0 });
  app.step();
  const mechanism = deferred();
  peer.respond = (byte) => byte === 0x40 ? mechanism.promise : undefined;
  app.down("M4 正轉", 2);
  await app.clock.until(() => peer.bytes.includes(0x40));
  const start = writes.length;

  app.down("▲ 前進", 1);
  await app.clock.advance(180);
  assert.deepEqual(peer.bytes.slice(start), []);
  mechanism.resolve();
  await flush();
  assert.deepEqual(peer.bytes.slice(start), [0x45]);
  app.up("▲ 前進", 1);
  await app.clock.advance(69);
  assert.deepEqual(peer.bytes.slice(start), [0x45]);
  await app.clock.advance(1);
  assert.equal(writes[start + 1].byte, 0x40);
  assert.equal(writes[start + 1].at - writes[start].at, 70);
});

test("方向仍未送出就放手，忙碌結束後不補跑", async () => {
  const { app, peer } = await linked();
  app.step();
  const mechanism = deferred();
  peer.respond = (byte) => byte === 0x40 ? mechanism.promise : undefined;
  app.down("M4 正轉", 2);
  await app.clock.until(() => peer.bytes.includes(0x40));
  const start = peer.bytes.length;

  app.down("▲ 前進", 1);
  app.up("▲ 前進", 1);
  mechanism.resolve();
  await app.clock.advance(400);
  assert.ok(peer.bytes.slice(start).every((byte) => byte === 0x40));
});

for (const [outcome, readyAfter] of [["完成", 195], ["逾過起步期限", 251], ["失敗", 195], ["已急停", 195]]) {
  test(`短撳步進等待全停心跳：${outcome}`, async () => {
    const { app, peer, writes } = await linked({ stepMs: 70, brakeMs: 0 });
    app.step();
    app.get("signals").open = true;
    const heartbeat = deferred();
    peer.respond = async () => {
      await heartbeat.promise;
      if (outcome === "失敗") throw new Error("heartbeat failed");
    };
    const beforeHeartbeat = writes.length;
    await app.clock.until(() => writes.length > beforeHeartbeat);
    assert.equal(writes.at(-1).byte, 0);
    const start = writes.length;
    const pressedAt = app.clock.now;
    app.down("▲ 前進");
    await app.clock.advance(170);
    app.up("▲ 前進");
    if (outcome === "已急停") app.click(app.button("■ 急停"));
    await app.clock.advance(readyAfter - 170);
    assert.equal(writes.length, start);

    peer.respond = undefined;
    heartbeat.resolve();
    await flush();
    await app.clock.advance(400);
    if (outcome === "完成") {
      assert.deepEqual(writes.slice(start, start + 2).map(({ byte, at }) => [byte, at - pressedAt]), [
        [0x05, readyAfter], [0, readyAfter + 70],
      ]);
      assert.match(app.get("scopePlot").innerHTML, /<title>0x05 · \+195 ms/);
      assert.ok(peer.bytes.slice(start + 2).every((byte) => byte === 0));
    } else {
      assert.ok(peer.bytes.slice(start).every((byte) => byte === 0));
    }
  });
}

test("方向回覆較慢時先等方向完成，停車完成才開始計算停頓", async () => {
  const { app, peer, writes } = await linked({ stepMs: 70, stepPauseMs: 110 });
  app.step();
  const firstDirection = deferred();
  const neutral = deferred();
  let count = 0;
  peer.respond = (byte) => {
    if (byte === 0x05 && ++count === 1) return firstDirection.promise;
    if (byte === 0) return neutral.promise;
  };
  const start = writes.length;
  app.down("▲ 前進");
  await app.clock.advance(210);
  assert.deepEqual(peer.bytes.slice(start), [0x05]);
  firstDirection.resolve();
  await flush();
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
  assert.equal(writes[start + 1].at - writes[start].at, 210);

  await app.clock.advance(140);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
  neutral.resolve();
  const stoppedAt = app.clock.now;
  await app.clock.advance(109);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
  await app.clock.advance(1);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0, 0x05]);
  assert.equal(writes[start + 2].at - stoppedAt, 110);
});

test("按住步進先煞車，停輪寫入完成後才開始計算下一步的停頓", async () => {
  const { app, peer } = await linked({ stepMs: 70, brakeMs: 15, stepPauseMs: 110 });
  app.step();
  const neutral = deferred();
  peer.respond = (byte) => byte === 0 ? neutral.promise : undefined;
  const start = peer.bytes.length;
  app.down("▲ 前進");
  await app.clock.advance(69);
  assert.deepEqual(peer.bytes.slice(start), [0x05]);
  await app.clock.advance(1);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a]);
  await app.clock.advance(14);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a]);
  await app.clock.advance(1);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a, 0]);
  await app.clock.advance(140);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a, 0]);
  neutral.resolve();
  await app.clock.advance(109);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a, 0]);
  await app.clock.advance(1);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a, 0, 0x05]);
});

test("方向已確認但回覆太慢，微動期滿直接停輪", async () => {
  const { app, peer } = await linked({ nudgeMs: 60, brakeMs: 15 });
  app.click(app.button("微動"));
  const direction = deferred();
  peer.respond = (byte) => byte === 0x05 ? direction.promise : undefined;
  const start = peer.bytes.length;
  app.down("▲ 前進");
  await app.clock.advance(10);
  direction.resolve();
  await app.clock.advance(50);
  assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
});

for (const lateBy of [10, 20]) {
  test(`計時器遲了 ${lateBy}ms 仍不延長煞車期限`, async () => {
    const { app, peer } = await linked({ nudgeMs: 60, brakeMs: 15 });
    app.click(app.button("微動"));
    const start = peer.bytes.length;
    app.down("▲ 前進");
    await app.clock.advance(30);
    app.clock.stall(30 + lateBy);
    await app.clock.advance(0);
    if (lateBy < 15) {
      await app.clock.advance(14 - lateBy);
      assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a]);
      await app.clock.advance(1);
      assert.deepEqual(peer.bytes.slice(start), [0x05, 0x0a, 0]);
    } else {
      assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
    }
  });
}

test("取消正在煞車的步進立即停輪，仍按住的 M4 繼續運作", async () => {
  const { app, peer } = await linked({ stepMs: 70, brakeMs: 15 });
  app.step();
  app.down("M4 正轉", 2);
  await app.clock.advance(50);
  const start = peer.bytes.length;
  app.down("▲ 前進", 1);
  await app.clock.advance(75);
  assert.deepEqual(peer.bytes.slice(start), [0x45, 0x4a]);
  app.cancel("▲ 前進", 1);
  await flush();
  assert.deepEqual(peer.bytes.slice(start), [0x45, 0x4a, 0x40]);
  await app.clock.advance(300);
  assert.ok(peer.bytes.slice(start + 2).every((byte) => byte === 0x40));
});

test("反向煞車寫入失敗立即停輪，機構繼續運作", async () => {
  const { app, peer, writes } = await linked({ nudgeMs: 60, brakeMs: 15 });
  app.click(app.button("微動"));
  app.down("M4 正轉", 2);
  await app.clock.advance(50);
  peer.respond = (byte) => {
    if (byte === 0x4a) throw new Error("BLE write rejected");
  };
  const start = writes.length;
  app.down("▲ 前進", 1);
  app.up("▲ 前進", 1);
  await app.clock.advance(60);
  assert.deepEqual(peer.bytes.slice(start), [0x45, 0x4a, 0x40]);
  assert.equal(writes[start + 2].at, writes[start + 1].at);
  await app.clock.advance(300);
  assert.ok(peer.bytes.slice(start + 2).every((byte) => byte === 0x40));
});

test("反向煞車卡住時如期送全停及斷線，重連不補跑", async () => {
  const oldPeer = peripheral("PT old");
  const newPeer = peripheral("PT new");
  const app = controllerWithSettings({ stepMs: 70, brakeMs: 15 }, oldPeer.device, newPeer.device);
  await connect(app, oldPeer);
  app.step();
  app.down("M4 正轉", 2);
  await app.clock.advance(50);
  const reverse = deferred();
  oldPeer.onWrite = (byte) => byte === 0x4a ? reverse.promise : undefined;
  const start = oldPeer.bytes.length;
  app.down("▲ 前進", 1);
  await app.clock.advance(75);
  app.down("原地左轉", 3);
  await app.clock.advance(9);
  assert.deepEqual(oldPeer.bytes.slice(start), [0x45, 0x4a]);
  await app.clock.advance(1);
  assert.deepEqual(oldPeer.bytes.slice(start), [0x45, 0x4a, 0]);
  await app.clock.advance(300);
  assert.equal(oldPeer.device.gatt.connected, false);
  assert.equal(oldPeer.trace.at(-1), "disconnect");
  assert.match(app.get("status").textContent, /反向煞車逾時.*已斷線/);

  await connect(app, newPeer);
  reverse.resolve();
  await app.clock.advance(300);
  assert.deepEqual(oldPeer.bytes.slice(start), [0x45, 0x4a, 0]);
  assert.ok(newPeer.bytes.every((byte) => byte === 0));
});

for (const keepHeld of [true, false]) {
  const label = keepHeld ? "仍按住" : "已放手";
  test(`相反方向${label}，先等前一步完成停車`, async () => {
    const { app, peer } = await linked({ stepMs: 70, brakeMs: 0 });
    app.step();
    const neutral = deferred();
    peer.respond = (byte) => byte === 0 ? neutral.promise : undefined;
    const start = peer.bytes.length;
    app.down("▲ 前進", 1);
    await app.clock.advance(20);
    app.down("▼ 後退", 2);
    if (!keepHeld) app.up("▼ 後退", 2);
    await app.clock.advance(50);
    assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
    await app.clock.advance(100);
    assert.deepEqual(peer.bytes.slice(start), [0x05, 0]);
    neutral.resolve();
    await flush();
    if (keepHeld) assert.deepEqual(peer.bytes.slice(start), [0x05, 0, 0x0a]);
    else {
      await app.clock.advance(300);
      assert.ok(peer.bytes.slice(start + 1).every((byte) => byte === 0));
    }
  });
}

for (const [label, stop] of [
  ["急停", (app) => app.click(app.button("■ 急停"))],
  ["失焦", (app) => app.blur()],
  ["切換模式", (app) => app.step()],
  ["手動斷線", (app) => app.click("btnDisc")],
]) {
  test(`${label}可中止卡住的步進，舊寫入完成後不再起步`, async () => {
    const { app, peer } = await linked({ stepMs: 240 });
    app.step();
    const moving = deferred();
    peer.respond = (byte) => byte === 0x05 ? moving.promise : undefined;
    app.down("▲ 前進", 1);
    await app.clock.advance(10);
    app.down("▼ 後退", 2);
    const start = peer.bytes.length;
    stop(app);
    await flush();
    assert.equal(peer.bytes.length, start);
    moving.resolve();
    await flush();
    assert.equal(peer.bytes[start], 0);
    await app.clock.advance(500);
    assert.ok(peer.bytes.slice(start).every((byte) => byte === 0));
  });
}

test("方向寫入失敗後先停車，同一脈衝無補送或自動再試", async () => {
  const { app, peer } = await linked({ stepMs: 240 });
  app.step();
  peer.respond = (byte) => {
    if (byte === 0x05) throw new Error("BLE write rejected");
  };
  const start = peer.bytes.length;
  app.down("▲ 前進");
  await app.clock.advance(500);
  assert.deepEqual(peer.bytes.slice(start).filter(Boolean), [0x05]);
  assert.equal(peer.bytes[start + 1], 0);
});

for (const byte of [0x05, 0]) {
  const label = byte ? "方向" : "停車";
  test(`${label}寫入逾時會斷線，原連線不接受下一步`, async () => {
    const { app, peer } = await linked({ stepMs: 70, brakeMs: 0 });
    app.step();
    const hangs = deferred();
    peer.respond = (written) => written === byte ? hangs.promise : undefined;
    const start = peer.bytes.length;
    app.down("▲ 前進", 1);
    await app.clock.advance(10);
    app.down("▼ 後退", 2);
    await app.clock.advance(900);
    assert.deepEqual(peer.bytes.slice(start), byte ? [0x05] : [0x05, 0]);
    assert.equal(peer.device.gatt.connected, false);
    assert.match(app.get("status").textContent, /寫入逾時/);
    hangs.resolve();
    await app.clock.advance(500);
    assert.equal(peer.trace.at(-1), "disconnect");
  });
}
