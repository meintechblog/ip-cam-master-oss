#!/bin/bash
#
# ip-cam-master self-update runner — 9-stage pipeline with two-stage rollback.
# Phase 24 (UPD-AUTO-04, UPD-AUTO-07).
#
# Spawned by `systemctl start --no-block ip-cam-master-updater.service`.
# Reads its environment from /run/ip-cam-master-update.env (written by
# spawnUpdateRun() in src/lib/server/services/update-runner.ts):
#   LOG, EXITCODE_FILE, PRE_SHA, PRE_SCHEMA_HASH, TARGET_SHA, UPDATE_TRIGGER
#
# Writes incremental progress to $LOG with `[stage=<name>]` markers the
# UI's UpdateStageStepper parses. Final exit code goes to $EXITCODE_FILE
# AND the .update-state/state.json file (atomic via Python3 tmp+rename
# so the Node side reading state.json never sees partial JSON).
#
# Exit codes:
#   0 = success
#   1 = failed before rollback (bad args, lock, preflight)
#   2 = failed but rolled back to PRE_SHA (stage1 or stage2)
#   3 = failed AND rollback failed (manual SSH intervention required)

set -o pipefail

PRE_SHA="${PRE_SHA:-${1:-}}"
PRE_SCHEMA_HASH="${PRE_SCHEMA_HASH:-${2:-}}"
TARGET_SHA="${TARGET_SHA:-}"
UPDATE_TRIGGER="${UPDATE_TRIGGER:-manual}"
LOG="${LOG:-/tmp/ip-cam-master-update-$(date +%s).log}"
EXITCODE_FILE="${EXITCODE_FILE:-${LOG%.log}.exitcode}"
INSTALL_DIR="${INSTALL_DIR:-/opt/ip-cam-master}"
LOCK_FILE="/run/ip-cam-master-deploy.lock"
STATE_DIR="$INSTALL_DIR/.update-state"
STATE_FILE="$STATE_DIR/state.json"
SNAPSHOT_DIR="$STATE_DIR/snapshots"
SNAPSHOT_KEEP=3
SERVICE_NAME="ip-cam-master"
HEALTH_URL="http://127.0.0.1/api/version"
DRAIN_URL="http://127.0.0.1/api/internal/prepare-for-shutdown"
HEALTH_TIMEOUT=60
DRAIN_TIMEOUT=30

# --- Helpers -----------------------------------------------------------

touch "$LOG"

log() {
	local ts
	ts="$(date '+%H:%M:%S')"
	echo "[$ts] $*" | tee -a "$LOG"
}

stage() {
	echo "[stage=$1]" | tee -a "$LOG"
	log "→ stage: $1"
}

write_exit() {
	echo "$1" > "$EXITCODE_FILE"
}

# Atomic state.json mutation via Python3 (tmp + os.replace).
# Args: <key>=<value> ...
# Values are JSON-serialised: bare numbers/booleans pass through,
# strings get JSON-quoted. `null` is a literal null. `auto:<expr>`
# evaluates a python expression (used for time.time() etc).
state_patch() {
	if ! command -v python3 >/dev/null 2>&1; then
		log "WARNING: python3 not present, state.json not patched"
		return 0
	fi
	mkdir -p "$STATE_DIR"
	python3 - "$STATE_FILE" "$@" <<'PYEOF'
import json, os, sys, time
path = sys.argv[1]
patch = {}
for arg in sys.argv[2:]:
	if '=' not in arg:
		continue
	key, raw = arg.split('=', 1)
	if raw == 'null':
		patch[key] = None
	elif raw in ('true', 'false'):
		patch[key] = (raw == 'true')
	elif raw.startswith('json:'):
		patch[key] = json.loads(raw[5:])
	elif raw.startswith('time:'):
		patch[key] = time.time()
	else:
		patch[key] = raw
state = {}
try:
	with open(path) as f:
		state = json.load(f)
except Exception:
	state = {}
state.update(patch)
tmp = path + ".tmp"
with open(tmp, 'w') as f:
	json.dump(state, f, indent=2)
os.replace(tmp, path)
PYEOF
}

