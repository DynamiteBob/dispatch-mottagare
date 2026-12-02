// ============================================================================
// bin/uppdatera.sh med ett lokalt git-repo och en falsk systemctl:
//  - redan senaste versionen: ok, ingen omstart
//  - ny tagg 0.1.1 som startar: byter version, skriver resultatet
//  - ny tagg 0.1.2 som inte startar (skriver aldrig ok-filen): går tillbaka till 0.1.1
//  - (0.3.1) taggarna heter som versionen utan v; en tagg med v och en nyare commit på main utan tagg används inte;
//    0.1.10 är nyare än 0.1.9 (sorteras som versioner); utan taggar: fel, main används inte
//   node test/test_uppdatera.js
// ============================================================================
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let fails = 0;
const check = (n, ok, x) => { console.log((ok ? 'OK   ' : 'FEL  ') + n + (ok || x === undefined ? '' : ' ' + JSON.stringify(x))); if (!ok) fails++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mottagare-upp-'));
const sh = (cmd, cwd) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) });

const sudoers = path.join(tmp, 'sudoers.d', 'dispatch-mottagare'), sbin = path.join(tmp, 'sbin');
const src = path.join(tmp, 'src'), opt = path.join(tmp, 'opt'), st = path.join(tmp, 'state'), run = path.join(tmp, 'run'), units = path.join(tmp, 'units'), bin = path.join(tmp, 'bin');
for (const d of [src, st, run, units, bin, sbin, path.dirname(sudoers)]) fs.mkdirSync(d, { recursive: true });
const ROOT = path.join(__dirname, '..');
function commit(version, tag, noTag, oldStyle) {
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(src, 'systemd'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'bin', 'uppdatera.sh'), path.join(src, 'bin', 'uppdatera.sh'));
    fs.copyFileSync(path.join(ROOT, 'bin', 'dispatch-mottagare'), path.join(src, 'bin', 'dispatch-mottagare'));
    fs.copyFileSync(path.join(ROOT, 'systemd', 'dispatch-mottagare.service'), path.join(src, 'systemd', 'dispatch-mottagare.service'));
    // 0.4.3: sudo-regeln och nmcli-skriptet (oldStyle = en version från före 0.4.3, utan dem)
    for (const f of [['systemd', 'sudoers'], ['bin', 'nmcli-dispatch'], ['bin', 'systemfiler.sh']]) {
        const to = path.join(src, ...f);
        if (oldStyle) { if (fs.existsSync(to)) fs.unlinkSync(to); } else fs.copyFileSync(path.join(ROOT, ...f), to);
    }
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'dispatch-mottagare', version }));
    sh(`git add -A && git commit -qm ${version}${noTag ? '' : ` && git tag ${tag}`}`, src);
}
sh('git init -q -b main', src);
commit('0.1.0', '0.1.0', false, true);
sh(`git clone -q ${src} ${opt} && git -C ${opt} -c advice.detachedHead=false checkout -q 0.1.0`, tmp);
// Falsk systemctl: restart "startar" programmet, som skriver ok-filen med versionen, utom när versionen står i FAKE_BROKEN
fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/bash
echo "$*" >> ${tmp}/systemctl.log
case "$1" in
  restart) V=$(node -p "require('${opt}/package.json').version"); [ "$V" = "\${FAKE_BROKEN:-}" ] || (sleep 1; echo "$V" > ${run}/ok) & ;;
  is-active) exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
const env = Object.assign({}, process.env, { PATH: `${bin}:${process.env.PATH}`, MOTTAGARE_DIR: opt, MOTTAGARE_STATE_DIR: st, MOTTAGARE_RUN_DIR: run,
    MOTTAGARE_UNIT_DIR: units, MOTTAGARE_UPDATE_WAIT_S: '6',
    MOTTAGARE_SUDOERS: sudoers, MOTTAGARE_SBIN: sbin });
const runUpd = (extra) => { try { execFileSync('bash', [path.join(opt, 'bin', 'uppdatera.sh')], { env: Object.assign({}, env, extra || {}), encoding: 'utf8' }); return 0; } catch (e) { return e.status; } };
const res = () => JSON.parse(fs.readFileSync(path.join(st, 'uppdatering.json'), 'utf8'));
const ver = () => JSON.parse(fs.readFileSync(path.join(opt, 'package.json'), 'utf8')).version;
const log = () => { try { return fs.readFileSync(path.join(tmp, 'systemctl.log'), 'utf8'); } catch (e) { return ''; } };

