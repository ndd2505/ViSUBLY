// "Ghi từ trình phát": preload of page-recorder.js's hidden recording windows (sandboxed, isolated world, every
// frame). Puts hook.js into the page's own JS world before the page's scripts run, then relays between that hook
// (over a private MessageChannel) and the main process. Exposes nothing to the page.
"use strict";
const { ipcRenderer, webFrame } = require("electron");

const boot = ipcRenderer.sendSync("vrec:boot");
if (boot && boot.src && boot.nonce) {
  webFrame.executeJavaScript(boot.src);
  const channel = new MessageChannel();
  channel.port1.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.t === "chunk") {
      if (m.buf instanceof ArrayBuffer) ipcRenderer.send("vrec:chunk", { player: m.player, track: m.track, mime: m.mime, tso: Number(m.tso) || 0 }, new Uint8Array(m.buf));
      return;
    }
    ipcRenderer.send("vrec:event", m);
  };
  ipcRenderer.on("vrec:cmd", (_e, cmd) => channel.port1.postMessage(cmd));
  window.postMessage({ __vrecInit: boot.nonce }, "*", [channel.port2]);
}