# --- Lock acquisition --------------------------------------------------

exec 9>"$LOCK_FILE" || {
	log "ERROR: cannot open lock file $LOCK_FILE"
	echo "=== UPDATE_RESULT: failed (lock open failed, nothing changed) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
}
if ! flock -n 9; then
	log "ERROR: another deploy/update is already running (lock held on $LOCK_FILE)"
	echo "=== UPDATE_RESULT: failed (deploy lock busy, nothing changed) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

# --- Pre-flight stage --------------------------------------------------

stage preflight

if [ -z "$PRE_SHA" ] || [ -z "$PRE_SCHEMA_HASH" ]; then
	log "ERROR: missing PRE_SHA or PRE_SCHEMA_HASH"
	echo "=== UPDATE_RESULT: failed (bad args, nothing changed) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

if [ ! -d "$INSTALL_DIR/.git" ]; then
	log "ERROR: $INSTALL_DIR is not a git working tree"
	echo "=== UPDATE_RESULT: failed (not a git tree) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

cd "$INSTALL_DIR" || {
	log "ERROR: cannot cd to $INSTALL_DIR"
	echo "=== UPDATE_RESULT: failed (cd failed) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
}

# Disk space — require ≥500 MB free in install dir
free_kb="$(df --output=avail -k . 2>/dev/null | tail -n1 | tr -d ' ')"
if [ -n "$free_kb" ] && [ "$free_kb" -lt 512000 ]; then
	log "ERROR: insufficient disk space: ${free_kb} KB free, need ≥500 MB"
	echo "=== UPDATE_RESULT: failed (disk full) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

# Node version — require ≥22
if ! command -v node >/dev/null 2>&1; then
	log "ERROR: node not found in PATH"
	write_exit 1
	exit 1
fi
node_major="$(node --version | sed 's/^v\([0-9]*\).*/\1/')"
if [ "$node_major" -lt 22 ]; then
	log "ERROR: node ${node_major} < 22"
	write_exit 1
	exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
	log "ERROR: npm not found in PATH"
	write_exit 1
	exit 1
fi

# Working tree must be clean
if ! git diff-index --quiet HEAD --; then
	log "ERROR: working tree dirty — aborting"
	echo "=== UPDATE_RESULT: failed (dirty tree) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

# Left over from an update that was cut off: it may hold the only copy of the
# running packages and build. install.sh has the same rule.
if [ -e .update-alt ]; then
	log "ERROR: $INSTALL_DIR/.update-alt exists (an update was cut off); move node_modules and build back from there, then remove it"
	echo "=== UPDATE_RESULT: failed (.update-alt left over, nothing changed) ===" | tee -a "$LOG"
	write_exit 1
	exit 1
fi

state_patch "stage=preflight" "updateStartedAt=time:" "rollbackHappened=false"

log "Pre-flight ok. From=$PRE_SHA target=${TARGET_SHA:-<latest origin/main>} trigger=$UPDATE_TRIGGER"

# --- Snapshot stage ----------------------------------------------------

