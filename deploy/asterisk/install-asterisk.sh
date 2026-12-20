#!/usr/bin/env bash
set -euo pipefail

# Watch Desk self-hosted voice alerts: builds Asterisk 22 LTS from source on RHEL 9.x and
# configures it for WatchDesk (ARI on localhost, PJSIP softphone extensions, alert IVR).
#
# Usage (normally run for you by: sudo ./install.sh --with-voice --voice-cidr <CIDR>):
#   sudo ./install-asterisk.sh --voice-cidr 10.20.0.0/16
#   sudo ./install-asterisk.sh --voice-cidr 10.20.0.0/16 --configs-only      # re-render configs, no build
#   sudo ./install-asterisk.sh --voice-cidr 10.20.0.0/16 --asterisk-gpg-key ./asterisk-release.asc  # offline key
#
# --voice-cidr is the office / VPN network the engineers' phones register from. SIP and RTP
# are accepted only from there (firewalld rich rules + PJSIP ACL). There is no default.
# Run it from the extracted release directory, never from /opt/watch-desk (service-owned).
#
# Build-time only, this needs outbound HTTPS to downloads.asterisk.org (source, signature,
# core sounds), github.com (bundled pjproject/jansson) and a keyserver for the release key.
# At runtime nothing leaves this server.

ASTERISK_VERSION="${ASTERISK_VERSION:-22.12.0}"
# Release tarballs must carry a valid OpenPGP signature from the Asterisk Development Team
# release key (fingerprint sources: README "Self-hosted voice alerts" -> "Asterisk source
# verification"). The SHA-256 below is an extra pin, filled in after the staging run.
ASTERISK_GPG_FPR="F2FC93DB7587BD1FB49E045A5D984BE337191CE7"
ASTERISK_GPG_KEY_FILE=""
ASTERISK_SHA256="${ASTERISK_SHA256:-}"
APP_DIR="/opt/watch-desk"
APP_SERVICE="watch-desk"
APP_USER="watchdesk"
VOICE_CIDR=""
CONFIGS_ONLY="false"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF_SRC="${SCRIPT_DIR}/conf"
# Root-owned homes: tools root runs, and install state root reads. Never under /opt/watch-desk.
TOOLS_DIR="/usr/local/lib/watch-desk/voice"
VOICE_STATE_DIR="/var/lib/watch-desk-voice"
STATE_FILE="${VOICE_STATE_DIR}/install-state"
ROOT_TOOL_FILES=(
  scripts/voice_provision.js
  scripts/voice_doctor.js
  src/voice/provision.js
  src/voice/endpoints.js
  src/voice/doctor.js
  src/voice/envConfig.js
  src/voice/tts.js
)
SRC_ROOT="/usr/local/src/watchdesk-asterisk"
ASTERISK_ETC="/etc/asterisk"
USERS_CONF="${ASTERISK_ETC}/pjsip_watchdesk_users.conf"
LOG_FILE="/tmp/watchdesk-asterisk-install.log"
RTP_RANGE="10000-10100"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "${LOG_FILE}"; }
die() { log "ERROR: $*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --voice-cidr) VOICE_CIDR="${2:-}"; shift 2 ;;
    --app-dir) APP_DIR="${2:-}"; shift 2 ;;
    --configs-only) CONFIGS_ONLY="true"; shift ;;
    --asterisk-version) ASTERISK_VERSION="${2:-}"; shift 2 ;;
    --asterisk-sha256) ASTERISK_SHA256="${2:-}"; shift 2 ;;
    --asterisk-gpg-key) ASTERISK_GPG_KEY_FILE="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '4,19p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) die "Unknown option: $1" ;;
  esac
done

ENV_FILE="${APP_DIR}/.env"

[[ "${EUID}" -eq 0 ]] || die "Run as root: sudo $0 --voice-cidr <CIDR>"
command -v dnf >/dev/null 2>&1 || die "dnf not found: this installer targets RHEL 9.x (or Rocky/Alma 9)."
[[ -f "${ENV_FILE}" && ! -L "${ENV_FILE}" ]] || die "${ENV_FILE} not found (or is a symlink). Install Watch Desk first (sudo ./install.sh --with-voice --voice-cidr <CIDR>)."

