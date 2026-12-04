// ============================================================================
// Kontakten med Dispatch
//  - Anmälan: POST /api/mottagare/anmal { hw_id, name, model, version, pair_code } → { id, token }. Mottagaren väntar sedan på
//    att en administratör godkänner den i Adminportalen → Mottagare (samma kod visas där och på inställningssidan).
//  - Long polling: GET /api/mottagare/poll?s=<läge>&v=<inställningarnas version>&c=<senaste kommando>. Dispatch svarar direkt
//    när något ändrats, annars efter 25 s, och mottagaren frågar igen direkt. Svaret har läget, namnet, inställningarna och kommandon.
//    401 UNKNOWN = mottagaren har tagits bort i Dispatch: nyckeln glöms och mottagaren anmäler sig igen med en ny kod.
//  - Livssignal: POST /api/mottagare/status var 30:e sekund (HB_MS) och direkt efter nya inställningar.
//  - Inspelningar: POST /api/mottagare/recordings (audio/wav) från kön, den äldsta först.
//  - Avkodade meddelanden (0.2.0): POST /api/mottagare/messages { messages: [...] }, högst 50 åt gången, direkt när de
//    avkodats och annars var 2:a sekund tills kön är tom.
//  - Rakelradior (0.5.0, Dispatch 1.70.1): radiornas bytes med POST /api/mottagare/rakel { boot, seq, radios, data: [{ key, b64 }] }
//    direkt när radion skickat något (och var 10:e sekund med bara listan), och det Dispatch skriver till radiorna med long polling
//    GET /api/mottagare/rakel/poll?b=<Dispatchs boot>&ack=<senaste skrivningen>. Se rakel.js.
// Efter ett fel väntar den 3 s, sedan längre (högst 60 s).
// ============================================================================
'use strict';

const state = require('./state');
const { checkConfig, checkWifi } = require('./config');
const log = require('./log')('DISPATCH');

const HB_MS = parseInt(process.env.MOTTAGARE_HB_MS, 10) || 30000;
const POLL_TIMEOUT_MS = 45000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const RAKEL_LIST_MS = parseInt(process.env.MOTTAGARE_RAKEL_LIST_MS, 10) || 10000;
const RAKEL_POST_MAX = 96 * 1024;   // byte från radiorna per sändning (Dispatch tar högst 200 kB JSON)
const BOOT = require('crypto').randomBytes(6).toString('hex');

