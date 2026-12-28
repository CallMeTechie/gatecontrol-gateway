# GateControl Gateway — Auto-Update

The gateway supports server-triggered self-update via a file flag watched on the host. When the GateControl server schedules an update (via `POST /api/self-update`), the container writes `/state/pending-update` — on the host that is `gateway-state/pending-update` next to `docker-compose.yml` (bind mount, see below). A host-side watcher detects the flag and runs `deploy/update.sh`.

---

## The `/state` volume

The gateway container mounts `./gateway-state` on the host as `/state` (read-write). This directory is the shared channel between the container (writes the flag, reads `last-pull`) and the host updater (reads the flag, writes `last-pull`).

Create the directory before first start:

```bash
mkdir -p ./gateway-state
```

The `docker-compose.example.yml` includes the bind mount:

```yaml
volumes:
  - ./config:/config
  - ./gateway-state:/state          # rw: self-update flag + last-pull marker (#2b)
```

---

## Linux — systemd path unit (recommended)

The `.path` unit uses `inotify` to react to the flag within milliseconds.

### Install

Expected layout (as in [Linux / Docker](deployment/linux-docker.md)):

```
/opt/gatecontrol-gateway/
  docker-compose.yml
  config/gateway.env
  gateway-state/          # = /state in the container (flag, last-pull, update.log)
  deploy/update.sh
```

```bash
cd /opt/gatecontrol-gateway
mkdir -p gateway-state deploy
wget https://raw.githubusercontent.com/CallMeTechie/gatecontrol-gateway/main/deploy/update.sh -O deploy/update.sh
chmod +x deploy/update.sh

# systemd units (deploy/systemd/ in this repository)
for u in gatecontrol-gateway-update.service gatecontrol-gateway-update.path; do
  wget "https://raw.githubusercontent.com/CallMeTechie/gatecontrol-gateway/main/deploy/systemd/$u" -O "/etc/systemd/system/$u"
done

systemctl daemon-reload
systemctl enable --now gatecontrol-gateway-update.path
```

The `.path` unit watches the **host** path `/opt/gatecontrol-gateway/gateway-state/pending-update` (not `/state/…` — that path only exists inside the container). The `.service` sets `GC_GW_COMPOSE_DIR=/opt/gatecontrol-gateway` and `GATEWAY_STATE_DIR=/opt/gatecontrol-gateway/gateway-state`, so `update.sh` finds `docker-compose.yml` and reads/writes the same flag, `last-pull` and `update.log` the container sees. If the gateway lives elsewhere, change `PathExists=` in the `.path` unit and both `Environment=` lines plus `ExecStart=` in the `.service` before enabling.

### Verify

```bash
systemctl status gatecontrol-gateway-update.path
journalctl -u gatecontrol-gateway-update.service -f
```

The `.path` unit re-arms automatically after the flag is removed (consumed on lock), so every new flag triggers a fresh run.

### Raspberry Pi image

