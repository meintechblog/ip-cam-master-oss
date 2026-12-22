#!/usr/bin/env bash
set -euo pipefail

# ──────────────────────────────────────────────────────
# IP-Cam-Master Installer (Proxmox Host)
# Usage: curl -fsSL https://raw.githubusercontent.com/meintechblog/ip-cam-master-oss/main/install.sh | bash
#
# This script runs on the Proxmox host and creates a
# Debian 12 VM with the app fully provisioned inside it.
# ──────────────────────────────────────────────────────

# ── Parse flags ───────────────────────────────────────

AUTO_YES=false
for arg in "$@"; do
  case "$arg" in
    --yes|-y) AUTO_YES=true ;;
  esac
done

# ── Constants ─────────────────────────────────────────

VM_NAME="ip-cam-master"
VM_TAG="ip-cam-master"
REPO_URL="https://github.com/meintechblog/ip-cam-master-oss.git"
APP_DIR="/opt/ip-cam-master"
PVE_USER="ipcm@pve"
PVE_TOKEN_NAME="ipcm"
PVE_ROLE="IPCamMaster"
IMG_URL="https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2"
IMG_CACHE="/var/lib/vz/template/iso/debian-13-genericcloud-amd64.qcow2"
INSTALLER_KEY="/root/.ssh/ipcm_installer"
SERVICE_NAME="ip-cam-master"

# ── Helpers ───────────────────────────────────────────

banner() {
  echo ""
  echo "======================================"
  echo "  IP-Cam-Master Installer"
  echo "======================================"
  echo ""
}

step() {
  echo ">> $1"
}

error_exit() {
  echo ""
  echo "FEHLER: $1" >&2
  exit 1
}

confirm() {
  if [ "$AUTO_YES" = true ]; then
    echo "$1 y (--yes)"
    return 0
  fi
  # read from /dev/tty so it works with curl|bash (stdin is the script)
  if [ -e /dev/tty ]; then
    read -rp "$1 " REPLY < /dev/tty
  else
    read -rp "$1 " REPLY
  fi
  case "${REPLY,,}" in
    y|yes) return 0 ;;
    *) echo "Abgebrochen."; exit 0 ;;
  esac
}

# ── VM Detection ──────────────────────────────────────

detect_existing_vm() {
  pvesh get /cluster/resources --type vm --output-format json 2>/dev/null \
    | jq -r '.[] | select(.type=="qemu" and .tags!=null and (.tags | contains("ip-cam-master"))) | .vmid' \
    | head -1
}

get_vm_ip() {
  local vmid="$1"
  local max=60
  local i=0

  # Get VM's MAC address from config
  local mac
  mac=$(qm config "$vmid" | grep -oP 'virtio=\K[A-Fa-f0-9:]+' | head -1)
  if [ -z "$mac" ]; then
    error_exit "Konnte MAC-Adresse fuer VM $vmid nicht ermitteln."
  fi
  mac=$(echo "$mac" | tr '[:upper:]' '[:lower:]')

  while [ $i -lt $max ]; do
    # Method 1: Try qm guest agent (if running)
    local ip
    ip=$(qm agent "$vmid" network-get-interfaces 2>/dev/null \
      | jq -r '.[] | select(.name != "lo") | .["ip-addresses"][]? | select(.["ip-address-type"] == "ipv4") | .["ip-address"]' \
      | head -1) || true
    if [ -n "$ip" ] && [ "$ip" != "null" ]; then
      echo "$ip"
      return 0
    fi

    # Method 2: ARP table lookup by MAC (IPv4 only — skip fe80:: link-local)
    ip=$(ip neigh show 2>/dev/null | grep -i "$mac" | awk '{print $1}' | grep -v '^fe80' | grep '\.' | head -1) || true
    if [ -n "$ip" ]; then
      echo "$ip"
      return 0
    fi

    # Method 3: arp command fallback
    ip=$(arp -an 2>/dev/null | grep -i "$mac" | grep -oP '\(\K[0-9.]+' | head -1) || true
    if [ -n "$ip" ]; then
      echo "$ip"
      return 0
    fi

    # Ping broadcast to populate ARP table
    if [ $((i % 6)) -eq 5 ]; then
      local subnet
      subnet=$(ip -4 addr show vmbr0 2>/dev/null | grep -oP 'inet \K[0-9.]+' | head -1)
      if [ -n "$subnet" ]; then
        ping -c 1 -b "${subnet%.*}.255" >/dev/null 2>&1 || true
      fi
    fi

    i=$((i + 1))
    sleep 5
  done
  error_exit "Konnte keine IP-Adresse fuer VM $vmid ermitteln (Timeout nach $((max * 5))s). MAC: $mac"
}

wait_for_ssh() {
  local ip="$1"
  local max=30
  local i=0

  while [ $i -lt $max ]; do
    if ssh -o StrictHostKeyChecking=no -o ConnectTimeout=3 -o BatchMode=yes \
         -i "$INSTALLER_KEY" root@"$ip" "echo ok" >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 1))
    sleep 5
  done
  error_exit "SSH-Zugriff auf $ip nicht moeglich (Timeout nach $((max * 5))s)."
}

