const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { createLocalServer } = require("../local-ble-server.cjs");

async function startServer(t, logDir) {
  const server = createLocalServer(logDir);
  t.after(() => server.listening ? once(server.close(), "close") : undefined);
  await once(server.listen(0, "127.0.0.1"), "listening");
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

test("local BLE page does not expose private files or the signal test", async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), "ptbc-ble-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const { origin } = await startServer(t, logDir);

  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /local-ble\.js/);
  assert.equal((await fetch(`${origin}/local-ble.js`)).status, 200);

  for (const path of ["/.git/config", "/.ble-logs/foo", "/signal-test.html"]) {
    const response = await fetch(origin + path);
    assert.ok([403, 404].includes(response.status), `${path} returned ${response.status}`);
  }
});

test("local BLE log preserves UTF-8 and deduplicates retries across server restarts", async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), "ptbc-ble-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const id = randomUUID();
  const logFile = join(logDir, `${id}.log`);
  const first = "連線成功\n";
  const second = "斷線\n";
  const put = async (origin, offset, body, source = origin) => (await fetch(
    `${origin}/_ble-log/${id}/${offset}`,
    { method: "PUT", headers: { Origin: source, "Content-Type": "text/plain; charset=utf-8" }, body }
  )).status;

  const { server, origin } = await startServer(t, logDir);
  assert.equal(await put(origin, 0, first, "https://foreign.example"), 403);
  await assert.rejects(readFile(logFile), { code: "ENOENT" });
  assert.equal(await put(origin, 0, first), 204);
  assert.equal(await put(origin, 0, first), 204);
  assert.equal(await put(origin, 0, second), 409);
  assert.equal(await put(origin, first.length, second), 409);

  await once(server.close(), "close");
  assert.equal(await readFile(logFile, "utf8"), first);
  const { origin: restartedOrigin } = await startServer(t, logDir);
  assert.equal(await put(restartedOrigin, 0, first), 204);
  assert.equal(await put(restartedOrigin, 0, first + second), 204);
  assert.equal(await put(restartedOrigin, Buffer.byteLength(first), second), 204);
  assert.equal(await readFile(logFile, "utf8"), first + second);
});
