const assert = require("node:assert/strict");
const test = require("node:test");
const { connect, controller, controllerWithSettings, deferred, flush, pending, peripheral } =
  require("./controller-fixture.cjs");

const confirmed = "writeValueWithResponse";
const unconfirmed = "writeValueWithoutResponse";

function setup(settings = {}) {
  const peer = peripheral("PT 車體");
  const app = controllerWithSettings(settings, peer.device);
  const writes = [];
  peer.onWrite = (byte, method) => {
    writes.push({ byte, method, at: app.clock.now });
    return peer.respond?.(byte, method);
  };
  return { app, peer, writes };
}

async function holdMechanismAndDrive(app, peer) {
  await connect(app, peer);
  app.down("M4 正轉", 1);
  await app.clock.until(() => peer.bytes.includes(0x40));
  app.down("▲ 前進", 2);
  await app.clock.until(() => peer.bytes.includes(0x45));
}

test("有回覆的快線保留反向煞車，到期只停止車輪並保留 M4", async () => {
  const { app, peer, writes } = setup({ minHoldMs: 0, brakeMs: 15 });
  await holdMechanismAndDrive(app, peer);
  const releasedAt = writes.length;
  app.up("▲ 前進", 2);
  await app.clock.until(() => writes.slice(releasedAt).some(({ byte }) => byte === 0x40));
  const [brake, neutral] = writes.slice(releasedAt);
  assert.equal(brake.byte, 0x4A);
  assert.equal(brake.method, confirmed);
  assert.equal(neutral.byte, 0x40);
  assert.equal(neutral.at - brake.at, 15);
});

for (const fastWrite of [false, true]) {
  const condition = fastWrite ? "無回覆" : "已觀察到慢速";
  test(`${condition}的寫入直接停止車輪並保留 M4`, async () => {
    const { app, peer } = setup({ fastWrite, minHoldMs: 0, brakeMs: 15 });
    const forward = deferred();
    peer.respond = (byte) => byte === 0x45 && !fastWrite ? forward.promise : undefined;
    await holdMechanismAndDrive(app, peer);
    await app.clock.advance(15);
    forward.resolve();
    await flush();
    const releasedAt = peer.bytes.length;
    app.up("▲ 前進", 2);
    await app.clock.until(() => peer.bytes.length > releasedAt);
    await app.clock.advance(50);
    assert.ok(peer.bytes.slice(releasedAt).every((byte) => byte === 0x40));
  });
}

test("未送出的前進在放手後不觸發反向煞車", async () => {
  const { app, peer } = setup({ minHoldMs: 0, brakeMs: 15 });
  await connect(app, peer);
  const held = deferred();
  peer.respond = (byte) => byte === 0x40 ? held.promise : undefined;
  app.down("M4 正轉", 1);
  await app.clock.until(() => peer.bytes.includes(0x40));
  app.down("▲ 前進", 2);
  app.up("▲ 前進", 2);
  held.resolve();
  await app.clock.advance(100);
  assert.ok(peer.bytes.every((byte) => byte === 0 || byte === 0x40));
});

test("反向寫入突然卡住，到期釋出寫入機會給中性指令且不重試反向", async () => {
  const { app, peer, writes } = setup({ minHoldMs: 0, brakeMs: 15 });
  await holdMechanismAndDrive(app, peer);
  const reversed = deferred();
  peer.respond = (byte) => byte === 0x4A ? reversed.promise : undefined;
  const releasedAt = writes.length;
  app.up("▲ 前進", 2);
  await app.clock.advance(14);
  assert.deepEqual(peer.bytes.slice(releasedAt), [0x4A]);
  await app.clock.advance(1);
  assert.deepEqual(peer.bytes.slice(releasedAt), [0x4A, 0x40]);
  reversed.resolve();
  await app.clock.advance(1000);
  assert.ok(peer.bytes.slice(releasedAt + 1).every((byte) => byte === 0x40));
});

for (const disconnect of [false, true]) {
  const action = disconnect ? "手動斷線" : "急停";
  test(`反向寫入卡住時，${action}的下一筆仍是全零`, async () => {
    const { app, peer } = setup({ minHoldMs: 0, brakeMs: 15 });
    await holdMechanismAndDrive(app, peer);
    const stalled = pending();
    peer.respond = (byte) => byte === 0x4A ? stalled : undefined;
    app.up("▲ 前進", 2);
    assert.equal(peer.bytes.at(-1), 0x4A);
    const stoppedAt = peer.bytes.length;
    if (disconnect) app.click("btnDisc");
    else app.blur();
    await app.clock.until(() => peer.bytes.length > stoppedAt);
    assert.equal(peer.bytes[stoppedAt], 0);
    if (disconnect) {
      await app.clock.until(() => !peer.device.gatt.connected);
      assert.equal(peer.trace.at(-1), "disconnect");
    }
  });
}

