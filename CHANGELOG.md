# Ändringslogg – Dispatch-mottagare

Alla ändringar som märks för den som använder eller sköter mottagarna skrivs här, nyast överst.

Versionsnumret står i `package.json` (fältet `"version"`) och är det enda stället där versionen anges.
Format: `0.<release>.<rättning>`. Varje version taggas med versionen utan v (till exempel `0.3.1`). Taggen och releasen på GitHub skapas automatiskt när versionen ändras. Knappen Uppdatera programvaran i Dispatch hämtar den senaste taggen.

Rubrikerna under varje version:
- **Nytt** – nya funktioner
- **Ändrat** – funktioner som fungerar annorlunda än tidigare
- **Rättat** – fel som har rättats

## 0.6.1 – 2026-12-04

Kräver Dispatch 1.71.3 eller senare för en Rakelradio utan serienummer: uppdatera Dispatch först. En äldre Dispatch känner inte igen radion. Radior med serienummer påverkas inte.

### Ändrat
- En Rakelradio utan USB-serienummer känns igen på USB-uttaget i stället för portens namn (ttyACM0). Byter radion portnummer, till exempel efter en omstart, är den fortfarande samma radio i Dispatch. Har radion flera portar används bara den första.

## 0.6.0 – 2026-12-04

Kräver Dispatch 1.71.2 eller senare för wifi-näten. Med en äldre Dispatch fungerar allt annat som förut.

### Nytt
- Mottagaren tar emot wifi-nät från listan Betrodda wifi-nät i Dispatch (Adminportalen → Mottagare). Näten som har valts för mottagaren sparas i NetworkManager och provas i listans ordning, före nät som sparats på inställningssidan. En mottagare kan på så sätt förberedas för ett annat nät innan den flyttas.
- Dolda nät och nät som bara har WPA3 går att använda.
- Tas ett nät bort i Dispatch medan mottagaren är ansluten genom det, behåller mottagaren anslutningen. Nätet tas bort när mottagaren har lämnat det.
- Dispatch ser vilka nät som är sparade på mottagaren och kan ta bort ett nät som sparats på inställningssidan eller när Pi:n installerades, utom nätet som används.

### Ändrat
- Lösenorden till näten från Dispatch finns bara i NetworkManager, inte i mottagarens egen fil.
- Inställningssidan visar näten från Dispatch under Sparade nät, men de tas bort i Dispatch.
- nmcli-skriptet släpper igenom det som behövs för näten från Dispatch: anslutningar som heter `dispatch-net-<nummer>` får ändras, och bara deras wifi-inställningar.

## 0.5.0 – 2026-12-03

Kräver Dispatch 1.70.1 eller senare.

### Nytt
- En Sepura-radio som ansluts till mottagarens USB kopplas till Dispatch. Dispatch sköter radion som om den satt i servern: radion hittas, godkänns i Adminportalen → Rakel och kan sedan skicka och ta emot SDS, status och positioner. Mottagaren skickar bara vidare det radion och Dispatch säger till varandra.
- Flera Sepura-radior kan sitta på samma mottagare. Serieporten för J3 räknas aldrig som en Rakelradio.
- Har mottagaren inte haft kontakt med Dispatch på två minuter ställer den om radion så att SDS och status visas i radion igen. När kontakten är tillbaka registrerar Dispatch radion på nytt. Det gäller även när mottagaren har startat om under tiden.
- Det radion skickar medan Dispatch inte nås sparas (högst 512 kB) och skickas när kontakten är tillbaka.
- Livssignalen har radiorna på mottagaren, och Dispatch visar dem i Adminportalen → Mottagare.

### Ändrat
- Inställningen Rakelradior (förvalt på) kommer från Dispatch. Är den av rör mottagaren inte radiorna.

## 0.4.5 – 2026-12-02

Kräver ingen ny version av Dispatch.

### Ändrat
- Uppdateringen installerar bara en version som ligger på main på GitHub, och bara om den är nyare än den installerade. En version som bara finns på en annan gren installeras inte, och en mottagare byts aldrig till en äldre version. Versioner med fler än fyra siffror i någon del räknas inte.
- `install.sh` väljer version på samma sätt. Är en nyare version redan installerad behålls den.
- Programmet får starta om Pi:n bara utan tillägg till kommandot.
- Programmet får bara starta och stänga sitt eget wifi och de wifi-nät det har sparat. Andra anslutningar får det bara ta bort om de är wifi-nät, så nätkabelns anslutning går inte att ta bort.

## 0.4.4 – 2026-12-02

Kräver ingen ny version av Dispatch. Med Dispatch 1.69.17 eller senare kan en mottagare som fortfarande svarar inte heller ersättas av en ny anmälan med samma serienummer.