# ── Cleanup trap for fresh install ────────────────────

CREATED_VMID=""
cleanup_on_failure() {
  if [ -n "$CREATED_VMID" ]; then
    echo ""
    echo ">> Raeume fehlgeschlagene Installation auf (VM $CREATED_VMID)..."
    qm stop "$CREATED_VMID" 2>/dev/null || true
    qm destroy "$CREATED_VMID" --purge 2>/dev/null || true
  fi
  error_exit "Installation abgebrochen. Pruefe die Ausgabe oben."
}

# ── Fresh Install ─────────────────────────────────────

fresh_install() {
  trap cleanup_on_failure ERR

  # Hardware check: VAAPI required for video transcoding
  if [ ! -e /dev/dri/renderD128 ]; then
    echo ""
    echo "========================================"
    echo "  FEHLER: Keine VAAPI-Hardware gefunden"
    echo "========================================"
    echo ""
    echo "  /dev/dri/renderD128 existiert nicht."
    echo ""
    echo "  IP-Cam-Master benoetigt eine Intel GPU mit VAAPI-Support"
    echo "  fuer die Hardware-Transcodierung (MJPEG → H.264)."
    echo "  Ohne passende GPU funktioniert die Kamera-Pipeline nicht."
    echo ""
    echo "  Unterstuetzte Plattformen:"
    echo "    - Intel Core (6. Generation+) / Xeon E3 v5+"
    echo "    - Intel Atom (Apollo Lake, Gemini Lake, Jasper Lake)"
    echo "    - Intel N-Series (N95, N100, N200, N305)"
    echo ""
    error_exit "Installation abgebrochen. Bitte nutze einen Host mit Intel GPU."
  fi
  step "VAAPI-Hardware erkannt: /dev/dri/renderD128"

  # Security warning (D-07, D-09)
  echo "WARNUNG: Dieses Skript wird:"
  echo "  - Eine VM auf diesem Proxmox-Host erstellen"
  echo "  - Einen API-Token fuer die VM erstellen"
  echo "  - Der VM SSH-Zugriff auf diesen Host geben"
  echo ""
  confirm "Moechtest du fortfahren? (y/N)"

  # Detect storage (Pitfall 1)
  NODE=$(hostname)
  STORAGE=$(pvesh get /nodes/"$NODE"/storage --output-format json \
    | jq -r '[.[] | select(.content | contains("images"))] | .[0].storage')
  if [ -z "$STORAGE" ] || [ "$STORAGE" = "null" ]; then
    error_exit "Kein passender Storage gefunden."
  fi
  step "Verwende Storage: $STORAGE"

  # Download Debian 13 cloud image for VM (cached)
  if [ ! -f "$IMG_CACHE" ]; then
    step "Lade Debian 13 Cloud-Image herunter..."
    wget -q --show-progress "$IMG_URL" -O "$IMG_CACHE"
  else
    step "Debian 13 Cloud-Image bereits vorhanden (Cache)."
  fi

  # Pre-download Debian 13 LXC template for camera containers
  LXC_TEMPLATE="debian-13-standard_13.1-2_amd64.tar.zst"
  if [ ! -f "/var/lib/vz/template/cache/$LXC_TEMPLATE" ]; then
    step "Lade Debian 13 LXC-Template herunter..."
    pveam download local "$LXC_TEMPLATE" || true
  fi

  # Get next VMID
  VMID=$(pvesh get /cluster/nextid)
  CREATED_VMID="$VMID"

  # Create VM (D-10, D-11)
  step "Erstelle VM $VMID ($VM_NAME)..."
  qm create "$VMID" \
    --name "$VM_NAME" \
    --tags "$VM_TAG" \
    --memory 2048 --cores 2 \
    --net0 virtio,bridge=vmbr0 \
    --scsihw virtio-scsi-pci \
    --ostype l26 \
    --agent enabled=1

  # Import disk + cloud-init
  step "Importiere Disk und konfiguriere Cloud-Init..."
  qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$IMG_CACHE"
  qm set "$VMID" --ide2 "$STORAGE:cloudinit"
  qm set "$VMID" --boot order=scsi0
  qm set "$VMID" --serial0 socket --vga serial0
  qm disk resize "$VMID" scsi0 10G

  # Generate installer SSH key if needed
  if [ ! -f "$INSTALLER_KEY" ]; then
    step "Generiere Installer-SSH-Key..."
    mkdir -p /root/.ssh
    ssh-keygen -t ed25519 -f "$INSTALLER_KEY" -N "" -q
  fi

  # Determine network config
  HOST_IP=$(hostname -I | awk '{print $1}')
  GATEWAY=$(ip route | grep default | awk '{print $3}' | head -1)
  SUBNET_PREFIX="${HOST_IP%.*}"
  NAMESERVER=$(grep nameserver /etc/resolv.conf | head -1 | awk '{print $2}')

  # Find a free IP in the same subnet (start from .250 downward)
  VM_IP=""
  for last_octet in $(seq 250 -1 230); do
    candidate="${SUBNET_PREFIX}.${last_octet}"
    if ! ping -c 1 -W 1 "$candidate" >/dev/null 2>&1; then
      VM_IP="$candidate"
      break
    fi
  done
  if [ -z "$VM_IP" ]; then
    error_exit "Keine freie IP-Adresse im Bereich ${SUBNET_PREFIX}.230-250 gefunden."
  fi
  step "VM bekommt statische IP: $VM_IP"

  # Cloud-init config with static IP
  qm set "$VMID" --ciuser root
  qm set "$VMID" --sshkeys "${INSTALLER_KEY}.pub"
  qm set "$VMID" --ipconfig0 "ip=${VM_IP}/24,gw=${GATEWAY}"
  if [ -n "$NAMESERVER" ]; then
    qm set "$VMID" --nameserver "$NAMESERVER"
  fi

  # Clear stale known_hosts entry for this IP (VM was just created, old key is invalid)
  ssh-keygen -f /root/.ssh/known_hosts -R "$VM_IP" 2>/dev/null || true

  # Start VM + wait for SSH
  step "Starte VM..."
  qm start "$VMID"
  step "VM-IP: $VM_IP — warte auf SSH..."
  step "Warte auf SSH-Zugriff..."
  wait_for_ssh "$VM_IP"

  # Provision app inside VM via SSH (D-12, D-17, D-18, D-19, D-20, D-21)
  step "Provisioniere App in der VM..."
  VM_PUBKEY=$(ssh -o StrictHostKeyChecking=no -o BatchMode=yes -i "$INSTALLER_KEY" root@"$VM_IP" bash <<'PROVISION_SCRIPT'
set -euo pipefail
export LC_ALL=C

# Wait for cloud-init to finish (filesystem resize, network config, etc.)
if command -v cloud-init &>/dev/null; then
  cloud-init status --wait 2>/dev/null || true
fi

# Install system dependencies
apt-get update -qq
apt-get install -y -qq curl git ffmpeg qemu-guest-agent 2>&1

# Enable and start guest agent
systemctl enable qemu-guest-agent 2>/dev/null || true
systemctl start qemu-guest-agent 2>/dev/null || true

# Node.js 22 LTS via NodeSource
if ! command -v node &>/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - 2>&1
  apt-get install -y -qq nodejs 2>&1
fi

# Clone repo
git clone https://github.com/meintechblog/ip-cam-master-oss.git /opt/ip-cam-master
cd /opt/ip-cam-master

# All packages (drizzle-kit and vite are devDependencies needed for build and
# DB push). npm ci leaves package-lock.json alone; the in-app updater refuses
# to run on a changed working tree.
npm ci

# Create data directory
mkdir -p data

# Generate .env with random DB_ENCRYPTION_KEY (D-19)
DB_ENCRYPTION_KEY=$(openssl rand -hex 32)
# First IPv4 of the VM (an IPv6 first in the list would give a broken ORIGIN).
# '|| true': without an IPv4 grep fails and pipefail would end the script
# before the readable message below.
APP_IP=$(hostname -I | tr ' ' '\n' | grep -E '^([0-9]{1,3}\.){3}[0-9]{1,3}$' | head -n1 || true)
[ -n "$APP_IP" ] || { echo 'Keine IPv4-Adresse gefunden' >&2; exit 1; }
cat > .env <<EOF
# Auto-generated by IP-Cam-Master installer
DB_ENCRYPTION_KEY=$DB_ENCRYPTION_KEY
# Address the browser uses for the app. Same-origin checks compare against it,
# never against the Host header (DNS rebinding). Settings and backup download
# answer only under exactly this address (no alias, no host-rewriting proxy).
# Every request must name this host (DNS rebinding); further names the
# box is reached under go comma-separated into ALLOWED_HOSTS=, e.g.
# ALLOWED_HOSTS=ipcam.lan,nvr-proxy.lan:8080. Loopback works from the box itself.
# A reverse proxy on the box must keep the client's Host header
# (nginx: proxy_set_header Host $host), never send Host 127.0.0.1/localhost.
# Using a host name instead?
# Change it here and run: systemctl restart ip-cam-master
ORIGIN=http://$APP_IP
EOF
chmod 600 .env

# Build
npm run build

# DB migration (D-21)
npx drizzle-kit push

# Prune devDependencies after build and DB push
npm prune --omit=dev --no-save

# systemd service
cp ip-cam-master.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable ip-cam-master

# Generate VM-to-host SSH key (D-14)
mkdir -p /root/.ssh
ssh-keygen -t ed25519 -f /root/.ssh/ip-cam-master -N "" -q
cat /root/.ssh/ip-cam-master.pub
PROVISION_SCRIPT
  )

  # Add VM's public key to host's authorized_keys (D-15)
  step "Fuege VM-SSH-Key zum Host hinzu..."
  mkdir -p /root/.ssh
  echo "$VM_PUBKEY" >> /root/.ssh/authorized_keys

  # Create API token (D-08)
  step "Erstelle API-Token..."

  # Create user
  pveum user add "$PVE_USER" --comment "IP-Cam-Master service account" 2>/dev/null || true

  # Create role with minimal permissions
  pveum role add "$PVE_ROLE" --privs \
    "VM.Allocate,VM.Audit,VM.Config.Disk,VM.Config.CPU,VM.Config.Memory,VM.Config.Network,VM.Config.Options,VM.PowerMgmt,VM.Console,Datastore.AllocateSpace,Datastore.Audit,SDN.Use" \
    2>/dev/null || pveum role modify "$PVE_ROLE" --privs \
    "VM.Allocate,VM.Audit,VM.Config.Disk,VM.Config.CPU,VM.Config.Memory,VM.Config.Network,VM.Config.Options,VM.PowerMgmt,VM.Console,Datastore.AllocateSpace,Datastore.Audit,SDN.Use"

  # Delete existing token if any
  pveum user token remove "$PVE_USER" "$PVE_TOKEN_NAME" 2>/dev/null || true

  # Create token
  TOKEN_OUTPUT=$(pveum user token add "$PVE_USER" "$PVE_TOKEN_NAME" --privsep 1 --output-format json)
  TOKEN_SECRET=$(echo "$TOKEN_OUTPUT" | jq -r '.value // .data.value // empty')
  if [ -z "$TOKEN_SECRET" ]; then
    error_exit "API-Token konnte nicht erstellt werden."
  fi
  TOKEN_ID="${PVE_USER}!${PVE_TOKEN_NAME}"

  # Set ACLs (token needs / for listing, /nodes for container ops, /storage for disk allocation)
  pveum acl modify / --user "$PVE_USER" --role "$PVE_ROLE"
  pvesh set /access/acl --path / --tokens "$TOKEN_ID" --roles "$PVE_ROLE"
  pvesh set /access/acl --path "/nodes/$NODE" --tokens "$TOKEN_ID" --roles "$PVE_ROLE"
  pvesh set /access/acl --path /storage --tokens "$TOKEN_ID" --roles "$PVE_ROLE"

  # Hand the Proxmox settings to the app (D-08). /api/settings needs a login,
  # so the installer no longer uses HTTP: it drops a one-shot
  # file (root only, via ssh stdin, never argv) that the app imports, encrypts
  # and deletes on start (importInstallSettings in settings.ts).
  # JSON via jq with the values from the environment (never argv, any
  # character quoted correctly). First IPv4 of the host.
  step "Uebertrage Proxmox-Konfiguration und starte App..."
  HOST_IP=$(hostname -I | tr ' ' '\n' | grep -E '^([0-9]{1,3}\.){3}[0-9]{1,3}$' | head -n1 || true)
  [ -n "$HOST_IP" ] || error_exit "Keine IPv4-Adresse des Proxmox-Hosts gefunden."
  IPCM_HOST="$HOST_IP" IPCM_TOKEN_ID="$TOKEN_ID" IPCM_TOKEN_SECRET="$TOKEN_SECRET" jq -n '{
    proxmox_host: $ENV.IPCM_HOST,
    proxmox_token_id: $ENV.IPCM_TOKEN_ID,
    proxmox_token_secret: $ENV.IPCM_TOKEN_SECRET,
    proxmox_ssh_username: "root",
    proxmox_ssh_key_path: "/root/.ssh/ip-cam-master"
  }' | ssh -o StrictHostKeyChecking=no -o BatchMode=yes -i "$INSTALLER_KEY" root@"$VM_IP" \
    "umask 077 && mkdir -p /opt/ip-cam-master/data && cat > /opt/ip-cam-master/data/install-settings.json && systemctl start ip-cam-master"

  # Wait for the app to be ready (public login page; /api/settings needs a login)
  step "Warte auf App-Start..."
  for i in $(seq 1 30); do
    if curl -sf "http://${VM_IP}/login" >/dev/null 2>&1; then break; fi
    sleep 2
  done

  # The app imports the file on start and deletes it: check that.
  if ! ssh -o StrictHostKeyChecking=no -o BatchMode=yes -i "$INSTALLER_KEY" root@"$VM_IP" \
    "test ! -e /opt/ip-cam-master/data/install-settings.json && journalctl -u ip-cam-master --no-pager | grep -q 'install settings imported'"; then
    echo "WARNUNG: Proxmox-Konfiguration wurde nicht uebernommen – bitte in den Einstellungen der App eintragen." >&2
  fi

  # Clear trap on success
  CREATED_VMID=""
  trap - ERR

  # Success message
  echo ""
  echo "======================================"
  echo "  Installation erfolgreich!"
  echo "  IP-Cam-Master: http://${VM_IP}"
  echo "  VM-ID: ${VMID}"
  echo "======================================"
  echo ""
}

