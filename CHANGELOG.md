# Changelog

All notable changes to this project will be documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/); tags use the
repo's two-segment milestone scheme (`vX.Y`).

## [Unreleased]

### Security
This version fixes security problems in all versions published so far. A
device in the same network as the app could change its setup or read stored
logins. **Please update**; existing installations run the install command once
(see Upgrade notes).

- The first setup can no longer be repeated without a login.
- Settings, logs and status pages no longer return stored passwords or tokens.
- Camera containers are set up with stricter network access and always
  require a login for their streams. Existing cameras get this with
  **Neu einrichten**.
- The app checks the SSH key of the Proxmox host and the UniFi console before
  it sends a password.
- Commands on the Proxmox host and in containers are no longer built from
  values entered in the app or received from the network.

### Fixed
- **Build no longer needs or touches the database** — `npm run build` loads the
  server code once; on a fresh VM this failed with `SQLITE_ERROR` (no such
  table: cameras) because `install.sh` builds before `drizzle-kit push`, so the
  installation stopped there. The build now uses an in-memory database, and an
  update no longer changes the live database during its build step.
- **Updates no longer roll back once a user exists** — the updater asks the
  app for a drain and for its health from the box itself, without a login. Both
  were redirected to the login page: the drain did nothing and the health check
  timed out, so every update ended in a rollback. Exactly these two routes now
  answer without a login, only from the box itself and not through a proxy.
- **An update from inside the app no longer locks you out** — the button and the
  auto-update do not add the new `ORIGIN` setting, and without it the app
  refuses every request from the network. The app now adds it on its first
  start (`http://<first IPv4 of the VM>`) and restarts once.
- **The updater is no longer overwritten while it runs** — the new version
  replaced the update script on its first start, while the script still waited
  for that start; it then stopped with a syntax error, without a result and
  without a rollback if the new version did not come up.
- **The update button works after an installation or update with the
  installer** — the installer removes the build tools at its end, and the
  updater installed them again only when a dependency had changed.
- **Update with the installer after a fresh install** — `npm install` had
  changed `package-lock.json`, so `git pull` failed after the service was
  stopped, and the button in the app refused with "dirty tree". The installer
  now uses `npm ci`, discards that change and stops the service only after the
  new version has been fetched.

### Changed
- **Clearer errors in settings and installer.** The installer stops with its
  own message when the host has no IPv4 address (the update adds a hint to
  set `ORIGIN` by hand); `/api/proxmox/options` answers with a fixed text when
  the settings cannot be read; the UniFi connection test refuses an IPv6
  address without brackets with "Ungültige Host-Adresse." (use `[fe80::1]`).
  After "Gespeichertes entfernen" fails the button returns to its first
  state; after it succeeds the settings page reloads its data, so the Protect
  hub tab no longer shows removed credentials as configured.
