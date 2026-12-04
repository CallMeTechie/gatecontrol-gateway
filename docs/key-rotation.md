# Schlüssel erneuern

In GateControl lassen sich die WireGuard-Schlüssel eines Gateways erneuern
(Gateways › Mehr › Verwalten › „Schlüssel erneuern …“): neues Schlüsselpaar
**und** neuer PresharedKey, dazu neue Tokens. Der Server-Teil ist in
GateControl beschrieben (`docs/feature-key-rotation.md` im Server-Repo); hier
steht, was das Gateway dazu tut.

Es gibt zwei Wege:

- **Automatisch** – das Gateway holt die neuen Schlüssel selbst ab, ersetzt
  seine `gateway.env` und startet neu. Nichts zu tun am Gerät.
- **Rückfallweg** – „Neu koppeln mit neuen Schlüsseln“: der Zugang endet
  sofort, die Einrichtungsseite fragt nach einem Code (Zustand F, siehe
  [setup-page.md](setup-page.md)). Unverändert wie beim „Zugang erneuern“.

Den automatischen Weg bietet GateControl nur an, wenn der letzte Heartbeat ihn
meldet.

## Fähigkeit im Heartbeat

```
telemetry.config_writable   true | false     immer gemeldet
telemetry.capabilities      enthält "rekey"  nur wenn der automatische Weg gehen kann
```

`config_writable` ist eine **echte Schreibprobe** im Ordner der `gateway.env`
(temporäre Datei exklusiv anlegen und wieder löschen, höchstens einmal je
Minute). Zusätzlich gilt der Ordner als nicht beschreibbar, wenn die
`gateway.env` selbst ein eigener Mount ist (einzeln eingebundene Datei, z. B.
`-v ./gateway.env:/config/gateway.env`) – dort scheitert das atomare Ersetzen
durch Umbenennen. Ein `:ro`-Mount, ein schreibgeschütztes Dateisystem oder
fehlende Rechte ergeben ebenfalls `false`.

`rekey` steht nur in `capabilities`, wenn `config_writable` wahr ist, der
Server per `https` angesprochen wird und kein vorheriger Abruf nach der
Umstellung gescheitert ist.

## Signal „Schlüssel warten“

Solange der Server für dieses Gateway Schlüssel bereithält, enthält jede dieser
Antworten `rekey: true`:

| Weg | Antwort | im Gateway |
|-----|---------|------------|
| Config-Check `GET /api/v1/gateway/config/check?hash=…` | `200 { config_hash, rekey: true }`, auch bei gleichem Hash | `src/sync/syncClient.js` `checkHash`: gleicher Hash + `rekey` gilt **nicht** als Änderung (kein voller Pull), `src/sync/poller.js` meldet das Signal |
| Config-Pull `GET /api/v1/gateway/config` | `{ …config, config_hash, rekey: true }` | `createConfigFetcher` nimmt `rekey` vor dem Hash und vor dem Speichern heraus und meldet das Signal |
| Heartbeat `POST /api/v1/gateway/heartbeat` | `200 { ok: true, rekey: true }` | `src/heartbeat.js` liefert `rekey` im Ergebnis, `src/bootstrap.js` meldet das Signal |
| Push `POST /api/config-changed` | (beim Bereitlegen) | löst wie bisher sofort einen Config-Check aus → Signal |

Alle Wege landen in `rekey.signal(source)` (`src/setup/rekey.js`). Das ist
idempotent: läuft schon ein Abruf, warten Wiederholungen nach einem Fehler oder
ist die neue Datei schon geschrieben, passiert nichts. **Es gibt immer nur
einen Abruf gleichzeitig.**

## Abholen

Vor dem Abruf prüft das Gateway noch einmal frisch, ob sich die `gateway.env`
ersetzen lässt, und liest die bisherige Datei. Geht eins davon nicht, holt es
**nichts** ab (sonst wäre es nach der Antwort ausgesperrt) und versucht es
später erneut; der Rückfallweg bleibt.

```
POST /api/v1/gateway/rekey
Authorization: Bearer <GC_API_TOKEN>     (bisheriges Token)
Content-Type: application/json           Body {}
```

Derselbe HTTPS-Client wie beim Einlösen des Einrichtungscodes
(`src/setup/pairing.js`): eigener Socket, Zertifikat normal geprüft (Node 24 /
OpenSSL 3.5 mit hybridem X25519MLKEM768), keine Weiterleitungen, Antwort
höchstens 64 KB, Timeout 15 s. Nur über `https` – das Token und die neuen
Schlüssel gehen nie unverschlüsselt.