# ── Update ────────────────────────────────────────────

update_vm() {
  local vmid="$1"

  step "Ermittle VM-IP..."
  VM_IP=$(get_vm_ip "$vmid")
  step "VM-IP: $VM_IP"

  # Ensure installer key exists
  if [ ! -f "$INSTALLER_KEY" ]; then
    error_exit "Installer-SSH-Key nicht gefunden: $INSTALLER_KEY. Wurde die Installation mit diesem Script durchgefuehrt?"
  fi

  # The update runs on the VM as a transient systemd unit, from a file: if the SSH connection drops, it still finishes or puts the old
  # version back, and its output goes to a log file, not into a closed pipe.
  # A second run while one is going fails on the unit name. Each run has its
  # own file, and only a file that arrived whole (its last line is the end
  # mark) is started: a cut-off script would stop the app and
  # end with code 0, so nothing would put the old version back. The script
  # removes its own file when it starts, and files of runs whose SSH session
  # broke off go after a day.
  local UPD_FILE="/root/ip-cam-master-install-update.$$.$(date +%s).sh"
  local UPD_END='# ip-cam-master-install-update vollstaendig'
  local RUN_UPDATE='systemd-run --unit=ip-cam-master-install-update --collect --wait --quiet -p Environment=HOME=/root -p TimeoutStopSec=600 -p StandardOutput=truncate:/var/log/ip-cam-master-install-update.log -p StandardError=inherit bash @FILE@; rc=$?; rm -f @FILE@; cat /var/log/ip-cam-master-install-update.log; exit $rc'
  step "Aktualisiere App in VM $vmid (einige Minuten, Meldungen am Ende)..."
  ssh -o StrictHostKeyChecking=no -o BatchMode=yes -i "$INSTALLER_KEY" root@"$VM_IP" \
    "umask 077 && find /root -maxdepth 1 -name 'ip-cam-master-install-update.*' -mmin +1440 -delete && cat > $UPD_FILE.part && tail -n1 $UPD_FILE.part | grep -qxF '$UPD_END' && mv $UPD_FILE.part $UPD_FILE || { rm -f $UPD_FILE.part; exit 1; }" <<'UPDATE_SCRIPT' \
    || error_exit "Update-Skript kam nicht vollstaendig in der VM an; die laufende Fassung ist unveraendert."
set -euo pipefail
# bash has the file open; nothing is left in /root if the session breaks off
rm -f -- "$0"

cd /opt/ip-cam-master

# The deploy lock of the in-app updater (scripts/update.sh), held until this
# script ends: otherwise both could pass the check below,
# and the rollback of one would move the copy the other is working with.
exec 9>/run/ip-cam-master-deploy.lock
if ! flock -n 9; then
  echo 'Abbruch: ein anderes Update laeuft gerade (Update aus der App oder ein zweiter Installer). Die laufende Fassung ist unveraendert; spaeter erneut versuchen.' >&2
  exit 1
fi

# Left over from an update that was cut off: it may hold the only copy of the
# running packages, build and database. Stop here, while the old version still
# runs.
if [ -e .update-alt ]; then
  echo 'Abbruch: /opt/ip-cam-master/.update-alt besteht noch (abgebrochenes Update). Darin liegen node_modules und build der laufenden Fassung (und unter data/ eine Sicherung der Datenbank): Dienst stoppen, fehlende Ordner von dort zurueckholen (mv), dann .update-alt entfernen und den Dienst starten. Nicht einfach loeschen.' >&2
  exit 1
fi
OLD_SHA=$(git rev-parse HEAD)

# Earlier installers ran "npm install", which rewrites package-lock.json; git
# pull would refuse to overwrite it. Any other change in a file of
# the app stops the update here: a rollback (git reset) would remove it.
# The in-app updater has the same rule.
git checkout -q -- package-lock.json
if ! git diff-index --quiet HEAD --; then
  echo 'Abbruch: Dateien in /opt/ip-cam-master wurden geaendert (git status). Bitte sichern und zuruecksetzen.' >&2
  git status --short >&2
  exit 1
fi

# Room for both copies of the database: the copy taken
# after the stop and, after drizzle-kit push, the one the rollback places next
# to the database; plus 100 MB. Checked while the old version runs unchanged.
if [ -e data/ip-cam-master.db ]; then
  need_kb=$(( $(du -k data/ip-cam-master.db* | awk '{s += $1} END {print s + 0}') * 2 + 102400 ))
  free_kb=$(df -Pk data | awk 'NR == 2 {print $4}')
  if [ "$free_kb" -lt "$need_kb" ]; then
    echo "Abbruch: zu wenig Platz fuer die Sicherung der Datenbank (frei ${free_kb} KB, noetig ${need_kb} KB). Die laufende Fassung ist unveraendert." >&2
    exit 1
  fi
fi

# Pull latest, before the service stops: if this fails, the old version keeps
# running.
git pull

# From the stop on, a failing step puts the old version back and starts it:
# its build and packages from .update-alt, moved
# there by rename, so no download is needed, then its code by git. The new
# files go first, a full disk may be the reason we are here;
# they are moved out of the way before the old ones come back, so each copy
# exists at every moment. The database goes back from the copy
# made after the stop: drizzle-kit push may have changed its schema.
# The app has stopped, its files and database may change.
app_stopped() {
  case "$(systemctl show -p ActiveState --value ip-cam-master 2>/dev/null)" in
    inactive|failed) return 0 ;;
  esac
  return 1
}
# 1 once drizzle-kit push may have changed the database: only then does the
# rollback copy the saved one back.
DB_CHANGED=0
restore_old() {
  local rc=$? ok=1 up=0 f keep
  # The rollback runs to its end: a stop of the update unit while it runs
  # would otherwise end it through the TERM trap below, and bash does not run
  # the EXIT trap a second time. Its time stays within
  # TimeoutStopSec of the unit (RUN_UPDATE): stop of the app, file moves,
  # at most 30 answers of 2 s plus 1 s pause.
  trap '' TERM INT HUP
  [ "$rc" -ne 0 ] || return 0
  set +e
  echo "Update fehlgeschlagen (Code $rc): stelle die vorige Fassung ${OLD_SHA:0:7} wieder her." >&2
  systemctl stop ip-cam-master
  # Nothing is replaced under a running app. Without
  # .update-alt the running app is the old one with its packages and build;
  # git reset then only puts its sources back.
  if ! app_stopped; then
    if [ -e .update-alt ]; then
      echo "WIEDERHERSTELLUNG NICHT MOEGLICH: die App laesst sich nicht stoppen, nichts zurueckgestellt. /opt/ip-cam-master pruefen (git status, .update-alt, data/)." >&2
    else
      git reset -q --hard "$OLD_SHA"
      echo "Die App laesst sich nicht stoppen und laeuft weiter mit der vorigen Fassung ${OLD_SHA:0:7}." >&2
    fi
    exit "$rc"
  fi
  for d in build node_modules; do
    if [ -e ".update-alt/$d" ]; then
      if [ -e "./$d" ] && ! mv "./$d" ".update-alt/$d.neu"; then
        ok=0
        continue
      fi
      # The old one is back: the new one goes now, before the database copy
      # needs the room it took.
      if mv ".update-alt/$d" "./$d"; then rm -rf ".update-alt/$d.neu"; else ok=0; fi
    fi
  done
  # The database copy goes next to the database first, then replaces it by
  # rename: a failing copy leaves the database as it is,
  # and the app does not start on a missing or half database. The new version
  # may have run and written: its database stays, with its WAL, beside the
  # restored one, for root only; the shared-memory file is
  # rebuilt.
  if [ "$DB_CHANGED" = 1 ] && [ -e .update-alt/data/.vollstaendig ]; then
    if cp -p .update-alt/data/ip-cam-master.db data/ip-cam-master.db.zurueck \
      && { [ ! -e .update-alt/data/ip-cam-master.db-wal ] \
        || cp -p .update-alt/data/ip-cam-master.db-wal data/ip-cam-master.db-wal.zurueck; }; then
      # Kept by hard links under a name no earlier rollback has: the database stays in place until the restored one replaces it
      # by rename. Only when the database and its WAL, which holds
      # writes not yet in the database, are both kept does anything change.
      keep="data/ip-cam-master.db.fehlgeschlagen-$(date +%Y%m%d-%H%M%S)"
      f=$keep
      while [ -e "$keep" ] || [ -e "$keep-wal" ]; do keep="$f-$RANDOM"; done
      if { [ ! -e data/ip-cam-master.db ] \
          || { chmod 600 data/ip-cam-master.db && ln data/ip-cam-master.db "$keep"; }; } \
        && { [ ! -e data/ip-cam-master.db-wal ] \
          || { chmod 600 data/ip-cam-master.db-wal && ln data/ip-cam-master.db-wal "$keep-wal"; }; }; then
        [ ! -e "$keep" ] || echo "Die Datenbank der fehlgeschlagenen Fassung (mit ihren Aenderungen seit dem Update) bleibt unter /opt/ip-cam-master/$keep." >&2
        # The new WAL must never stay beside the restored database; it is kept.
        rm -f data/ip-cam-master.db-wal data/ip-cam-master.db-shm \
          && mv data/ip-cam-master.db.zurueck data/ip-cam-master.db \
          && { [ ! -e data/ip-cam-master.db-wal.zurueck ] \
            || mv data/ip-cam-master.db-wal.zurueck data/ip-cam-master.db-wal; } \
          || ok=0
      else
        echo "Die Datenbank der fehlgeschlagenen Fassung liess sich nicht sichern: sie bleibt unveraendert, nichts zurueckgespielt." >&2
        if [ -e "$keep" ]; then rm -f "$keep"; fi
        if [ -e "$keep-wal" ]; then rm -f "$keep-wal"; fi
        for f in data/ip-cam-master.db.zurueck data/ip-cam-master.db-wal.zurueck; do rm -f "$f"; done
        ok=0
      fi
    else
      for f in data/ip-cam-master.db.zurueck data/ip-cam-master.db-wal.zurueck; do rm -f "$f"; done
      ok=0
    fi
  fi
  [ "$ok" = 0 ] || rm -rf .update-alt/build.neu .update-alt/node_modules.neu .update-alt/data
  git reset -q --hard "$OLD_SHA" || ok=0
  # a signal before mkdir .update-alt: nothing was set aside
  [ ! -e .update-alt ] || rmdir .update-alt || ok=0
  { cp ip-cam-master.service /etc/systemd/system/ && systemctl daemon-reload; } || ok=0
  if [ "$ok" = 0 ]; then
    echo "WIEDERHERSTELLUNG UNVOLLSTAENDIG, Dienst nicht gestartet: /opt/ip-cam-master pruefen (git status, .update-alt, data/)." >&2
    exit "$rc"
  fi
  systemctl start ip-cam-master
  # "started" is not "running" (Type=simple): the old version answers on
  # loopback, with or without ORIGIN.
  for _ in $(seq 1 30); do
    case "$(curl -s -o /dev/null -m 2 -w '%{http_code}' http://127.0.0.1/login || true)" in
      2??|3??) up=1; break ;;
    esac
    sleep 1
  done
  if [ "$up" = 1 ]; then
    echo "Vorige Fassung ${OLD_SHA:0:7} laeuft wieder." >&2
  else
    echo "Vorige Fassung ${OLD_SHA:0:7} zurueckgestellt und gestartet, antwortet aber nicht: journalctl -u ip-cam-master pruefen." >&2
  fi
  exit "$rc"
}
# systemctl stop of the update unit or a shutdown sends TERM: the rollback
# runs with a code that is not 0; before, the EXIT trap could
# see code 0 and leave the app stopped without its packages.
# Further signals are ignored from the first one on.
trap 'trap "" TERM INT HUP; exit 143' TERM INT HUP
trap restore_old EXIT

