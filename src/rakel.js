// ============================================================================
// Rakelradior på mottagaren (0.5.0, kräver Dispatch 1.70.1)
//
// En Sepura som ansluts till mottagarens USB (cdc_acm, /dev/ttyACMn) kopplas till Dispatch. Mottagaren tolkar ingenting:
// den skickar radions bytes till Dispatch och skriver det Dispatch skickar till radion. All PEI-logik (AT-kommandon, SDS,
// kvitton, talgrupper) finns i Dispatch (pei.js). Mottagaren äger porten.
//  - Radiorna hittas i /sys/class/tty: en tty vars USB-enhet har Sepura som tillverkare eller produkt. Nyckeln är USB-serienumret
//    (s:<serienummer>), annars USB-enheten (u:1-1.3, 0.6.1; förut portens namn p:ttyACM0, som ändras när radion får ett annat
//    portnummer). Har radion flera portar används den första. Serieporten för J3 (config.serial_port) används aldrig.
//  - Porten öppnas i rått läge (tty.ReadStream med setRawMode) och icke-blockerande, som i Dispatch.
//  - gen ökar varje gång porten öppnas igen och när profilerna har återställts. Dispatch startar då om sessionen
//    (startkommandona skickas igen).
//  - Profilerna: Dispatch skickar AT+CTSP=1,… (bara till Dispatch) eller 2,… (både radion och Dispatch). Har mottagaren inte haft
//    kontakt med Dispatch på RESTORE_MS (2 min) skrivs AT+CTSP=0,<l1>,<l2> för varje sådan tjänst, så att SDS och status visas i
//    radion igen. Svaren på de kommandona skickas inte till Dispatch.
//    Tjänsterna sparas (state.json, rakel_profiles), så att de återställs även när mottagaren startat om medan Dispatch inte nåddes.
//  - Det radion skickar medan Dispatch inte nås sparas (högst BUF_MAX byte, de äldsta kastas) och skickas när kontakten är tillbaka.
// MOTTAGARE_RAKEL_SYSFS, MOTTAGARE_RAKEL_DEVDIR, MOTTAGARE_RAKEL_SCAN_MS och MOTTAGARE_RAKEL_RESTORE_MS byts i testerna.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const tty = require('tty');
const log = require('./log')('RAKEL');

const SYSFS = process.env.MOTTAGARE_RAKEL_SYSFS || '/sys/class/tty';
const DEVDIR = process.env.MOTTAGARE_RAKEL_DEVDIR || '/dev';
const SCAN_MS = parseInt(process.env.MOTTAGARE_RAKEL_SCAN_MS, 10) || 5000;
const RESTORE_MS = parseInt(process.env.MOTTAGARE_RAKEL_RESTORE_MS, 10) || 120000;
const RESTORE_GAP_MS = 250;
const BUF_MAX = 512 * 1024;
const MAX_RADIOS = 8;

const readAttr = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch (e) { return ''; } };
const cleanKey = (s) => String(s || '').replace(/[^A-Za-z0-9_.:+-]/g, '').slice(0, 60);

// Sepura-radiorna som finns nu: [{ key, name, path, serial, product, manufacturer }]
function listSepura(exclude) {
    let names = [];
    try { names = fs.readdirSync(SYSFS).filter(n => /^tty(ACM|USB)\d{1,2}$/.test(n)); } catch (e) { return []; }
    const out = [];
    for (const name of names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
        let usb = '';
        try { usb = path.dirname(fs.realpathSync(path.join(SYSFS, name, 'device'))); } catch (e) { continue; }
        const manufacturer = readAttr(usb, 'manufacturer'), product = readAttr(usb, 'product'), serial = readAttr(usb, 'serial');
        if (!/sepura/i.test(`${manufacturer} ${product}`)) continue;
        const p = path.join(DEVDIR, name);
        if (exclude && exclude.has(p)) continue;
        const dev = cleanKey(path.basename(usb));
        const key = serial && cleanKey(serial) ? `s:${cleanKey(serial)}` : dev ? `u:${dev}` : `p:${name}`;
        if (out.some(x => x.key === key)) continue;   // flera gränssnitt i samma radio: det första används
        out.push({ key, name, path: p, serial: cleanKey(serial), product: product.slice(0, 40), manufacturer: manufacturer.slice(0, 40) });
    }
    return out.slice(0, MAX_RADIOS);
}

