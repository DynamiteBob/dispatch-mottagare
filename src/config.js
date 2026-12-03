// ============================================================================
// Kontroll av inställningarna från Dispatch (0.4.4)
//
// Samma regler som cleanConfig() i Dispatch (mottagare.js). Mottagaren litar inte på att servern på Dispatch-adressen
// skickar rimliga värden: ett fält med fel typ eller utanför gränserna gör att hela inställningen avvisas, och mottagaren
// fortsätter med de inställningar den hade. Okända fält tas bort.
// ============================================================================
'use strict';

const MIN_GAIN = 0.9;
const SERIAL_BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

const RULES = {
    freq_hz: (v) => isNum(v) && (v === 0 || (v >= 24e6 && v <= 1766e6)),
    gain: (v) => v === 'auto' || (isNum(v) && v >= MIN_GAIN && v <= 50),
    rx_mode: (v) => v === 'iq' || v === 'fm',
    cal_db: (v) => isNum(v) && v >= -50 && v <= 50,
    source: (v) => v === 'sdr' || v === 'serial',
    serial_port: (v) => typeof v === 'string' && (v === '' || (/^\/[A-Za-z0-9_.:+\/-]{1,200}$/.test(v) && !v.includes('..'))),
    serial_baud: (v) => SERIAL_BAUDS.includes(v),
    ppm: (v) => Number.isInteger(v) && v >= -200 && v <= 200,
    squelch_db: (v) => isNum(v) && v >= 3 && v <= 40,
    record: (v) => typeof v === 'boolean',
    decode: (v) => typeof v === 'boolean',
    rakel: (v) => typeof v === 'boolean',   // 0.5.0
    record_max_s: (v) => Number.isInteger(v) && v >= 5 && v <= 60,
    device: (v) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{0,32}$/.test(v),
    hotspot_psk: (v) => typeof v === 'string' && (v === '' || /^[\x20-\x7e]{8,63}$/.test(v))
};

// Ger { config } med bara kända fält, eller { error } med fälten som inte godtogs
function checkConfig(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'inställningarna är inte ett objekt' };
    const out = {};
    const bad = [];
    for (const k of Object.keys(RULES)) {
        if (!Object.prototype.hasOwnProperty.call(input, k)) continue;
        if (RULES[k](input[k])) out[k] = input[k];
        else bad.push(k);
    }
    return bad.length ? { error: `fel värde i ${bad.join(', ')}` } : { config: out };
}

module.exports = { checkConfig };
