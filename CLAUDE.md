# CLAUDE.md – Dispatch-mottagare

Instruktioner för Claude. Svara alltid på svenska. Ägaren och arbetsgången är desamma som för Dispatch
(repot `DynamiteBob/dispatch`, se dess CLAUDE.md): fråga först med numrerade frågor och rekommendationer,
leverera genom push till `main`, skriv text enligt skillen naturlig-text.

## Om programmet

- Node.js utan npm-paket (Node 18 eller senare, det som följer med Raspberry Pi OS). Lägg inte till beroenden.
- Körs som tjänsten `dispatch-mottagare` (användaren `mottagare`, inte root). sudo bara för `nmcli` (sedan 0.4.3 bara genom
  `bin/nmcli-dispatch`, länkad som `/usr/local/sbin/dispatch-mottagare-nmcli`, som släpper igenom de kommandon `src/net.js` använder),
  `reboot` och uppdateringen. Sudo-regeln står i `systemd/sudoers` och installeras av `bin/systemfiler.sh` (som root före varje start,
  `ExecStartPre=-+` i tjänsten, och av `install.sh` och `bin/uppdatera.sh`). Använder `src/net.js` ett nytt nmcli-kommando ska det
  läggas till i `bin/nmcli-dispatch` och `test/test_nmcli.js`. Root skriver aldrig med namn i `/var/lib/dispatch-mottagare`
  (mappen ägs av mottagare): skripten skriver där med `runuser -u mottagare`.
- Versionen står bara i `package.json`, formatet `0.<release>.<rättning>`. Varje version taggas med versionen utan v (`0.3.1`).
  Taggen och releasen skapas automatiskt av GitHub Actions (`.github/workflows/tagg.yml`) när versionen ändras på `main`;
  releasens text är versionens avsnitt i `CHANGELOG.md`. Skapa inga taggar för hand (sessionens git-proxy släpper inte igenom dem).
  Knappen Uppdatera i Dispatch och `install.sh` tar den senaste taggen som heter x.y.z; `main` används aldrig.
- Varje ny version skrivs i `CHANGELOG.md`, nyast överst, med rubrikerna Nytt, Ändrat och Rättat. Texten ska gå att förstå
  för den som sköter mottagarna. Kräver versionen en viss version av Dispatch står det först under versionen.

## Delarna

- `src/main.js` kopplar ihop allt och kör kommandona från Dispatch (restart, reboot, update).
- `src/state.js` sparar `state.json` (Dispatch-adress, nyckel, inställningar, hotspotens lösenord).
- `src/dispatch.js` pratar med Dispatch: anmälan, long polling (`/api/mottagare/poll`), livssignal, uppladdning, kvittenser.
- `src/net.js` styr NetworkManager och mottagarens eget wifi (hotspot, 10.42.0.1).
- `src/portal.js` är inställningssidan på port 80, utan skript.
- 0.6.0 (Dispatch 1.71.2): betrodda wifi-nät. Pollningen skickar `w=<wifi_version>` och svaret har `wifi: { version, networks: [{ id, rev, ssid, psk, security wpa|wpa3,
  hidden, priority }] }` (`checkWifi()` i `src/config.js`; versionen sparas även när listan avvisas, annars svarar Dispatch direkt varje gång). `NetManager.applyWifi()`
  sparar näten som `dispatch-net-<id>` (`connection add`, ändringar med `connection modify`; nyckeln `sae` för Endast WPA3). `state.json` har `wifi_nets`
  (`applied` {id: { rev, priority }}, `remove`, `errors`), aldrig lösenorden. Nätet som används tas inte bort: det får `connection.autoconnect no` och tas bort
  i `wifiTick()` när mottagaren lämnat det. Livssignalen `wifi` (`version`, `active`, `managed`, `saved` med `kind` dispatch/local; `MOTTAGARE_WIFI_SAVED_MS`, 60 s).
  Kommandot `wifi_remove` (`arg` = anslutningens namn, `removeLocal()`) tar bort ett nät som inte kommer från Dispatch. Test: `test/test_wifi060.js` och wifi-delen i `test/test_e2e.js`.