# Root must never run code the service account can modify.
APP_DIR_REAL="$(cd "${APP_DIR}" && pwd -P)"
case "$(cd "${SCRIPT_DIR}" && pwd -P)/" in
  "${APP_DIR_REAL}"/*) die "Run install-asterisk.sh from the extracted release directory, not from ${APP_DIR} (writable by the service account)." ;;
esac
SOURCE_ROOT=""
for cand in "${SCRIPT_DIR}/.." "${SCRIPT_DIR}/../.."; do
  if [[ -f "${cand}/src/voice/provision.js" ]]; then SOURCE_ROOT="$(cd "${cand}" && pwd -P)"; break; fi
done
[[ -n "${SOURCE_ROOT}" ]] || die "Cannot find the Watch Desk sources (src/voice) next to ${SCRIPT_DIR}."
APP_UID="$(id -u "${APP_USER}" 2>/dev/null || echo -1)"
for f in "${SCRIPT_DIR}/install-asterisk.sh" "${CONF_SRC}"/*.conf "${ROOT_TOOL_FILES[@]/#/${SOURCE_ROOT}/}"; do
  [[ -f "${f}" ]] || die "Missing release file: ${f}"
  [[ "$(stat -c %u "${f}")" != "${APP_UID}" ]] || die "${f} is owned by ${APP_USER}; refusing to run it as root."
done
id -u "${APP_USER}" >/dev/null 2>&1 || die "Service user '${APP_USER}' not found. Install Watch Desk first."
[[ "${ASTERISK_VERSION}" =~ ^22\.[0-9]+\.[0-9]+$ ]] || die "--asterisk-version must be a 22.x LTS release (got '${ASTERISK_VERSION}')."

# ── CIDR validation + normalisation (IPv4; SIP is bound to IPv4 only) ───────────────────────
normalize_cidr() {
  local cidr="$1" ip prefix a b c d n mask net
  [[ "${cidr}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$ ]] || return 1
  a="${BASH_REMATCH[1]}"; b="${BASH_REMATCH[2]}"; c="${BASH_REMATCH[3]}"; d="${BASH_REMATCH[4]}"; prefix="${BASH_REMATCH[5]}"
  for n in "${a}" "${b}" "${c}" "${d}"; do (( 10#${n} <= 255 )) || return 1; done
  (( 10#${prefix} >= 8 && 10#${prefix} <= 32 )) || return 1
  ip=$(( (10#${a} << 24) | (10#${b} << 16) | (10#${c} << 8) | 10#${d} ))
  mask=$(( (0xFFFFFFFF << (32 - 10#${prefix})) & 0xFFFFFFFF ))
  net=$(( ip & mask ))
  printf '%d.%d.%d.%d/%d\n' $(( (net >> 24) & 255 )) $(( (net >> 16) & 255 )) $(( (net >> 8) & 255 )) $(( net & 255 )) $(( 10#${prefix} ))
}

[[ -n "${VOICE_CIDR}" ]] || die "--voice-cidr is required (the office/VPN network your phones register from, e.g. 10.20.0.0/16). There is no default."
NORMALIZED_CIDR="$(normalize_cidr "${VOICE_CIDR}")" \
  || die "Invalid --voice-cidr '${VOICE_CIDR}'. Use IPv4 CIDR notation with a prefix between /8 and /32 (e.g. 10.20.0.0/16)."
if [[ "${NORMALIZED_CIDR}" != "${VOICE_CIDR}" ]]; then
  log "Normalised --voice-cidr ${VOICE_CIDR} -> ${NORMALIZED_CIDR}"
fi
VOICE_CIDR="${NORMALIZED_CIDR}"

# ── Previous state / refuse to take over an Asterisk we did not build ─────────────────────
# State is parsed as data (never sourced) from a root-only directory.
state_get() { [[ -f "${STATE_FILE}" ]] && grep -E "^$1=" "${STATE_FILE}" | tail -n 1 | cut -d"'" -f2 || true; }
PREV_VOICE_CIDR="$(state_get VOICE_CIDR_INSTALLED)"
PREV_FW_ZONE="$(state_get FW_ZONE)"
ASTERISK_BUILT_BY_WATCHDESK="$(state_get ASTERISK_BUILT_BY_WATCHDESK)"
ASTERISK_BUILT_BY_WATCHDESK="${ASTERISK_BUILT_BY_WATCHDESK:-false}"
ASTERISK_SRC_DIR="$(state_get ASTERISK_SRC_DIR)"
if rpm -q asterisk >/dev/null 2>&1; then
  die "An 'asterisk' RPM is installed (EPEL ships the end-of-life 18.x). Remove it first: sudo dnf remove asterisk"
fi
if [[ "${ASTERISK_BUILT_BY_WATCHDESK}" != "true" ]] && { [[ -e /usr/sbin/asterisk ]] || [[ -n "$(ls -A "${ASTERISK_ETC}" 2>/dev/null || true)" ]]; }; then
  die "An existing Asterisk installation (/usr/sbin/asterisk or ${ASTERISK_ETC}) was not installed by Watch Desk. Refusing to overwrite it."
fi

: > "${LOG_FILE}"
log "Watch Desk voice setup: Asterisk ${ASTERISK_VERSION}, voice network ${VOICE_CIDR}"

# ── .env helpers (values never echoed) ─────────────────────────────────────────────────────
get_env() { grep -E "^$1=" "${ENV_FILE}" | tail -n 1 | cut -d= -f2- || true; }
set_env() {
  local key="$1" value="$2"
  [[ ! -L "${ENV_FILE}" ]] || die "${ENV_FILE} became a symlink; refusing to write through it."
  if grep -qE "^${key}=" "${ENV_FILE}"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "${ENV_FILE}"
  else
    printf '%s=%s\n' "${key}" "${value}" >> "${ENV_FILE}"
  fi
}

# ── 1. Packages ───────────────────────────────────────────────────────────────────────────
if [[ "${CONFIGS_ONLY}" == "false" ]]; then
  log "Enabling CodeReady Builder (CRB) and EPEL repositories (build headers, sox)..."
  dnf install -y dnf-plugins-core >> "${LOG_FILE}" 2>&1 || true
  if command -v subscription-manager >/dev/null 2>&1 && subscription-manager status >/dev/null 2>&1; then
    subscription-manager repos --enable "codeready-builder-for-rhel-9-$(arch)-rpms" >> "${LOG_FILE}" 2>&1 || true
  else
    dnf config-manager --set-enabled crb >> "${LOG_FILE}" 2>&1 || true
  fi
  if ! rpm -q epel-release >/dev/null 2>&1; then
    dnf install -y epel-release >> "${LOG_FILE}" 2>&1 || \
      dnf install -y https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm >> "${LOG_FILE}" 2>&1 || true
  fi

  log "Installing build dependencies and TTS tools (espeak-ng, sox)..."
  dnf install -y gcc gcc-c++ make patch bzip2 diffutils file tar curl openssl gnupg2 \
    libedit-devel libuuid-devel libxml2-devel sqlite-devel openssl-devel libcurl-devel ncurses-devel \
    espeak-ng sox policycoreutils policycoreutils-python-utils audit >> "${LOG_FILE}" 2>&1 \
    || die "Package installation failed (is CRB enabled for libedit-devel, EPEL for sox?). See ${LOG_FILE}."
fi
command -v espeak-ng >/dev/null 2>&1 || die "espeak-ng not found (dnf install espeak-ng)."
command -v sox >/dev/null 2>&1 || die "sox not found (EPEL: dnf install sox)."

# ── 2. asterisk system user ───────────────────────────────────────────────────────────────
getent group asterisk >/dev/null 2>&1 || groupadd --system asterisk
if ! id -u asterisk >/dev/null 2>&1; then
  useradd --system -g asterisk --home-dir /var/lib/asterisk --no-create-home --shell /sbin/nologin asterisk
fi

# ── 3. Download, verify and build Asterisk ───────────────────────────────────────────────
INSTALLED_VERSION="$(/usr/sbin/asterisk -V 2>/dev/null | awk '{print $2}' || true)"
if [[ "${CONFIGS_ONLY}" == "true" ]]; then
  [[ -x /usr/sbin/asterisk ]] || die "--configs-only needs an installed Asterisk; run without it first."
elif [[ "${INSTALLED_VERSION}" == "${ASTERISK_VERSION}" ]]; then
  log "Asterisk ${ASTERISK_VERSION} already installed; skipping build."
else
  TARBALL="asterisk-${ASTERISK_VERSION}.tar.gz"
  URL="https://downloads.asterisk.org/pub/telephony/asterisk/releases/${TARBALL}"
  mkdir -p "${SRC_ROOT}"
  cd "${SRC_ROOT}"
  log "Downloading ${URL}..."
  curl -fSL --proto '=https' --tlsv1.2 -o "${TARBALL}" "${URL}" >> "${LOG_FILE}" 2>&1 \
    || die "Download failed. Check the latest 22.x at https://downloads.asterisk.org/pub/telephony/asterisk/releases/ and pass --asterisk-version."

  curl -fSL --proto '=https' --tlsv1.2 -o "${TARBALL}.asc" "${URL}.asc" >> "${LOG_FILE}" 2>&1 \
    || die "Signature ${TARBALL}.asc could not be downloaded. Refusing to build unsigned source."

  # OpenPGP verification against the pinned Asterisk release key, in a throwaway keyring.
  GPG_HOME="$(mktemp -d)"
  chmod 700 "${GPG_HOME}"
  KEY_TMP="${GPG_HOME}/release-key.asc"
  if [[ -n "${ASTERISK_GPG_KEY_FILE}" ]]; then
    cp -f "${ASTERISK_GPG_KEY_FILE}" "${KEY_TMP}" || die "Cannot read --asterisk-gpg-key ${ASTERISK_GPG_KEY_FILE}"
  else
    log "Fetching Asterisk release key ${ASTERISK_GPG_FPR} from a public keyserver..."
    curl -fsSL --proto '=https' --tlsv1.2 -o "${KEY_TMP}" \
      "https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x${ASTERISK_GPG_FPR}" >> "${LOG_FILE}" 2>&1 \
      || curl -fsSL --proto '=https' --tlsv1.2 -o "${KEY_TMP}" \
        "https://keys.openpgp.org/vks/v1/by-fingerprint/${ASTERISK_GPG_FPR}" >> "${LOG_FILE}" 2>&1 \
      || die "Could not fetch release key ${ASTERISK_GPG_FPR}. Download it on another machine and pass --asterisk-gpg-key <file>."
  fi
  GNUPGHOME="${GPG_HOME}" gpg --batch --quiet --import "${KEY_TMP}" >> "${LOG_FILE}" 2>&1 || die "Could not import the Asterisk release key."
  # The key material, not the keyserver, is the trust anchor: it must match the pinned fingerprint.
  GNUPGHOME="${GPG_HOME}" gpg --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10}' \
    | grep -qx "${ASTERISK_GPG_FPR}" || die "The imported key is not ${ASTERISK_GPG_FPR}. Not building."
  GPG_STATUS="$(GNUPGHOME="${GPG_HOME}" gpg --batch --status-fd 1 --verify "${TARBALL}.asc" "${TARBALL}" 2>>"${LOG_FILE}" || true)"
  rm -rf "${GPG_HOME}"
  grep -q '^\[GNUPG:\] GOODSIG ' <<< "${GPG_STATUS}" \
    || die "OpenPGP signature of ${TARBALL} did NOT verify (bad, expired or revoked). Not building. See ${LOG_FILE}."
  awk '$2=="VALIDSIG"{print $3; print $NF}' <<< "${GPG_STATUS}" | grep -qx "${ASTERISK_GPG_FPR}" \
    || die "${TARBALL} is signed, but not by the pinned Asterisk release key ${ASTERISK_GPG_FPR}. Not building."
  log "OpenPGP signature verified: ${TARBALL} signed by ${ASTERISK_GPG_FPR} (Asterisk Development Team)."

  ACTUAL_SHA="$(sha256sum "${TARBALL}" | awk '{print $1}')"
  if [[ -n "${ASTERISK_SHA256}" ]]; then
    [[ "${ACTUAL_SHA,,}" == "${ASTERISK_SHA256,,}" ]] || die "SHA-256 mismatch for ${TARBALL} (pinned ${ASTERISK_SHA256}, got ${ACTUAL_SHA}). Not building."
    log "SHA-256 matches the pin: ${ACTUAL_SHA}"
  else
    log "SHA-256 of the verified tarball: ${ACTUAL_SHA} (pin it with --asterisk-sha256 / ASTERISK_SHA256 after staging)."
  fi

  rm -rf "asterisk-${ASTERISK_VERSION}"
  tar -xzf "${TARBALL}"
  cd "asterisk-${ASTERISK_VERSION}"
  log "Configuring (bundled pjproject + jansson)..."
  ./configure --libdir=/usr/lib64 --with-pjproject-bundled --with-jansson-bundled >> "${LOG_FILE}" 2>&1 \
    || die "configure failed. See ${LOG_FILE}."
  make menuselect.makeopts >> "${LOG_FILE}" 2>&1
  # Portable binary, PJSIP as the only channel driver, English core sounds in ulaw + wav.
  menuselect/menuselect \
    --disable BUILD_NATIVE \
    --disable-category MENUSELECT_CHANNELS --enable chan_pjsip \
    --disable-category MENUSELECT_ADDONS \
    --enable CORE-SOUNDS-EN-ULAW --enable CORE-SOUNDS-EN-WAV \
    menuselect.makeopts >> "${LOG_FILE}" 2>&1 || die "menuselect failed. See ${LOG_FILE}."
  log "Building Asterisk (this takes several minutes)..."
  make -j"$(nproc)" >> "${LOG_FILE}" 2>&1 || die "Build failed. See ${LOG_FILE}."
  make install >> "${LOG_FILE}" 2>&1 || die "make install failed. See ${LOG_FILE}."
  ldconfig
  ASTERISK_SRC_DIR="${SRC_ROOT}/asterisk-${ASTERISK_VERSION}"
  ASTERISK_BUILT_BY_WATCHDESK="true"
  cd /
fi

# Every module modules.conf "require"s must exist, or Asterisk would refuse to start.
MISSING_MODULES=""
for mod in $(awk '/^require *=/{print $3}' "${CONF_SRC}/modules.conf"); do
  [[ -f "/usr/lib64/asterisk/modules/${mod}" ]] || MISSING_MODULES="${MISSING_MODULES} ${mod}"
done
[[ -z "${MISSING_MODULES}" ]] || die "Required Asterisk modules were not built:${MISSING_MODULES}. Check missing -devel packages in ${LOG_FILE}."
[[ -f /var/lib/asterisk/sounds/en/auth-thankyou.ulaw || -f /var/lib/asterisk/sounds/en/auth-thankyou.wav ]] \
  || die "English core sounds (auth-thankyou) are missing from /var/lib/asterisk/sounds/en."

# ── 4. Directories and permissions ─────────────────────────────────────────────────────────
install -d -o root -g asterisk -m 0750 "${ASTERISK_ETC}"
for d in /var/lib/asterisk /var/log/asterisk /var/spool/asterisk; do
  mkdir -p "${d}"
  chown -R asterisk:asterisk "${d}"
done
chmod 0750 /var/log/asterisk /var/spool/asterisk

SOUNDS_DIR="$(get_env ALERT_VOICE_SOUNDS_DIR)"
SOUNDS_DIR="${SOUNDS_DIR:-/var/lib/asterisk/sounds/watchdesk}"
[[ "$(dirname "${SOUNDS_DIR}")" == "/var/lib/asterisk/sounds" ]] \
  || die "ALERT_VOICE_SOUNDS_DIR must be a direct child of /var/lib/asterisk/sounds (got ${SOUNDS_DIR})."
# WatchDesk writes TTS prompts; Asterisk reads them through the group.
install -d -o "${APP_USER}" -g asterisk -m 2750 "${SOUNDS_DIR}"

# Root-owned copy of the voice tools root runs (provisioning, health check, prompt text).
# Copied from this release directory; Node built-ins only, so nothing under /opt/watch-desk
# (writable by the service account) is ever executed as root.
rm -rf "${TOOLS_DIR}"
install -d -o root -g root -m 0755 /usr/local/lib/watch-desk "${TOOLS_DIR}" \
  "${TOOLS_DIR}/scripts" "${TOOLS_DIR}/src" "${TOOLS_DIR}/src/voice" "${TOOLS_DIR}/asterisk" "${TOOLS_DIR}/asterisk/conf"
for rel in "${ROOT_TOOL_FILES[@]}"; do
  install -o root -g root -m 0644 "${SOURCE_ROOT}/${rel}" "${TOOLS_DIR}/${rel}"
done
install -o root -g root -m 0644 "${CONF_SRC}/modules.conf" "${TOOLS_DIR}/asterisk/conf/modules.conf"
run_tool() { (cd / && node "${TOOLS_DIR}/scripts/$1" --app-dir "${APP_DIR}" "${@:2}"); }

# ── 5. WatchDesk .env voice settings (created once; secrets never printed) ───────────────
ARI_USER="$(get_env ALERT_ARI_USER)"
ARI_USER="${ARI_USER:-watchdesk}"
[[ "${ARI_USER}" =~ ^[a-z][a-z0-9_]{2,31}$ ]] || die "ALERT_ARI_USER in ${ENV_FILE} must be 3-32 chars of a-z, 0-9, _."
ARI_PASSWORD="$(get_env ALERT_ARI_PASSWORD)"
if [[ -z "${ARI_PASSWORD}" ]]; then
  ARI_PASSWORD="$(openssl rand -hex 24)"
  log "Generated a new random ARI password (stored only in ${ENV_FILE})."
fi
ACK_PORT="$(get_env ALERT_VOICE_ACK_PORT)"
ACK_PORT="${ACK_PORT:-3001}"
[[ "${ACK_PORT}" =~ ^[0-9]{2,5}$ ]] && (( ACK_PORT >= 1024 && ACK_PORT <= 65535 )) || die "ALERT_VOICE_ACK_PORT must be a port number 1024-65535."

ARI_URL="$(get_env ALERT_ARI_URL)"
set_env ALERT_ARI_URL "${ARI_URL:-http://127.0.0.1:8088/ari}"
set_env ALERT_ARI_USER "${ARI_USER}"
set_env ALERT_ARI_PASSWORD "${ARI_PASSWORD}"
set_env ALERT_VOICE_ACK_PORT "${ACK_PORT}"
set_env ALERT_VOICE_SOUNDS_DIR "${SOUNDS_DIR}"
CURRENT_PROVIDER="$(get_env ALERT_PHONE_PROVIDER)"
if [[ -z "${CURRENT_PROVIDER}" ]]; then
  set_env ALERT_PHONE_PROVIDER asterisk
  CURRENT_PROVIDER="asterisk"
elif [[ "${CURRENT_PROVIDER}" != "asterisk" ]]; then
  log "NOTE: ALERT_PHONE_PROVIDER=${CURRENT_PROVIDER} left unchanged. Set it to 'asterisk' in ${ENV_FILE} once phones are tested, then: sudo systemctl restart ${APP_SERVICE}"
fi
[[ ! -L "${ENV_FILE}" ]] || die "${ENV_FILE} became a symlink; refusing to chown/chmod through it."
chown --no-dereference "${APP_USER}:${APP_USER}" "${ENV_FILE}"
chmod 600 "${ENV_FILE}"

# ── 6. Asterisk configuration ────────────────────────────────────────────────────────────
ARI_PASSWORD_CRYPT="$(printf '%s' "${ARI_PASSWORD}" | openssl passwd -6 -stdin)"
for src in "${CONF_SRC}"/*.conf; do
  dest="${ASTERISK_ETC}/$(basename "${src}")"
  sed -e "s|__VOICE_CIDR__|${VOICE_CIDR}|g" \
      -e "s|__ACK_PORT__|${ACK_PORT}|g" \
      -e "s|__ARI_USER__|${ARI_USER}|g" \
      -e "s|__ARI_PASSWORD_CRYPT__|${ARI_PASSWORD_CRYPT}|g" \
      "${src}" > "${dest}.tmp"
  ! grep -qE '__[A-Z_]+__' "${dest}.tmp" || die "Unrendered placeholder left in ${dest}."
  chown root:asterisk "${dest}.tmp"
  chmod 0640 "${dest}.tmp"
  mv -f "${dest}.tmp" "${dest}"
done
if [[ ! -f "${USERS_CONF}" ]]; then
  printf '; Generated by scripts/voice_provision.js. Do not edit by hand.\n' > "${USERS_CONF}"
  chown root:asterisk "${USERS_CONF}"
  chmod 0640 "${USERS_CONF}"
fi

# Pre-render the generic prompt used whenever per-alert TTS fails.
# Rendered in a root-only temp dir, then installed (the sounds dir is service-writable).
FALLBACK_TEXT="$(cd / && node -p "require('${TOOLS_DIR}/src/voice/tts.js').FALLBACK_TEXT")"
WAV_TMP_DIR="$(mktemp -d)"
espeak-ng -s 140 -w "${WAV_TMP_DIR}/raw.wav" "${FALLBACK_TEXT}" >> "${LOG_FILE}" 2>&1 \
  && sox "${WAV_TMP_DIR}/raw.wav" -r 8000 -c 1 -b 16 "${WAV_TMP_DIR}/generic-alert.wav" >> "${LOG_FILE}" 2>&1 \
  || die "Could not render the generic prompt with espeak-ng + sox."
rm -f "${SOUNDS_DIR}/generic-alert.wav"
install -o "${APP_USER}" -g asterisk -m 0644 "${WAV_TMP_DIR}/generic-alert.wav" "${SOUNDS_DIR}/generic-alert.wav"
rm -rf "${WAV_TMP_DIR}"

# ── 7. systemd + logrotate ────────────────────────────────────────────────────────────────
install -m 0644 "${SCRIPT_DIR}/asterisk.service" /etc/systemd/system/asterisk.service
install -m 0644 "${SCRIPT_DIR}/asterisk.logrotate" /etc/logrotate.d/asterisk-watchdesk
systemctl daemon-reload

# ── 8. SELinux: relabel only. Policy additions come from audit2allow on staging, not guesses.
if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
  log "Restoring SELinux file contexts for Asterisk paths..."
  restorecon -R /usr/sbin/asterisk /usr/lib64/asterisk "${ASTERISK_ETC}" /var/lib/asterisk /var/log/asterisk /var/spool/asterisk >> "${LOG_FILE}" 2>&1 || true
fi

# ── 9. firewalld: rich rules in the default zone ──────────────────────────────────────────
# Not a source-bound zone: a zone bound to the voice CIDR would capture ALL traffic from
# that network and drop SSH/HTTP(S) it doesn't list. Rich rules only add SIP/RTP.
rich_rules() {
  local cidr="$1"
  printf '%s\n' \
    "rule family=\"ipv4\" source address=\"${cidr}\" port port=\"5060\" protocol=\"udp\" accept" \
    "rule family=\"ipv4\" source address=\"${cidr}\" port port=\"5060\" protocol=\"tcp\" accept" \
    "rule family=\"ipv4\" source address=\"${cidr}\" port port=\"${RTP_RANGE}\" protocol=\"udp\" accept"
}
FW_ZONE=""
if systemctl is-active --quiet firewalld 2>/dev/null; then
  FW_ZONE="$(firewall-cmd --get-default-zone)"
  if [[ -n "${PREV_VOICE_CIDR}" && ( "${PREV_VOICE_CIDR}" != "${VOICE_CIDR}" || "${PREV_FW_ZONE}" != "${FW_ZONE}" ) ]]; then
    log "Removing firewalld rules for the previous voice network ${PREV_VOICE_CIDR}..."
    while IFS= read -r rule; do
      firewall-cmd --permanent --zone="${PREV_FW_ZONE:-${FW_ZONE}}" --remove-rich-rule="${rule}" >> "${LOG_FILE}" 2>&1 || true
    done < <(rich_rules "${PREV_VOICE_CIDR}")
  fi
  log "Allowing SIP 5060/udp+tcp and RTP ${RTP_RANGE}/udp from ${VOICE_CIDR} only (zone ${FW_ZONE})..."
  while IFS= read -r rule; do
    firewall-cmd --permanent --zone="${FW_ZONE}" --query-rich-rule="${rule}" >/dev/null 2>&1 \
      || firewall-cmd --permanent --zone="${FW_ZONE}" --add-rich-rule="${rule}" >> "${LOG_FILE}" 2>&1 \
      || die "firewalld refused rule: ${rule}"
  done < <(rich_rules "${VOICE_CIDR}")
  firewall-cmd --reload >> "${LOG_FILE}" 2>&1
else
  log "WARNING: firewalld is not running. SIP/RTP are then restricted only by the PJSIP ACL (${VOICE_CIDR}). Enable firewalld and re-run."
fi

install -d -o root -g root -m 0700 "${VOICE_STATE_DIR}"
cat > "${STATE_FILE}" <<EOF
ASTERISK_BUILT_BY_WATCHDESK='${ASTERISK_BUILT_BY_WATCHDESK}'
ASTERISK_VERSION_INSTALLED='$(/usr/sbin/asterisk -V 2>/dev/null | awk '{print $2}')'
ASTERISK_SRC_DIR='${ASTERISK_SRC_DIR}'
VOICE_CIDR_INSTALLED='${VOICE_CIDR}'
FW_ZONE='${FW_ZONE}'
RTP_RANGE='${RTP_RANGE}'
EOF
chmod 600 "${STATE_FILE}"

# ── 10. Start Asterisk, provision extensions, restart WatchDesk ───────────────────────────
systemctl enable asterisk >> "${LOG_FILE}" 2>&1
systemctl restart asterisk
for _ in $(seq 1 20); do
  /usr/sbin/asterisk -rx "core show version" >/dev/null 2>&1 && break
  sleep 1
done
/usr/sbin/asterisk -rx "core show version" >/dev/null 2>&1 \
  || die "Asterisk did not start. Check: journalctl -u asterisk -n 50 and /var/log/asterisk/messages.log"

log "Provisioning PJSIP extensions from WatchDesk users..."
run_tool voice_provision.js || log "WARNING: voice_provision.js failed; run it manually: sudo node ${TOOLS_DIR}/scripts/voice_provision.js"

if systemctl list-unit-files 2>/dev/null | grep -q "^${APP_SERVICE}.service"; then
  log "Restarting ${APP_SERVICE} to load the voice settings..."
  systemctl restart "${APP_SERVICE}"
fi

log "Running voice health checks (voice_doctor.js)..."
sleep 3
run_tool voice_doctor.js || log "WARNING: voice health checks reported problems (see above)."

if command -v ausearch >/dev/null 2>&1 && command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
  # "recent" = last 10 minutes, i.e. since Asterisk and WatchDesk were (re)started above.
  if ausearch -m avc,user_avc -ts recent >/dev/null 2>&1; then
    log "WARNING: SELinux denials were logged while starting voice services. Run on this server:"
    log "  sudo ausearch -m avc,user_avc -ts today | audit2allow -a -m watchdesk_voice"
    log "  and send the output for review (see docs/voice-staging-test.md). Do not load an unreviewed policy."
  else
    log "No SELinux denials logged since Asterisk start."
  fi
fi

mv -f "${LOG_FILE}" "${APP_DIR}/voice-install.log" 2>/dev/null || true
HOST_IPS="$(hostname -I 2>/dev/null || true)"
cat <<EOF

====================================================================
  Self-hosted voice alerts installed (Asterisk $(/usr/sbin/asterisk -V 2>/dev/null | awk '{print $2}'))
====================================================================
  Voice network  : ${VOICE_CIDR} (SIP 5060 udp/tcp, RTP ${RTP_RANGE}/udp)
  SIP server     : this host (${HOST_IPS:-see 'hostname -I'}) - give phones the address reachable from ${VOICE_CIDR}
  Phone provider : ALERT_PHONE_PROVIDER=${CURRENT_PROVIDER}
  Asterisk logs  : /var/log/asterisk/messages.log, security.log (failed registrations)
  Install log    : ${APP_DIR}/voice-install.log
  Root tools     : ${TOOLS_DIR} (voice_provision.js, voice_doctor.js; root-owned)

  Next steps:
  1. Admin -> User Management -> "Set Ext." (e.g. PJSIP/1001) for each engineer.
  2. sudo node ${TOOLS_DIR}/scripts/voice_provision.js   (prints NEW SIP passwords once)
  3. Set up Linphone on each phone (README: "Self-hosted voice alerts"), then "Place Test Call".
EOF
