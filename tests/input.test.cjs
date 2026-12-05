const assert = require("node:assert/strict");
const test = require("node:test");
const { controllerWithSettings, peripheral, connect, flush } = require("./controller-fixture.cjs");

async function linked(settings = {}) {
  const peer = peripheral("PT input");
  const app = controllerWithSettings(settings, peer.device);
  await connect(app, peer);
  return { app, peer };
}

test("開設定前停止鎖定中的 M3，關閉前不再接受馬達輸入", async () => {
  const { app, peer } = await linked({ m3p: { mode: "toggle" } });
  const mechanism = app.down("M3 正轉");
  await app.clock.until(() => peer.bytes.includes(0x10));
  const stoppedAt = peer.bytes.length;
  app.click("btnSettings");
  assert.equal(app.get("settingsDialog").hidden, false);
  app.down("M3 正轉", 2);
  app.down("▲ 前進", 3);
  await app.clock.advance(300);
  assert.equal(peer.bytes[stoppedAt], 0);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
  assert.equal(app.get("stage").inert, true);
  assert.equal(mechanism.classList.contains("active"), false);

  app.click("btnCancelSettings");
  assert.equal(app.get("stage").inert, false);
  const restartedAt = peer.bytes.length;
  app.down("M3 正轉", 4);
  await app.clock.until(() => peer.bytes.slice(restartedAt).includes(0x10));
});

test("鍵盤啟動急停立即送零", async () => {
  const { app, peer } = await linked();
  app.down("▲ 前進");
  await app.clock.until(() => peer.bytes.includes(0x05));
  const stoppedAt = peer.bytes.length;
  app.click(app.button("■ 急停"));
  app.up("▲ 前進");
  await app.clock.advance(300);
  assert.equal(peer.bytes[stoppedAt], 0);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
});

for (const mode of ["toggle", "pulse"]) {
  test(`M3 按住與 ${mode} 能雙向接手，舊放手和計時不干擾`, async () => {
    const { app, peer } = await linked({ m3p: { mode, pulseMs: 200 } });
    const positive = app.down("M3 正轉", 1);
    await app.clock.until(() => peer.bytes.includes(0x10));
    const reversedAt = peer.bytes.length;
    const negative = app.down("M3 反轉", 2);
    app.up("M3 正轉", 1);
    await app.clock.advance(250);
    assert.equal(peer.bytes[reversedAt], 0x20);
    assert.ok(peer.bytes.slice(reversedAt).every((byte) => byte === 0x20));
    assert.equal(positive.classList.contains("active"), false);
    assert.equal(negative.classList.contains("active"), true);

    const handedBackAt = peer.bytes.length;
    app.down("M3 正轉", 3);
    app.up("M3 反轉", 2);
    await app.clock.advance(100);
    assert.equal(peer.bytes[handedBackAt], 0x10);
    assert.ok(peer.bytes.slice(handedBackAt).every((byte) => byte === 0x10));
    assert.equal(negative.classList.contains("active"), false);
  });
}

for (const reset of ["急停", "重繪"]) {
  test(`${reset}前的放手計時不會停掉同名的新按鍵`, async () => {
    const { app, peer } = await linked({ minHoldMs: 250 });
    app.down("M4 正轉", 1);
    await app.clock.until(() => peer.bytes.includes(0x40));
    app.up("M4 正轉", 1);
    await app.clock.advance(20);
    if (reset === "急停") app.down("■ 急停", 3);
    else {
      app.click("btnMode");
      app.click("btnMode");
    }
    await flush();
    const restartedAt = peer.bytes.length;
    const mechanism = app.down("M4 正轉", 2);
    await app.clock.advance(300);
    assert.equal(peer.bytes[restartedAt], 0x40);
    assert.ok(peer.bytes.slice(restartedAt).every((byte) => byte === 0x40));
    assert.equal(mechanism.classList.contains("active"), true);
  });
}

for (const [firstUp, lastUp] of [[1, 2], [2, 1]]) {
  test(`同鍵先放第 ${firstUp} 指仍保持前進，最後一指放手才煞車`, async () => {
    const { app, peer } = await linked();
    const forward = app.down("▲ 前進", 1);
    await app.clock.until(() => peer.bytes.includes(0x05));
    app.down("▲ 前進", 2);
    const releasedAt = peer.bytes.length;
    app.up("▲ 前進", firstUp);
    app.lostCapture("▲ 前進", firstUp);
    await app.clock.advance(100);
    assert.ok(peer.bytes.slice(releasedAt).every((byte) => byte === 0x05));
    assert.equal(forward.classList.contains("active"), true);

    const brakedAt = peer.bytes.length;
    app.up("▲ 前進", lastUp);
    app.lostCapture("▲ 前進", lastUp);
    await app.clock.advance(14);
    assert.equal(peer.bytes[brakedAt], 0x0a);
    assert.equal(peer.bytes.at(-1), 0x0a);
    await app.clock.advance(1);
    assert.equal(peer.bytes.at(-1), 0);
    assert.equal(forward.classList.contains("active"), false);
  });
}

