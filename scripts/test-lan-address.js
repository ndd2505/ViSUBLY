"use strict";
// Unit tests for src/main/lan-address.js: picking the address the iPhone can reach. node scripts/test-lan-address.js
const { rankLanAddresses, detectRouteAddress, lanAddresses } = require("../src/main/lan-address");

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} - ${name}${ok ? "" : `  -> ${JSON.stringify(detail)}`}`);
}
const v4 = (address, internal = false) => ({ family: "IPv4", address, internal });
const v6 = (address) => ({ family: "IPv6", address, internal: false });
const best = (ifaces, route) => (rankLanAddresses(ifaces, route)[0] || {}).address;

// Hyper-V / WSL adapters come first in os.networkInterfaces() on many PCs: the old rule picked them.
const hyperv = {
  "vEthernet (Default Switch)": [v4("172.25.48.1")],
  "vEthernet (WSL)": [v4("172.30.16.1")],
  "Wi-Fi": [v6("fe80::1"), v4("192.168.1.23")],
  "Loopback Pseudo-Interface 1": [v4("127.0.0.1", true)]
};
check("Hyper-V + WSL listed first: Wi-Fi wins", best(hyperv) === "192.168.1.23", rankLanAddresses(hyperv));
check("virtual adapters are flagged and ranked last", rankLanAddresses(hyperv).slice(-2).every((a) => a.virtual), rankLanAddresses(hyperv));

const vbox = { "VirtualBox Host-Only Network": [v4("192.168.56.1")], Ethernet: [v4("192.168.0.10")] };
check("VirtualBox host-only (also 192.168.x) loses to Ethernet", best(vbox) === "192.168.0.10", rankLanAddresses(vbox));

const vpn = { "OpenVPN Wintun": [v4("10.8.0.6")], Tailscale: [v4("100.101.102.103")], "Wi-Fi": [v4("10.0.0.42")] };
check("VPN / Tailscale lose to the Wi-Fi", best(vpn) === "10.0.0.42", rankLanAddresses(vpn));
check("VPN that carries the default route still loses (not reachable from the phone)", best(vpn, "10.8.0.6") === "10.0.0.42", rankLanAddresses(vpn, "10.8.0.6"));

const both = { Ethernet: [v4("192.168.1.5")], "Wi-Fi": [v4("192.168.1.6")] };
check("Wi-Fi and Ethernet on one router: the routed one wins", best(both, "192.168.1.5") === "192.168.1.5" && best(both, "192.168.1.6") === "192.168.1.6", [best(both, "192.168.1.5"), best(both, "192.168.1.6")]);
check("…and without a route, Wi-Fi first (the phone is on Wi-Fi)", best(both) === "192.168.1.6", rankLanAddresses(both));

const linkLocal = { Ethernet: [v4("169.254.10.20")], "Wi-Fi": [v4("192.168.8.100")] };
check("link-local 169.254.x (no DHCP) is skipped", best(linkLocal) === "192.168.8.100" && rankLanAddresses(linkLocal).length === 1, rankLanAddresses(linkLocal));

check("nothing usable: empty list", rankLanAddresses({ lo: [v4("127.0.0.1", true)], x: [v6("::1")] }).length === 0);
check("numeric family (Node 18.0-18.3) accepted", best({ "Wi-Fi": [{ family: 4, address: "192.168.2.2", internal: false }] }) === "192.168.2.2");

(async () => {
  const route = await detectRouteAddress(1500);
  check("route detection answers without throwing (address or empty when offline)", typeof route === "string", route);
  const list = await lanAddresses();
  check("lanAddresses() returns at least one address, best first", list.length >= 1 && list[0].address, list);
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})();