class Rakel {
    // onData() anropas när det finns något att skicka till Dispatch, onList() när listan över radior ändrats
    // loadProfiles()/saveProfiles(obj): de sparade tjänsterna per radio ({ nyckel: { 'l1,l2': profil } })
    constructor({ onData, onList, loadProfiles, saveProfiles }) {
        this.onData = onData || (() => {});
        this.onList = onList || (() => {});
        this.saveProfiles = saveProfiles || (() => {});
        this.saved = (loadProfiles && loadProfiles()) || {};
        this.enabled = false;
        this.exclude = new Set();
        this.ports = new Map();      // nyckel -> { key, name, path, serial, product, manufacturer, rs, wfd, open, error, gen, profiles, quietUntil }
        this.gens = new Map();       // nyckel -> gen (finns kvar när radion dras ur)
        this.out = [];               // [{ key, buf }] till Dispatch
        this.outBytes = 0;
        this.dropped = 0;
        this.contactAt = Date.now(); // senaste lyckade kontakten med Dispatch (från början räknas starten)
        this.restoredAt = null;
        this.restoring = false;
        this.timer = null;
    }
    apply(config) {
        const c = config || {};
        const on = c.rakel !== false;
        this.exclude = new Set(c.source === 'serial' && c.serial_port ? [c.serial_port] : []);
        if (on && !this.enabled) {
            this.enabled = true;
            log('Rakelradior på USB är påslaget');
            this.scan();
            this.timer = setInterval(() => { this.scan(); this.tick(); }, SCAN_MS);
        } else if (!on && this.enabled) {
            this.enabled = false;
            clearInterval(this.timer); this.timer = null;
            for (const k of [...this.ports.keys()]) this.drop(k);
            this.out = []; this.outBytes = 0;
            log('Rakelradior på USB är avstängt');
            this.onList();
        } else if (on) this.scan();
    }
    hasRadios() { return this.enabled && this.ports.size > 0; }
    list() {
        return [...this.ports.values()].map(p => ({ key: p.key, port: p.name, serial: p.serial, product: p.product, manufacturer: p.manufacturer,
                                                    open: !!p.rs, error: p.error || null, gen: p.gen, restored: !!p.restoredFlag }));
    }
    status() {
        return { enabled: this.enabled, buffered: this.outBytes, dropped: this.dropped, restored_at: this.restoredAt,
                 contact_at: new Date(this.contactAt).toISOString(), radios: this.list().map(x => ({ key: x.key, port: x.port, product: x.product, open: x.open, error: x.error })) };
    }
    scan() {
        if (!this.enabled) return;
        const now = listSepura(this.exclude);
        let changed = false;
        for (const x of now) {
            const p = this.ports.get(x.key);
            if (!p) {
                // 0.6.1: profilerna som sparats med den gamla nyckeln (p:ttyACM0) följer med till den nya
                const oldKey = `p:${x.name}`;
                if (x.key !== oldKey && !this.saved[x.key] && this.saved[oldKey]) { this.saved[x.key] = this.saved[oldKey]; delete this.saved[oldKey]; }
                const prof = new Map(Object.entries(this.saved[x.key] || {}).filter(([k, v]) => /^\d{1,3},\d{1,3}$/.test(k) && Number.isInteger(v) && v > 0));
                this.ports.set(x.key, Object.assign({}, x, { rs: null, wfd: null, error: null, gen: this.gens.get(x.key) || 0, profiles: prof, quietUntil: 0 }));
                this.openPort(x.key);
                changed = true;
            }
            else {
                if (p.path !== x.path) { this.closePort(x.key); Object.assign(p, x); changed = true; }
                if (!p.rs) { this.openPort(x.key); changed = true; }
            }
        }
        for (const k of [...this.ports.keys()]) if (!now.some(x => x.key === k)) { this.drop(k); changed = true; }
        if (changed) this.onList();
    }
    drop(key) {
        this.closePort(key);
        this.ports.delete(key);
        log(`radion ${key} är inte längre ansluten`);
    }
    openPort(key) {
        const p = this.ports.get(key);
        if (!p || p.rs) return;
        let rfd = null;
        try {
            const flags = fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK;
            rfd = fs.openSync(p.path, flags);
            p.wfd = fs.openSync(p.path, flags);
            p.rs = new tty.ReadStream(rfd);
            p.rs.setRawMode(true);
        } catch (e) {
            if (p.rs) { try { p.rs.destroy(); } catch (x) { /* */ } } else if (rfd !== null) { try { fs.closeSync(rfd); } catch (x) { /* */ } }
            if (p.wfd !== null) { try { fs.closeSync(p.wfd); } catch (x) { /* */ } }
            p.rs = null; p.wfd = null;
            const msg = e.code === 'EACCES' || e.code === 'EPERM' ? `Ingen behörighet till ${p.path} (användaren mottagare ska vara med i gruppen dialout).` : `${p.path} kunde inte öppnas (${e.code || e.message}).`;
            if (p.error !== msg) log(msg);
            p.error = msg;
            return;
        }
        p.error = null;
        p.gen = (this.gens.get(key) || 0) + 1;
        this.gens.set(key, p.gen);
        p.restoredFlag = false;
        const mine = p.rs;
        mine.on('data', (chunk) => this.push(key, chunk));
        const lost = (why) => {
            if (p.rs !== mine) return;
            log(`porten ${p.path} stängdes${why ? ` (${why})` : ''}`);
            this.closePort(key);
            this.onList();
        };
        mine.on('error', (e) => lost(e.code || e.message));
        mine.on('end', () => lost(''));
        log(`radion ${key} på ${p.path}${p.product ? ` (${p.product})` : ''} är öppen`);
    }
    closePort(key) {
        const p = this.ports.get(key);
        if (!p) return;
        if (p.rs) { const old = p.rs; p.rs = null; old.removeAllListeners(); old.on('error', () => {}); try { old.destroy(); } catch (e) { /* */ } }
        if (p.wfd !== null) { try { fs.closeSync(p.wfd); } catch (e) { /* */ } p.wfd = null; }
    }
    // Dispatch ber om att porten öppnas igen (radion svarade inte)
    reopen(key) {
        const p = this.ports.get(key);
        if (!p) return;
        log(`Dispatch ber om att porten för ${key} öppnas igen`);
        this.closePort(key);
        this.openPort(key);
        this.onList();
    }
    push(key, chunk) {
        const p = this.ports.get(key);
        if (!p || Date.now() < p.quietUntil) return;   // svaren på mottagarens egna kommandon skickas inte
        const last = this.out[this.out.length - 1];
        if (last && last.key === key && last.buf.length < 32768) last.buf = Buffer.concat([last.buf, chunk]);
        else this.out.push({ key, buf: Buffer.from(chunk) });
        this.outBytes += chunk.length;
        while (this.outBytes > BUF_MAX && this.out.length) {
            const x = this.out.shift();
            this.outBytes -= x.buf.length;
            this.dropped += x.buf.length;
        }
        this.onData();
    }
    // Högst max byte till Dispatch. Ger [{ key, buf }]; det som inte kom fram läggs tillbaka med giveBack().
    take(max) {
        const got = [];
        let n = 0;
        while (this.out.length && (n === 0 || n + this.out[0].buf.length <= max)) {
            const x = this.out.shift();
            this.outBytes -= x.buf.length;
            n += x.buf.length;
            got.push(x);
        }
        return got;
    }
    giveBack(items) {
        for (let i = items.length - 1; i >= 0; i--) { this.out.unshift(items[i]); this.outBytes += items[i].buf.length; }
    }
    write(key, buf) {
        const p = this.ports.get(key);
        if (!p || p.wfd === null) return Promise.resolve(false);
        this.noteProfiles(p, buf);
        return new Promise((ok) => {
            let off = 0, tries = 0;
            const step = () => fs.write(p.wfd, buf, off, buf.length - off, null, (e, n) => {
                if (e && e.code === 'EAGAIN' && tries++ < 50) return setTimeout(step, 20);
                if (e) { log(`kunde inte skriva till ${p.path} (${e.code})`); return ok(false); }
                off += n;
                if (off < buf.length) return step();
                ok(true);
            });
            step();
        });
    }
    // Tjänsterna som Dispatch har registrerat (AT+CTSP=<profil>,<l1>,<l2>). Profil 0 tas bort ur listan.
    noteProfiles(p, buf) {
        const s = buf.toString('latin1');
        const re = /AT\+CTSP=(\d),(\d{1,3}),(\d{1,3})/gi;
        let m, changed = false;
        while ((m = re.exec(s))) {
            const k = `${m[2]},${m[3]}`;
            const before = p.profiles.get(k);
            if (m[1] === '0') p.profiles.delete(k); else p.profiles.set(k, Number(m[1]));
            if (before !== p.profiles.get(k)) changed = true;
        }
        if (changed) this.storeProfiles(p);
    }
    storeProfiles(p) {
        if (p.profiles.size) this.saved[p.key] = Object.fromEntries(p.profiles); else delete this.saved[p.key];
        try { this.saveProfiles(Object.assign({}, this.saved)); } catch (e) { log('tjänsterna kunde inte sparas:', e.message); }
    }
    // Kontakt med Dispatch (en lyckad sändning eller hämtning)
    contact() {
        this.contactAt = Date.now();
    }
    tick() {
        if (!this.enabled || this.restoring || Date.now() - this.contactAt < RESTORE_MS) return;
        const todo = [...this.ports.values()].filter(p => p.rs && p.profiles.size);
        if (todo.length) this.restore(todo).catch(e => log('återställningen misslyckades:', e.message));
    }
    async restore(list) {
        this.restoring = true;
        try {
            for (const p of list) {
                const services = [...p.profiles.keys()];
                log(`ingen kontakt med Dispatch på ${Math.round(RESTORE_MS / 1000)} s: ${p.key} visar SDS i radion igen (${services.length} tjänster)`);
                p.quietUntil = Date.now() + services.length * RESTORE_GAP_MS + 2000;
                for (const k of services) {
                    await this.write(p.key, Buffer.from(`AT+CTSP=0,${k}\r`, 'latin1'));
                    await new Promise(r => setTimeout(r, RESTORE_GAP_MS));
                }
                p.quietUntil = Date.now() + 2000;
                p.profiles.clear();
                this.storeProfiles(p);
                p.gen = (this.gens.get(p.key) || 0) + 1;
                this.gens.set(p.key, p.gen);
                p.restoredFlag = true;
            }
            this.restoredAt = new Date().toISOString();
            this.onList();
        } finally { this.restoring = false; }
    }
    shutdown() {
        clearInterval(this.timer); this.timer = null;
        for (const k of [...this.ports.keys()]) this.closePort(k);
    }
}

module.exports = { Rakel, listSepura };
