# Nachweis „zu Hause, an diesem Gerät“

Fähigkeit `home-proof` in der Telemetrie. Ohne VPN kennt der Server eine Person nur an ihrem Zugang,
nicht das Gerät, an dem sie im Heimnetz sitzt. Was die App über sich selbst sagt, zählt nicht. Deshalb
bestätigt das Gateway, von welcher MAC eine einmalige Zahl kam.

## Ablauf

1. Die App bittet den Server um eine Zahl (32 Byte Zufall, base64url).
2. Der Server ruft durch den Tunnel `POST /api/home-proof/open { hash, drop? }` auf. `hash` ist der SHA-256 der Zahl
   (64 Hex-Zeichen, klein); die Zahl selbst kennt das Gateway noch nicht. `drop` ist der Hash einer
   früheren Zahl desselben Zugangs, die nicht mehr gilt. Antwort:
   ```json
   { "urls": ["https://192.168.1.5:8444/home-proof"], "tlsSha256": "…", "seconds": 60 }
   ```
   Fehler: 400 `invalid`; 503 `busy` (schon 32 offene Zahlen), `no_address`, `port_busy`.
3. Der Server gibt Adresse und Fingerabdruck an die App. Sie sendet im Heimnetz
   `POST <url>` mit der Kopfzeile `X-GateControl-Proof: 1` und `{ "nonce": "<Zahl>" }` und prüft dabei genau diesen
   Fingerabdruck, nicht Name oder Aussteller.
4. Das Gateway sucht die MAC der Absenderadresse frisch in der Nachbartabelle (über alle Schnittstellen) und meldet sie mit dem Gateway-Token:
   `POST /api/v1/gateway/home-proof { hash, mac, ip }`. Erst wenn der Server zustimmt, bekommt die App 200 `{ "ok": true }`.

Wem das Gerät gehört und was der Nachweis erlaubt, entscheidet allein der Server.

| Antwort an die App | `code` | Grund |
|---|---|---|
| 200 | | angenommen |
| 400 | `invalid` | keine Zahl, oder mehr als 256 Byte |
| 403 | `unknown` | unbekannt, abgelaufen, schon benutzt oder vom Server abgelehnt |
| 404 / 405 | `not_found` / `not_allowed` | anderer Pfad, andere Methode, Kopfzeile fehlt, Webseite (`Origin`) |
| 409 | `behind_router` | keine MAC in der Nachbartabelle, oder die des Routers: Das Gateway sieht nicht das Gerät |
| 409 | `unsure` | die Nachbartabelle ist nicht lesbar, oder die Adresse steht darin mit zwei verschiedenen MACs (etwa Kabel und WLAN im selben Netz und ein alter Eintrag). Lieber kein Nachweis als einer für das falsche Gerät |
| 429 | `too_many` | mehr als 10 Versuche je Adresse und Minute |
| 502 | `server` | der Server hat nicht geantwortet |

## Grenzen

- **Zu, solange niemand fragt.** Der Empfänger lauscht nur, während der Server eine Zahl erwartet, höchstens 60 s nach
  der letzten. Nach der letzten erwarteten Zahl geht er sofort zu.
- **Nur im Heimnetz:** private LAN-Adressen, nie Tunnel. Port 8444, ersatzweise 8445 oder 8446, nie der Port des
  Zwischenspeichers ([dns-cache.md](dns-cache.md)).
- **Eine Zahl gilt einmal.** Sie ist verbraucht, bevor irgendetwas anderes geschieht.
- Höchstens 32 Verbindungen, davon 4 je Gerät, 5 s je Handschlag und Anfrage, eine Anfrage je Verbindung, 256 Byte.
- **Webseiten** können nicht senden: ohne die eigene Kopfzeile und mit `Origin` abgelehnt, Vorabfragen (CORS) werden nicht beantwortet.
- **Protokoll und Telemetrie** nennen nie Zahl, MAC oder Adresse eines Geräts.
- Eigenes Zertifikat in `/state/home-proof-tls` (Schlüssel nur für das Gateway lesbar). Es bleibt über Neustarts gleich.

Ein zweiter Router mit eigener Adresse im Heimnetz ist für das Gateway ein normales Gerät. Das erkennt nur der Server, weil die
Adresse, die das Gateway sieht, dann keine eigene Adresse des Geräts ist.