# Stop service; nothing changes under a running app
systemctl stop ip-cam-master || true
app_stopped || { echo 'Die App laesst sich nicht stoppen.' >&2; exit 1; }
mkdir -m 700 .update-alt
for d in build node_modules; do
  if [ -e "$d" ]; then mv "$d" ".update-alt/$d"; fi
done
# The database as it was before drizzle-kit push, taken while the app is
# stopped; the mark says the copy is whole.
if [ -e data/ip-cam-master.db ]; then
  mkdir .update-alt/data
  cp -p data/ip-cam-master.db* .update-alt/data/
  touch .update-alt/data/.vollstaendig
fi

# All packages (drizzle-kit and vite are devDependencies needed for build and
# DB push). npm ci leaves package-lock.json alone; the in-app updater refuses
# to run on a changed working tree.
npm ci

# Build
npm run build

# DB migration (D-21)
DB_CHANGED=1
npx drizzle-kit push

# Prune devDependencies after build and DB push
npm prune --omit=dev --no-save

# Update service file
cp ip-cam-master.service /etc/systemd/system/
systemctl daemon-reload

# Older installs have no ORIGIN yet. The app adds it on its first
# start (ensure-origin.ts), which reads .env the way systemd does and leaves a
# file with an open last line alone; that start ends once and
# systemd starts the app again.
chmod 600 .env