The [Raspberry Pi image](deployment/raspberry-pi.md) ships this already set up: `update.sh` at `/opt/gatecontrol-gateway/update.sh` and the units `gatecontrol-gateway-update.path` (watches `/opt/gatecontrol-gateway/gateway-state/pending-update` on the host) + `gatecontrol-gateway-update.timer` (every 5 min as a safety net), both with `GATEWAY_STATE_DIR=/opt/gatecontrol-gateway/gateway-state`. Nothing to install. After a good update `update.sh` also starts `gatecontrol-host-update.service`, which renews the host parts of the image (systemd units, `/usr/local/sbin/gatecontrol-*`, `update.sh` itself, the compose file) from the bundle in the new gateway image – checked, with backup and rollback ([details](deployment/raspberry-pi.md#host-teile-mit-dem-update)). Images older than 1.64.0 need a one-off [retrofit command](deployment/raspberry-pi.md#nachrüsten-pi-mit-älterem-image).

---

## Synology DSM — Task Scheduler (polling)

DSM does not support systemd. Use the built-in Task Scheduler with a short polling interval instead. Note: polling introduces up to 1–2 minutes of latency between the server writing the flag and the update starting.

### Setup

1. Open **Control Panel → Task Scheduler → Create → Scheduled Task → User-defined script**.
2. Set:
   - **Task name**: `GateControl Gateway Auto-Update`
   - **User**: `root`
   - **Schedule**: Repeat every **1 minute** (or 2 minutes to reduce overhead)
   - **Run command**:
     ```bash
     PATH=/usr/local/bin:$PATH GATEWAY_STATE_DIR=/volume1/docker/gatecontrol-gateway/gateway-state GC_GW_COMPOSE_DIR=/volume1/docker/gatecontrol-gateway bash /volume1/docker/gatecontrol-gateway/update.sh
     ```
     This is the command the GateControl gateway assistant shows; its NAS package puts `update.sh` next to `docker-compose.yml`. `PATH=/usr/local/bin:$PATH` lets the task find `docker` on DSM. Adjust the paths if the gateway lives elsewhere (another volume, or `deploy/update.sh` in a hand-made layout). `GATEWAY_STATE_DIR` must point to the host directory mounted as `/state` — without it the script looks for the flag in `/state`, which only exists inside the container.
3. Save and enable the task.

The script is safe to run on every invocation — if no `pending-update` flag exists in the state directory it exits immediately (after acquiring the lock, which takes < 1 ms). The flock lock also prevents overlap if a run takes longer than one polling interval.

---

## Lockfile and consume-on-lock behavior

`update.sh` uses an exclusive non-blocking `flock` on `.update.lock` (next to `docker-compose.yml`). Key behaviors:

- **Only one update at a time**: a second invocation while an update is running exits immediately without writing to `last-pull`.
- **Consume-on-lock**: the flag (`gateway-state/pending-update`, `/state/pending-update` inside the container) is read and then deleted inside the locked section. A new flag written by the server while an update is in progress will persist and trigger the next run — no update request is silently dropped.
- **request_id passthrough**: the `request_id` from the flag JSON is carried through to `last-pull`, letting the server match the telemetry to the original update request regardless of clock skew.

---

## Side-effect files next to `docker-compose.yml`

The updater creates these files in the same directory as `docker-compose.yml`:

| File | Purpose |
|------|---------|
| `.update.lock` | `flock` lock file — always present after first run; harmless |
| `docker-compose.rollback.yml` | Created on rollback; pins the previous image digest; deleted on the next successful update |
| (in `./gateway-state/`) `update.log` | Append-only log of every update run |

Add them to `.gitignore` to avoid accidental commits:

```
.update.lock
docker-compose.rollback.yml
```

---

## Rollback behavior

If the new container fails its health check within `GC_GW_HEALTH_CEILING` seconds (default 300 s), the updater:

1. Writes a `docker-compose.rollback.yml` override file that pins `image:` to the previous container's repo digest (e.g. `ghcr.io/callmetechie/gatecontrol-gateway@sha256:...`).
2. Runs `docker compose -f docker-compose.yml -f docker-compose.rollback.yml up -d --force-recreate` to restore the old image.
3. Records `"ok":false` in `gateway-state/last-pull`, which the server telemetry endpoint reports upstream.

On the next **successful** update the rollback override file is deleted, and the pinned digest is no longer in effect.

The previous image is also kept under the local tag `gatecontrol-gateway:rollback`; it is used when the registry cannot be reached during the rollback.

If no previous digest is available (e.g. the image was built locally and never pushed), rollback is skipped and only the failure is logged.

### Bericht nach einem gescheiterten Update

Scheitert ein Update, hält `update.sh` **vor** dem Rollback fest, woran es lag, in `gateway-state/update-report` (0600, höchstens 48 KB): Phase, Grund, Exit-Code, Neustarts, OOM-Kennzeichen, die letzten 80 Protokollzeilen des neuen Containers, die Ausgaben des Healthchecks, die Ausgabe von `update.sh` (ohne Fortschritt des Downloads), freier Platz und Arbeitsspeicher. Das wieder laufende Gateway sendet ihn einmal an GateControl (`POST /api/v1/gateway/update-report`, höchstens 16 000 Zeichen Protokoll).

| Grund (`reason`) | Bedeutung |
|---|---|
| `pull_failed` | Download gescheitert, die alte Fassung läuft weiter (kein Rollback nötig, `last-pull` jetzt `ok:false`) |
| `no_space` | kein Speicherplatz |
| `up_failed` | Container ließ sich nicht anlegen (`docker compose up`) |
| `start_crash` | die neue Fassung beendet sich beim Start |
| `unhealthy` / `health_timeout` | sie läuft, wird aber nicht gesund |
| `out_of_memory` | der Kernel hat sie wegen Speichermangel beendet |
| `interrupted` | das Zeitlimit des Dienstes (20 Min.) lief ab |

Schwärzung: `update.sh` entfernt Schlüssel, Tokens und Kennwörter, das Gateway vor dem Senden zusätzlich die Werte der eigenen `gateway.env`, den Namen des Servers, Domains in Adressen und öffentliche IP-Adressen (`src/update/redact.js`).

**Wo noch eine ältere `update.sh` liegt** (Synology und Linux ohne Host-Updater, Pi beim ersten Update auf diese Fassung), leitet das Gateway den Grund aus `gateway-state/update.log` ab, soweit er dort steht. Außerdem meldet ein Gateway, das während eines Updates beim Start scheitert, seinen Fehler gleich selbst (und legt ihn in `gateway-state/start-failure.json` ab). Das wirkt auch, wenn danach eine Fassung läuft, die diesen Bericht nicht kennt.

---

## Dry-run verification

Use this to confirm the pipeline is wired up end-to-end without waiting for the server to schedule an update:

```bash
# 1. Write a fake flag
echo '{"request_id":"dryrun"}' > ./gateway-state/pending-update

# 2. Wait for the watcher to fire (systemd: < 1 s; DSM poller: up to 1–2 min)

# 3. Verify the flag was consumed and last-pull was written
ls ./gateway-state/pending-update   # should be gone (No such file or directory)
cat ./gateway-state/last-pull       # should contain "request_id":"dryrun"
```

Example expected output of `last-pull`:

```json
{"request_id":"dryrun","pulled_at":1748217600000,"image_digest":"ghcr.io/callmetechie/gatecontrol-gateway@sha256:...","ok":true}
```

If `ok` is `false` and a rollback file appeared, inspect `./gateway-state/update.log` for the health-check output.
