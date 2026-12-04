// ============================================================================
// Nätet via NetworkManager (nmcli, med sudo eftersom programmet inte kör som root)
//
// Regler (tick() var tionde sekund):
//  - Nätkabel ansluten: ingen hotspot (en hotspot som är igång stängs).
//  - Ansluten till wifi: ingen hotspot.
//  - Ingen anslutning: efter BOOT_MS (2 min) om mottagaren aldrig varit ansluten sedan start, annars efter LOST_MS (10 min),
//    startar mottagarens eget wifi "Dispatch-mottagare-XXXX" (WPA2, 10.42.0.1). Där finns inställningssidan.
//  - Hotspoten har varit igång RETRY_MS (10 min) och ingen har använt inställningssidan på 5 min: hotspoten stängs i en minut
//    så att NetworkManager kan prova de sparade näten. Lyckas det inte startar hotspoten igen.
//  - Sparat wifi från inställningssidan: hotspoten stängs och mottagaren ansluter. Misslyckas det startar hotspoten igen
//    och felet visas på inställningssidan.
// Telefoner som ansluter till hotspoten får inställningssidan av sig själva: NetworkManagers dnsmasq svarar 10.42.0.1 på
// alla namn (/etc/NetworkManager/dnsmasq-shared.d/dispatch-mottagare.conf, från install.sh).
//  - 0.6.0: wifi-näten från Dispatch (Betrodda wifi-nät) sparas som dispatch-net-<id> med prioritet efter listans ordning.
//    Lösenorden finns bara i NetworkManager; state.json har bara id, rev och prioritet. Ett nät som tas bort i Dispatch medan
//    mottagaren är ansluten genom det får autoconnect no och tas bort först när mottagaren har lämnat nätet.
// MOTTAGARE_NMCLI och MOTTAGARE_SUDO byter programmen i testerna, MOTTAGARE_BOOT_MS/LOST_MS/RETRY_MS tiderna.
// ============================================================================
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const log = require('./log')('NÄT');

// 0.4.3: nmcli genom /usr/local/sbin/dispatch-mottagare-nmcli (bin/nmcli-dispatch), som bara släpper igenom de kommandon som
// används här. Finns skriptet inte än (systemd har inte kört bin/systemfiler.sh) används nmcli direkt, som före 0.4.3.
const NMCLI_WRAPPER = '/usr/local/sbin/dispatch-mottagare-nmcli';
const NMCLI = process.env.MOTTAGARE_NMCLI || (fs.existsSync(NMCLI_WRAPPER) ? NMCLI_WRAPPER : '/usr/bin/nmcli');
const SUDO = process.env.MOTTAGARE_SUDO !== undefined ? process.env.MOTTAGARE_SUDO : 'sudo';
const BOOT_MS = parseInt(process.env.MOTTAGARE_BOOT_MS, 10) || 120000;
const LOST_MS = parseInt(process.env.MOTTAGARE_LOST_MS, 10) || 600000;
const RETRY_MS = parseInt(process.env.MOTTAGARE_RETRY_MS, 10) || 600000;
const TRY_MS = parseInt(process.env.MOTTAGARE_TRY_MS, 10) || 60000;
const PORTAL_QUIET_MS = 5 * 60000;
const SAVED_MS = parseInt(process.env.MOTTAGARE_WIFI_SAVED_MS, 10) || 60000;   // 0.6.0: hur ofta de sparade näten läses om för livssignalen
const TICK_MS = parseInt(process.env.MOTTAGARE_NET_TICK_MS, 10) || 10000;
const HOTSPOT_CON = 'dispatch-mottagare-hotspot';
const WIFI_PREFIX = 'dispatch-wifi-';
const NET_PREFIX = 'dispatch-net-';   // 0.6.0: wifi-näten från Dispatch
const netName = (id) => `${NET_PREFIX}${id}`;
const netId = (name) => { const m = /^dispatch-net-(\d{1,15})$/.exec(String(name)); return m ? Number(m[1]) : null; };
const HOTSPOT_IP = '10.42.0.1';