# Start service. Type=simple: "started" is not "running". Only an app that
# answers, and still runs a little later, ends the rollback.
systemctl start ip-cam-master
# Ask under the host of the ORIGIN the running app has, as a browser does:
# host-guard lets loopback names through without ORIGIN, so
# an app that got none (ensure-origin refused an open last line) would pass a
# check under 127.0.0.1 and fail only from the network, after the rollback is
# gone. A host name set in .env works too.
origin_host() {
  local pid o
  pid=$(systemctl show -p MainPID --value ip-cam-master)
  o=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^ORIGIN=//p' | tail -n1)
  o=${o#*://}
  printf '%s' "${o%%/*}"
}
answers() {
  local host
  host=$(origin_host || true)
  [ -n "$host" ] || return 1
  case "$(curl -s -o /dev/null -m 5 -H "Host: $host" -w '%{http_code}' http://127.0.0.1/login || true)" in
    2??|3??) return 0 ;;
    *) return 1 ;;
  esac
}
up=0
for _ in $(seq 1 90); do
  if answers; then up=1; break; fi
  sleep 1
done
[ "$up" = 1 ] || { echo 'Die neue Fassung antwortet nach 90 s nicht.' >&2; exit 1; }
# An app in a restart loop may just be up again after the wait: count the
# restarts systemd made in between (the first start that adds ORIGIN ends
# before it answers, so it is not counted here).
restarts=$(systemctl show -p NRestarts --value ip-cam-master)
sleep 15
if ! systemctl is-active --quiet ip-cam-master || ! answers \
  || [ "$(systemctl show -p NRestarts --value ip-cam-master)" != "$restarts" ]; then
  echo 'Die neue Fassung startet immer wieder neu.' >&2
  exit 1
