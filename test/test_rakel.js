// ============================================================================
// Test av src/rakel.js (0.5.0): Rakelradior på USB, utan Dispatch.
//  - en Sepura i en fejkad /sys/class/tty hittas (nyckeln är serienumret), andra tillverkare och J3-porten hoppas över
//  - det radion skickar kommer till take(), det som skrivs når radion, gen ökar när porten öppnas igen
//  - AT+CTSP från Dispatch sparas, och utan kontakt med Dispatch skrivs AT+CTSP=0,… för varje tjänst (svaren skickas inte vidare)
//  - bufferten har ett tak (de äldsta kastas)
// Radion är en pseudoterminal (python3) som skriver allt den får till en fil och svarar OK.
//   node test/test_rakel.js
// ============================================================================
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mottagare-rakel-'));
const SYS = path.join(tmp, 'sys'), DEV = path.join(tmp, 'dev'), USB = path.join(tmp, 'usb');
[SYS, DEV, USB].forEach(d => fs.mkdirSync(d));
process.env.MOTTAGARE_RAKEL_SYSFS = SYS;
process.env.MOTTAGARE_RAKEL_DEVDIR = DEV;
process.env.MOTTAGARE_RAKEL_SCAN_MS = '200';
process.env.MOTTAGARE_RAKEL_RESTORE_MS = '800';
const { Rakel, listSepura } = require('../src/rakel');

let fails = 0;
const check = (n, ok, x) => { console.log((ok ? 'OK   ' : 'FEL  ') + n + (ok || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); if (!ok) fails++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const end = Date.now() + (ms || 5000); for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } }

const PY = `
import os, pty, select, sys, tty
m, s = pty.openpty()
tty.setraw(s)
print(os.ttyname(s), flush=True)
log = open(sys.argv[1], 'ab', buffering=0)
buf = b''
while True:
    r, _, _ = select.select([m, sys.stdin], [], [])
    if sys.stdin in r:
        line = sys.stdin.readline()
        if not line: break
        os.write(m, line.rstrip('\\n').encode('latin1') + b'\\r\\n')
    if m in r:
        d = os.read(m, 4096)
        log.write(d)
        buf += d
        while b'\\r' in buf:
            cmd, buf = buf.split(b'\\r', 1)
            if cmd.strip(): os.write(m, b'\\r\\nOK\\r\\n')
`;
function fakeRadio(logFile) {
    return new Promise((ok) => {
        const p = spawn('python3', ['-c', PY, logFile], { stdio: ['pipe', 'pipe', 'inherit'] });
        p.stdout.once('data', (d) => ok({ proc: p, device: d.toString().trim(), say: (l) => p.stdin.write(l + '\n') }));
    });
}
function plug(name, target, manufacturer, serial) {
    const dev = path.join(USB, `${name}-dev`), intf = path.join(dev, '1-1:1.0');
    fs.mkdirSync(intf, { recursive: true });
    fs.writeFileSync(path.join(dev, 'manufacturer'), manufacturer + '\n');
    fs.writeFileSync(path.join(dev, 'product'), 'SC21\n');
    if (serial) fs.writeFileSync(path.join(dev, 'serial'), serial + '\n');
    fs.mkdirSync(path.join(SYS, name));
    fs.symlinkSync(intf, path.join(SYS, name, 'device'));
    fs.symlinkSync(target, path.join(DEV, name));
}
const logOf = (f) => { try { return fs.readFileSync(f, 'latin1'); } catch (e) { return ''; } };

