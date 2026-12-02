// 0.4.4 (säkerhetsgranskningen M16, L69, L70, L71):
//  - formulären på inställningssidan tar inte emot anrop från andra webbplatser (Origin, Sec-Fetch-Site)
//  - http bara för adresser i det lokala nätet
//  - inställningar och kommandon från Dispatch kontrolleras: fel värden avvisas, ett id som inte är ett heltal stoppar inget
//  - koden tas bort när mottagaren är godkänd
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mottagare-044-'));
process.env.MOTTAGARE_STATE_DIR = dir;
process.env.MOTTAGARE_PORTAL_PORT = '8193';
process.env.MOTTAGARE_PORTAL_OPEN = '1';
const { createPortal } = require('../src/portal');
const { DispatchClient, normalizeUrl } = require('../src/dispatch');
const { checkConfig } = require('../src/config');
const state = require('../src/state');
let fails = 0;
const check = (n, ok, x) => { console.log((ok ? 'OK   ' : 'FEL  ') + n + (ok || x === undefined ? '' : ' ' + JSON.stringify(x))); if (!ok) fails++; };

(async () => {
    try {
        // ---------- L70 ----------
        check('L70: http till en adress på internet avvisas', normalizeUrl('http://dispatch.exempel.se') === null);
        check('L70: https går', normalizeUrl('dispatch.exempel.se/') === 'https://dispatch.exempel.se');
        check('L70: http till privat IP, localhost och .local går', normalizeUrl('http://192.168.1.20:8088') === 'http://192.168.1.20:8088'
            && normalizeUrl('http://10.0.0.5') === 'http://10.0.0.5' && normalizeUrl('http://127.0.0.1:9000') === 'http://127.0.0.1:9000'
            && normalizeUrl('http://nas.local:8088') === 'http://nas.local:8088' && normalizeUrl('http://172.20.0.2') === 'http://172.20.0.2');
        check('L70: http till 172.32.x och 8.8.8.8 avvisas', normalizeUrl('http://172.32.0.1') === null && normalizeUrl('http://8.8.8.8') === null);

        // ---------- L71 ----------
        check('L71: Dispatchs inställningar godtas', !checkConfig({ freq_hz: 0, gain: 40.2, rx_mode: 'iq', cal_db: 0, source: 'sdr', serial_port: '', serial_baud: 4800, ppm: 0,
            squelch_db: 10, record: true, decode: true, record_max_s: 30, device: '', hotspot_psk: '' }).error);
        const calls = [];
        const c = new DispatchClient({ version: '0.4.4', hwId: 'x', onConfig: async (cf) => calls.push(['config', cf]), onCommand: (cmd) => calls.push(['cmd', cmd.id]) });
        c.heartbeat = () => {};
        state.set({ dispatch_url: 'https://dispatch.exempel.se', token: 't', state: 'pending', pair_code: 'K7F-29Q', config: { record_max_s: 30 }, config_version: 1 });
        await c.handle({ state: 'approved', config: { hotspot_psk: 'x', record_max_s: 1e9 }, config_version: 9, commands: [{ id: 1e308, cmd: 'noop' }, { id: 1.5, cmd: 'noop' }] });
        let s = state.get();
        check('L71: fel värden i inställningarna sparas inte', s.config_version === 1 && s.config.record_max_s === 30 && !calls.some(x => x[0] === 'config'), s);
        check('L71: ett id som inte är ett heltal körs inte och sparas inte', !calls.some(x => x[0] === 'cmd') && !s.last_cmd, s.last_cmd);
        check('M16: koden tas bort när mottagaren är godkänd', s.state === 'approved' && s.pair_code === undefined, s.pair_code);
        await c.handle({ state: 'approved', config: { record_max_s: 60, unknown: 'x' }, config_version: 10, commands: [{ id: 5, cmd: 'noop' }] });
        s = state.get();
        check('L71: senare kommandon körs', calls.some(x => x[0] === 'cmd' && x[1] === 5) && s.last_cmd === 5);
        check('L71: rätt inställningar godtas, okända fält tas bort', s.config_version === 10 && s.config.record_max_s === 60 && !('unknown' in s.config), s.config);
        const { Squelch } = require('../src/squelch');
        if (Squelch) {
            const q = new Squelch({ rate: 24000, config: { record_max_s: 1e9 } });
            check('L71: squelchen spelar in högst 60 s', q.maxSamples === 60 * 24000, q.maxSamples);
        }

        // ---------- L69 ----------
        let urlSet = null;
        const net = { touch() {}, info: () => ({ eth: false, hotspot: true, wifi: null, ssid: 'Dispatch-mottagare-AB12', networks: [], message: null }), savedNetworks: async () => [] };
        const dispatch = { info: () => ({ url: '', state: null }), setUrl(u) { urlSet = u; } };
        const srv = createPortal({ version: '0.4.4', hwId: 'abc', net, dispatch, sdr: { status: () => ({ state: 'off' }) }, stateGet: () => ({}) });
        await new Promise(r => setTimeout(r, 200));
        const post = (headers) => fetch('http://127.0.0.1:8193/dispatch', { method: 'POST', redirect: 'manual',
            headers: Object.assign({ 'content-type': 'application/x-www-form-urlencoded' }, headers || {}), body: 'url=https://ond.example' });
        let r = await post({ origin: 'https://ond.example' });
        check('L69: formulär från en annan webbplats (Origin) stoppas', r.status === 403 && urlSet === null, r.status);
        r = await post({ 'sec-fetch-site': 'cross-site' });
        check('L69: formulär med Sec-Fetch-Site cross-site stoppas', r.status === 403 && urlSet === null, r.status);
        r = await post({ origin: 'http://127.0.0.1:8193', 'sec-fetch-site': 'same-origin' });
        check('L69: formulär från sidan själv går', r.status === 303 && urlSet === 'https://ond.example', r.status);
        urlSet = null;
        r = await post();
        check('L69: utan Origin går det (äldre webbläsare)', r.status === 303 && urlSet === 'https://ond.example');
        urlSet = null;
        r = await fetch('http://127.0.0.1:8193/dispatch', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'url=http://dispatch.exempel.se' });
        check('L70: http-adress på internet sparas inte från sidan', urlSet === null);
        srv.close();
    } catch (e) { check('inget undantag', false, e.stack); }
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(fails ? `\n${fails} FEL` : '\nALLT OK');
    process.exit(fails ? 1 : 0);
})();