fi
# The app answers under its host; also the right version with a working
# database, as the in-app updater checks it. /api/version
# answers loopback without a login.
version_ok() {
  local body
  body=$(curl -s -m 5 http://127.0.0.1/api/version || true)
  [[ "$body" == *"\"sha\":\"$(git rev-parse HEAD)\""* && "$body" == *'"dbHealthy":true'* ]]
}
if ! version_ok; then
  echo 'Die neue Fassung meldet nicht ihre Version oder keine funktionierende Datenbank (/api/version).' >&2
  exit 1
fi
# The old version is no longer needed; a signal here must not start a
# rollback from a half-removed copy.
trap '' TERM INT HUP
trap - EXIT
rm -rf ./.update-alt
echo "Neue Fassung $(git rev-parse --short HEAD) laeuft."
# ip-cam-master-install-update vollstaendig
UPDATE_SCRIPT

  # The unit runs for minutes without output: keep the session alive (H4).
  ssh -o StrictHostKeyChecking=no -o BatchMode=yes -o ServerAliveInterval=30 -i "$INSTALLER_KEY" root@"$VM_IP" "${RUN_UPDATE//@FILE@/$UPD_FILE}" \
    || error_exit "Update fehlgeschlagen (Meldungen oben, Protokoll in /var/log/ip-cam-master-install-update.log der VM)."

  # Reachable from here too (public login page; /api/settings needs a login)
  # A refusal (403) is an answer: with a host name as ORIGIN the VM address
  # is not allowed unless it is in ALLOWED_HOSTS.
  local code
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://${VM_IP}/login" 2>/dev/null || true)
  case "$code" in
    2??|3??) ;;
    000|'') error_exit "Die App laeuft in der VM, antwortet aber nicht unter http://${VM_IP}." ;;
    *) echo "HINWEIS: Die App antwortet unter http://${VM_IP} mit ${code}; erreichbar ist sie unter der Adresse aus ORIGIN in /opt/ip-cam-master/.env (weitere Adressen: ALLOWED_HOSTS)." >&2 ;;
  esac

  echo ""
  echo "======================================"
  echo "  Update erfolgreich."
  echo "  IP-Cam-Master: http://${VM_IP}"
  echo "  VM-ID: ${vmid}"
  echo "======================================"
  echo ""
}