- **Stream status without go2rtc's stream list.** The app checks go2rtc with
  an RTSP `OPTIONS` (liveness) and an RTSP `DESCRIBE` against the container's
  port 8554 (stream live, video and audio codec from the SDP), using the RTSP
  credentials of the container. go2rtc's RTSP server accepts only Basic
  authentication, so these checks (every
  30 s per camera, and on each status refresh) send the RTSP password
  Base64-encoded over the network, as UniFi Protect already does when it
  pulls the stream; keep app host and containers in a trusted segment. A
  `DESCRIBE` also makes go2rtc start a stream nobody is watching (for a
  Mobotix or Loxone camera: the ffmpeg encoder) until the check disconnects;
  with Protect recording continuously this does not occur. No longer shown: connected clients and UniFi
  connections per camera, the go2rtc consumer count, received bytes and the
  bitrate and packet rate derived from them (Influx fields `consumers`,
  `consumer_alive`, `bytes_recv_total`, `packets_total`,
  `actual_bitrate_kbps`, `packet_rate_pps` stay empty), and codec profile and
  level. Resolution is shown only if the SDP announces it. The phantom
  adoption alert is unaffected (it uses Protect's recording state). The hub
  wizard's stream count now comes from the bridge configuration the app
  deploys.
- **Changing a Bambu access code rewrites the container's go2rtc
  configuration** and restarts go2rtc only if it is running (an idle printer
  in adaptive mode stays dormant). It used to patch the running stream over
  the go2rtc API, which left the stored configuration on the old code.
- **Camera probing uses an RTSP `DESCRIBE` instead of `ffprobe`.** The FPS
  shown in camera details is now the frame rate the camera announces in its
  SDP, not a measured rate of received frames; it may be empty if the camera
  announces none.

### Upgrade notes
- **A stored UDM SSH key path outside `/opt/ip-cam-master/data/`** (or with a
  file name not starting with `udm`) stops key generation, the SSH test and
  the Protect log download with "Schlüsselpfad nur direkt unter …"; set the
  path in **Settings → UniFi** to a file in that directory (default
  `udm_key`) and generate the key again.
- **Restoring a backup needs a login.** In YOLO mode, set up a login first
  (**Settings**), restore, then switch YOLO mode back on if wanted. Each
  restore leaves a copy of the replaced database in `data/backups/`
  (`vor-restore-*.db`); remove old copies there by hand when no longer needed.
  After a restore, enter again: a UDM or Proxmox SSH password whose host key
  is not pinned (yet) on this box, and every password entered after the
  backup was made. Both are removed by the restore on purpose, so a backup
  edited by hand cannot send a stored password to another machine.
  Backups and the restore staging file are readable by the service user
  only (directory 0700, files 0600).
- **Delete old database copies by hand.** Copies in
  `/opt/ip-cam-master/data/backups/` written by earlier versions still hold the
  Protect stream links in clear text (whoever has one opens the stream without
  a login) and may be readable by other users of the VM. Check the list with
  `ls -l /opt/ip-cam-master/data/backups/` and remove the copies that are older
  than this update. Also since this version a copy made before an update or a
  restore keeps old links when the disk is too full to clean it; it stays on
  this disk, readable by the service user only (0600), and the update log says so.
- **Python 3 is required on the Proxmox host.** Container actions run through
  a small `python3` helper on the host; without it the connection is refused
  with a message. Install it (`apt install python3`) and reconnect.
- **Hostnames with underscore or non-ASCII (IDN) characters are rejected.**
  This applies to the Proxmox host in **Settings** (API and SSH connections
  fail) and to camera addresses: for existing cameras stored with such a
  hostname, probe, reboot and credential changes answer
  `400 Invalid IP or hostname`, onboarding stops with the same error, and
  generating the go2rtc configuration (Loxone: the nginx auth proxy) fails.
  Use an IP address or an ASCII hostname instead (IDN: the `xn--` form).
- **If the update button reports "dirty tree"**, run the install command on the
  Proxmox host once (it detects the VM and updates it); later updates work with
  the button again.
- **`ORIGIN` in `/opt/ip-cam-master/.env`.** Same-origin checks compare
  against it. New installs write `ORIGIN=http://<first IPv4 of the VM>`;
  older installs get it on the update, from the installer or on the first start
  of the app (`.env` is then set to mode 600). If the
  browser opens the app under a host name or another address, change
  `ORIGIN` accordingly and run `systemctl restart ip-cam-master`, otherwise
  saving settings and revealing passwords answer 403.
- **The app answers only under the address in `ORIGIN`.** If you open it
  under a host name, another IP or another port as well, add each of them to
  `ALLOWED_HOSTS=` in `/opt/ip-cam-master/.env` (comma-separated, e.g.
  `ALLOWED_HOSTS=ipcam.lan,192.168.3.51`) and run
  `systemctl restart ip-cam-master`; otherwise the browser shows
  "Nicht erlaubt: unbekannte Adresse". A reverse proxy on the box must pass
  the client's `Host` on (nginx: `proxy_set_header Host $host`).
- **Installer hands over the Proxmox settings as a file.** Instead of an
  unauthenticated `PUT /api/settings`, `install.sh` writes
  `data/install-settings.json` (root only, over ssh stdin); the app imports
  and encrypts it on start and deletes the file, also when it is invalid.
  The installer waits for `/login` instead of `/api/settings` and warns if
  the file was not imported.
- **Cameras or discovery with a host name and a saved login** answer 400
  (`Gespeicherte Logins nur an IP-Adressen im lokalen Netz`). Use the
  camera's IP address, or type the login instead of selecting the saved one.
- **Scripts calling `/api/settings`** need a session cookie now; `GET` no
  longer returns secrets.

### Known limitations
- **YOLO mode means no protection inside the network.** Without a login
  every client in the network can use the app, change settings and manage
  containers; stored secrets are not returned and stay bound to their host,
  but a changed host still removes them. Use a login wherever other people
  or devices share the network.
- **Link-local addresses count as private** (169.254.0.0/16, fe80::/10), so a
  saved camera login may be sent to such an address; cameras without DHCP
  use them.
- **Cameras saved earlier with a host name keep their stored login.** The
  private-address rule applies when a saved login is selected for a camera
  (onboarding, connection tests, discovery); cameras already stored with a
  host name still send their login to that host. Change such cameras to their
  IP address.
- **Bambu Lab RTSPS (port 322) Digest path not yet verified on a printer.**
  The changed RTSP authentication was tested against Mobotix and in unit
  tests; on a Bambu printer it is untested. If the pre-flight fails after
  updating, please open an issue.
- **Basic authentication over plain RTSP sends the password readable.** If a
  camera offers only Basic, the app still uses it; on RTSP without TLS the
  password then crosses the network in clear text. Keep such cameras in a
  separate network segment.
- **Streams that stay open in the LAN.** The still image of a camera
  container and the hub bridge for Loxone and RTSP consumers have no login.
  Cameras set up with an older version keep their older, less protected setup
  until **Neu einrichten**. Restrict access to the containers by network
  segment or firewall so that only the app host, the Protect console and your
  own consumers reach them.

## [v1.4] - 2026-06-11

### Added
- **Bird-Eye-View (M0–M2)** — camera-to-aerial-map projection: plumb-line
  fisheye calibration + ground homography proven against real anchors
  (spike `.planning/spikes/birdeye-m0/`), pure mapping module
  `birdeye-mapper.ts` (per-camera calibration registry, foot-point mapping,
  horizon/bounds guards; 9 oracle tests), and a live map page **`/live/karte`**:
  aerial photo with live detection positions (person/vehicle dots,
  age fade) fed by `GET /api/detections/birdeye`. The endpoint queries the
  Protect events REST API on demand and whitelist-copies positions only —
  the PII-free MQTT/MinimalEvent contract is untouched. A 30s circuit
  breaker plus client poll backoff protect the shared Protect client (and
  thus the night-watch event stream) from error storms.

### Added
- **Recognition seam + night-watch known-exemption** — Protect's face/plate
  matching now flows as a PII-free boolean stream on
  `ipcam/<cam>/recognition` (`{camera, kind, known, ts}`; names, plate text,
  `faceEmbed` biometrics die at a second structural gate). The night watch
  suppresses alarms for known faces (90s, global — a departure is a multi-cam
  event) and known vehicles (vehicle alarms only); unknown-face/-vehicle
  verdicts override their scope, and the alarm path holds a stepped 12s grace
  (verdicts land at event end) with the snapshot taken at detection time.
  Fail-open throughout: no verdict means the alarm fires as before.

### Changed
- **Night-watch window is now dusk-based** (operator request: fixed 22:00–06:00
  ignores the season — winter darkness starts ~17:00). Night = sun below -6°
  (civil twilight), computed locally (NOAA-simplified formula, verified ≤1.2 min
  against sunrise-sunset.org for summer and winter solstice). Home coordinates
  come from launchd env (`NIGHTWATCH_LAT`/`LON`, strictly parsed and
  range-checked — invalid/empty values fall back loudly to the fixed window,
  never to wrong coordinates); they are never committed. Heartbeat now fires at
  dusk (arm time) instead of 22:00.

### Fixed
- **Night-watch tuning v2** (first-night review: 9 alarms, 0 threats) — global
  90s incident window so one physical event fires ONE full alarm (new cameras
  add a short text-only follow-up instead of full silence; stale QoS1 replays
  never claim the window), per-camera score floor (Park ≥ 75, footpath-facing),
  safe test mode (random mqtt clientId + `clean:true`, outbox/data redirect),
  flood-cap no longer counts failed sends. Hardened per Codex refute review.

## [v1.3] — 2026-06-11

### Added
- **Lean Detection pipeline** — local-first tap on UniFi Protect's smart
  detections: self-healing long-lived Protect websocket (`ProtectConnection`,
  cursor-fresh reconnect, backoff + jitter, silence watchdog), `DetectionTap`
  FSM turning raw events into finalized, PII-free `MinimalEvent`s
  (confirm/end, per-camera cooldown, TTL reaper), `DetectionPublisher` MQTT
  egress (`ipcam/<cam>/detection`, retained health + LWT), boot wiring into
  the scheduler, and read-only status/SSE routes.
- **`/live` view** — live detection feed (SSE) with liveness banner
  (quiet ≠ dead), camera picker, ~1 fps live snapshot proxy and detection
  badge.
- **Night-watch alarm (Mac sidecar)** — `scripts/night-watch/night-watch.mjs`:
  nighttime (22:00–06:00) Telegram alerts with live snapshot for persons on
  outdoor cams / vehicles on driveway cams; per-camera cooldown, flood cap,
  animals + indoor never alert. Journals every confirmed event with its rule
  decision to `data/night-watch/` as the review queue for the vision-based
  self-tuning loop.
- **Debug platform** — per-camera debug health panel, go2rtc/ONVIF-bridge
  probes, codec + stream-rate metrics, homepage health strip, stream-health
  sampler (30 s) with phantom-adoption alert, InfluxDB v2 telemetry sink,
  `stream_health` snapshot table.

### Fixed
- Protect event camera id parsed from `camera` (not `cameraId`) — the tap now
  actually catches live detections.
- Self-heal silent websocket death via reset-before-rebootstrap; in-flight
  guard + connect timeout; health race closed; MQTT topic sanitized; stale
  cooldown-map entries pruned.
- `/live` stale detection badge (ticking clock, hides on `ended`).
- P22 stream semantics: Loxone-MJPEG on `exec:` pipeline (go2rtc 1.9.14
  shorthand broken), cam-direct vs hub-bridge MJPEG links, VAAPI cap 6→12,
  third-party noise hidden in `/kameras`.

## [v1.2] — 2026-05-02

Protect adoption debugging milestone (UAT closed 2026-05-15): source-bug
fixes around adoption flow, MJPEG one-view-per-card, Protect port-1984
adoption semantics.

## [v1.1] — earlier

First production milestone on the VM (camera onboarding, go2rtc/LXC
provisioning, ONVIF bridge).

## [v1.0] — earlier

Initial release.