- `src/sdr.js` startar `rtl_sdr` (0.4.0, Mottagning: Signalstyrka, `rx_mode` 'iq') eller `rtl_fm` (Endast ljud, 'fm', reserven).
  `src/iq.js` FM-demodulerar I/Q (240 000 sampel/s, stickan 60 kHz över kanalen, kanalfilter 10 kHz, decimering till 24 kHz) och
  ger block om 20 ms med effekten i kanalen (dBFS) och klippningen. Ramarna får `signal_dbfs`, `gain_db` (ur "Tuner gain set to")
  och `clipped`; Dispatch räknar om till dBm (`radio90.js`, `DBM_OFFSET` −30 + kalibreringen). Livssignalen: `sdr.mode`, `gain_db`,
  `noise_dbfs`, `clip_pct`, `quant_dbfs`, `scan`; `decoder.clipped`, `clipped_at`. Kommandot `gain_scan` (`scanGain()`, `suggestGain()`; 0.4.2: `-g 0` är automatisk förstärkning i rtl_sdr/rtl_fm, så `MIN_GAIN` 0,9 dB
  är lägsta fasta steg, `fixedGain()` höjer lägre värden och livssignalen får `sdr.gain_raised`; mätningen börjar på 0,9, `MEASURE_MS` 3 s, och förslaget kräver
  att nästa steg också ligger `HOLD_DB` (6) över det lägsta):
  ett `rtl_sdr` per steg i `SCAN_GAINS`, resultatet skickas med kvittensen (`commandDone(id, ok, msg, result)`).
  `src/squelch.js` är brussquelchen och inspelningen; `src/queue.js` kön på disk.
- `src/serial.js` (0.4.1): källan Serieport (`config.source` 'serial', `serial_port`, `serial_baud` förvalt 4 800). J3 på en Aurora med GPS skriver
  `$PNIGPS,<ID+tillägg>,<status>,,<ggmm.mmmm>,N,<gggmm.mmmm>,E,,,<fart km/h>,…*<summa>` för varje FFSK-position radion tar emot från en annan radio.
  Porten ställs in med `stty` och öppnas med O_NONBLOCK som `tty.ReadStream` (en pipe, `net.Socket`, i testerna); en vanlig filström blockerar en tråd
  och programmet hänger när det avslutas. Rader med rätt kontrollsumma skickas som `{ source: 'j3', line, freq_hz }`; Dispatch tolkar dem (`parseJ3()` i
  `radio90.js`). Livssignalen: `source` och `serial` (läge, port, rader, kontrollsummefel, typer, de 15 senaste raderna, portarna). Med Serieport står `sdr.js`
  i läget `off`. `MOTTAGARE_SERIAL_DEVDIR` och `MOTTAGARE_STTY` byts i testerna (`test/falska/stty`, porten är en FIFO).
- `src/rakel.js` (0.5.0, Dispatch 1.70.1): Sepura-radior på USB (`/sys/class/tty`, tillverkare eller produkt Sepura, nyckeln `s:<serienummer>`, annars (0.6.1) `u:<USB-enhet>` (katalognamnet i sysfs, till exempel `u:1-1.3`; en radio med flera portar blir en, den första; sparade profiler med `p:<port>` flyttas över), sist `p:<port>`; Dispatch 1.71.3 krävs för `u:`,
  aldrig J3-porten). Porten öppnas i rått läge som i Dispatchs `pei.js`; mottagaren tolkar inga AT-kommandon. `src/dispatch.js` skickar radions bytes med
  `POST /api/mottagare/rakel` (`boot`, `seq`, `radios`, `data` [{ key, b64 }], högst 96 kB åt gången, det som inte kom fram skickas igen med samma `seq`) och hämtar
  det Dispatch skriver med `GET /api/mottagare/rakel/poll?b=&ack=` (`writes` [{ n, key, b64 }] eller `{ reopen: true }`). `gen` ökar när porten öppnas igen eller
  profilerna återställts; Dispatch startar då om sessionen. AT+CTSP som Dispatch skickar sparas (`rakel_profiles` i state.json); utan kontakt på
  `MOTTAGARE_RAKEL_RESTORE_MS` (2 min) skrivs `AT+CTSP=0,<l1>,<l2>` och svaren skickas inte vidare. Bufferten mot Dispatch är högst 512 kB. Inställningen `rakel`
  (förvalt på). Livssignalen: `rakel` (radior, buffrat, kastat, `restored_at`). Testerna: `test/test_rakel.js` (pseudoterminal), Rakel-delen i `test/test_e2e.js`
  (`falsk_radio.py` ur Dispatch-repot, `MOTTAGARE_RAKEL_SYSFS`/`_DEVDIR`/`_SCAN_MS`/`_LIST_MS`).