test("寫入失敗與完成在兩處一致，清除紀錄保留當前結果", async () => {
  const { app, peer } = setup({ fastWrite: true });
  const main = app.get("rttPill");
  const floating = app.get("floatRtt");
  await connect(app, peer);
  await flush();
  assert.match(main.textContent, /寫入完成 0x00.*ms/);
  assert.equal(main.textContent, floating.textContent);

  peer.respond = (byte) => { if (byte === 5) throw new Error("write failed"); };
  app.down("▲ 前進");
  await app.clock.until(() => main.textContent.includes("寫入失敗"));
  assert.match(main.textContent, /0x05.*失敗 1 次/);
  assert.equal(main.textContent, floating.textContent);
  app.click("floatRtt");
  assert.match(main.textContent, /寫入失敗 0x05/);
  assert.doesNotMatch(main.textContent, /次|已收|ACK/);
  assert.equal(main.textContent, floating.textContent);
  assert.equal(main.title, floating.title);

  app.blur();
  await app.clock.until(() => main.textContent.includes("寫入完成 0x00"));
  assert.equal(main.textContent, floating.textContent);
});

for (const reset of [false, true]) {
  test(`舊寫入在途時${reset ? "恢復預設" : "儲存新偏好"}，下一筆採用新方法`, async () => {
    const { app, peer, writes } = setup({ fastWrite: reset });
    const oldMethod = reset ? unconfirmed : confirmed;
    const newMethod = reset ? confirmed : unconfirmed;
    await connect(app, peer);
    const oldWrite = deferred();
    peer.respond = (byte) => byte === 5 ? oldWrite.promise : undefined;
    app.down("▲ 前進");
    await app.clock.until(() => writes.some(({ byte }) => byte === 5));
    const oldAt = writes.findIndex(({ byte }) => byte === 5);
    assert.equal(writes[oldAt].method, oldMethod);

    app.click("btnSettings");
    app.get("chkFastWrite").checked = true;
    app.click(reset ? "btnResetSettings" : "btnSaveSettings");
    oldWrite.resolve();
    await app.clock.until(() => writes.length > oldAt + 1);
    assert.equal(writes[oldAt + 1].method, newMethod);
  });
}

test("無回覆寫入在 fallback、重試、操作及急停維持至少 18ms 間距", async () => {
  const { app, peer, writes } = setup({ fastWrite: true });
  await connect(app, peer);
  let tries = 0;
  peer.respond = (byte, method) => {
    if (byte === 0x40 && (method !== unconfirmed || ++tries === 1)) {
      throw new Error("write failed");
    }
  };
  app.down("M4 正轉", 1);
  await app.clock.until(() => tries >= 2);
  assert.ok(writes.some(({ byte, method }) => byte === 0x40 && method === confirmed));
  assert.ok(writes.some(({ byte, method }) => byte === 0x40 && method === "writeValue"));
  app.down("▲ 前進", 2);
  await app.clock.until(() => writes.some(({ byte }) => byte === 0x45));
  const stoppedAt = writes.length;
  app.blur();
  await app.clock.until(() => writes.length > stoppedAt);
  assert.equal(writes[stoppedAt].byte, 0);
  await app.clock.advance(250);
  const noResponse = writes.filter(({ method }) => method === unconfirmed);
  assert.ok(noResponse.length > 3);
  for (let index = 1; index < noResponse.length; index++) {
    assert.ok(noResponse[index].at - noResponse[index - 1].at >= 18);
  }
});

for (const [hook, label] of [["beforeService", "服務"], ["beforeCharacteristic", "特徵"]]) {
  test(`選中的裝置缺少控制${label}時顯示原因並斷開 GATT`, async () => {
    const { app, peer } = setup();
    peer[hook] = () => { throw Object.assign(new Error("missing attribute"), { name: "NotFoundError" }); };
    await app.click("btnConn");
    assert.match(app.get("status").textContent, new RegExp(`缺少控制${label}`));
    assert.equal(peer.device.gatt.connected, false);
    assert.deepEqual(peer.trace, ["disconnect"]);
    assert.equal(app.get("btnConn").disabled, false);
  });
}

test("取消裝置選擇顯示取消，並可重新選擇", async () => {
  const app = controller();
  app.navigator.bluetooth.requestDevice = async () => {
    throw Object.assign(new Error("User cancelled"), { name: "NotFoundError" });
  };
  await app.click("btnConn");
  assert.match(app.get("status").textContent, /取消/);
  assert.equal(app.get("btnConn").disabled, false);
});