function nmcli(args, timeout) {
    const cmd = SUDO ? SUDO : NMCLI;
    const a = SUDO ? ['-n', NMCLI].concat(args) : args;
    return new Promise((resolve) => {
        execFile(cmd, a, { timeout: timeout || 30000, env: Object.assign({}, process.env, { LANG: 'C', LC_ALL: 'C' }) }, (err, out, errOut) => {
            resolve({ ok: !err, code: err ? (err.code || 1) : 0, out: String(out || ''), err: String(errOut || (err && err.message) || '').trim() });
        });
    });
}
// nmcli -t skriver fälten med : emellan och \: i texten
function terse(line) {
    const out = [];
    let cur = '';
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\' && i + 1 < line.length) { cur += line[++i]; continue; }
        if (c === ':') { out.push(cur); cur = ''; continue; }
        cur += c;
    }
    out.push(cur);
    return out;
}
const lines = (s) => s.split('\n').map(l => l.replace(/\r$/, '')).filter(Boolean);

async function devices() {
    const r = await nmcli(['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device']);
    return lines(r.out).map(terse).map(([device, type, st, connection]) => ({ device, type, state: st, connection }));
}
async function status() {
    const devs = await devices();
    const eth = devs.some(d => d.type === 'ethernet' && /^connected/.test(d.state));
    const w = devs.find(d => d.type === 'wifi');
    const hotspot = !!(w && w.connection === HOTSPOT_CON && /^connected/.test(w.state));
    const out = { eth, hotspot, wifi: w ? { device: w.device, connected: /^connected/.test(w.state) && !hotspot, connection: w.connection || null, ssid: null, signal: null } : null };
    if (out.wifi && out.wifi.connected) {
        const r = await nmcli(['-t', '-f', 'ACTIVE,SSID,SIGNAL', 'device', 'wifi', 'list', '--rescan', 'no']);
        const act = lines(r.out).map(terse).find(f => f[0] === 'yes');
        if (act) { out.wifi.ssid = act[1] || null; out.wifi.signal = Number(act[2]) || null; }
    }
    return out;
}
async function scan(ownSsid) {
    const r = await nmcli(['-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list', '--rescan', 'yes'], 25000);
    const best = new Map();
    for (const [ssid, sig, sec] of lines(r.out).map(terse)) {
        if (!ssid || ssid === ownSsid) continue;
        const s = Number(sig) || 0;
        if (!best.has(ssid) || best.get(ssid).signal < s) best.set(ssid, { ssid, signal: s, secure: !!(sec && sec !== '--') });
    }
    return [...best.values()].sort((a, b) => b.signal - a.signal);
}
async function saved() {
    const r = await nmcli(['-t', '-f', 'NAME,TYPE', 'connection', 'show']);
    const out = [];
    for (const [name, type] of lines(r.out).map(terse)) {
        if (!/wireless|wifi/.test(type) || name === HOTSPOT_CON) continue;
        const s = await nmcli(['-t', '-g', '802-11-wireless.ssid,802-11-wireless.mode', 'connection', 'show', name]);
        const [ssid, mode] = lines(s.out).length > 1 ? lines(s.out) : terse(lines(s.out)[0] || '');
        if (mode === 'ap') continue;
        out.push({ name, ssid: ssid || name, ours: name.startsWith(WIFI_PREFIX), dispatch: netId(name) !== null });
    }
    return out;
}