### Ändrat
- Inställningssidan visar serienumret bara på mottagarens eget wifi. Från det vanliga nätet syns de fyra sista tecknen.
- Koden för godkännande tas bort när mottagaren är godkänd, och visas inte längre på sidan eller i `/status.json`.
- Inställningssidan svarar bara när adressen i webbläsaren är en IP-adress eller ett namn som slutar på `.local`.
- Formulären på inställningssidan tar inte emot anrop från andra webbplatser.
- Dispatch-adressen måste börja med https. http går bara för adresser i det lokala nätet (privata IP-adresser, localhost och namn som slutar på `.local`). `sudo dispatch-mottagare adress` tar fortfarande vilken adress som helst.
- Inställningarna från Dispatch kontrolleras också i mottagaren. Har ett fält fel värde används inte inställningen, och mottagaren fortsätter med de inställningar den hade. Kommandon utan ett giltigt nummer körs inte.

## 0.4.3 – 2026-11-22

Kräver ingen ny version av Dispatch.

### Ändrat
- Programmet får bara köra de nmcli-kommandon som det använder: läsa enheter, wifi-nät och sparade anslutningar, starta, stänga och ta bort en anslutning, och skapa hotspoten eller ett sparat wifi-nät. Tidigare fick användaren mottagare köra alla nmcli-kommandon som root. Sudo-regeln och skriptet som kontrollerar kommandona (`/usr/local/sbin/dispatch-mottagare-nmcli`) installeras när tjänsten startar, så de kommer på plats även när uppdateringen görs med knappen i Dispatch.

### Rättat
- Uppdateringen (`bin/uppdatera.sh`, körs som root) skriver resultatet i `/var/lib/dispatch-mottagare` som användaren mottagare, och följer inte en symbolisk länk där. Samma sak gäller `sudo dispatch-mottagare adress` och `sudo dispatch-mottagare hotspot`. Loggen från git fetch får ett eget filnamn i /tmp.
- Går en uppdatering tillbaka till en version från före 0.4.3 läggs den gamla sudo-regeln tillbaka. Det gäller inte den första uppdateringen till 0.4.3, som görs av det gamla uppdateringsskriptet: startar 0.4.3 inte och mottagaren går tillbaka till 0.4.2, fungerar inte hotspoten och nya wifi-nät förrän mottagaren uppdateras igen. Sparade nät ansluter fortfarande.

## 0.4.2 – 2026-11-14

Dispatch 1.65.5 visar när mottagaren har höjt förstärkningen till 0,9 dB. Mottagaren fungerar också med en äldre Dispatch.

### Rättat
- Förstärkningen 0 dB gav automatisk förstärkning, eftersom rtl_sdr och rtl_fm tolkar 0 så. Då visades ingen signalstyrka, och stickan kunde överstyras. Den lägsta fasta förstärkningen är nu 0,9 dB, och en inställd förstärkning under det körs som 0,9 dB.
- Ställ in förstärkning automatiskt mätte steget 0 dB med automatisk förstärkning, så förslaget kunde bli 0 dB. Mätningen börjar nu på 0,9 dB.

### Ändrat
- Ställ in förstärkning automatiskt mäter varje steg i 3 sekunder i stället för 1,5. Hela mätningen tar drygt en minut.
- Förslaget tål en enstaka mätning som slår fel: ett steg föreslås bara om även nästa steg ligger minst 6 dB över omvandlarens eget brus.

## 0.4.1 – 2026-11-14

Kräver Dispatch 1.65.3 för att källan Serieport ska gå att välja. Med en äldre Dispatch fungerar mottagaren som förut.

### Nytt
- Källan Serieport: mottagaren kan läsa kontakten J3 på en Ericsson Aurora med GPS i stället för en RTL-SDR-sticka. Radion skriver en rad ($PNIGPS) för varje FFSK-position den tar emot från en annan radio, och mottagaren skickar raden till Dispatch. Använd en USB-adapter för RS-232. Port och hastighet (förvalt 4 800 baud) väljs i Dispatch.
- Rader med fel kontrollsumma skickas inte. Andra radtyper räknas och visas i Dispatch, och de senaste raderna från porten går att visa där. Det underlättar när en radio kopplas in första gången.

## 0.4.0 – 2026-11-14

Kräver Dispatch 1.65.2 för att signalstyrkan, varningarna och Ställ in förstärkning automatiskt ska synas. Med en äldre Dispatch avkodar mottagaren som förut.

### Nytt
- Mottagaren mäter signalstyrkan för varje meddelande. Dispatch visar den i ungefärliga dBm på kartan och i Täckning (mottagare). Det kräver fast förstärkning.
- Livssignalen har stickans förstärkning, brusgolvet och hur mycket stickan klipper (överstyrs). Dispatch varnar när stickan är överstyrd eller när förstärkningen är för låg.
- Kommandot Ställ in förstärkning automatiskt: mottagaren provar förstärkningsstegen ett i taget i ungefär en minut och föreslår det lägsta steget där stickans och antennens brus hörs över omvandlarens eget brus, utan klippning. Förslaget sparas först när det godkänns i Dispatch. Under mätningen avkodas inget.
- Inställningen Mottagning i Dispatch: Signalstyrka (förvald) eller Endast ljud. Endast ljud är reserven och fungerar som före 0.4.0.