| Antwort | Gateway |
|---------|---------|
| `200 { ok, envContent }` | Server ist **sofort** umgestellt, altes Token ungültig → prüfen, schreiben, neu starten (unten) |
| `409 no_rekey_pending` | nichts wartet (schon abgeholt oder nach 15 min verworfen) – nichts zu tun, alte Schlüssel gelten |
| `500 wg_write_failed` | Server hat nichts geändert, Schlüssel warten weiter, altes Token gilt → später erneut |
| `500 rekey_failed` | unerwarteter Fehler, nichts umgestellt → später erneut |
| `401`/`403`, andere Fehler, Netz/TLS/Timeout | später erneut |

„Später erneut“ heißt: Pause 30 s, danach verdoppelt bis höchstens 5 min;
das nächste Signal nach Ablauf der Pause startet den Abruf. Signale während
der Pause sind wirkungslos. Nach 15 min verwirft der Server die Schlüssel
(`409`), der alte Schlüssel gilt weiter.

Geht die Antwort `200` unterwegs verloren (Netzfehler nach dem Umstellen),
lehnt der Server das alte Token ab (`403 invalid_token`); die
Einrichtungsseite wechselt wie bisher nach mehrfacher Bestätigung in Zustand F
und fragt nach einem Code.

## Nach `200`

Ab hier gibt es kein Zurück: der Server spricht nur noch mit den neuen
Schlüsseln und Tokens.

1. **Prüfen.** `envContent` muss `GC_API_TOKEN`, `GC_GATEWAY_TOKEN`,
   `WG_PRIVATE_KEY`, `WG_PUBLIC_KEY` und `WG_PRESHARED_KEY` enthalten, die drei
   Schlüssel base64 mit genau 32 Byte, und als `gateway.env` gültig sein
   (dieselbe Prüfung wie beim Start). Ist sie es nicht, wird **nichts**
   geschrieben (eine kaputte Datei würde den Start verhindern), laut ins Log
   geschrieben, und es bleibt der Rückfallweg mit Code.
2. **Lokale Einträge behalten.** Einträge der bisherigen Datei, die der Server
   nicht liefert (z. B. `GC_HOSTNAME`, `GC_LAN_PROBE_TARGET`,
   `GC_DISCOVERY_*`), werden hinten angehängt.
3. **Atomar schreiben** (`writeEnvAtomic`): temporäre Datei `0600` im selben
   Ordner, `fsync`, Umbenennen, `fsync` des Ordners.
4. **Neu starten** (`restartForNewAccess`, wie nach Zustand F): sauber beenden,
   Docker (`restart: unless-stopped`) bzw. systemd startet das Gateway mit der
   neuen Datei; WireGuard kommt mit dem neuen Schlüssel hoch, der nächste
   Heartbeat geht mit dem neuen Token.

**Schreiben scheitert** (Platte voll, Ordner inzwischen schreibgeschützt …):
die neue Datei bleibt im Speicher, das Gateway versucht es nach 5 s, 10 s,
20 s … (höchstens alle 60 s) immer wieder und schreibt jedes Mal einen Fehler
`KEY ROTATION: … locked out …` ins Log. Wird es beendet, versucht es beim
Herunterfahren ein letztes Mal. Wird die `gateway.env` in der Zwischenzeit
anders ersetzt (Code auf der Einrichtungsseite, Datei von Hand), gilt diese,
die abgeholte wird verworfen.

## Was nie ins Log kommt

Schlüssel, Tokens und `envContent`. Das Modul protokolliert nur feste
Kennungen (Grund, Status, Anzahl Versuche); Prüffehler nennen nur Feldnamen.
Der Logger schwärzt zusätzlich `envContent`, `WG_PRIVATE_KEY`,
`WG_PRESHARED_KEY`, `GC_API_TOKEN`, `GC_GATEWAY_TOKEN`, `apiToken`,
`gatewayToken` und `Authorization`-Kopfzeilen (`src/logger.js`).

## Code

- `src/setup/rekey.js` – Abruf (`requestRekey`), Prüfung (`validateRekeyEnv`),
  Schreibprobe (`envReplaceable`), Ablauf mit Sperre und Wiederholungen
  (`createRekeyManager`)
- `src/sync/poller.js` – `createConfigFetcher` (Signal aus Config-Check/-Pull)
- `src/sync/syncClient.js`, `src/heartbeat.js` – `rekey` aus den Antworten
- `src/bootstrap.js` – Verdrahtung, Telemetrie; `src/index.js` – Neustart
- Tests: `tests/rekey.test.js`