class NetManager {
    constructor({ ssidFn, pskFn, runDir, loadWifi, saveWifi }) {
        this.ssidFn = ssidFn; this.pskFn = pskFn; this.runDir = runDir;
        // 0.6.0: { applied: { id: { rev, priority } }, remove: [id], errors: { id: text } } i state.json
        this.loadWifi = loadWifi || (() => ({})); this.saveWifiState = saveWifi || (() => {});
        this.savedList = null; this.savedAt = 0;
        this.startedAt = Date.now();
        this.everConnected = false;
        this.lostSince = null;
        this.hotspotSince = null;
        this.tryingUntil = 0;
        this.portalTouched = 0;
        this.busy = false;
        this.networks = [];
        this.message = null;   // { ok, text } till inställningssidan
        this.last = null;
    }
    start() { this.tick(); this.timer = setInterval(() => this.tick(), TICK_MS); }
    stop() { clearInterval(this.timer); }
    touch() { this.portalTouched = Date.now(); }
    info() {
        const s = this.last || {};
        return { eth: !!s.eth, hotspot: !!s.hotspot, wifi: s.wifi || null, ssid: this.ssidFn(), psk: this.pskFn(), ip: HOTSPOT_IP,
                 networks: this.networks, message: this.message, busy: this.busy };
    }
    async tick() {
        if (this.busy) return;
        try {
            const st = await status();
            this.last = st;
            await this.wifiTick(st);   // 0.6.0
            const now = Date.now();
            const forced = this.runDir && fs.existsSync(path.join(this.runDir, 'hotspot'));
            if (forced) { try { fs.unlinkSync(path.join(this.runDir, 'hotspot')); } catch (e) { /* ignoreras */ } }
            if (st.hotspot) {
                if (!this.hotspotSince) this.hotspotSince = now;
                if (st.eth) { log('nätkabel ansluten, stänger hotspoten'); await this.stopHotspot(); return; }
                if (now - this.hotspotSince >= RETRY_MS && now - this.portalTouched >= PORTAL_QUIET_MS && (await saved()).length) {
                    log('provar de sparade näten');
                    this.tryingUntil = now + TRY_MS;
                    await this.stopHotspot();
                }
                return;
            }
            this.hotspotSince = null;
            const connected = st.eth || (st.wifi && st.wifi.connected);
            if (connected) { this.everConnected = true; this.lostSince = null; this.tryingUntil = 0; if (!forced) return; }
            if (!st.wifi) return;   // inget wifi i datorn: ingen hotspot
            if (this.tryingUntil && now < this.tryingUntil && !forced) return;
            if (!this.lostSince) this.lostSince = this.everConnected ? now : this.startedAt;
            const limit = this.everConnected ? LOST_MS : BOOT_MS;
            if (forced || this.tryingUntil || now - this.lostSince >= limit) {
                this.tryingUntil = 0;
                await this.startHotspot(forced ? 'begärd från kommandoraden' : this.everConnected ? 'ingen anslutning på länge' : 'inget nät efter start');
            }
        } catch (e) { log('fel:', e.message); }
    }
    async startHotspot(why) {
        const w = this.last && this.last.wifi;
        if (!w) return false;
        this.busy = true;
        try {
            // Näten runt mottagaren läses innan hotspoten startar (det går sämre medan den är igång)
            try { this.networks = await scan(this.ssidFn()); } catch (e) { /* ignoreras */ }
            log(`startar hotspoten ${this.ssidFn()} (${why})`);
            await nmcli(['connection', 'delete', HOTSPOT_CON]);
            const add = await nmcli(['connection', 'add', 'type', 'wifi', 'ifname', w.device, 'con-name', HOTSPOT_CON, 'autoconnect', 'no',
                'ssid', this.ssidFn(), '802-11-wireless.mode', 'ap', '802-11-wireless.band', 'bg',
                'ipv4.method', 'shared', 'ipv4.addresses', `${HOTSPOT_IP}/24`, 'ipv6.method', 'disabled',
                'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', this.pskFn()]);
            if (!add.ok) { log('hotspoten kunde inte skapas:', add.err); return false; }
            const up = await nmcli(['--wait', '30', 'connection', 'up', HOTSPOT_CON], 40000);
            if (!up.ok) { log('hotspoten startade inte:', up.err); return false; }
            this.hotspotSince = Date.now();
            this.last = await status();
            return true;
        } finally { this.busy = false; }
    }
    async stopHotspot() {
        await nmcli(['connection', 'down', HOTSPOT_CON]);
        this.hotspotSince = null;
        this.last = await status().catch(() => this.last);
    }
    async restartHotspotIfActive() {
        if (this.last && this.last.hotspot) { await this.stopHotspot(); await this.startHotspot('nytt lösenord'); }
    }
    async savedNetworks() { return saved(); }
    async rescan() { if (!(this.last && this.last.hotspot)) this.networks = await scan(this.ssidFn()); return this.networks; }
    // Spara ett wifi-nät och anslut. Svarar direkt; resultatet hamnar i message (inställningssidan visar det).
    saveWifi(ssid, psk) {
        if (this.busy) return false;
        this.busy = true;
        this.message = { ok: null, text: `Ansluter till ${ssid} …` };
        (async () => {
            try {
                const name = WIFI_PREFIX + ssid.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 40);
                for (const s of await saved()) if (s.ssid === ssid && s.ours) await nmcli(['connection', 'delete', s.name]);
                const args = ['connection', 'add', 'type', 'wifi', 'con-name', name, 'ssid', ssid, 'connection.autoconnect', 'yes',
                    'connection.autoconnect-priority', '10'];
                if (psk) args.push('wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', psk);
                const add = await nmcli(args);
                if (!add.ok) { this.message = { ok: false, text: `Nätet kunde inte sparas: ${add.err}` }; return; }
                const wasHotspot = this.last && this.last.hotspot;
                if (wasHotspot) await nmcli(['connection', 'down', HOTSPOT_CON]);
                const up = await nmcli(['--wait', '40', 'connection', 'up', name], 50000);
                if (up.ok) {
                    this.message = { ok: true, text: `Ansluten till ${ssid}.` };
                    this.everConnected = true; this.lostSince = null; this.hotspotSince = null;
                    log(`ansluten till ${ssid}`);
                } else {
                    this.message = { ok: false, text: `Kunde inte ansluta till ${ssid}. Kontrollera lösenordet. Nätet är sparat och provas igen senare.` };
                    log(`kunde inte ansluta till ${ssid}: ${up.err}`);
                    this.busy = false;
                    if (wasHotspot) await this.startHotspot('anslutningen misslyckades');
                }
            } finally { this.busy = false; this.last = await status().catch(() => this.last); }
        })();
        return true;
    }
    // ---------- 0.6.0: wifi-näten från Dispatch ----------
    wifiState() {
        const w = this.loadWifi() || {};
        return { applied: w.applied && typeof w.applied === 'object' ? w.applied : {}, remove: Array.isArray(w.remove) ? w.remove : [],
                 errors: w.errors && typeof w.errors === 'object' ? w.errors : {} };
    }
    async refreshSaved() { this.savedList = await saved(); this.savedAt = Date.now(); return this.savedList; }
    // Näten som Dispatch vill ha. Svarar med antalet fel. Hotspoten och anslutningen som används rörs inte.
    async applyWifi(networks) {
        while (this.busy) await new Promise(r => setTimeout(r, 200));
        this.busy = true;
        const w = this.wifiState();
        const errors = {};
        try {
            const have = new Set((await saved()).filter(x => x.dispatch).map(x => netId(x.name)));
            const st = await status().catch(() => this.last);
            const active = st && st.wifi && st.wifi.connected ? st.wifi.connection : null;
            const want = new Set(networks.map(n => n.id));
            for (const n of networks) {
                const name = netName(n.id);
                const args = ['802-11-wireless.ssid', n.ssid, 'connection.autoconnect', 'yes', 'connection.autoconnect-priority', String(n.priority),
                    '802-11-wireless.hidden', n.hidden ? 'yes' : 'no', 'wifi-sec.key-mgmt', n.security === 'wpa3' ? 'sae' : 'wpa-psk', 'wifi-sec.psk', n.psk];
                const a = w.applied[n.id];
                let r = null;
                if (!have.has(n.id)) r = await nmcli(['connection', 'add', 'type', 'wifi', 'con-name', name].concat(args));
                else if (!a || a.rev !== n.rev || a.priority !== n.priority || w.remove.includes(n.id)) r = await nmcli(['connection', 'modify', name].concat(args));
                if (r && !r.ok) { errors[n.id] = (r.err || 'nmcli misslyckades').slice(0, 200); log(`wifi-nätet ${n.ssid} kunde inte sparas: ${r.err}`); continue; }
                if (r) log(`wifi-nätet ${n.ssid} ${have.has(n.id) ? 'ändrat' : 'sparat'} (prioritet ${n.priority})`);
                w.applied[n.id] = { rev: n.rev, priority: n.priority };
            }
            w.remove = w.remove.filter(id => !want.has(id));
            for (const id of have) {
                if (want.has(id)) continue;
                const name = netName(id);
                if (name === active) {
                    // Mottagaren är ansluten genom nätet: det tas bort när mottagaren har lämnat det
                    if (!w.remove.includes(id)) { await nmcli(['connection', 'modify', name, 'connection.autoconnect', 'no']); w.remove.push(id); log(`wifi-nätet ${id} tas bort när mottagaren lämnar det`); }
                    continue;
                }
                await nmcli(['connection', 'delete', name]);
                delete w.applied[id];
                log(`wifi-nätet ${id} borttaget`);
            }
            for (const id of Object.keys(w.applied)) if (!want.has(Number(id)) && !w.remove.includes(Number(id)) && !have.has(Number(id))) delete w.applied[id];
            w.errors = errors;
            this.saveWifiState(w);
            await this.refreshSaved().catch(() => {});
        } finally { this.busy = false; }
        return Object.keys(errors).length;
    }
    // Nät som väntar på att tas bort (mottagaren var ansluten genom dem) tas bort när de inte används
    async wifiTick(st) {
        const w = this.wifiState();
        if (w.remove.length) {
            const active = st.wifi && st.wifi.connected ? st.wifi.connection : null;
            const left = [];
            for (const id of w.remove) {
                if (netName(id) === active) { left.push(id); continue; }
                await nmcli(['connection', 'delete', netName(id)]);
                delete w.applied[id];
                log(`wifi-nätet ${id} borttaget (mottagaren har lämnat det)`);
            }
            if (left.length !== w.remove.length) { w.remove = left; this.saveWifiState(w); await this.refreshSaved().catch(() => {}); }
        }
        if (!this.savedList || Date.now() - this.savedAt > SAVED_MS) await this.refreshSaved().catch(() => {});
    }
    // Livssignalen: näten från Dispatch med läge, och näten som sparats på mottagaren
    wifiStatus(version) {
        const w = this.wifiState();
        const s = this.last || {};
        const active = s.wifi && s.wifi.connected ? s.wifi.connection : null;
        const list = this.savedList || [];
        const managed = [];
        for (const id of Object.keys(w.applied).map(Number)) {
            const removing = w.remove.includes(id);
            const err = w.errors[id] || null;
            managed.push({ id, rev: w.applied[id].rev, state: removing ? 'remove' : err ? 'error' : 'ok', active: netName(id) === active, error: err });
        }
        for (const [id, text] of Object.entries(w.errors)) if (!managed.some(m => m.id === Number(id))) managed.push({ id: Number(id), rev: null, state: 'error', active: false, error: text });
        return { version: version || 0, active, managed,
                 saved: list.map(x => ({ name: x.name, ssid: x.ssid, kind: x.dispatch ? 'dispatch' : 'local' })) };
    }
    // Kommandot wifi_remove: ett nät som sparats på mottagaren (inte från Dispatch, inte hotspoten och inte det som används)
    async removeLocal(name) {
        name = String(name || '');
        if (!name || netId(name) !== null || name === HOTSPOT_CON) return { ok: false, message: 'Nätet kan inte tas bort härifrån.' };
        const list = await this.refreshSaved();
        const x = list.find(s => s.name === name);
        if (!x) return { ok: true, message: 'Nätet fanns inte längre på mottagaren.' };
        const st = await status().catch(() => this.last);
        if (st && st.wifi && st.wifi.connected && st.wifi.connection === name) return { ok: false, message: 'Mottagaren är ansluten till nätet.' };
        const r = await nmcli(['connection', 'delete', name]);
        await this.refreshSaved().catch(() => {});
        return r.ok ? { ok: true, message: `${x.ssid || name} är borttaget.` } : { ok: false, message: `Nätet kunde inte tas bort: ${r.err}` };
    }
    async removeWifi(name) {
        if (netId(name) !== null) return false;   // 0.6.0: nät från Dispatch tas bort i Dispatch
        if (!String(name).startsWith(WIFI_PREFIX) && !(await saved()).some(s => s.name === name)) return false;
        const r = await nmcli(['connection', 'delete', name]);
        return r.ok;
    }
}

module.exports = { NetManager, HOTSPOT_IP, HOTSPOT_CON, NET_PREFIX, terse, nmcli };
