const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { rankLanAddresses, lanAddresses } = require('./lan-address');
const REMOTE_WEB_DIR = path.join(__dirname, 'remote-web');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { readJsonFile, keepAside, writeJsonAtomic } = require('./safe-json');

// Trusted phones keep a long-lived token (cookie + localStorage on the phone, sha256 on the PC),
// so pairing happens once instead of every time the Remote server restarts.
const DEVICE_COOKIE = 'visubly_device';
const DEVICE_TOKEN_BYTES = 32;
// A phone stays trusted while it keeps using the Remote: unused for 3 days, it is removed and has to scan the QR
// again (the user's choice, 2026-12-06). Every visit restarts the 3 days.
const DEVICE_IDLE_MS = 3 * 24 * 60 * 60 * 1000;
// The website that may show the Remote in a frame (its /remote page) and talk to /api/qr-claim.
const SITE_ORIGIN = 'https://visubly.duytheegg.xyz';
// Version of the website's site mode this PC supports (/api/remote-bundle); 0 or missing = frame the PC's address.
const SITE_MODE = 1;
// Version of the TV app's API (tv-api.js); also in the Bonjour TXT record ("api") so a TV can tell a PC that is
// too old ("cần bản 1.8") before pairing.
const { TV_API } = require('./tv-api');
const LAN_SUFFIX = 'lan.visubly.duytheegg.xyz';
const MAX_DEVICES = 20;
const PAIRING_TTL_MS = 2 * 60 * 1000;
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');
function safeEqual(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
function escapeHtmlText(value) {
    return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cleanDeviceName(value, fallback = 'iPhone') {
    const name = String(value || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
    return name || fallback;
}
function deviceNameFromUserAgent(ua = '') {
    if (/iPad/i.test(ua)) return 'iPad';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return 'Android';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows PC';
    return 'Thiết bị';
}
const ffmpeg = require('fluent-ffmpeg');
const { resolveFfmpegPath } = require('./ffmpeg-path');
const ffmpegPath = resolveFfmpegPath();
if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

const Bonjour = require('bonjour-service');
const { detectEncoders } = require('./vault-encode');

// H.264 for the HLS transcode of normal videos: the GPU encoder when the PC has one (much faster than libx264).
let h264Broken = false;
async function pickH264() {
    if (h264Broken || !ffmpegPath) return 'libx264';
    try {
        const found = await detectEncoders(ffmpegPath);
        return found.h264 ? found.h264.name : 'libx264';
    } catch {
        return 'libx264';
    }
}
function h264OutputOptions(name) {
    switch (name) {
        case 'h264_nvenc': return ['-c:v h264_nvenc', '-preset p4', '-rc vbr', '-cq 23', '-b:v 0', '-maxrate 12M', '-bufsize 24M', '-profile:v high', '-forced-idr 1'];
        case 'h264_qsv': return ['-c:v h264_qsv', '-preset faster', '-global_quality 23', '-profile:v high'];
        case 'h264_amf': return ['-c:v h264_amf', '-quality speed', '-rc cqp', '-qp_i 22', '-qp_p 24', '-profile:v high'];
        default: return ['-c:v libx264', '-preset veryfast', '-crf 23'];
    }
}

const VIDEO_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv' };
function videoContentType(filePath) {
    return VIDEO_TYPES[path.extname(String(filePath)).toLowerCase()] || 'video/mp4';
}

class AirplayServer extends EventEmitter {
    constructor() {
        super();
        this.port = Number(process.env.VISUBLY_REMOTE_PORT) || 3588;
        // HTTPS next to it, once this PC has its name + certificate (lan-https.js): <id>.lan.visubly.duytheegg.xyz.
        this.httpsPort = Number(process.env.VISUBLY_REMOTE_HTTPS_PORT) || this.port + 1;
        this.app = express();
        this.server = http.createServer(this.app);
        this.httpsServer = null;
        this.tls = null; // { host, cert, key }
        this.httpsError = '';
        // One WebSocket server for both ports (same clients list for broadcasts and revocation).
        this.wss = new WebSocket.Server({ noServer: true });
        this.onUpgrade = (req, socket, head) => {
            const index = String(req.url || '').indexOf('?');
            const pathname = index >= 0 ? req.url.slice(0, index) : req.url;
            if (pathname !== '/ws') return socket.destroy();
            this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
        };
        this.server.on('upgrade', this.onUpgrade);

        this.dataDir = null;
        this.iconPath = null;
        this.devices = [];
        this.qrToken = null;      // in the QR / copied link only; exchanged for a device token on first open
        this.mediaToken = null;   // embedded in generated HLS playlists; rotates per start
        this.pendingPairings = new Map(); // requestId -> { deviceName, pin, status, expiresAt }
        this.pairingAttempts = new Map(); // ip -> [timestamps]
        this.currentPairingPin = null;    // legacy PIN for older native/Expo clients
        this.currentFolder = null;
        this.vaultRemote = null;  // vault-remote.js (set by main once the vault is set up)
        this.stopping = false;
        this.activeStreamRequests = 0;
        this.activeTranscodes = new Map();
        this.bonjour = new Bonjour.Bonjour();
        this.bonjourService = null;

        this.setupRoutes();
        this.setupWebSockets();
    }

    // Ranked, not "first non-internal": that one is often a virtual adapter (Hyper-V/WSL, VPN) the phone cannot reach.
    getLocalIpAddress() {
        const ranked = rankLanAddresses(os.networkInterfaces());
        return ranked.length ? ranked[0].address : '127.0.0.1';
    }

    async start() {
        if (this.server.listening) return this.getServerInfo();

        this.stopping = false;
        this.qrToken = randomHex(16);
        this.mediaToken = randomHex(16);

        return new Promise((resolve) => {
            this.server.listen(this.port, '0.0.0.0', async () => {
                if (this.tls) this.startHttps();
                const info = await this.getServerInfo();
                
                this.publishBonjour();

                this.emitActivityChanged('AirPlay server started');
                resolve(info);
            });
        });
    }

    /** What the TV finds on the network: api = TV_API, id = HTTPS name (<id>.lan.visubly.duytheegg.xyz), hp = its port. */
    bonjourTxt() {
        const txt = { api: String(TV_API), v: String(this.appVersion || '') };
        if (this.tls && this.tls.host) {
            txt.id = this.tls.host.split('.')[0];
            txt.hp = String(this.httpsPort);
        }
        return txt;
    }

    publishBonjour() {
        if (this.bonjourService) {
            try { this.bonjourService.stop(); } catch {}
            this.bonjourService = null;
        }
        if (!this.server.listening || this.stopping) return;
        const txt = this.bonjourTxt();
        this.bonjourTxtKey = JSON.stringify(txt);
        try {
            // VISUBLY_REMOTE_NAME: a second copy (tests next to the installed app) must not take the same Bonjour name.
            const name = process.env.VISUBLY_REMOTE_NAME || 'ViSUBLY Desktop - ' + os.hostname();
            this.bonjourService = this.bonjour.publish({ name, type: 'visubly', port: this.port, txt, probe: false });
        } catch (error) {
            console.error('Bonjour publish failed', error);
        }
    }

    stop() {
        this.stopping = true;
        if (this.bonjourService) {
            this.bonjourService.stop();
            this.bonjourService = null;
        }
        if (this.tv && this.tv.streamer) this.tv.streamer.stopAll();
        if (this.server.listening) {
            this.wss.clients.forEach(client => client.terminate());
            this.server.close();
        }
        this.stopHttps();
        // Cleanup ffmpeg
        for (const [id, t] of this.activeTranscodes.entries()) {
            if (t.command) {
                t.killed = true;
                t.command.kill('SIGKILL');
            }
        }
        this.activeTranscodes.clear();
        if (this.vaultRemote) this.vaultRemote.revoke();
        this.activeStreamRequests = 0;
        this.emit('server_stopped');
        this.emitActivityChanged('AirPlay server stopped');
    }

    // ---------- HTTPS (lan-https.js gives the name + certificate) ----------
    /** { host, cert, key } or null to drop HTTPS. Renewals swap the certificate without dropping connections. */
    setTls(tls) {
        if (!tls || !tls.cert || !tls.key || !tls.host) {
            this.tls = null;
            this.stopHttps();
            if (this.server.listening && JSON.stringify(this.bonjourTxt()) !== this.bonjourTxtKey) this.publishBonjour();
            return;
        }
        const changed = !this.tls || this.tls.cert !== tls.cert;
        this.tls = { host: tls.host, cert: tls.cert, key: tls.key };
        if (this.httpsServer && changed) {
            try { this.httpsServer.setSecureContext({ cert: tls.cert, key: tls.key }); } catch (error) { this.httpsError = error.message; }
        }
        if (!this.httpsServer && this.server.listening) this.startHttps();
        if (this.server.listening && JSON.stringify(this.bonjourTxt()) !== this.bonjourTxtKey) this.publishBonjour();
    }

    startHttps() {
        if (this.httpsServer || !this.tls) return;
        let server;
        try {
            server = https.createServer({ cert: this.tls.cert, key: this.tls.key, minVersion: 'TLSv1.2' }, this.app);
        } catch (error) {
            this.httpsError = error.message;
            this.emit('https_changed', this.httpsInfo());
            return;
        }
        server.on('upgrade', this.onUpgrade);
        server.on('error', (error) => {
            // Port taken (another copy of the app?) or similar: the Remote stays on http.
            this.httpsError = error.code || error.message;
            if (this.httpsServer === server) this.httpsServer = null;
            try { server.close(); } catch {}
            this.emit('https_changed', this.httpsInfo());
        });
        server.listen(this.httpsPort, '0.0.0.0', () => {
            this.httpsError = '';
            this.emit('https_changed', this.httpsInfo());
        });
        this.httpsServer = server;
    }

    stopHttps() {
        if (!this.httpsServer) return;
        const server = this.httpsServer;
        this.httpsServer = null;
        try { server.close(); } catch {}
        this.emit('https_changed', this.httpsInfo());
    }

    httpsInfo() {
        const listening = Boolean(this.httpsServer && this.httpsServer.listening);
        return { ready: listening, host: this.tls ? this.tls.host : '', port: this.httpsPort, error: this.httpsError };
    }

    // ---------- trusted devices ----------
    configure({ dataDir, iconPath, appVersion } = {}) {
        if (dataDir) this.dataDir = dataDir;
        if (iconPath) this.iconPath = iconPath;
        if (appVersion) this.appVersion = appVersion;
        this.loadDevices();
    }

    devicesFile() {
        return this.dataDir ? path.join(this.dataDir, 'remote-devices.json') : null;
    }

    loadDevices() {
        const file = this.devicesFile();
        if (!file) return;
        // A held file is read again; one that cannot be read is kept aside before the next save (QA-12, 16/12).
        const read = readJsonFile(file);
        const data = read.data && typeof read.data === 'object' ? read.data : null;
        this.devices = data && Array.isArray(data.devices) ? data.devices.filter((d) => d && d.id && d.tokenHash) : [];
        if (read.error) {
            const kept = read.busy ? '' : keepAside(file);
            console.error('Remote devices file unreadable' + (kept ? ' (kept as ' + path.basename(kept) + ')' : ''), read.error.message);
        }
        this.pruneIdleDevices();
    }

    isIdle(device, now = Date.now()) {
        if (device.kind === 'tv') return false; // a TV stays paired until removed by hand (TV decision 1, 10/12)
        return now - (device.lastSeen || device.createdAt || 0) > DEVICE_IDLE_MS;
    }

    /** Drops phones that did not use the Remote for DEVICE_IDLE_MS. Returns true when one was removed. */
    pruneIdleDevices() {
        const now = Date.now();
        const keep = this.devices.filter((d) => !this.isIdle(d, now));
        if (keep.length === this.devices.length) return false;
        const gone = new Set(this.devices.filter((d) => !keep.includes(d)).map((d) => d.id));
        this.devices = keep;
        this.saveDevices();
        this.wss.clients.forEach((client) => { if (gone.has(client.deviceId)) client.close(4401, 'expired'); });
        this.emit('devices_changed', this.listDevices());
        return true;
    }

    saveDevices() {
        const file = this.devicesFile();
        if (!file) return;
        try {
            writeJsonAtomic(file, { devices: this.devices }, { space: 2 }); // a crash never leaves half a file (QA-12)
        } catch (error) {
            console.error('Could not save remote devices', error);
        }
    }

    publicDevice(d) {
        const last = d.lastSeen || d.createdAt || 0;
        const tv = d.kind === 'tv';
        const online = [...this.wss.clients].some((c) => c.deviceId === d.id && c.readyState === WebSocket.OPEN);
        return { id: d.id, name: d.name, via: d.via, kind: tv ? 'tv' : 'phone', model: d.model || '', address: d.lastIp || '', online, createdAt: d.createdAt, lastSeen: d.lastSeen, expiresAt: tv ? null : last + DEVICE_IDLE_MS };
    }

    listDevices() {
        return this.devices.filter((d) => !this.isIdle(d)).map((d) => this.publicDevice(d)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    }

    hasDevices() {
        return this.devices.some((d) => !this.isIdle(d));
    }

    issueDevice(name, via, extra = {}) {
        const token = randomHex(DEVICE_TOKEN_BYTES);
        const now = Date.now();
        const tv = extra.kind === 'tv';
        const device = { id: randomHex(6), name: cleanDeviceName(name, tv ? 'TV' : 'iPhone'), tokenHash: sha256(token), via, createdAt: now, lastSeen: now };
        if (tv) {
            device.kind = 'tv';
            device.model = cleanDeviceName(extra.model, '').slice(0, 60);
            // The Kho stays out of reach of a TV unless the admin command turns it on for that TV (TV2). Until then a
            // TV gets the same 404 as an unknown address from every /api/vault route, and no vault event.
            device.vaultAllowed = false;
        }
        this.devices.push(device);
        if (this.devices.length > MAX_DEVICES) {
            // TVs are kept first: they never expire and pairing one again needs someone at the TV.
            this.devices.sort((a, b) => (b.kind === 'tv') - (a.kind === 'tv') || (b.lastSeen || 0) - (a.lastSeen || 0));
            this.devices.length = MAX_DEVICES;
        }
        this.saveDevices();
        this.emit('devices_changed', this.listDevices());
        return { token, device: this.publicDevice(device) };
    }

    findDevice(token) {
        if (typeof token !== 'string' || token.length !== DEVICE_TOKEN_BYTES * 2) return null;
        const hash = sha256(token);
        const device = this.devices.find((d) => safeEqual(d.tokenHash, hash)) || null;
        if (device && this.isIdle(device)) {
            this.pruneIdleDevices();
            return null;
        }
        return device;
    }

    /** Last address a device used (shown for TVs in Settings). Saved only when it changes. */
    noteAddress(device, ip) {
        const address = String(ip || '').replace(/^::ffff:/, '');
        if (!address || device.lastIp === address) return;
        device.lastIp = address;
        this.saveDevices();
    }

    /** True when this device may see the Kho: phones yes, TVs only when the admin command allowed it. */
    vaultAllowedFor(device) {
        return Boolean(device) && (device.kind !== 'tv' || device.vaultAllowed === true);
    }

    touchDevice(device) {
        const now = Date.now();
        if (now - (device.lastSeen || 0) < 60000) return;
        device.lastSeen = now;
        this.saveDevices();
    }

    revokeDevice(id) {
        const before = this.devices.length;
        this.devices = this.devices.filter((d) => d.id !== id);
        if (this.devices.length === before) return false;
        this.saveDevices();
        this.wss.clients.forEach((client) => { if (client.deviceId === id) client.close(4401, 'revoked'); });
        this.emit('devices_changed', this.listDevices());
        return true;
    }

    revokeAllDevices() {
        this.devices = [];
        this.saveDevices();
        this.wss.clients.forEach((client) => client.close(4401, 'revoked'));
        this.emit('devices_changed', []);
    }

    // ---------- auth ----------
    cookieToken(req) {
        const header = req.headers.cookie || '';
        const match = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(DEVICE_COOKIE + '='));
        return match ? decodeURIComponent(match.slice(DEVICE_COOKIE.length + 1)) : '';
    }

    // Same lifetime as the device on the PC; set again on every visit, so it slides with it.
    setDeviceCookie(res, token) {
        res.setHeader('Set-Cookie', `${DEVICE_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${Math.round(DEVICE_IDLE_MS / 1000)}; HttpOnly; SameSite=Lax`);
    }

    // Returns { device } for a trusted phone, { media: true } for the per-start HLS token, else null.
    /** At most 10 PIN tries per minute per address from phones (the vault's own wait grows after 5 wrong ones). */
    allowUnlockAttempt(ip) {
        const now = Date.now();
        if (!this.unlockTries) this.unlockTries = new Map();
        const list = (this.unlockTries.get(ip) || []).filter((t) => now - t < 60000);
        if (list.length >= 10) { this.unlockTries.set(ip, list); return false; }
        list.push(now);
        this.unlockTries.set(ip, list);
        return true;
    }

    authorize(token) {
        if (!token) return null;
        const device = this.findDevice(token);
        if (device) {
            this.touchDevice(device);
            return { device };
        }
        if (this.mediaToken && safeEqual(token, this.mediaToken)) return { media: true };
        return null;
    }

    requestToken(req) {
        const bearer = /^Bearer\s+([0-9a-f]{64})$/i.exec(String(req.headers.authorization || ''));
        return (req.params && req.params.token) || req.query.token || (bearer && bearer[1]) || this.cookieToken(req) || '';
    }

    // ---------- approve-on-PC pairing ----------
    allowPairingAttempt(ip) {
        const now = Date.now();
        const recent = (this.pairingAttempts.get(ip) || []).filter((t) => now - t < 60000);
        if (recent.length >= 5) return false;
        recent.push(now);
        this.pairingAttempts.set(ip, recent);
        return true;
    }

    prunePairings() {
        const now = Date.now();
        for (const [id, p] of this.pendingPairings) {
            if (p.expiresAt < now) {
                this.pendingPairings.delete(id);
                if (p.status === 'pending') this.emit('pairing_resolved', { requestId: id, allow: false, reason: 'expired' });
            }
        }
    }

    respondPairing(requestId, allow) {
        this.prunePairings();
        const pairing = this.pendingPairings.get(requestId);
        if (!pairing || pairing.status !== 'pending') return false;
        pairing.status = allow ? 'approved' : 'denied';
        if (this.currentPairingPin && this.currentPairingPin.requestId === requestId) this.currentPairingPin = null;
        this.emit('pairing_resolved', { requestId, allow: Boolean(allow) });
        return true;
    }

    /** The vault ("Kho riêng") on the phone: list + media routes under /api/vault, see vault-remote.js. */
    setVaultRemote(remote) {
        this.vaultRemote = remote;
        if (remote) remote.on('changed', (data) => this.broadcastEvent('vault_changed', data || {}));
    }

    setPrefsSource(fn) { this.prefsSource = typeof fn === 'function' ? fn : null; }

    prefs() {
        try { return (this.prefsSource && this.prefsSource()) || {}; } catch { return {}; }
    }

    notifyPrefs() { this.broadcastEvent('prefs_changed', this.prefs()); }

    setFolder(folderData) {
        this.currentFolder = folderData;
        if (this.tv && this.tv.libraryIndex) this.tv.libraryIndex.setFolder(folderData);
        // The phone page reloads its list on this; the path is the PC's, so only phones get it (TVs: library_changed).
        this.broadcastEvent('folder_changed', { path: folderData.path });
        this.broadcastEvent('library_changed', {});
    }

    /** A video of the open folder by stable id (TV, 1.8.0), renderer id (folder-video-N) or file name (old pages). */
    findVideo(key) {
        const index = this.tv && this.tv.libraryIndex;
        if (index) {
            const item = index.find(key);
            return item ? item.video : null;
        }
        return this.currentFolder?.videos.find((v) => v.id === key || v.name === key) || null;
    }

    /** TV app services (main.js): library index, watch state, streamer, seek pictures. Registers /api/library, /api/tv/*. */
    setTvServices(services) {
        this.tv = services;
        if (this.currentFolder && services.libraryIndex) services.libraryIndex.setFolder(this.currentFolder);
        require('./tv-api').register(this, services);
        if (services.watchState) services.watchState.on('changed', ({ id }) => this.broadcastEvent('resume_changed', { id: id || '' }));
        if (services.libraryIndex) services.libraryIndex.on('probed', ({ id }) => this.broadcastEvent('library_probed', { id }));
    }

    async getServerInfo() {
        // Best address first (the one the OS routes through, on a physical adapter); the rest for manual entry.
        const addresses = await lanAddresses().catch(() => [{ address: this.getLocalIpAddress(), name: '', virtual: false }]);
        const ip = addresses[0].address;
        const baseUrl = `http://${ip}:${this.port}`;
        const pcName = encodeURIComponent(os.hostname().slice(0, 40));
        // n = PC name, so visubly.duytheegg.xyz/remote can label the saved PC (the LAN server ignores it).
        const httpPairingUrl = `${baseUrl}/?token=${this.qrToken}&n=${pcName}`;
        // With HTTPS the QR opens the website itself, which keeps the phone on visubly.duytheegg.xyz/remote and
        // shows this PC in a frame. Everything after # stays on the phone (never sent to the website's server):
        // h = this PC's id (<h>.lan.visubly.duytheegg.xyz), sp = https port, t = QR token, a/p = http fallback.
        const https = this.httpsInfo();
        const id = https.ready && https.host.endsWith('.' + LAN_SUFFIX) ? https.host.slice(0, -LAN_SUFFIX.length - 1) : '';
        const pairingUrl = id
            ? `${SITE_ORIGIN}/remote/#h=${id}&sp=${this.httpsPort}&t=${this.qrToken}&n=${pcName}&a=${ip}&p=${this.port}`
            : httpPairingUrl;
        
        let qrDataUrl = '';
        try {
            qrDataUrl = await QRCode.toDataURL(pairingUrl, { width: 250, margin: 1 });
        } catch (e) {
            console.error("QR Code generation failed", e);
        }

        return {
            ip,
            addresses: addresses.map((a) => ({ address: a.address, name: a.name, virtual: Boolean(a.virtual) })),
            port: this.port,
            baseUrl,
            pairingUrl,
            httpPairingUrl,
            https,
            pairingToken: this.qrToken,
            running: this.server.listening && !this.stopping,
            devices: this.listDevices(),
            qrUrl: qrDataUrl // Trả về base64 image data thay vì API ngoài
        };
    }

    broadcastEvent(type, data) {
        const payload = JSON.stringify({ type, data });
        // A TV that may not see the Kho gets no vault event, and no PC path (folder_changed).
        const tvSkips = (client) => client.deviceKind === 'tv' && ((type.startsWith('vault') && !client.vaultOk) || type === 'folder_changed');
        this.wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN && !tvSkips(client)) {
                client.send(payload);
            }
        });
    }

    getActivityState(reason = '') {
        const websocketClients = [...this.wss.clients].filter(client => client.readyState === WebSocket.OPEN).length;
        const runningTranscodes = [...this.activeTranscodes.values()].filter(item => item.status === 'running' && item.command).length;
        return {
            active: this.server.listening && !this.stopping && (this.activeStreamRequests > 0 || websocketClients > 0 || runningTranscodes > 0),
            reason,
            activeStreamRequests: this.activeStreamRequests,
            websocketClients,
            runningTranscodes,
            serverListening: this.server.listening
        };
    }

    emitActivityChanged(reason) {
        this.emit('activity_changed', this.getActivityState(reason));
    }

    trackStreamResponse(res, reason) {
        this.activeStreamRequests += 1;
        this.emitActivityChanged(reason);

        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.activeStreamRequests = Math.max(0, this.activeStreamRequests - 1);
            this.emitActivityChanged(`${reason} ended`);
        };

        res.once('close', release);
        res.once('finish', release);
        return release;
    }

    setupRoutes() {
        // --- CORS middleware ---
        this.app.use(express.json());
        this.app.use((req, res, next) => {
            res.header('Access-Control-Allow-Origin', '*');
            res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
            if (req.method === 'OPTIONS') {
                // Preflight from visubly.duytheegg.xyz/remote (JSON POST). Chrome also asks before a public page
                // may reach a private address (Private Network Access).
                res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
                res.header('Access-Control-Max-Age', '600');
                if (req.headers['access-control-request-private-network']) res.header('Access-Control-Allow-Private-Network', 'true');
                return res.status(204).end();
            }
            next();
        });

        // Opened from the website's /remote page (https, same QR): trades the QR token for a device token, which
        // the page keeps and puts into the framed Remote's address. Same rate limit as the other pairing routes.
        this.app.post('/api/qr-claim', (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            const ip = req.socket.remoteAddress || '';
            if (!this.allowPairingAttempt(ip)) return res.status(429).json({ ok: false, error: 'rate-limited' });
            const qr = String((req.body && req.body.token) || '');
            if (!qr || !this.qrToken || !safeEqual(qr, this.qrToken)) return res.status(401).json({ ok: false, error: 'bad-token' });
            const name = cleanDeviceName(req.body && req.body.deviceName, deviceNameFromUserAgent(req.headers['user-agent']));
            const { token, device } = this.issueDevice(name, 'site');
            this.emit('pairing_success', device);
            res.json({ ok: true, token, pc: os.hostname().slice(0, 40), idleDays: DEVICE_IDLE_MS / 86400000, site: SITE_MODE });
        });

        // Device check for the website before it shows the frame: 200 = still trusted, 401 = scan again.
        this.app.post('/api/device-check', (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            const auth = this.authorize(String((req.body && req.body.token) || ''));
            if (!auth || !auth.device) return res.status(401).json({ ok: false });
            res.json({ ok: true, pc: os.hostname().slice(0, 40), expiresAt: this.publicDevice(auth.device).expiresAt, site: SITE_MODE });
        });

        // Site mode (1.6.1): the website runs the Remote page itself in a frame of its own, because Safari on iOS 27
        // will not frame this PC's address from a public page. The page comes from here (same version as this
        // API), styles and script inlined, with the PC's absolute HTTPS address as its base. Device token only.
        this.app.post('/api/remote-bundle', (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            const token = String((req.body && req.body.token) || '');
            const auth = this.authorize(token);
            if (!auth || !auth.device) return res.status(401).json({ ok: false });
            const host = String(req.headers.host || '').toLowerCase();
            if (!req.socket.encrypted || !/^[a-z2-7]{10}\.lan\.visubly\.duytheegg\.xyz(:\d+)?$/.test(host)) return res.status(400).json({ ok: false, error: 'https-name-only' });
            const html = this.remoteBundle(token, 'https://' + host, host.split('.')[0]);
            if (!html) return res.status(500).json({ ok: false, error: 'missing' });
            res.json({ ok: true, v: SITE_MODE, pc: os.hostname().slice(0, 40), html });
        });

        // --- Pairing: the phone asks, the PC user clicks "Cho phép" (no code typing) ---
        this.app.post('/api/request-pairing', (req, res) => {
            const ip = req.socket.remoteAddress || '';
            if (!this.allowPairingAttempt(ip)) return res.status(429).json({ success: false, error: 'Too many requests' });
            this.prunePairings();
            if (this.pendingPairings.size >= 3) return res.status(429).json({ success: false, error: 'Too many pending requests' });
            const requestId = randomHex(16);
            const body = req.body || {};
            if (body.kind === 'tv') {
                // ViSUBLY TV: it shows this code and the PC dialog shows the same one, so the right TV gets approved.
                // Not the legacy PIN below: that one approves a pairing by itself when typed (verify-pairing).
                const deviceName = cleanDeviceName(body.deviceName, 'TV');
                const code = String(crypto.randomInt(1000, 10000));
                const model = cleanDeviceName(body.model, '').slice(0, 60);
                this.pendingPairings.set(requestId, { deviceName, kind: 'tv', model, code, status: 'pending', expiresAt: Date.now() + PAIRING_TTL_MS });
                this.emit('pairing_requested', { requestId, deviceName, kind: 'tv', model, code });
                return res.json({ success: true, requestId, code, expiresIn: Math.round(PAIRING_TTL_MS / 1000), api: TV_API });
            }
            const deviceName = cleanDeviceName(body.deviceName, deviceNameFromUserAgent(req.headers['user-agent']));
            // Legacy 4-digit PIN for older native/Expo clients; it is only shown on the PC, never returned here.
            const pin = String(crypto.randomInt(1000, 10000));
            this.pendingPairings.set(requestId, { deviceName, pin, status: 'pending', expiresAt: Date.now() + PAIRING_TTL_MS });
            this.currentPairingPin = { pin, requestId };
            this.emit('pairing_requested', { requestId, deviceName, pin });
            res.json({ success: true, requestId, message: 'Waiting for approval on the PC.' });
        });

        this.app.get('/api/pairing-status', (req, res) => {
            this.prunePairings();
            const requestId = String(req.query.requestId || '');
            const pairing = this.pendingPairings.get(requestId);
            if (!pairing) return res.json({ status: 'expired' });
            if (pairing.status === 'pending') return res.json({ status: 'pending' });
            this.pendingPairings.delete(requestId);
            if (pairing.status !== 'approved') return res.json({ status: 'denied' });
            const { token, device } = this.issueDevice(pairing.deviceName, 'approve', { kind: pairing.kind, model: pairing.model });
            if (pairing.kind !== 'tv') this.setDeviceCookie(res, token);
            this.emit('pairing_success', device);
            res.json({ status: 'approved', token });
        });

        // Legacy PIN flow (older ViSUBLY phone apps). Now also returns a persistent device token.
        this.app.post('/api/verify-pairing', (req, res) => {
            const { pin } = req.body || {};
            const current = this.currentPairingPin;
            const pairing = current && this.pendingPairings.get(current.requestId);
            if (pin && current && pairing && pairing.status === 'pending' && safeEqual(pin, current.pin)) {
                this.currentPairingPin = null;
                this.pendingPairings.delete(current.requestId);
                const { token, device } = this.issueDevice(pairing.deviceName, 'pin');
                this.emit('pairing_resolved', { requestId: current.requestId, allow: true });
                this.emit('pairing_success', device);
                res.json({ success: true, token });
            } else {
                res.status(401).json({ success: false, error: 'Invalid PIN' });
            }
        });

        // Restore the cookie from the token the page kept in localStorage.
        this.app.post('/api/session', (req, res) => {
            const token = String((req.body && req.body.token) || '');
            const auth = this.authorize(token);
            if (!auth || !auth.device) return res.status(401).json({ ok: false });
            this.setDeviceCookie(res, token);
            res.json({ ok: true });
        });

        // App icon for the page header and "Add to Home Screen".
        this.app.get(['/icon.png', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], (req, res) => {
            if (!this.iconPath) return res.status(404).end();
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.sendFile(this.iconPath, (err) => { if (err && !res.headersSent) res.status(404).end(); });
        });

        // The Remote page's script and styles (no data in them; the device token is put into index.html).
        this.app.get(['/remote.js', '/remote.css'], (req, res) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.sendFile(path.join(REMOTE_WEB_DIR, req.path.slice(1)), (err) => { if (err && !res.headersSent) res.status(404).end(); });
        });

        // --- PWA Entry ---
        this.app.get('/', (req, res) => {
            // Only the website may frame these pages (clickjacking).
            res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${SITE_ORIGIN}`);
            // QR / copied link: trust this browser once, then drop the token from the address bar
            // so the bookmark or Home Screen icon has a clean URL.
            if (req.query.token && this.qrToken && safeEqual(req.query.token, this.qrToken)) {
                const { token, device } = this.issueDevice(deviceNameFromUserAgent(req.headers['user-agent']), 'qr');
                this.setDeviceCookie(res, token);
                this.emit('pairing_success', device);
                return res.redirect(302, '/');
            }
            // The token in the address first (the website's frame, the http fallback), like the API; a leftover
            // cookie of a removed device must not hide it.
            const fromQuery = String(req.query.token || '');
            let token = fromQuery;
            let auth = fromQuery ? this.authorize(fromQuery) : null;
            if (!(auth && auth.device)) {
                token = this.cookieToken(req);
                auth = token ? this.authorize(token) : null;
            }
            if (auth && auth.device) {
                this.setDeviceCookie(res, token);
                return this.serveRemotePWA(res, token);
            }
            this.serveConnectPage(res);
        });

        // --- API Health Check ---
        this.app.get('/api/health', (req, res) => {
            res.json({ status: 'ok', serverTime: Date.now() });
        });

        // --- Token Validation Middleware for API ---
        const requireToken = (req, res, next) => {
            const auth = this.authorize(this.requestToken(req));
            if (!auth) return res.status(401).json({ error: 'Unauthorized' });
            if (auth.device) this.noteAddress(auth.device, req.socket.remoteAddress);
            req.remoteAuth = auth;
            next();
        };
        this.requireToken = requireToken;
        // Kho routes: a TV the admin command did not allow gets the same answer as an address that does not exist.
        const requireVault = (req, res, next) => requireToken(req, res, () => {
            if (req.remoteAuth.device && !this.vaultAllowedFor(req.remoteAuth.device)) return next('route');
            next();
        });

        // --- Video List API ---
        this.app.get('/api/videos', requireToken, (req, res) => {
            // No path on the PC (1.8.0): the phone page never used it. sid = stable id, resume = shared position.
            const index = this.tv && this.tv.libraryIndex;
            const watch = this.tv && this.tv.watchState;
            res.json((this.currentFolder?.videos || []).map(({ path: filePath, url, subtitlePath, subtitleUrl, ...rest }) => {
                if (!index) return rest;
                const sid = index.find(rest.id)?.id || '';
                const r = sid && watch ? watch.get(sid) : null;
                return { ...rest, sid, resume: r ? { position: r.position, duration: r.duration, watched: r.watched, updatedAt: r.updatedAt, device: r.device } : null };
            }));
        });

        // --- Kho riêng (vault): only while it is open on the PC; media URLs carry a key that changes on lock ---
        this.app.get('/api/vault', requireVault, async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            if (!req.remoteAuth.device) return res.status(401).json({ error: 'Unauthorized' });
            if (!this.vaultRemote) return res.json({ available: false, items: [] });
            try {
                res.json(await this.vaultRemote.listForClient());
            } catch {
                res.json({ available: false, items: [] });
            }
        });
        // Position from the phone's player; watched=true when it reached the end.
        this.app.post('/api/vault/resume', requireVault, async (req, res) => {
            if (!req.remoteAuth.device || !this.vaultRemote) return res.status(401).json({ ok: false });
            const body = req.body || {};
            try {
                const r = await this.vaultRemote.saveResume(String(body.id || ''), body.position, body.watched);
                res.status(r.ok ? 200 : 409).json(r);
            } catch {
                res.status(500).json({ ok: false });
            }
        });
        // "Khoá" on the phone: locks the vault on the PC too (it has a PIN; nothing else can be done from here).
        this.app.post('/api/vault/lock', requireVault, (req, res) => {
            if (!req.remoteAuth.device || !this.vaultRemote) return res.status(401).json({ ok: false });
            const r = this.vaultRemote.lock();
            res.status(r.ok ? 200 : 409).json(r);
        });
        // PIN typed on the phone (1.6.1). Only over HTTPS: on plain http the PIN would cross the Wi-Fi readable.
        // Wrong tries share the PC's wait (vault-ipc withPin); a few per minute per address on top.
        this.app.post('/api/vault/unlock', requireVault, async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            if (!req.remoteAuth.device || !this.vaultRemote || typeof this.vaultRemote.unlock !== 'function') return res.status(401).json({ ok: false });
            if (!req.socket.encrypted) return res.status(403).json({ ok: false, code: 'https-only' });
            if (!this.allowUnlockAttempt(req.socket.remoteAddress || '')) return res.status(429).json({ ok: false, code: 'wait', waitMs: 60000 });
            try {
                const r = await this.vaultRemote.unlock(String((req.body && req.body.pin) || ''), { device: req.remoteAuth.device.name });
                res.status(r.ok ? 200 : r.code === 'wrong-pin' ? 403 : r.code === 'wait' ? 429 : 409).json(r);
            } catch {
                res.status(500).json({ ok: false, code: 'failed' });
            }
        });
        // The 6-digit code after a right PIN (bảo mật Kho, 1.11): same rules as the PIN.
        this.app.post('/api/vault/unlock-code', requireVault, async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            if (!req.remoteAuth.device || !this.vaultRemote || typeof this.vaultRemote.unlockCode !== 'function') return res.status(401).json({ ok: false });
            if (!req.socket.encrypted) return res.status(403).json({ ok: false, code: 'https-only' });
            if (!this.allowUnlockAttempt(req.socket.remoteAddress || '')) return res.status(429).json({ ok: false, code: 'wait', waitMs: 60000 });
            try {
                const r = await this.vaultRemote.unlockCode(String((req.body && req.body.code) || ''), { device: req.remoteAuth.device.name });
                res.status(r.ok ? 200 : r.code === 'wrong-code' ? 403 : r.code === 'wait' ? 429 : 409).json(r);
            } catch {
                res.status(500).json({ ok: false, code: 'failed' });
            }
        });
        this.app.get('/api/vault/:key/*rest', async (req, res) => {
            if (!this.vaultRemote) return res.status(404).end();
            const rest = Array.isArray(req.params.rest) ? req.params.rest.join('/') : String(req.params.rest || '');
            this.trackStreamResponse(res, 'Vault stream active');
            await this.vaultRemote.handle(req, res, req.params.key, rest);
        });

        // --- API Thumbnail ---
        this.app.get('/api/thumb/:token/:id', (req, res) => {
            if (!this.authorize(req.params.token) && !this.authorize(this.cookieToken(req))) {
                return res.status(401).end();
            }
            const videoId = decodeURIComponent(req.params.id);
            const video = this.findVideo(videoId);
            
            if (!video || !fs.existsSync(video.path)) {
                return res.status(404).end();
            }

            const crypto = require('crypto');
            const fileHash = crypto.createHash('md5').update(video.path).digest('hex');
            // ?size=large: 960 px for the TV's big picture at the top of Home; cards use the 320 px one.
            const large = req.query.size === 'large';
            const thumbName = `visubly_thumb_${fileHash}${large ? '_l' : ''}.jpg`;
            const thumbPath = path.join(os.tmpdir(), thumbName);

            const send = () => {
                res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
                fs.createReadStream(thumbPath).pipe(res);
            };
            if (fs.existsSync(thumbPath)) return send();
            // A cloud placeholder (iCloud / OneDrive not downloaded) has no picture: reading it would download the
            // whole file. The phone and the TV show their plain card instead.
            const isCloud = this.tv && this.tv.libraryIndex ? this.tv.libraryIndex.isCloud(video.path) : Promise.resolve(false);
            Promise.resolve(isCloud).catch(() => true).then((cloud) => {
                if (cloud) return res.status(404).end();
                return this.makeThumb(video.path, thumbPath, thumbName, large ? '960x?' : '320x?')
                    .then((ok) => { if (res.writableEnded) return; if (ok) send(); else res.status(500).end(); });
            });
        });

        // --- Video Stream API (với Express, hỗ trợ Range) ---
        this.app.get('/api/video/:id', requireToken, (req, res) => {
            const videoId = decodeURIComponent(req.params.id);
            const video = this.findVideo(videoId);
            
            if (!video || !fs.existsSync(video.path)) {
                return res.status(404).end();
            }

            const stat = fs.statSync(video.path);
            const fileSize = stat.size;
            const range = req.headers.range;
            this.trackStreamResponse(res, 'Direct video stream active');

            if (range) {
                const parts = range.replace(/bytes=/, "").split("-");
                const start = parseInt(parts[0], 10);
                const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
                const chunksize = (end - start) + 1;
                const file = fs.createReadStream(video.path, { start, end });
                
                res.writeHead(206, {
                    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                    'Accept-Ranges': 'bytes',
                    'Content-Length': chunksize,
                    'Content-Type': videoContentType(video.path),
                });
                file.pipe(res);
            } else {
                res.writeHead(200, {
                    'Content-Length': fileSize,
                    'Accept-Ranges': 'bytes',
                    'Content-Type': videoContentType(video.path),
                });
                fs.createReadStream(video.path).pipe(res);
            }
        });

        // --- HLS Stream API ---
        this.app.get('/api/hls/:token/:id/playlist.m3u8', async (req, res) => {
            if (!this.authorize(req.params.token)) return res.status(403).send('Forbidden');
            const videoId = decodeURIComponent(req.params.id);
            const video = this.findVideo(videoId);
            
            if (!video || !fs.existsSync(video.path)) {
                return res.status(404).end();
            }

            const hlsDir = path.join(os.tmpdir(), 'visubly-hls', videoId);
            if (!fs.existsSync(hlsDir)) {
                fs.mkdirSync(hlsDir, { recursive: true });
            }

            const playlistPath = path.join(hlsDir, 'playlist.m3u8');
            
            if (!this.activeTranscodes.has(videoId)) {
                console.log("Starting FFmpeg HLS conversion for", video.name);
                try {
                    fs.readdirSync(hlsDir).forEach(file => fs.unlinkSync(path.join(hlsDir, file)));
                } catch(e) {}

                // Segment URLs carry the per-start media token, never a device token (the playlist is shared).
                const baseUrl = `/api/hls/${encodeURIComponent(this.mediaToken)}/${encodeURIComponent(videoId)}/`;

                const encoder = await pickH264();
                const command = ffmpeg(video.path)
                    .outputOptions([
                        ...h264OutputOptions(encoder),
                        '-pix_fmt yuv420p',
                        '-force_key_frames expr:gte(t,n_forced*4)',
                        '-c:a aac',
                        '-b:a 128k',
                        '-ac 2',
                        '-f hls',
                        '-hls_time 4',
                        '-hls_list_size 0',
                        '-hls_flags independent_segments',
                        '-hls_segment_type mpegts',
                        `-hls_base_url ${baseUrl}`,
                        `-hls_segment_filename ${path.join(hlsDir, 'segment_%03d.ts')}`
                    ])
                    .output(playlistPath)
                    .on('end', () => {
                        console.log('HLS generation finished');
                        const transcode = this.activeTranscodes.get(videoId);
                        if (transcode) {
                            transcode.command = null;
                            transcode.status = 'ready';
                        }
                        this.emitActivityChanged('HLS generation finished');
                    })
                    .on('error', (err) => {
                        console.error('FFmpeg Error:', err);
                        const transcode = this.activeTranscodes.get(videoId);
                        if (encoder !== 'libx264' && transcode && !transcode.killed) h264Broken = true; // next try: libx264
                        this.activeTranscodes.delete(videoId);
                        this.emitActivityChanged('HLS generation failed');
                    });
                
                command.run();
                this.activeTranscodes.set(videoId, { command, dir: hlsDir, status: 'running' });
                this.emitActivityChanged('HLS generation active');
            }

            this.trackStreamResponse(res, 'HLS playlist request active');
            let attempts = 0;
            const checkInterval = setInterval(() => {
                if (fs.existsSync(playlistPath)) {
                    clearInterval(checkInterval);
                    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
                    fs.createReadStream(playlistPath).pipe(res);
                } else if (attempts > 30) {
                    clearInterval(checkInterval);
                    res.status(500).send("FFmpeg timeout");
                }
                attempts++;
            }, 1000);
        });

        this.app.get('/api/hls/:token/:id/:segment', (req, res) => {
            if (!this.authorize(req.params.token)) return res.status(403).send('Forbidden');
            const videoId = decodeURIComponent(req.params.id);
            const segment = req.params.segment;
            const hlsDir = path.join(os.tmpdir(), 'visubly-hls', videoId);
            const segPath = path.join(hlsDir, segment);

            if (fs.existsSync(segPath)) {
                res.setHeader('Content-Type', 'video/MP2T');
                this.trackStreamResponse(res, 'HLS segment stream active');
                fs.createReadStream(segPath).pipe(res);
            } else {
                res.status(404).end();
            }
        });
    }

    setupWebSockets() {
        this.wss.on('connection', (ws, req) => {
            // Same trust rules as the HTTP API: a paired device token (query, Bearer header for the TV app, or cookie).
            let token = '';
            try { token = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch { token = ''; }
            const bearer = /^Bearer\s+([0-9a-f]{64})$/i.exec(String(req.headers.authorization || ''));
            const auth = this.authorize(token) || (bearer && this.authorize(bearer[1])) || this.authorize(this.cookieToken(req));
            if (!auth || !auth.device) {
                ws.close(4401, 'unauthorized');
                return;
            }
            ws.deviceId = auth.device.id;
            ws.deviceKind = auth.device.kind === 'tv' ? 'tv' : 'phone';
            ws.vaultOk = this.vaultAllowedFor(auth.device);
            ws.send(JSON.stringify({ type: 'connected' }));
            this.emitActivityChanged('Remote client connected');
            this.emit('devices_changed', this.listDevices());
            
            ws.on('message', (message) => {
                try {
                    const data = JSON.parse(message);
                    // Có thể xử lý các command từ remote gửi lên (ví dụ: play, pause) ở đây
                } catch (e) { }
            });
            ws.on('close', () => {
                this.emitActivityChanged('Remote client disconnected');
                this.emit('devices_changed', this.listDevices());
            });
            ws.on('error', () => this.emitActivityChanged('Remote client errored'));
        });
    }

    // Shown to a browser that is not paired yet: one tap asks the PC, the PC user clicks "Cho phép".
    /**
     * ffmpeg thumbnail with at most 2 running at once and one job per file: the folder screens ask for many
     * thumbnails together. Resolves true when thumbPath exists.
     */
    makeThumb(videoPath, thumbPath, fileName, size = '320x?') {
        if (!this.thumbJobs) { this.thumbJobs = new Map(); this.thumbQueue = []; this.thumbActive = 0; }
        if (this.thumbJobs.has(thumbPath)) return this.thumbJobs.get(thumbPath);
        const job = new Promise((resolve) => this.thumbQueue.push({ videoPath, thumbPath, fileName, size, resolve }));
        this.thumbJobs.set(thumbPath, job);
        job.finally(() => this.thumbJobs.delete(thumbPath));
        this.pumpThumbs();
        return job;
    }

    pumpThumbs() {
        while (this.thumbActive < 2 && this.thumbQueue.length) {
            const t = this.thumbQueue.shift();
            this.thumbActive += 1;
            const done = () => { this.thumbActive -= 1; t.resolve(fs.existsSync(t.thumbPath)); this.pumpThumbs(); };
            try {
                ffmpeg(t.videoPath)
                    .screenshots({ timestamps: ['5%'], folder: os.tmpdir(), filename: t.fileName, size: t.size || '320x?' })
                    .on('end', done)
                    .on('error', done);
            } catch {
                done();
            }
        }
    }

    serveConnectPage(res) {
        res.setHeader('Cache-Control', 'no-store');
        res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>ViSUBLY Remote</title>
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ViSUBLY">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="theme-color" content="#0e0c12">
<meta name="color-scheme" content="dark">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
:root { --bg:#0e0c12; --card:#1a1620; --line:#2f2939; --line2:#3a3346; --ink:#f4f1ea; --muted:#a9a1b3; --accent:#d7ff61; --on-accent:#14111a; --danger:#ff7a6b; }
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
body { margin:0; min-height:100vh; background:var(--bg); color:var(--ink); font:15px/1.5 -apple-system, system-ui, sans-serif; }
main { max-width:440px; margin:0 auto; padding:calc(env(safe-area-inset-top) + 28px) 18px 32px; display:flex; flex-direction:column; gap:24px; }
.brand { display:flex; align-items:center; gap:10px; font-weight:800; font-size:17px; }
.brand img { width:36px; height:36px; border-radius:10px; }
h1 { margin:0; font:800 28px/1.15 -apple-system, system-ui, sans-serif; letter-spacing:-.02em; }
p { margin:0; color:var(--muted); font-size:14px; }
h2 { margin:0; font-size:13px; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
section { display:flex; flex-direction:column; gap:12px; }
label { font-size:13px; font-weight:600; color:var(--muted); }
input { width:100%; height:48px; padding:0 14px; border-radius:12px; border:1px solid var(--line); background:var(--card); color:var(--ink); font-size:16px; -webkit-appearance:none; }
button { height:56px; border:0; border-radius:16px; background:var(--accent); color:var(--on-accent); font-size:16px; font-weight:600; display:flex; align-items:center; justify-content:center; gap:10px; cursor:pointer; }
button:disabled { opacity:.6; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.status { min-height:22px; font-size:14px; color:var(--muted); }
.status.bad { color:var(--danger); }
.spinner { display:inline-block; width:14px; height:14px; margin-right:8px; border:2px solid var(--line); border-top-color:var(--accent); border-radius:50%; vertical-align:-2px; animation:spin .8s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.tip { display:flex; gap:12px; align-items:flex-start; padding:14px; border-radius:14px; border:1px dashed var(--line2); }
.tip strong { color:var(--ink); }
</style>
</head>
<body>
<main>
  <div class="brand"><img src="/icon.png" alt="">ViSUBLY</div>
  <div style="display:flex;flex-direction:column;gap:8px">
    <h1>Xem video từ máy tính</h1>
    <p>Điện thoại và máy tính cần chung một mạng Wi-Fi. Video đi thẳng từ máy tính sang, không qua máy chủ nào. Chỉ cần kết nối một lần.</p>
  </div>
  <section>
    <h2>Ghép với máy tính này</h2>
    <div style="display:flex;flex-direction:column;gap:6px">
      <label for="name">Tên điện thoại (hiện trên máy tính)</label>
      <input id="name" maxlength="40" autocomplete="off" value="iPhone">
    </div>
    <button id="connect" type="button">Kết nối</button>
    <div id="status" class="status" role="status" aria-live="polite"></div>
    <p style="font-size:12px">Hoặc mở Camera và quét mã QR trong ViSUBLY › Cài đặt › Remote iPhone trên máy tính.</p>
  </section>
  <div class="tip">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#d7ff61" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:0 0 auto"><path d="M12 3v12"></path><path d="m7 8 5-5 5 5"></path><rect x="4" y="13" width="16" height="8" rx="2"></rect></svg>
    <p><strong>Thêm vào Màn hình chính</strong> để lần sau mở như một app: nút Chia sẻ trong Safari › Thêm vào MH chính.</p>
  </div>
</main>
<script>
(function () {
  var KEY = 'visubly_device_token';
  var btn = document.getElementById('connect');
  var statusEl = document.getElementById('status');
  var nameEl = document.getElementById('name');
  try { var saved = localStorage.getItem('visubly_device_name'); if (saved) nameEl.value = saved; } catch (e) {}
  function setStatus(text, bad, busy) {
    statusEl.className = 'status' + (bad ? ' bad' : '');
    statusEl.innerHTML = (busy ? '<span class="spinner"></span>' : '') + text;
  }
  // A token kept in localStorage (cookie cleared): restore the session silently.
  try {
    var token = localStorage.getItem(KEY);
    if (token) {
      setStatus('Đang kết nối lại…', false, true);
      fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token }) })
        .then(function (r) { if (r.ok) location.replace('/'); else { localStorage.removeItem(KEY); setStatus(''); } })
        .catch(function () { setStatus(''); });
    }
  } catch (e) {}
  btn.addEventListener('click', function () {
    var name = nameEl.value.trim() || 'iPhone';
    try { localStorage.setItem('visubly_device_name', name); } catch (e) {}
    btn.disabled = true;
    setStatus('Hãy bấm <b>Cho phép</b> trên máy tính…', false, true);
    fetch('/api/request-pairing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceName: name }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        if (!x.ok || !x.j.requestId) throw new Error(x.j && x.j.error === 'Too many requests' ? 'Thử lại sau một phút.' : 'Không gửi được yêu cầu.');
        poll(x.j.requestId, Date.now());
      })
      .catch(function (e) { btn.disabled = false; setStatus(e.message || 'Không kết nối được máy tính.', true); });
  });
  function poll(id, started) {
    fetch('/api/pairing-status?requestId=' + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.status === 'approved') {
          try { localStorage.setItem(KEY, j.token); } catch (e) {}
          setStatus('Đã kết nối!');
          location.replace('/');
        } else if (j.status === 'pending' && Date.now() - started < 125000) {
          setTimeout(function () { poll(id, started); }, 1200);
        } else {
          btn.disabled = false;
          setStatus(j.status === 'denied' ? 'Máy tính đã từ chối kết nối.' : 'Hết thời gian chờ. Bấm Kết nối để thử lại.', true);
        }
      })
      .catch(function () { setTimeout(function () { poll(id, started); }, 2000); });
  }
})();
</script>
</body>
</html>`);
    }

    // The Remote page lives in src/main/remote-web/ (index.html + remote.css + remote.js). Only the device token
    // and the PC name are put into the page.
    /** The Remote page as one document (styles and script inlined) for the website's frame; null if files are missing. */
    remoteBundle(token, base, pcId) {
        let html, css, js;
        try {
            html = fs.readFileSync(path.join(REMOTE_WEB_DIR, 'index.html'), 'utf8');
            css = fs.readFileSync(path.join(REMOTE_WEB_DIR, 'remote.css'), 'utf8');
            js = fs.readFileSync(path.join(REMOTE_WEB_DIR, 'remote.js'), 'utf8');
        } catch {
            return null;
        }
        const boot = JSON.stringify({ token: String(token), pc: os.hostname(), saveResume: this.prefs().saveResume !== false, base, pcId }).replace(/</g, '\\u003c');
        return html
            .replace(/<link rel="apple-touch-icon"[^>]*>\s*/, '')
            .replace('<link rel="stylesheet" href="/remote.css">', () => '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>')
            .replace('<script src="/remote.js"></script>', () => '<script>' + js.replace(/<\/script/gi, '<\\/script') + '</script>')
            .replace('"__VISUBLY_BOOT__"', () => boot);
    }

    serveRemotePWA(res, token) {
        res.setHeader('Cache-Control', 'no-store');
        let html;
        try {
            html = fs.readFileSync(path.join(REMOTE_WEB_DIR, 'index.html'), 'utf8');
        } catch {
            return res.status(500).send('ViSUBLY Remote page is missing.');
        }
        const boot = JSON.stringify({ token: String(token), pc: os.hostname(), saveResume: this.prefs().saveResume !== false }).replace(/</g, '\\u003c');
        res.type('html').send(html.replace('"__VISUBLY_BOOT__"', () => boot));
    }
}

module.exports = new AirplayServer();