# ── Remove ────────────────────────────────────────────

remove_vm() {
  local vmid="$1"

  confirm "VM $vmid und alle Daten werden geloescht. Fortfahren? (y/N)"

  step "Stoppe VM $vmid..."
  qm stop "$vmid" 2>/dev/null || true
  sleep 3

  step "Zerstoere VM $vmid..."
  qm destroy "$vmid" --purge

  # Remove API user/token
  step "Entferne API-Token und Benutzer..."
  pveum user token remove "$PVE_USER" "$PVE_TOKEN_NAME" 2>/dev/null || true
  pveum user delete "$PVE_USER" 2>/dev/null || true

  # Remove role
  pveum role delete "$PVE_ROLE" 2>/dev/null || true

  # Clean up installer SSH key
  if [ -f "$INSTALLER_KEY" ]; then
    step "Entferne Installer-SSH-Key..."
    rm -f "$INSTALLER_KEY" "${INSTALLER_KEY}.pub"
  fi

  echo ""
  echo "======================================"
  echo "  Deinstallation erfolgreich."
  echo "  VM $vmid und Konfiguration entfernt."
  echo "======================================"
  echo ""
}

# ── Pre-checks ────────────────────────────────────────

banner

if [ "$(id -u)" -ne 0 ]; then
  error_exit "Dieses Skript muss als root ausgefuehrt werden."
