"use strict";
// Which IPv4 address the iPhone should use to reach this PC. The first non-internal address (the old rule) is
// often a virtual adapter the phone cannot reach: Hyper-V / WSL "vEthernet", VirtualBox / VMware host-only, VPN
// and overlay networks. Addresses are ranked instead, and the address the OS routes outgoing traffic through
// (a UDP "connect" picks it; no packet is sent) wins when it belongs to a physical adapter.

const os = require("node:os");
const dgram = require("node:dgram");

const VIRTUAL_NAME = /vethernet|hyper-?v|wsl|virtualbox|vbox|vmware|vmnet|docker|loopback|tailscale|zerotier|hamachi|radmin|vpn|openvpn|wireguard|wintun|tap[-_ ]|\btap\b|\btun\b|utun|npcap|bluetooth|teredo|isatap/i;
const WIFI_NAME = /wi-?fi|wlan|wireless/i;
const WIRED_NAME = /ethernet|^eth|^en\d|^lan\b|local area connection(?!\*)/i;

function isPrivateV4(address) {
  return /^10\./.test(address) || /^192\.168\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

/**
 * interfaces: os.networkInterfaces() shape. Returns [{ name, address, score, virtual }] best first; link-local
 * (169.254.x.x, no DHCP answer) and internal addresses are left out.
 */
function rankLanAddresses(interfaces, routeAddress = "") {
  const list = [];
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    for (const info of addrs || []) {
      if (!info || (info.family !== "IPv4" && info.family !== 4) || info.internal) continue;
      const address = String(info.address || "");
      if (!address || /^169\.254\./.test(address) || /^127\./.test(address)) continue;
      const virtual = VIRTUAL_NAME.test(name);
      let score = 0;
      if (isPrivateV4(address)) score += 4;
      if (/^192\.168\./.test(address)) score += 1; // home routers; Hyper-V / Docker usually take 172.x
      if (WIFI_NAME.test(name)) score += 3;
      else if (WIRED_NAME.test(name)) score += 2;
      if (virtual) score -= 10;
      if (routeAddress && address === routeAddress && !virtual) score += 20;
      list.push({ name, address, score, virtual });
    }
  }
  return list.sort((a, b) => b.score - a.score);
}

/** The local address the OS would use to reach the internet ("" when offline or on error). Sends nothing. */
function detectRouteAddress(timeoutMs = 600) {
  return new Promise((resolve) => {
    let done = false;
    const socket = dgram.createSocket("udp4");
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(""), timeoutMs);
    socket.on("error", () => finish(""));
    try {
      socket.connect(53, "1.1.1.1", () => {
        try {
          finish(socket.address().address || "");
        } catch {
          finish("");
        }
      });
    } catch {
      finish("");
    }
  });
}

/** Best address first; "127.0.0.1" only when nothing else exists. */
async function lanAddresses() {
  const route = await detectRouteAddress();
  const ranked = rankLanAddresses(os.networkInterfaces(), route);
  return ranked.length ? ranked : [{ name: "loopback", address: "127.0.0.1", score: -100, virtual: false }];
}

module.exports = { rankLanAddresses, detectRouteAddress, lanAddresses, isPrivateV4 };