// 0.4.4: http bara för adresser i det lokala nätet (privata IP-adresser, localhost och namn som slutar på .local),
// annars kan någon på vägen läsa mottagarens nyckel
function localHost(h) {
    h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.local')) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (m) {
        const [a, b] = [Number(m[1]), Number(m[2])];
        return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    }
    return h === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(h);
}
function normalizeUrl(input) {
    let s = String(input || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
    if (u.protocol === 'http:' && !localHost(u.hostname)) return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

class DispatchClient {
    constructor({ version, hwId, model, hostname, statusFn, onConfig, onCommand, onWifi, queue, msgs, rakel }) {
        Object.assign(this, { version, hwId, model, hostname, statusFn, onConfig, onCommand, onWifi, queue, msgs, rakel });
        this.rk = { seq: 0, inflight: null, sending: false, timer: null, listAt: 0, ack: 0, boot: null, ctrl: null, backoff: 2000, lastError: null };
        this.sendingMsgs = false;
        this.stopped = false;
        this.ctrl = null;
        this.lastOkAt = null;
        this.lastError = null;
        this.backoff = 3000;
        this.uploading = false;
    }
    info() {
        const s = state.get();
        return { url: s.dispatch_url || '', state: s.token ? (s.state || 'pending') : null, pair_code: s.pair_code || null, receiver_id: s.receiver_id || null,
                 name: s.name || null, last_ok_at: this.lastOkAt, last_error: this.lastError };
    }
    start() {
        this.pollLoop();
        if (this.rakel) { this.rakelLoop(); this.rkList = setInterval(() => this.rakelSend(), RAKEL_LIST_MS); }
        this.hb = setInterval(() => this.heartbeat(), HB_MS);
        this.up = setInterval(() => { this.uploadNext(); this.uploadMessages(); }, 2000);
    }
    stop() { this.stopped = true; clearInterval(this.hb); clearInterval(this.up); clearInterval(this.rkList); if (this.ctrl) this.ctrl.abort(); if (this.rk.ctrl) this.rk.ctrl.abort(); }
    // Ny Dispatch-adress från inställningssidan: nyckeln glöms och mottagaren anmäler sig på nytt
    setUrl(url) {
        state.set({ dispatch_url: url, token: undefined, receiver_id: undefined, state: undefined, pair_code: undefined, last_cmd: undefined });
        this.lastError = null; this.lastOkAt = null; this.backoff = 3000;
        if (this.ctrl) this.ctrl.abort();
    }
    async req(method, path, opts) {
        const s = state.get();
        const o = opts || {};
        const headers = Object.assign({}, o.headers || {});
        if (s.token) headers.authorization = 'Bearer ' + s.token;
        let body = o.body;
        if (body !== undefined && !Buffer.isBuffer(body)) { body = JSON.stringify(body); headers['content-type'] = 'application/json'; }
        const ctrl = new AbortController();
        if (o.poll) this.ctrl = ctrl;
        if (o.rkPoll) this.rk.ctrl = ctrl;
        const t = setTimeout(() => ctrl.abort(), o.timeout || 20000);
        try {
            const res = await fetch(s.dispatch_url + path, { method, headers, body, signal: ctrl.signal });
            let json = {};
            try { json = await res.json(); } catch (e) { /* inget JSON */ }
            return { status: res.status, json };
        } finally { clearTimeout(t); if (this.ctrl === ctrl) this.ctrl = null; if (this.rk.ctrl === ctrl) this.rk.ctrl = null; }
    }
    errText(e) {
        const c = e && e.cause && e.cause.code;
        if (e && e.name === 'AbortError') return 'Ingen kontakt med Dispatch (tidsgräns).';
        if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'Dispatch-adressen hittades inte (DNS).';
        if (c === 'ECONNREFUSED') return 'Dispatch svarar inte på adressen.';
        if (c && /CERT|SSL|TLS/.test(c)) return 'Certifikatet för Dispatch godtogs inte.';
        return `Ingen kontakt med Dispatch${c ? ` (${c})` : ''}.`;
    }
    async enroll() {
        const code = state.get().pair_code || state.newPairCode();
        state.set({ pair_code: code });
        const r = await this.req('POST', '/api/mottagare/anmal', { body: { hw_id: this.hwId, name: this.hostname, model: this.model, version: this.version, pair_code: code } });
        if (r.status !== 200 || !r.json.token) throw Object.assign(new Error(r.json.error || `Anmälan misslyckades (HTTP ${r.status}).`), { http: true });
        state.set({ token: r.json.token, receiver_id: r.json.id, state: 'pending' });
        log(`anmäld som mottagare ${r.json.id}, koden ${code}`);
    }
    async pollLoop() {
        while (!this.stopped) {
            const s = state.get();
            if (!s.dispatch_url) { await sleep(2000); continue; }
            try {
                if (!s.token) await this.enroll();
                const st = state.get();
                // 0.6.0: w = wifi-versionen (Dispatch 1.71.2 skickar wifi-näten när den ändrats)
                const q = `s=${encodeURIComponent(st.state || '')}&v=${st.config_version || 0}&c=${st.last_cmd || 0}&w=${st.wifi_version || 0}`;
                const r = await this.req('GET', `/api/mottagare/poll?${q}`, { timeout: POLL_TIMEOUT_MS, poll: true });
                if (r.status === 401) {
                    log('Dispatch känner inte igen mottagaren, anmäler den igen');
                    state.set({ token: undefined, receiver_id: undefined, state: undefined, pair_code: undefined, last_cmd: undefined });
                    this.lastError = 'Mottagaren togs bort i Dispatch och anmäler sig igen.';
                    await sleep(1000);
                    continue;
                }
                if (r.status !== 200) throw Object.assign(new Error(r.json.error || `Dispatch svarade ${r.status}.`), { http: true });
                this.lastOkAt = new Date().toISOString(); this.lastError = null; this.backoff = 3000;
                await this.handle(r.json);
            } catch (e) {
                if (this.stopped) return;
                if (!state.get().dispatch_url) continue;
                this.lastError = e.http ? e.message : this.errText(e);
                log(this.lastError);
                await sleep(this.backoff);
                this.backoff = Math.min(60000, this.backoff * 2);
            }
        }
    }
    async handle(j) {
        const before = state.get();
        if (!j || (j.state !== 'pending' && j.state !== 'approved')) return;
        const patch = { state: j.state, name: typeof j.name === 'string' ? j.name.slice(0, 60) : before.name };
        if (j.state === 'pending' && typeof j.pair_code === 'string' && /^[A-Z0-9]{3}-[A-Z0-9]{3}$/.test(j.pair_code)) patch.pair_code = j.pair_code;
        // 0.4.4: koden behövs inte efter godkännandet och visas inte längre
        if (j.state === 'approved') patch.pair_code = undefined;
        const wasApproved = before.state === 'approved';
        let newConfig = null;
        if (j.state === 'approved' && j.config && Number.isSafeInteger(j.config_version) && j.config_version !== before.config_version) {
            // 0.4.4: inställningarna kontrolleras här också; fel värden avvisas och de gamla gäller
            const chk = checkConfig(j.config);
            if (chk.error) log(`inställningarna (version ${j.config_version}) avvisades: ${chk.error}`);
            else { patch.config = chk.config; patch.config_version = j.config_version; newConfig = chk.config; }
        }
        state.set(patch);
        if (j.state === 'approved' && !wasApproved) log('godkänd i Dispatch');
        if (newConfig) { log(`nya inställningar (version ${j.config_version})`); try { await this.onConfig(newConfig); } catch (e) { log('inställningarna kunde inte användas:', e.message); } this.heartbeat(); }
        // 0.6.0: wifi-näten. Versionen sparas även när listan avvisas, annars svarar Dispatch direkt på varje pollning.
        if (j.state === 'approved' && j.wifi && typeof j.wifi === 'object' && Number.isSafeInteger(j.wifi.version) && j.wifi.version !== (state.get().wifi_version || 0)) {
            const chk = checkWifi(j.wifi);
            if (chk.error) { log(`wifi-näten (version ${j.wifi.version}) avvisades: ${chk.error}`); this.wifiError = chk.error; }
            else {
                this.wifiError = null;
                log(`wifi-näten från Dispatch (version ${j.wifi.version}, ${chk.networks.length} nät)`);
                try { if (this.onWifi) await this.onWifi(chk.networks); } catch (e) { log('wifi-näten kunde inte sparas:', e.message); }
            }
            state.set({ wifi_version: j.wifi.version });
            this.heartbeat();
        }
        for (const c of Array.isArray(j.commands) ? j.commands : []) {
            // 0.4.4: bara heltal som id (ett id som 1e308 skulle annars stoppa alla senare kommandon)
            if (!c || !Number.isSafeInteger(c.id) || c.id < 1 || typeof c.cmd !== 'string') continue;
            if (c.id <= (state.get().last_cmd || 0)) continue;
            state.set({ last_cmd: c.id });
            this.onCommand(c);
        }
    }
    // ---------- Rakelradior (0.5.0) ----------
    rakelReady() {
        const s = state.get();
        return !!(this.rakel && this.rakel.enabled && s.dispatch_url && s.token && s.state === 'approved');
    }
    // Radion har skickat något: skickas inom 30 ms (det som kommer under tiden följer med)
    rakelSoon() {
        if (this.rk.timer) return;
        this.rk.timer = setTimeout(() => { this.rk.timer = null; this.rakelSend(); }, 30);
    }
    async rakelSend() {
        if (!this.rakelReady() || this.rk.sending) return;
        this.rk.sending = true;
        try {
            for (;;) {
                // Det som inte kom fram skickas igen med samma nummer, så att Dispatch inte tar emot det två gånger
                if (!this.rk.inflight) {
                    const items = this.rakel.take(RAKEL_POST_MAX);
                    this.rk.inflight = { seq: ++this.rk.seq, items };
                }
                const f = this.rk.inflight;
                const body = { boot: BOOT, seq: f.seq, radios: this.rakel.list(), data: f.items.map(x => ({ key: x.key, b64: x.buf.toString('base64') })) };
                const r = await this.req('POST', '/api/mottagare/rakel', { body, timeout: 15000 });
                if (r.status !== 200) {
                    // 409 = avstängt eller inte godkänd: det som väntar kastas inte, men skickas först när Dispatch tar emot det
                    this.rk.lastError = r.json.error || `Dispatch svarade ${r.status}.`;
                    if (r.status === 400 || r.status === 413) { this.rk.inflight = null; log(`radiornas data avvisades: ${this.rk.lastError}`); }
                    break;
                }
                this.rakel.contact();
                this.rk.lastError = null;
                this.rk.listAt = Date.now();
                this.rk.inflight = null;
                if (!this.rakel.out.length) break;
            }
        } catch (e) {
            // Ingen kontakt: det som skickades ligger kvar i inflight och skickas igen
        } finally {
            this.rk.sending = false;
            if (this.rk.inflight || (this.rakel && this.rakel.out.length)) setTimeout(() => this.rakelSend(), 2000);
        }
    }
    async rakelLoop() {
        while (!this.stopped) {
            if (!this.rakelReady() || !this.rakel.hasRadios()) { await sleep(1000); continue; }
            try {
                const q = `b=${encodeURIComponent(this.rk.boot || '')}&ack=${this.rk.ack}`;
                const r = await this.req('GET', `/api/mottagare/rakel/poll?${q}`, { timeout: POLL_TIMEOUT_MS, rkPoll: true });
                if (r.status !== 200) throw Object.assign(new Error(r.json.error || `Dispatch svarade ${r.status}.`), { http: true });
                this.rakel.contact();
                this.rk.backoff = 2000;
                const j = r.json || {};
                // Dispatch har startat om: numreringen börjar om
                if (typeof j.boot === 'string' && j.boot !== this.rk.boot) { this.rk.boot = j.boot; this.rk.ack = 0; }
                for (const w of Array.isArray(j.writes) ? j.writes : []) {
                    if (!w || !Number.isSafeInteger(w.n) || w.n <= this.rk.ack || typeof w.key !== 'string') continue;
                    this.rk.ack = w.n;
                    if (w.reopen === true) { this.rakel.reopen(w.key); continue; }
                    if (typeof w.b64 !== 'string' || w.b64.length > 400000) continue;
                    await this.rakel.write(w.key, Buffer.from(w.b64, 'base64'));
                }
            } catch (e) {
                if (this.stopped) return;
                await sleep(this.rk.backoff);
                this.rk.backoff = Math.min(10000, this.rk.backoff * 2);
            }
        }
    }
    async heartbeat() {
        const s = state.get();
        if (!s.dispatch_url || !s.token) return;
        try {
            const r = await this.req('POST', '/api/mottagare/status', { body: Object.assign(this.statusFn(), { config_version: s.config_version || 0 }) });
            if (r.status === 200) { this.lastOkAt = new Date().toISOString(); }
        } catch (e) { /* pollningen visar felet */ }
    }
    async commandDone(id, ok, message, result) {
        try { await this.req('POST', `/api/mottagare/commands/${id}/done`, { body: result ? { ok, message, result } : { ok, message } }); return true; } catch (e) { return false; }
    }
    async uploadMessages() {
        const s = state.get();
        if (!this.msgs || this.sendingMsgs || !s.dispatch_url || !s.token || s.state !== 'approved' || !this.msgs.length) return;
        this.sendingMsgs = true;
        try {
            const batch = this.msgs.peek(50);
            const r = await this.req('POST', '/api/mottagare/messages', { body: { messages: batch } });
            if (r.status === 200) { this.msgs.drop(batch.length); if (this.msgs.length) setImmediate(() => this.uploadMessages()); }
            else if (r.status === 400) { this.msgs.drop(batch.length); log(`meddelandena avvisades: ${r.json.error || r.status}`); }
        } catch (e) { /* försöker igen */ }
        finally { this.sendingMsgs = false; }
    }
    async uploadNext() {
        const s = state.get();
        if (this.uploading || !s.dispatch_url || !s.token || s.state !== 'approved') return;
        const item = this.queue.oldest();
        if (!item) return;
        this.uploading = true;
        try {
            const m = item.meta;
            const q = `at=${encodeURIComponent(m.at)}&dur=${m.duration_ms}&freq=${m.freq_hz || 0}&level=${m.level_db === null ? '' : m.level_db}`;
            const r = await this.req('POST', `/api/mottagare/recordings?${q}`, { body: item.wav, headers: { 'content-type': 'audio/wav' }, timeout: 60000 });
            if (r.status === 200) { this.queue.remove(item.id); log(`inspelning skickad (${m.duration_ms} ms)`); setImmediate(() => this.uploadNext()); }
            else if (r.status === 400 || r.status === 413) { this.queue.remove(item.id); log(`inspelningen avvisades: ${r.json.error || r.status}`); }
        } catch (e) { /* försöker igen */ }
        finally { this.uploading = false; }
    }
}

module.exports = { DispatchClient, normalizeUrl, localHost };