fi

if ! command -v pvesh &>/dev/null; then
  error_exit "Dieses Skript muss auf einem Proxmox-Host ausgefuehrt werden."
fi

# Ensure jq is installed
apt-get install -y -qq jq 2>/dev/null || true

# ── Mode Detection (D-02, D-05) ──────────────────────

EXISTING_VMID=$(detect_existing_vm)
if [ -n "$EXISTING_VMID" ]; then
  echo "Bestehende Installation gefunden (VM $EXISTING_VMID)."
  echo ""
  echo "  [U] Update — Neueste Version installieren"
  echo "  [R] Remove — VM und Konfiguration entfernen"
  echo "  [C] Cancel — Abbrechen"
  echo ""
  if [ "$AUTO_YES" = true ]; then
    CHOICE="u"
    echo "Auswahl [U/R/C]: u (--yes)"
  elif [ -e /dev/tty ]; then
    read -rp "Auswahl [U/R/C]: " CHOICE < /dev/tty
  else
    read -rp "Auswahl [U/R/C]: " CHOICE
  fi
  case "${CHOICE,,}" in
    u) MODE="update" ;;
    r) MODE="remove" ;;
    *) echo "Abgebrochen."; exit 0 ;;
  esac
else
  MODE="install"
fi

# ── Main ──────────────────────────────────────────────

case "$MODE" in
  install) fresh_install ;;
  update)  update_vm "$EXISTING_VMID" ;;
  remove)  remove_vm "$EXISTING_VMID" ;;
esac