test("同鍵系統取消第二指仍保持前進，最後一指被取消即停車", async () => {
  const { app, peer } = await linked();
  const forward = app.down("▲ 前進", 1);
  await app.clock.until(() => peer.bytes.includes(0x05));
  app.down("▲ 前進", 2);
  app.cancel("▲ 前進", 2);
  app.lostCapture("▲ 前進", 2);
  await app.clock.advance(20);
  assert.equal(peer.bytes.at(-1), 0x05);
  assert.equal(forward.classList.contains("active"), true);

  const stoppedAt = peer.bytes.length;
  app.cancel("▲ 前進", 1);
  await app.clock.advance(250);
  assert.equal(peer.bytes[stoppedAt], 0);
  assert.ok(peer.bytes.slice(stoppedAt).every((byte) => byte === 0));
  assert.equal(forward.classList.contains("active"), false);
});

test("觸控意外失去捕捉後停止步進且不補跑，仍按住的機構照常運作", async () => {
  const { app, peer } = await linked();
  app.step();
  app.down("M4 正轉", 2);
  app.down("▲ 前進", 1);
  await app.clock.until(() => peer.bytes.includes(0x45));
  const releasedAt = peer.bytes.length;
  app.lostCapture("▲ 前進", 1);
  await app.clock.advance(450);
  assert.equal(peer.bytes[releasedAt], 0x40);
  assert.ok(peer.bytes.slice(releasedAt).every((byte) => byte === 0x40));
});

test("步進中增加手指不延長當前步長", async () => {
  const { app, peer } = await linked();
  app.step();
  await flush();
  app.down("▲ 前進", 1);
  await app.clock.advance(30);
  app.down("▲ 前進", 2);
  app.up("▲ 前進", 1);
  await app.clock.advance(39);
  assert.equal(peer.bytes.at(-1), 0x05);
  await app.clock.advance(1);
  assert.equal(peer.bytes.at(-1), 0x0a);
  await app.clock.advance(15);
  assert.equal(peer.bytes.at(-1), 0);
  await app.clock.advance(110);
  assert.equal(peer.bytes.at(-1), 0x05);
});

for (const [label, duration] of [["普通短按", 70], ["微動短按", 200]]) {
  test(`${label}放手後的正常捕捉釋放保留完整 ${duration}ms`, async () => {
    const { app, peer } = await linked({ nudgeMs: 200 });
    if (label === "微動短按") app.click(app.button("微動"));
    await flush();
    const startedAt = peer.bytes.length;
    const forward = app.down("▲ 前進", 1);
    await app.clock.advance(5);
    if (label === "微動短按") {
      app.down("▲ 前進", 2);
      app.up("▲ 前進", 2);
      app.lostCapture("▲ 前進", 2);
    }
    app.up("▲ 前進", 1);
    app.lostCapture("▲ 前進", 1);
    await app.clock.advance(duration - 6);
    assert.equal(peer.bytes[startedAt], 0x05);
    assert.ok(peer.bytes.slice(startedAt).every((byte) => byte === 0x05));
    assert.equal(forward.classList.contains("active"), true);

    await app.clock.advance(1);
    assert.equal(peer.bytes.at(-1), 0x0a);
    await app.clock.advance(15);
    assert.equal(peer.bytes.at(-1), 0);
    assert.equal(forward.classList.contains("active"), false);
  });
}

for (const [label, settings, layout, count] of [
  ["舊版只保留 M3", { m3Only: true }, "m3", 2],
  ["舊版保留 M3 和 M4", { m3Only: false }, "m3m4", 4],
  ["明確設定 M3 和 M4", { m3Only: true, auxLayout: "m3m4" }, "m3m4", 4],
  ["明確設定單顆 M3 正轉", { m3Only: true, auxLayout: "m3p" }, "m3p", 1],
  ["沒有版面設定", {}, "m3m4", 4],
]) {
  test(`${label}，控制鍵與設定版面一致`, () => {
    const app = controllerWithSettings(settings);
    const auxButtons = app.get("stage").children[1].children[0].children;
    assert.equal(auxButtons.length, count);
    assert.match(auxButtons[0].innerHTML, /M3 正轉/);

    app.click("btnSettings");
    assert.equal(app.get("selAuxLayout").value, layout);
  });
}

test("舊版 M3 版面可另選儲存，重開設定仍保留其他偏好", () => {
  const app = controllerWithSettings({
    m3Only: true, nudgeMs: 120, brakeMs: 25, ptOnly: false, bgArt: "gengar_art3.png",
    m3p: { label: "機構正轉", mode: "pulse", pulseMs: 180 },
  });
  app.click("btnSettings");
  assert.equal(app.get("selAuxLayout").value, "m3");
  app.get("selAuxLayout").value = "m3p";
  app.click("btnSaveSettings");
  assert.equal(app.get("stage").children[1].children[0].children.length, 1);
  assert.match(app.button("機構正轉").innerHTML, /脈衝 180ms/);

  app.click("btnSettings");
  assert.equal(app.get("selAuxLayout").value, "m3p");
  assert.equal(app.get("numNudgeMs").value, 120);
  assert.equal(app.get("numBrakeMs").value, 25);
  assert.equal(app.get("chkPtOnly").checked, false);
  assert.equal(app.get("selBgArt").value, "gengar_art3.png");
});
