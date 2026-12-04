// ============================================================================
// 0.6.0: checkWifi() kontrollerar wifi-näten från Dispatch med samma regler som Dispatchs mottagare.js
//   node test/test_wifi060.js
// ============================================================================
'use strict';
const { checkWifi } = require('../src/config');
let fails = 0;
const check = (n, ok, x) => { console.log((ok ? 'OK   ' : 'FEL  ') + n + (ok || x === undefined ? '' : ' ' + JSON.stringify(x))); if (!ok) fails++; };
const net = (o) => Object.assign({ id: 1, rev: 1, ssid: 'Insats Ljusdal', psk: 'insats-losen-1', security: 'wpa', hidden: false, priority: 51 }, o);

let r = checkWifi({ version: 3, networks: [net(), net({ id: 2, ssid: 'Reserv', security: 'wpa3', hidden: true, priority: 50 })] });
check('två nät godtas', r.networks && r.networks.length === 2 && r.networks[1].security === 'wpa3', r);
check('tom lista godtas', checkWifi({ version: 4, networks: [] }).networks.length === 0);
check('nyckel med 64 hextecken godtas', !!checkWifi({ version: 1, networks: [net({ psk: 'a'.repeat(64) })] }).networks);
check('SSID med å, ä och ö (32 byte) godtas', !!checkWifi({ version: 1, networks: [net({ ssid: 'åäö'.repeat(5) + 'x'.repeat(2) })] }).networks);
const BAD = [
    ['ingen version', { networks: [] }],
    ['networks saknas', { version: 1 }],
    ['för många nät', { version: 1, networks: Array.from({ length: 51 }, (_, i) => net({ id: i + 1 })) }],
    ['kort lösenord', { version: 1, networks: [net({ psk: 'kort' })] }],
    ['lösenord med å', { version: 1, networks: [net({ psk: 'lösenord-123' })] }],
    ['tomt SSID', { version: 1, networks: [net({ ssid: '' })] }],
    ['SSID över 32 byte', { version: 1, networks: [net({ ssid: 'å'.repeat(17) })] }],
    ['SSID med radbrytning', { version: 1, networks: [net({ ssid: 'a\nb' })] }],
    ['okänd säkerhet', { version: 1, networks: [net({ security: 'eap' })] }],
    ['hidden som text', { version: 1, networks: [net({ hidden: 'yes' })] }],
    ['prioritet över 999', { version: 1, networks: [net({ priority: 1000 })] }],
    ['id som decimaltal', { version: 1, networks: [net({ id: 1.5 })] }],
    ['samma id två gånger', { version: 1, networks: [net(), net()] }]
];
for (const [n, x] of BAD) check(`avvisas: ${n}`, !!checkWifi(x).error, checkWifi(x));
console.log(fails ? `\n${fails} FEL` : '\nALLT OK');
process.exit(fails ? 1 : 0);