- `src/ffsk.js` avkodar FFSK (0.2.0). `src/ffskstream.js` (0.3.0) kör avkodaren på hela ljudströmmen i fönster om 2 s med
  0,6 s överlapp, oberoende av squelchen; squelchen (`src/squelch.js`) styr bara inspelningarna. `src/aurora.js` tolkar
  Aurora-meddelandet; `src/msgqueue.js` är kön för meddelandena (`meddelanden.json`). Dispatch tolkar om rådata själv
  (`radio90.js` i Dispatch-repot), så ett fel i tolkningen kan rättas i Dispatch utan att mottagarna uppdateras.
  Formatet: `docs/aurora-ffsk.md`. Inställningarna `decode` (förvalt på) och `record` styr avkodning och inspelning var för sig.
- `src/config.js` (0.4.4): `checkConfig()` kontrollerar inställningarna från Dispatch med samma regler som `cleanConfig()` i Dispatchs `mottagare.js`
  (ändras reglerna där ska de ändras här också). `handle()` i `src/dispatch.js` avvisar hela inställningen vid ett fel värde och kör bara kommandon med
  heltals-id; `pair_code` tas bort vid godkännandet. `normalizeUrl()` godtar http bara för `localHost()` (privata IP-adresser, localhost, `.local`).
  `src/portal.js`: `hostAllowed()` (403 för andra namn än IP-adresser och `.local`), `sameSite()` för formulären (Origin, Sec-Fetch-Site), serienumret helt
  bara på hotspoten. Test: `test/test_sakerhet044.js`.
- `src/system.js` läser datorns uppgifter, och sedan 0.3.2 om klockan är synkad (`timedatectl`, `MOTTAGARE_TIMEDATECTL` i testerna).
  Livssignalen har `clock: { synced, now }`; Dispatch räknar ut skillnaden. Ramar med färre än fyra kodord skickas inte (`decoder.incomplete`).
- `bin/uppdatera.sh` uppdaterar och går tillbaka om den nya versionen inte skriver `/run/dispatch-mottagare/ok`.
  0.4.5: hämtar `+refs/heads/main:refs/remotes/origin/main` och tar den högsta taggen (`{1,4}` per del) som `merge-base --is-ancestor` main,
  och bara om den är nyare än den installerade (`sort -V`). `install.sh` gör likadant och nedgraderar inte en befintlig installation.
  `tagg.yml` körs bara på main. `systemd/sudoers`: `reboot ""` (inga argument). `bin/nmcli-dispatch`: `up`/`down` bara för hotspoten,
  `dispatch-wifi-*` och (0.6.0) `dispatch-net-<id>`, `delete` för andra bara när `nmcli -g connection.type` är `802-11-wireless`, `modify` bara för
  `dispatch-net-<id>` med inställningarna i `wifi_kv()`.
- `bin/dispatch-mottagare` är kommandoraden.

Dispatch-sidan finns i `mottagare.js` och `radio90.js` i Dispatch-repot (API), "MOTTAGARE" och "RADIO 90 I ADMINPORTALEN" i
`private/app.js` (Adminportalen → Mottagare) och "RADIO 90" i `private/karta.js` (lagret på kartan).
Ändras API:t ska båda repona ändras, och `test/test_e2e.js` här ska gå igenom mot Dispatch.

## Tester

`node test/kor_alla.js`. `test_e2e.js` kräver Dispatch-repot bredvid eller `DISPATCH_DIR`. Falska `nmcli`, `rtl_sdr` (`test/iqgen.js` gör I/Q), `rtl_fm`, `stty`, `timedatectl`
och uppdatering finns i `test/falska/`. Miljövariablerna `MOTTAGARE_*` (se källfilerna) byter sökvägar och tider i testerna.

## Integritet

Repot är publikt. Lägg aldrig in inspelningar, rådata eller exempel med verkliga positioner eller verkliga radio-ID.
Testerna och dokumentationen använder påhittade värden (ID 12345, 59° 20,1234′ N 018° 04,5678′ E).

## Kvar att undersöka

Vad byte 1 (0x12) och halvbytet i longituden betyder, och om radion kan skicka fler fält (GPS Parametrar rev 4). Andra
värden än 0x12 skickas som rådata och visas i Adminportalen → Mottagare → Radio 90.