try {
    let code = runUpd();
    check('redan senaste: ok utan omstart', code === 0 && res().ok === true && /Redan senaste versionen \(0\.1\.0\)/.test(res().message) && !/restart/.test(log()), [code, res(), log()]);
    // 0.4.3: resultatfilen skrivs inte genom en symbolisk länk
    const offer = path.join(tmp, 'offer.txt');
    fs.writeFileSync(offer, 'orörd');
    fs.unlinkSync(path.join(st, 'uppdatering.json'));
    fs.symlinkSync(offer, path.join(st, 'uppdatering.json'));
    commit('0.1.1', '0.1.1');
    // Den gamla sudo-regeln läggs tillbaka när mottagaren går tillbaka till en version utan systemd/sudoers
    fs.writeFileSync(sudoers, 'mottagare ALL=(root) NOPASSWD: /usr/bin/nmcli\n');
    code = runUpd({ FAKE_BROKEN: '0.1.1' });
    check('0.4.3: resultatet ersätter länken och skriver inte i filen den pekar på', fs.readFileSync(offer, 'utf8') === 'orörd' && !fs.lstatSync(path.join(st, 'uppdatering.json')).isSymbolicLink(), fs.readFileSync(offer, 'utf8'));
    check('0.4.3: tillbaka till en version utan sudo-regeln: den gamla regeln läggs tillbaka', code === 1 && ver() === '0.1.0' && /\/usr\/bin\/nmcli/.test(fs.readFileSync(sudoers, 'utf8')), [code, ver(), fs.readFileSync(sudoers, 'utf8')]);
    code = runUpd();
    check('0.4.3: sudo-regeln installeras (bara nmcli-skriptet)', /dispatch-mottagare-nmcli/.test(fs.readFileSync(sudoers, 'utf8')) && !/\/usr\/bin\/nmcli/.test(fs.readFileSync(sudoers, 'utf8')) && (fs.statSync(sudoers).mode & 0o777) === 0o440, fs.readFileSync(sudoers, 'utf8'));
    check('0.4.3: nmcli-skriptet länkas', fs.readlinkSync(path.join(sbin, 'dispatch-mottagare-nmcli')) === path.join(opt, 'bin', 'nmcli-dispatch'));
    check('ny version startar: uppdaterad till 0.1.1', code === 0 && ver() === '0.1.1' && res().ok === true && res().from === '0.1.0' && res().to === '0.1.1', [code, res()]);
    check('tjänstfilen kopieras och systemd läses om', fs.existsSync(path.join(units, 'dispatch-mottagare.service')) && /daemon-reload/.test(log()));
    commit('0.1.2', '0.1.2');
    code = runUpd({ FAKE_BROKEN: '0.1.2' });
    check('version som inte startar: tillbaka till 0.1.1', code === 1 && ver() === '0.1.1' && res().ok === false && /0\.1\.2 startade inte/.test(res().message), [code, ver(), res()]);
    // Tagg med v och commit på main utan tagg: används inte
    commit('0.9.0', 'v0.9.0');
    commit('0.9.1', '', true);
    code = runUpd();
    check('tagg med v och main utan tagg används inte (senaste taggen 0.1.2)', code === 0 && ver() === '0.1.2' && res().to === '0.1.2', [code, ver(), res()]);
    // Versionsordning: 0.1.10 efter 0.1.9
    commit('0.1.9', '0.1.9');
    commit('0.1.10', '0.1.10');
    code = runUpd();
    check('0.1.10 är nyare än 0.1.9', code === 0 && ver() === '0.1.10' && res().to === '0.1.10', [code, ver(), res()]);
    // 0.4.5 (M17): en tagg på en annan gren, en lägre version och en tagg med fem siffror installeras inte
    sh('git checkout -q -b sido', src);
    commit('0.2.0', '0.2.0');
    sh('git checkout -q main', src);
    code = runUpd();
    check('0.4.5: en tagg som bara finns på en annan gren installeras inte', code === 0 && ver() === '0.1.10' && /Redan senaste/.test(res().message), [code, ver(), res()]);
    commit('99999.0.0', '99999.0.0');
    code = runUpd();
    check('0.4.5: en tagg med fem siffror räknas inte', code === 0 && ver() === '0.1.10', [code, ver(), res()]);
    commit('0.1.11', '0.1.11');
    code = runUpd();
    check('0.4.5: nästa version på main installeras', code === 0 && ver() === '0.1.11' && res().to === '0.1.11', [code, ver(), res()]);
    // Mottagaren har en nyare version än den senaste taggen på main (till exempel installerad för hand): ingen nedgradering
    sh(`git -C ${opt} -c advice.detachedHead=false checkout -q 0.2.0`, tmp);
    code = runUpd();
    check('0.4.5: en lägre version installeras inte', code === 0 && ver() === '0.2.0' && /Redan senaste versionen \(0\.2\.0\)/.test(res().message), [code, ver(), res()]);
    sh(`git -C ${opt} -c advice.detachedHead=false checkout -q 0.1.11`, tmp);
    // Inga taggar alls: fel, main används inte
    sh(`git -C ${opt} tag -l | xargs -r git -C ${opt} tag -d >/dev/null && git -C ${src} tag -l | xargs -r git -C ${src} tag -d >/dev/null`, tmp);
    code = runUpd();
    check('utan taggar: fel och ingen ändring', code === 1 && ver() === '0.1.11' && res().ok === false && /ingen version att uppdatera till/.test(res().message), [code, ver(), res()]);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(fails ? `\n${fails} FEL` : '\nALLT OK');
process.exit(fails ? 1 : 0);
