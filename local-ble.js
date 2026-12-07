(() => {
  const session = crypto.randomUUID();
  const lines = [];
  let offset = 0;
  let sending = false;
  let dropped = 0;
  let status;

  // 寫入藍牙時只排入文字。網絡和磁碟寫入由下一批次處理。
  window.ptbcLocalLog = (line) => {
    if (lines.length < 4000) lines.push(line + "\n");
    else dropped++;
  };

  const show = (message) => {
    if (status.textContent !== message) status.textContent = message;
  };

  async function flush(leaving = false) {
    if (!lines.length || (sending && !leaving)) return;
    if (!leaving) sending = true;
    let count = 0;
    let text = "";
    for (const line of lines) {
      if (count && text.length + line.length > 10000) break;
      text += line;
      count++;
    }
    const body = new Blob([text], { type: "text/plain;charset=utf-8" });
    try {
      const response = await fetch(`/_ble-log/${session}/${offset}`, { method: "PUT", body, keepalive: leaving });
      if (!response.ok) throw new Error(String(response.status));
      // pagehide 可能與上一批同時送出，伺服器會比對位置並合併。
      if (leaving) return;
      offset += body.size;
      lines.splice(0, count);
      if (dropped) {
        lines.push(`本機接收器積壓期間略過 ${dropped} 行\n`);
        dropped = 0;
      }
      show(`本機紀錄已儲存 ${offset} bytes · ${session.slice(0, 8)}`);
    } catch {
      show("本機紀錄寫入失敗，保留分頁會自動重試。");
    } finally {
      if (!leaving) sending = false;
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    status = document.createElement("span");
    const hint = document.getElementById("bleLogStatus");
    hint.textContent = "本機會自動存檔，清除畫面後仍可讀取檔案。";
    hint.after(status);
    document.getElementById("btnClearSignal").title = "清除畫面紀錄，並在本機檔案標記位置";
    show("正在建立本機紀錄…");
    const version = document.getElementById("controllerVersion").textContent;
    lines.unshift(`PTBC ${version} 本機實車診斷\n頁面起點 ${new Date(pageEpoch).toISOString()} | 瀏覽器 ${navigator.userAgent}\n`);
    if (!navigator.bluetooth) {
      document.getElementById("status").textContent = "請用支援藍牙的 Chrome 或 Edge 開啟本機網址";
    }
    flush();
    setInterval(flush, 500);
    document.addEventListener("visibilitychange", () => { if (document.hidden) flush(true); });
    window.addEventListener("pagehide", () => flush(true));
  }, { once: true });
})();
