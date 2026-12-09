# WLAN-Wächter, Stufe 1: Ausfall-Wächter (Hausalarm)

Das Gateway merkt, wenn WLAN-Geräte wie Kameras vom Netz getrennt werden –
durch einen Deauth-Angriff, einen Störsender oder einen Stromausfall – und
meldet das dem Server. Der Server korreliert, speichert das Ereignisprotokoll
und schickt die Mitteilung im Thema „Hausalarm“. Vertrag (Felder, Stufen,
Push an die App): Server-Repo `docs/feature-wlan-guard.md`.

Läuft im Gateway-Prozess (`src/wlanguard/`), auf dem Pi-Image ebenso wie auf
der Synology oder einem anderen Docker-Host. **Keine neuen Container-Rechte**:
Nachbartabelle (`ip -j -4 neigh`) und die Unicast-ARP-Prüfung über eine
mDNS-Anfrage wie Anwesenheit und Netzwerk-Wächter, Ping über das `ping` des
Images mit dem vorhandenen `NET_RAW` (sonst TCP-Connect wie die
Internetqualität). Stufe 2 (Funk-Sensor `wlanwache` mit USB-WLAN-Stick) ist
ein eigener Dienst und nicht Teil dieser Stufe.

## Schalter

Der Server schickt im Config-Pull `features.wlanguard` – nur, solange der
Wächter auf diesem Gateway an ist (genau ein Gateway je Heimnetz):

```js
wlanguard: {
  enabled: true,
  watch: {
    devices: [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'auto' | 'normal' | 'long', learnUntil: <epoch ms> }],  // ≤ 16
    minDown: 2,              // 1 … Zahl der Geräte
    intervalSec: 15,         // 10 … 60
    sensorGateway: null | { mac: 'aa:bb:cc:00:00:20' },   // Wächter auf der NAS: den Pi mit dem Sensor mitprüfen
  },
  sensor: { enabled: false },  // Stufe 2
}
```

Fehlt es (älterer Server oder aus), ist der Wächter aus. Alle Werte werden
geprüft und begrenzt (`src/wlanguard/config.js`). Capability: `wlanguard`.

## Ablauf je Prüfung (alle `intervalSec`)

1. Eintrag der MAC in der Nachbartabelle **REACHABLE** → da.
2. Sonst die bekannte Adresse gezielt prüfen (Unicast-mDNS → der Kernel prüft
   per Unicast-ARP nach).
3. Sonst ein Ping (`-c 1`).
4. Der Router (Default-Gateway) wird jedes Mal mitgeprüft – Bezug für die
   Ursache („Router oder Strom“ / „Funkstörung oder Access Point“).

| Regel | Wert |
|---|---|
| Gerät „weg“ | 3 Prüfungen ohne Antwort (≈ 45 s), lange Toleranz 6 (≈ 90 s) |
| lange Toleranz | `tolerance: 'long'`, oder `auto` mit ≥ 2 Aussetzern in der Lernphase |
| Lernphase | bis `learnUntil` (7 Tage ab dem ersten Überwachen, vom Server) |
| Aussetzer | ≥ 1 Prüfung ohne Antwort, danach wieder da (zählt nur in der Lernphase; übersteht Neustarts) |
| Ausfall | ≥ `minDown` Geräte innerhalb von 60 s weg |
| Entwarnung | nach einem Ausfall alle Geräte 60 s lang wieder da |
| Sensor-Pi | 3 Prüfungen ohne Antwort → `sensor_down`, zurück → `sensor_up` |

## Bericht

`POST /api/v1/gateway/wlanguard` mit `{ events: [...] }` (≤ 100 je Anfrage),
Gateway-Token als Bearer. Ereignisse: `device_down`, `device_up`, `outage`
(beim Beginn und bei jeder Änderung der Liste), `clear`, `sensor_down`,
`sensor_up`, jeweils mit `id` (`<Start-ID>-<laufende Nummer>`) und `at`
(Epoch ms). Ein einzelnes Gerät geht als `device_down` an den Server, der es
nur ins Protokoll schreibt.

Kommt der Bericht nicht an (Internet weg), bleiben die Ereignisse im Puffer
`/state/wlanguard.json` (bis 500, übersteht den Neustart) und gehen später mit
derselben `id` – der Server wertet jede `id` nur einmal. Lehnt der Server die
Form ab (400), verwirft das Gateway sie. Fällt das Internet zu Hause aus, kann
das Gateway nicht warnen; dann meldet der Server nach Ablauf des Heartbeats
„Gateway offline“.

## Zustand (Heartbeat)

`telemetry.features.wlanguard`:

```js
{ enabled, running, lastRunAt, lastOkAt, lastError, intervalSec, watched, down, pending,
  router: { up },
  devices: [{ mac, state: 'up' | 'down' | 'unknown', since, misses, dropouts, learning, tolerance: 'normal' | 'long' }],
  sensorGateway: { mac, state } | null }
```
