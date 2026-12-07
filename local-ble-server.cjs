const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const assets = new Map([
  ["/local-ble.js", "text/javascript; charset=utf-8"],
  ["/manifest.json", "application/manifest+json"],
  ["/icon.svg", "image/svg+xml"],
  ["/gengar_bg.png", "image/png"],
  ["/gengar_art1.jpg", "image/jpeg"],
  ["/gengar_art2.png", "image/png"],
  ["/gengar_art3.png", "image/png"],
]);
const logPath = /^\/_ble-log\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/(\d{1,15})$/;
const maxBatchBytes = 64 * 1024;

// 同一分頁可能在離開頁面時重送最後一批。比對已寫部分，再追加餘下的 bytes。
function appendBatch(file, offset, data) {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (offset > size) return false;
  const fd = fs.openSync(file, "a+");
  try {
    const overlap = Math.min(size - offset, data.length);
    if (overlap) {
      const existing = Buffer.alloc(overlap);
      if (fs.readSync(fd, existing, 0, overlap, offset) !== overlap ||
          !existing.equals(data.subarray(0, overlap))) return false;
    }
    if (overlap < data.length) fs.writeFileSync(fd, data.subarray(overlap));
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function createLocalServer(logDir) {
  fs.mkdirSync(logDir, { recursive: true });
  const server = http.createServer(async (req, res) => {
    const end = (status, body = "") => { res.writeHead(status); res.end(body); };
    const host = req.headers.host;
    const port = server.address().port;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return end(403);
    const route = req.url.split("?")[0];
    try {
      if (req.method === "GET") {
        if (route === "/" || route === "/index.html") {
          const html = await fs.promises.readFile(path.join(__dirname, "index.html"), "utf8");
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          return end(200, html.replace("</head>", '<script src="/local-ble.js"></script></head>'));
        }
        if (!assets.has(route)) return end(404);
        const data = await fs.promises.readFile(path.join(__dirname, route.slice(1)));
        res.setHeader("Content-Type", assets.get(route));
        return end(200, data);
      }
      const match = logPath.exec(route);
      if (req.method !== "PUT" || !match) return end(404);
      if (req.headers.origin !== `http://${host}`) return end(403);
      if (req.headers["content-type"]?.split(";")[0] !== "text/plain") return end(415);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > maxBatchBytes) return end(413);
        chunks.push(chunk);
      }
      if (!length) return end(400);
      const file = path.join(logDir, match[1] + ".log");
      end(appendBatch(file, Number(match[2]), Buffer.concat(chunks)) ? 204 : 409);
    } catch (err) {
      console.error("本機診斷伺服器", err.message);
      if (!res.headersSent) end(500);
    }
  });
  return server;
}

if (require.main === module) {
  const logDir = path.join(__dirname, ".ble-logs");
  const server = createLocalServer(logDir);
  server.on("error", (err) => { console.error(err.message); process.exitCode = 1; });
  server.listen(8787, "127.0.0.1", () => {
    console.log(`實車控制器 http://127.0.0.1:8787/\n每次開啟頁面的紀錄存於 ${logDir}`);
  });
}

module.exports = { createLocalServer };