stage snapshot
# The snapshot holds .env (DB_ENCRYPTION_KEY): root only.
mkdir -p "$SNAPSHOT_DIR"
chmod 700 "$STATE_DIR" "$SNAPSHOT_DIR"
chmod 600 "$SNAPSHOT_DIR"/*.tar.gz 2>/dev/null
SNAPSHOT_FILE="$SNAPSHOT_DIR/${PRE_SHA}.tar.gz"
if [ ! -f "$SNAPSHOT_FILE" ]; then
	log "Creating snapshot: $SNAPSHOT_FILE"
	( umask 077; exec tar -czf "$SNAPSHOT_FILE" \
		--exclude='node_modules' \
		--exclude='.svelte-kit' \
		--exclude='build' \
		--exclude='.update-state' \
		--exclude='.update-alt' \
		--exclude='data' \
		-C "$INSTALL_DIR" . ) 2>>"$LOG" || {
		log "WARNING: snapshot tar failed (non-fatal — proceeding without rollback stage 2)"
		rm -f "$SNAPSHOT_FILE"
	}
else
	log "Snapshot already exists for $PRE_SHA"
fi
# Retain only last $SNAPSHOT_KEEP snapshots (oldest first by mtime)
ls -t "$SNAPSHOT_DIR"/*.tar.gz 2>/dev/null | tail -n +$((SNAPSHOT_KEEP + 1)) | xargs -r rm -f
state_patch "stage=snapshot"

# --- Drain stage -------------------------------------------------------

stage drain
log "Draining live connections + WAL checkpoint via $DRAIN_URL"
# Only 200 counts: curl -f takes a redirect to the login page for a success.
DRAIN_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time "$DRAIN_TIMEOUT" -X POST -H "Host: 127.0.0.1" "$DRAIN_URL" 2>>"$LOG" || true)"
if [ "$DRAIN_CODE" = "200" ]; then
	log "Drain ok"
else
	log "WARNING: drain endpoint returned ${DRAIN_CODE:-nothing} instead of 200 (proceeding)"
fi
state_patch "stage=drain"

# --- Rollback function -------------------------------------------------

# 1 once the install stage begins to set the running packages and build aside.
PACKAGES_ASIDE=0

# put_back_old — the packages and build of PRE_SHA back from .update-alt, without npm or the registry: npm ci deletes node_modules first, so a
# rollback that needs the registry fails when the registry is the reason. The
# new ones are moved out of the way first, so each copy exists at every moment.
# Returns 1 when a folder stays in .update-alt; each one that came back stays
# back. Leftovers of the cleanup are only logged.
put_back_old() {
	local d ok=0
	[ -d .update-alt ] || return 0
	for d in node_modules build; do
		[ -e ".update-alt/$d" ] || continue
		if [ -e "$d" ] && ! mv "$d" ".update-alt/$d.neu"; then
			ok=1
			continue
		fi
		mv ".update-alt/$d" "$d" || ok=1
	done
	rm -rf .update-alt/node_modules.neu .update-alt/build.neu
	if [ "$ok" = 0 ]; then
		rmdir .update-alt 2>/dev/null || log "WARNING: .update-alt not empty, left in place"
	fi
	return "$ok"
}

# restore_packages — node_modules and build of PRE_SHA in place, for both
# rollback stages: first from .update-alt without
# npm; npm ci only when the packages of PRE_SHA are not in place (packages that
# came back are never deleted again), npm run build only when the build is not.
restore_packages() {
	if [ "$PACKAGES_ASIDE" = 1 ]; then
		if put_back_old; then
			log "Packages and build of $PRE_SHA put back from .update-alt"
		else
			log "WARNING: not everything came back from .update-alt"
		fi
	fi
	if [ ! -d node_modules ] || [ -e .update-alt/node_modules ]; then
		log "node_modules of $PRE_SHA not in place: npm ci"
		npm ci 2>&1 | tee -a "$LOG" || return 1
	fi
	if [ ! -d build ] || [ -e .update-alt/build ]; then
		log "build of $PRE_SHA not in place: npm run build"
		npm run build 2>&1 | tee -a "$LOG" || return 1
	fi
	return 0
}

# stop_service — the running version goes before its files change: "systemctl
# start" leaves a running (new) version running. Returns 1
# while the app still runs: then nothing is replaced.
stop_service() {
	systemctl stop "$SERVICE_NAME" 2>&1 | tee -a "$LOG"
	case "$(systemctl show -p ActiveState --value "$SERVICE_NAME" 2>/dev/null)" in
		inactive|failed) return 0 ;;
	esac
	log "ERROR: $SERVICE_NAME still runs after systemctl stop"
	return 1
}

rollback() {
	# The rollback runs to its end: a stop of the updater unit or a second
	# signal must not leave the app stopped halfway.
	trap '' TERM INT HUP
	local reason="$1"
	log "ROLLBACK reason: $reason"

	# --- Stage 1: git reset + old packages back + restart ---------
	log "Rollback stage 1: git reset --hard $PRE_SHA"
	state_patch "rollbackHappened=true" "rollbackReason=$reason" "rollbackStage=stage1"

	if stop_service && git reset --hard "$PRE_SHA" 2>&1 | tee -a "$LOG"; then
		if restore_packages; then
			log "Stage 1: starting service"
			if systemctl start "$SERVICE_NAME" 2>&1 | tee -a "$LOG"; then
				log "Stage 1: verifying"
				if verify_health "$PRE_SHA"; then
					log "Stage 1 rollback succeeded"
					echo "=== UPDATE_RESULT: failed ($reason, rolled back stage1) ===" | tee -a "$LOG"
					state_patch "updateStatus=rolled_back" "rollbackStage=stage1"
					write_exit 2
					exit 0
				fi
			fi
		fi
	fi

	# --- Stage 2: tar restore from snapshot -----------------------
	log "Rollback stage 1 failed — escalating to stage 2 (tar restore)"
	state_patch "rollbackStage=stage2"

	if [ ! -f "$SNAPSHOT_FILE" ]; then
		log "ERROR: no snapshot file available for stage 2"
	elif stop_service; then
		log "Stage 2: extracting $SNAPSHOT_FILE"
		if tar -xzf "$SNAPSHOT_FILE" -C "$INSTALL_DIR" 2>&1 | tee -a "$LOG"; then
			# The snapshot holds neither packages nor build: those of PRE_SHA from
			# .update-alt (or kept from stage 1); npm only for what is missing.
			restore_packages || log "WARNING: stage 2 could not put packages and build in place"
			log "Stage 2: starting service"
			if systemctl start "$SERVICE_NAME" 2>&1 | tee -a "$LOG"; then
				if verify_health "$PRE_SHA"; then
					log "Stage 2 rollback succeeded"
					echo "=== UPDATE_RESULT: failed ($reason, rolled back stage2) ===" | tee -a "$LOG"
					state_patch "updateStatus=rolled_back" "rollbackStage=stage2"
					write_exit 2
					exit 0
				fi
			fi
		fi
	fi

	log "BOTH ROLLBACK STAGES FAILED — manual intervention required"
	# Stage 2 may have stopped an app whose packages and build are in place:
	# one last start, so the box answers and shows the failure.
	# The result stays "rollback failed".
	if [ -d node_modules ] && [ -d build ]; then
		case "$(systemctl show -p ActiveState --value "$SERVICE_NAME" 2>/dev/null)" in
			active|activating|reloading) ;;
			*)
				log "Rollback failed, last attempt: starting $SERVICE_NAME as it is"
				systemctl start "$SERVICE_NAME" 2>&1 | tee -a "$LOG" || log "WARNING: last start failed"
				;;
		esac
	fi
	echo "=== UPDATE_RESULT: failed ($reason, rollback failed) ===" | tee -a "$LOG"
	state_patch "updateStatus=failed"
	write_exit 3
	exit 0
}

# verify_health <expected_sha> — returns 0 if /api/version reports
# matching SHA AND dbHealthy=true within $HEALTH_TIMEOUT seconds.
verify_health() {
	local expected="$1"
	local deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		local body
		body="$(curl -fs --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
		if [ -n "$body" ]; then
			# Parse with python (json) — avoids bash JSON pain.
			local check
			check="$(python3 -c "
import json, sys
try:
	d = json.loads(sys.stdin.read())
	if d.get('sha') == '$expected' and d.get('dbHealthy') is True:
		print('ok')
	else:
		print('mismatch sha=', d.get('sha'), 'db=', d.get('dbHealthy'))
except Exception as e:
	print('parse-error', e)
" <<<"$body" 2>>"$LOG")"
			if [ "$check" = "ok" ]; then
				return 0
			fi
		fi
		sleep 2
	done
	log "verify timed out after ${HEALTH_TIMEOUT}s"
	return 1
}

# --- Stop stage --------------------------------------------------------

stage stop
# From the stop on, a stop of the updater unit (TERM to its control group) or
# a shutdown puts the old version back: bash runs the trap
# once the running child (npm, git) has ended. The rollback looks at the state
# (PACKAGES_ASIDE) and ignores further signals.
trap 'rollback "signal"' TERM INT HUP
log "Stopping $SERVICE_NAME"
# Nothing changes under a running app; up to here nothing
# has changed, the running version stays.
if ! stop_service; then
	echo "=== UPDATE_RESULT: failed (service did not stop, nothing changed) ===" | tee -a "$LOG"
	state_patch "updateStatus=failed"
	write_exit 1
	exit 1
fi
state_patch "stage=stop"

# --- Fetch stage -------------------------------------------------------

stage fetch
if ! git fetch origin main 2>&1 | tee -a "$LOG"; then
	rollback "fetch failed"
fi
state_patch "stage=fetch"

# --- Install stage -----------------------------------------------------

stage install
if ! git reset --hard origin/main 2>&1 | tee -a "$LOG"; then
	rollback "git reset failed"
fi
NEW_SHA="$(git rev-parse HEAD)"
log "Worktree at $NEW_SHA"

# Always: install.sh removes the build tools at its end (npm prune --omit=dev).
# What stays is not a sign of a complete tree: vite and rollup are kept for
# runtime packages, esbuild and the native rollup package go, and the build
# fails although nothing changed (measured on a VM).
# The running packages and build go aside by rename, not away:
# the rollback puts them back without npm (see put_back_old).
# PACKAGES_ASIDE before the mkdir: a stop right after it would otherwise leave
# an empty .update-alt that blocks every later update;
# put_back_old takes an empty or missing .update-alt.
PACKAGES_ASIDE=1
mkdir .update-alt || rollback "cannot create .update-alt"
for d in node_modules build; do
	if [ -e "$d" ]; then
		mv "$d" ".update-alt/$d" || rollback "cannot set $d aside"
	fi
done
log "Installing packages — npm ci"
if ! npm ci 2>&1 | tee -a "$LOG"; then
	rollback "npm ci failed"
fi

# Schema-hash compare (non-blocking)
if [ -f "src/lib/server/db/schema.ts" ]; then
	POST_SCHEMA_HASH="$(sha256sum src/lib/server/db/schema.ts | awk '{print $1}')"
	if [ "$POST_SCHEMA_HASH" != "$PRE_SCHEMA_HASH" ]; then
		# The new version changes the database at its start (db/startup-schema.ts:
		# new tables, added columns); a rollback keeps those changes, which the
		# old version ignores while they stay additive (startup-schema-additive.test.ts).
		log "schema.ts changed — db/startup-schema.ts applies it at the start; verify post-restart"
	fi
fi
state_patch "stage=install"

# --- Build stage -------------------------------------------------------

stage build
rm -rf .svelte-kit build
if ! npm run build 2>&1 | tee -a "$LOG"; then
	rollback "build failed"
fi
state_patch "stage=build"

# --- Start stage -------------------------------------------------------

stage start
if ! systemctl start "$SERVICE_NAME" 2>&1 | tee -a "$LOG"; then
	rollback "service start failed"
fi
state_patch "stage=start"

# --- Verify stage ------------------------------------------------------

stage verify
log "Polling $HEALTH_URL — expecting sha=$NEW_SHA AND dbHealthy=true (timeout ${HEALTH_TIMEOUT}s)"
if ! verify_health "$NEW_SHA"; then
	rollback "verify timeout — service unhealthy after restart"
fi

# --- Success -----------------------------------------------------------

# The new version runs; a signal now must not roll back from a half-removed copy.
trap '' TERM INT HUP
rm -rf .update-alt
log "Update complete: $PRE_SHA -> $NEW_SHA"
state_patch \
	"updateStatus=idle" \
	"currentSha=$NEW_SHA" \
	"rollbackSha=$PRE_SHA" \
	"rollbackHappened=false" \
	"rollbackReason=null" \
	"rollbackStage=null" \
	"targetSha=null" \
	"stage=verify"
echo "=== UPDATE_RESULT: success ($PRE_SHA -> $NEW_SHA) ===" | tee -a "$LOG"
write_exit 0
exit 0