### Ändrat
- Mottagaren läser radiosignalen från stickan med `rtl_sdr` och FM-demodulerar själv, i stället för att använda `rtl_fm`. Stickan ställs in 60 kHz över kanalen så att dess likspänningsspik inte hamnar i kanalen. Med Endast ljud används `rtl_fm` som förut.
- Loggen kallar inspelningarnas nivå brusdämpning.

## 0.3.2 – 2026-11-13

Kräver Dispatch 1.63.13 för att klockan och de ofullständiga ramarna ska visas i Adminportalen. Med en äldre Dispatch fungerar mottagaren som förut.

### Nytt
- Livssignalen talar om ifall mottagarens klocka är synkad med NTP och vad klockan är. Dispatch visar hur mycket den går fel och varnar om det är mer än 5 sekunder, eftersom positionerna får mottagarens tid.

### Ändrat
- En ram som bröts av innan alla kodord kom fram (färre än fyra kodord, oftast svag signal) skickas inte längre till Dispatch. Den räknas som ofullständig i avkodarens läge.

### Rättat
- Farten tolkades som hela km/h men är tiondels km/h. 0375 är 37,5 km/h, inte 375 km/h. Jämfört med en telefon med Traccar i samma bil.

## 0.3.1 – 2026-11-13

### Ändrat
- Uppdateringen och installationen använder taggar som heter som versionen, utan v (till exempel 0.3.1). Det är så taggarna heter på GitHub.
- Finns ingen tagg att uppdatera till står det i resultatet i Dispatch. Tidigare tog mottagaren då det senaste på `main`, som kunde vara en version som inte var släppt.
- Taggen och releasen på GitHub skapas automatiskt när en ny version läggs upp.

### Rättat
- Uppdatera programvaran hittade inte taggarna 0.1.0–0.3.0, eftersom den letade efter taggar som började med v.

## 0.3.0 – 2026-11-13

Fungerar med Dispatch 1.63.10. Dispatch 1.63.11 visar också hur många meddelanden som kom medan squelchen var stängd.

### Ändrat
- Avkodaren lyssnar på hela ljudströmmen hela tiden, oberoende av squelchen. Sändningar som är för svaga för att öppna squelchen avkodas nu också, och en squelch som öppnar sent kan inte längre klippa bort början av ett meddelande.
- Squelchen styr bara inspelningarna. Med inspelning avstängd påverkar squelchinställningen ingenting.
- Livssignalen till Dispatch visar hur många meddelanden som avkodades medan squelchen var stängd.

## 0.2.0 – 2026-11-13

Kräver Dispatch 1.63.10 eller senare för att positionerna ska synas i Dispatch.

### Nytt
- Mottagaren avkodar positionsmeddelandena som Ericsson Aurora (C50) skickar med FFSK, 1200 bit/s. Varje meddelande skickas till Dispatch med radions ID, position, fart, status, om GPS:en har fix och rådata. I Dispatch syns de i lagret Radio 90 på kartan och i Adminportalen → Mottagare.
- Avkodningen gäller allt som squelchen släpper igenom, även korta sändningar som är för korta för att spelas in.
- Meddelanden som inte har kunnat skickas sparas på Pi:n (högst 2 000) och skickas när Dispatch nås igen.
- Ny inställning i Dispatch: Avkoda Radio 90 (förvald på). Inspelning och avkodning går att stänga av var för sig.
- Livssignalen till Dispatch visar hur många meddelanden mottagaren har avkodat, när den senast avkodade ett och hur många meddelanden som väntar på att skickas.
- Formatet beskrivs i `docs/aurora-ffsk.md`.

## 0.1.0 – 2026-11-12

### Nytt
- Första versionen. Mottagaren lyssnar på en frekvens med en RTL-SDR-sticka, spelar in det som squelchen släpper igenom och skickar inspelningarna till Dispatch som WAV-filer.
- Mottagaren anmäler sig själv till Dispatch med en kod och gör ingenting förrän en administratör har godkänt den.
- Alla inställningar görs i Dispatch (Adminportalen → Mottagare): frekvens, förstärkning, frekvensfel (ppm), squelch, inspelningens längsta tid, vilken sticka som används och lösenordet för det egna wifi:t. Mottagaren får ändringarna inom en sekund.
- Utan känt wifi startar mottagaren ett eget wifi, Dispatch-mottagare-XXXX, med en inställningssida där man väljer nät och anger Dispatch-adressen.
- Kommandon från Dispatch: Uppdatera programvaran, Starta om programmet och Starta om Pi:n. En uppdatering som inte startar går tillbaka till den förra versionen.
- Kommandoraden `dispatch-mottagare` på Pi:n.