(async () => {
    const LOG = path.join(tmp, 'radio.log');
    const radio = await fakeRadio(LOG);
    const other = await fakeRadio(path.join(tmp, 'other.log'));
    const j3 = await fakeRadio(path.join(tmp, 'j3.log'));
    plug('ttyACM0', radio.device, 'Sepura', 'SEP123');
    plug('ttyACM1', other.device, 'Annan', 'X1');
    plug('ttyACM2', j3.device, 'Sepura', '');
    let lists = 0, datas = 0;
    const rk = new Rakel({ onData: () => datas++, onList: () => lists++ });
    try {
        const found = listSepura(new Set([path.join(DEV, 'ttyACM2')]));
        check('bara Sepura, J3-porten hoppas över, nyckeln är serienumret', found.length === 1 && found[0].key === 's:SEP123', found);
        rk.apply({ rakel: true, source: 'serial', serial_port: path.join(DEV, 'ttyACM2') });
        check('radion öppnas', !!(await until(() => rk.list().length === 1 && rk.list()[0].open)), rk.list());
        const gen1 = rk.list()[0].gen;
        check('listan har port, produkt och gen', rk.list()[0].port === 'ttyACM0' && rk.list()[0].product === 'SC21' && gen1 === 1 && lists > 0, rk.list());

        // Dispatch skriver: startkommandona sparas, radion svarar, svaret kommer till take()
        await rk.write('s:SEP123', Buffer.from('AT+CTSP=1,3,130\r', 'latin1'));
        await rk.write('s:SEP123', Buffer.from('AT+CTSP=2,3,210\rAT+CTSP=1,2,20\r', 'latin1'));
        check('det som skrivs når radion', !!(await until(() => /AT\+CTSP=1,2,20/.test(logOf(LOG)))), logOf(LOG));
        await until(() => datas > 0);
        await sleep(200);
        const got = rk.take(100000);
        const text = Buffer.concat(got.map(x => x.buf)).toString('latin1');
        check('radions svar kommer till Dispatch', got.every(x => x.key === 's:SEP123') && (text.match(/OK/g) || []).length === 3, text);
        rk.contact();

        // Återställning: ingen kontakt på 0,8 s
        const before = logOf(LOG).length;
        rk.out = []; rk.outBytes = 0;
        await sleep(900);
        rk.tick();
        check('utan kontakt med Dispatch: AT+CTSP=0 för varje tjänst', !!(await until(() => ['AT+CTSP=0,3,130', 'AT+CTSP=0,3,210', 'AT+CTSP=0,2,20'].every(c => logOf(LOG).slice(before).includes(c)), 4000)), logOf(LOG).slice(before));
        await until(() => rk.restoredAt);
        await sleep(300);
        check('svaren på mottagarens egna kommandon skickas inte till Dispatch', rk.out.length === 0, rk.out.map(x => x.buf.toString('latin1')));
        const l = rk.list()[0];
        check('gen ökar och restored är satt', l.gen === gen1 + 1 && l.restored === true && !!rk.status().restored_at, l);
        const n = logOf(LOG).length;
        rk.tick();
        await sleep(400);
        check('ingen ny återställning när profilerna redan är återställda', logOf(LOG).length === n);
        await sleep(2200);
        radio.say('+CTSDSR: 12,7201504,0,7101007,0,48');
        check('efter tystnaden skickas det radion säger igen', !!(await until(() => rk.out.some(x => /CTSDSR/.test(x.buf.toString('latin1'))), 3000)));

        // Dispatch ber om att porten öppnas igen
        const g = rk.list()[0].gen;
        rk.reopen('s:SEP123');
        check('porten öppnas igen och gen ökar', rk.list()[0].open && rk.list()[0].gen === g + 1, rk.list());

        // Tak för bufferten
        rk.out = []; rk.outBytes = 0;
        for (let i = 0; i < 20; i++) rk.push('s:SEP123', Buffer.alloc(40000, 65));
        check('bufferten har ett tak och de äldsta kastas', rk.outBytes <= 512 * 1024 && rk.dropped > 0, { bytes: rk.outBytes, dropped: rk.dropped });
        const part = rk.take(96 * 1024);
        check('take ger högst det som ryms', part.reduce((s, x) => s + x.buf.length, 0) <= 96 * 1024 && part.length >= 1);
        rk.giveBack(part);
        check('giveBack lägger tillbaka först', rk.out[0] === part[0]);

        // Radion dras ur
        fs.rmSync(path.join(SYS, 'ttyACM0'), { recursive: true });
        fs.rmSync(path.join(DEV, 'ttyACM0'));
        check('radion dras ur: borta ur listan', !!(await until(() => rk.list().length === 0, 3000)), rk.list());

        // Avstängt
        rk.apply({ rakel: false });
        check('avstängt: inga radior och inget i bufferten', !rk.enabled && rk.list().length === 0 && rk.out.length === 0);

        // De sparade tjänsterna gäller efter en omstart av programmet (Dispatch nås inte)
        let saved = null;
        const LOG2 = path.join(tmp, 'radio2.log');
        const r2 = await fakeRadio(LOG2);
        plug('ttyACM3', r2.device, 'Sepura', 'SEP456');
        const rk2 = new Rakel({ loadProfiles: () => ({ 's:SEP456': { '3,130': 1, '2,20': 1 } }), saveProfiles: (o) => { saved = o; } });
        rk2.apply({ rakel: true });
        await until(() => rk2.list().length === 1 && rk2.list()[0].open);
        rk2.contactAt = Date.now() - 5000;
        rk2.tick();
        check('efter en omstart: de sparade tjänsterna återställs', !!(await until(() => /AT\+CTSP=0,3,130/.test(logOf(LOG2)) && /AT\+CTSP=0,2,20/.test(logOf(LOG2)), 3000)), logOf(LOG2));
        await until(() => rk2.restoredAt);
        check('de sparade tjänsterna töms efter återställningen', saved && !saved['s:SEP456'], saved);
        await rk2.write('s:SEP456', Buffer.from('AT+CTSP=1,3,137\r', 'latin1'));
        check('en ny tjänst sparas', saved && saved['s:SEP456'] && saved['s:SEP456']['3,137'] === 1, saved);
        rk2.shutdown();
        r2.proc.kill();

        // 0.6.1: en radio utan serienummer känns igen på USB-enheten, och har den två portar används bara den första
        const r3 = await fakeRadio(path.join(tmp, 'radio3.log'));
        const d3 = path.join(USB, '1-1.3');
        for (const [tty, intfName] of [['ttyACM4', '1-1.3:2.0'], ['ttyACM5', '1-1.3:2.2']]) {
            fs.mkdirSync(path.join(d3, intfName), { recursive: true });
            fs.mkdirSync(path.join(SYS, tty));
            fs.symlinkSync(path.join(d3, intfName), path.join(SYS, tty, 'device'));
            fs.symlinkSync(r3.device, path.join(DEV, tty));
        }
        fs.writeFileSync(path.join(d3, 'manufacturer'), 'Sepura\n');
        fs.writeFileSync(path.join(d3, 'product'), 'SC21\n');
        const f3 = listSepura(new Set()).filter(x => /ttyACM[45]/.test(x.name));
        check('0.6.1: utan serienummer är nyckeln USB-enheten, och två portar blir en radio', f3.length === 1 && f3[0].key === 'u:1-1.3' && f3[0].name === 'ttyACM4', f3);
        let saved3 = null;
        const rk3 = new Rakel({ loadProfiles: () => ({ 'p:ttyACM4': { '3,130': 1 } }), saveProfiles: (o) => { saved3 = o; } });
        rk3.apply({ rakel: true });
        await until(() => rk3.list().some(x => x.key === 'u:1-1.3' && x.open));
        await rk3.write('u:1-1.3', Buffer.from('AT+CTSP=1,3,137\r', 'latin1'));
        check('0.6.1: profilerna med den gamla nyckeln (p:ttyACM4) följer med', saved3 && saved3['u:1-1.3'] && saved3['u:1-1.3']['3,130'] === 1 && saved3['u:1-1.3']['3,137'] === 1 && !saved3['p:ttyACM4'], saved3);
        rk3.shutdown();
        r3.proc.kill();
    } catch (e) {
        check('inget undantag', false, e.stack);
    } finally {
        rk.shutdown();
        for (const p of [radio, other, j3]) p.proc.kill();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log(fails ? `\n${fails} FEL` : '\nALLT OK');
    process.exit(fails ? 1 : 0);
})();
