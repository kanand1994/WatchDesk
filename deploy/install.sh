#!/usr/bin/env bash
set -euo pipefail

# Watch Desk RHEL 9.x Installer (24x7 systemd + Nginx + Playwright Chromium)
# Usage:
#   sudo ./install.sh
#   sudo ./install.sh --domain watchdesk.company.com --email admin@company.com --enable-https
#   sudo ./install.sh --with-voice --voice-cidr 10.20.0.0/16   # + self-hosted Asterisk voice alerts

APP_NAME="watch-desk"
SERVICE_USER="watchdesk"
INSTALL_DIR="/opt/${APP_NAME}"
SERVICE_FILE="/etc/systemd/system/${APP_NAME}.service"
NGINX_CONF="/etc/nginx/conf.d/${APP_NAME}.conf"
PORT="3000"
DOMAIN=""
EMAIL=""
ENABLE_HTTPS="false"
SKIP_VERIFY="false"
WITH_VOICE="false"
VOICE_CIDR=""

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${SCRIPT_DIR}"
if [[ -f "${SCRIPT_DIR}/index.js" ]]; then
  SOURCE_DIR="${SCRIPT_DIR}"
elif [[ -f "${SCRIPT_DIR}/../index.js" ]]; then
  SOURCE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  echo "ERROR: Cannot locate Watch Desk application files from ${SCRIPT_DIR}" >&2
  exit 1
fi
LOG_FILE="/tmp/${APP_NAME}-install.log"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "${LOG_FILE}"
}

die() {
  log "ERROR: $*"
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --port) PORT="${2:-3000}"; shift 2 ;;
    --enable-https) ENABLE_HTTPS="true"; shift ;;
    --skip-verify) SKIP_VERIFY="true"; shift ;;
    --with-voice) WITH_VOICE="true"; shift ;;
    --voice-cidr) VOICE_CIDR="${2:-}"; shift 2 ;;
    -h|--help)
      cat <<EOF
Usage: sudo ./install.sh [options]
  --domain <fqdn>     Domain name for the dedicated website (e.g. watchdesk.company.com)
  --email <email>     Admin email for Let's Encrypt HTTPS certificate
  --port <port>       Internal Node.js port (default: 3000)
  --enable-https      Attempt Certbot HTTPS setup after Nginx starts
  --skip-verify       Skip SHA-256 package integrity check
  --with-voice        Also build Asterisk 22 LTS and set up self-hosted voice alerts
  --voice-cidr <cidr> Required with --with-voice: office/VPN network the phones register
                      from (e.g. 10.20.0.0/16). SIP/RTP are accepted only from there.
EOF
      exit 0
      ;;
    *) die "Unknown option: $1" ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || die "Run as root: sudo ./install.sh"
if [[ "${WITH_VOICE}" == "true" ]]; then
  [[ -n "${VOICE_CIDR}" ]] || die "--with-voice requires --voice-cidr <CIDR> (the network your phones register from). There is no default."
  [[ "${VOICE_CIDR}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || die "Invalid --voice-cidr '${VOICE_CIDR}' (expected e.g. 10.20.0.0/16)."
  [[ -f "${DEPLOY_DIR}/asterisk/install-asterisk.sh" ]] || die "asterisk/install-asterisk.sh not found next to install.sh."
elif [[ -n "${VOICE_CIDR}" ]]; then
  die "--voice-cidr only makes sense together with --with-voice."
fi
command -v dnf >/dev/null 2>&1 || die "dnf not found — this installer targets RHEL 9.x (or Rocky/Alma 9)."

if [[ -z "${DOMAIN}" && -t 0 ]]; then
  read -r -p "Dedicated domain (e.g. watchdesk.company.com, leave blank to bind by server IP): " DOMAIN
fi

if [[ -n "${DOMAIN}" && "${ENABLE_HTTPS}" == "false" && -t 0 ]]; then
  read -r -p "Configure free HTTPS with Let's Encrypt now? [y/N]: " ans
  if [[ "${ans}" =~ ^[Yy]$ ]]; then
    ENABLE_HTTPS="true"
    if [[ -z "${EMAIL}" ]]; then
      read -r -p "Admin email for Let's Encrypt renewal notices: " EMAIL
    fi
  fi
fi

log "Starting ${APP_NAME} installation from ${SOURCE_DIR}..."

# 1. Verify bundle integrity if integrity.sha256 is present (release tarballs)
if [[ "${SKIP_VERIFY}" == "false" && -f "${SOURCE_DIR}/integrity.sha256" ]]; then
  log "Verifying package integrity (integrity.sha256)..."
  (cd "${SOURCE_DIR}" && sha256sum -c integrity.sha256 --quiet) || die "Package integrity verification failed."
fi

# 2. Ensure RHEL 9 core packages + Nginx (fail loudly if nginx cannot install)
log "Installing core OS packages (nginx, curl, tar, openssl)..."
dnf install -y ca-certificates curl tar openssl nginx >> "${LOG_FILE}" 2>&1 \
  || die "Failed to install core packages (including nginx). Check dnf repos in ${LOG_FILE}."
command -v nginx >/dev/null 2>&1 || die "nginx binary not found after dnf install. Inspect ${LOG_FILE}."

dnf install -y --skip-broken --nobest \
  firewalld policycoreutils-python-utils \
  nss nspr atk at-spi2-atk cups-libs libdrm libxkbcommon mesa-libgbm \
  alsa-lib pango cairo libxcomposite libxdamage libxfixes libxrandr \
  gtk3 xdg-utils google-noto-sans-fonts >> "${LOG_FILE}" 2>&1 || true

# 3. Install or verify Node.js >= 22.5 (required for built-in node:sqlite)
install_node22() {
  log "Installing Node.js 22 LTS..."
  if dnf module list nodejs 2>/dev/null | grep -q "22"; then
    dnf module reset -y nodejs >> "${LOG_FILE}" 2>&1 || true
    dnf module enable -y nodejs:22 >> "${LOG_FILE}" 2>&1 || true
    dnf install -y nodejs npm >> "${LOG_FILE}" 2>&1 || true
  fi

  local ver_major="0"
  local ver_minor="0"
  if command -v node >/dev/null 2>&1; then
    ver_major="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
    ver_minor="$(node -p "process.versions.node.split('.')[1]" 2>/dev/null || echo 0)"
  fi

  if (( ver_major < 22 || (ver_major == 22 && ver_minor < 5) )); then
    log "AppStream Node.js is absent or below 22.5; configuring NodeSource 22.x repo..."
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >> "${LOG_FILE}" 2>&1
    dnf install -y nodejs >> "${LOG_FILE}" 2>&1
  fi

  local final_node
  final_node="$(node -v 2>/dev/null || true)"
  [[ -n "${final_node}" ]] || die "Node.js installation failed."
  node -e "require('node:sqlite')" 2>/dev/null || die "Installed Node.js (${final_node}) lacks node:sqlite. Node >= 22.5 is required."
  log "Using Node.js ${final_node} (node:sqlite verified)."
}
install_node22

# 4. Create dedicated service user and persistent directories
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  log "Creating system user '${SERVICE_USER}'..."
  useradd --system --shell /sbin/nologin --home-dir "${INSTALL_DIR}" --create-home "${SERVICE_USER}"
fi

mkdir -p "${INSTALL_DIR}"/{data,browser-sessions,Logs,.playwright-browsers}

# 5. Stop existing service if upgrading cleanly
if systemctl is-active --quiet "${APP_NAME}" 2>/dev/null; then
  log "Stopping running ${APP_NAME} service for upgrade..."
  systemctl stop "${APP_NAME}"
fi

# 6. Copy application code into /opt/watch-desk (strictly preserve .env, data/, browser-sessions/, Logs/)
log "Deploying application files to ${INSTALL_DIR}..."
if [[ -f "${SOURCE_DIR}/VERSION" ]]; then
  cp -f "${SOURCE_DIR}/VERSION" "${INSTALL_DIR}/VERSION"
else
  (cd "${SOURCE_DIR}" && node -p "const p=require('./package.json'); p.releaseVersion || p.version" > "${INSTALL_DIR}/VERSION")
fi
if [[ -f "${SOURCE_DIR}/PATCH" ]]; then
  cp -f "${SOURCE_DIR}/PATCH" "${INSTALL_DIR}/PATCH"
else
  (cd "${SOURCE_DIR}" && node -p "require('./package.json').patchNumber || 1" > "${INSTALL_DIR}/PATCH")
fi
cp -f "${SOURCE_DIR}/index.js" "${INSTALL_DIR}/index.js"
cp -f "${SOURCE_DIR}/package.json" "${INSTALL_DIR}/package.json"
cp -f "${SOURCE_DIR}/package-lock.json" "${INSTALL_DIR}/package-lock.json"
cp -f "${SOURCE_DIR}/.env.example" "${INSTALL_DIR}/.env.example"
cp -f "${SOURCE_DIR}/README.md" "${INSTALL_DIR}/README.md"
[[ -f "${SOURCE_DIR}/CHANGELOG.md" ]] && cp -f "${SOURCE_DIR}/CHANGELOG.md" "${INSTALL_DIR}/CHANGELOG.md"
cp -f "${DEPLOY_DIR}/install.sh" "${INSTALL_DIR}/install.sh"
cp -f "${DEPLOY_DIR}/uninstall.sh" "${INSTALL_DIR}/uninstall.sh"
cp -f "${DEPLOY_DIR}/watch-desk.service" "${INSTALL_DIR}/watch-desk.service"
cp -f "${DEPLOY_DIR}/nginx-watch-desk.conf.template" "${INSTALL_DIR}/nginx-watch-desk.conf.template"
[[ -f "${SOURCE_DIR}/integrity.sha256" ]] && cp -f "${SOURCE_DIR}/integrity.sha256" "${INSTALL_DIR}/integrity.sha256"
chmod 755 "${INSTALL_DIR}/install.sh" "${INSTALL_DIR}/uninstall.sh"

for dir in src public sounds scripts; do
  rm -rf "${INSTALL_DIR:?}/${dir}"
  cp -r "${SOURCE_DIR}/${dir}" "${INSTALL_DIR}/${dir}"
done
if [[ -d "${DEPLOY_DIR}/asterisk" ]]; then
  rm -rf "${INSTALL_DIR:?}/asterisk"
  cp -r "${DEPLOY_DIR}/asterisk" "${INSTALL_DIR}/asterisk"
fi

# 7. Create .env on first install only (never overwrite existing customer settings/secrets)
SCHEME="http"
if [[ "${ENABLE_HTTPS}" == "true" && -n "${DOMAIN}" ]]; then
  SCHEME="https"
fi
SERVER_NAME="${DOMAIN:-watchdesk.local}"

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  log "Generating initial ${INSTALL_DIR}/.env with random JWT_SECRET..."
  JWT_SECRET_VAL="$(openssl rand -hex 32)"
  cp -f "${INSTALL_DIR}/.env.example" "${INSTALL_DIR}/.env"
  sed -i "s|^PORT=.*|PORT=${PORT}|" "${INSTALL_DIR}/.env"
  sed -i "s|^JWT_SECRET=.*|JWT_SECRET=${JWT_SECRET_VAL}|" "${INSTALL_DIR}/.env"
  {
    echo ""
    echo "# Server Runtime Defaults"
    echo "TZ=Asia/Kolkata"
    echo "HEADLESS=true"
    if [[ -n "${DOMAIN}" ]]; then
      echo "APP_URL=${SCHEME}://${DOMAIN}"
    fi
  } >> "${INSTALL_DIR}/.env"
else
  log "Preserving existing ${INSTALL_DIR}/.env."
fi

chmod 600 "${INSTALL_DIR}/.env"

# 8. Install production npm dependencies & Playwright Chromium into shared /opt/watch-desk/.playwright-browsers
log "Installing production npm dependencies in ${INSTALL_DIR}..."
(cd "${INSTALL_DIR}" && npm ci --omit=dev >> "${LOG_FILE}" 2>&1)

log "Installing Playwright Chromium and Linux system dependencies..."
export PLAYWRIGHT_BROWSERS_PATH="${INSTALL_DIR}/.playwright-browsers"
(cd "${INSTALL_DIR}" && npx playwright install-deps chromium >> "${LOG_FILE}" 2>&1 || true)
(cd "${INSTALL_DIR}" && npx playwright install chromium >> "${LOG_FILE}" 2>&1)

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"
chmod 600 "${INSTALL_DIR}/.env"

# Smoke check Chromium launches as the watchdesk service user
log "Verifying headless Chromium launch as user '${SERVICE_USER}'..."
su -s /bin/bash "${SERVICE_USER}" -c \
  "cd '${INSTALL_DIR}' && PLAYWRIGHT_BROWSERS_PATH='${INSTALL_DIR}/.playwright-browsers' node -e \"const {chromium}=require('playwright');chromium.launch({headless:true}).then(b=>b.close())\"" \
  >> "${LOG_FILE}" 2>&1 || die "Chromium smoke test failed. Inspect ${LOG_FILE}."

# 9. Install and start systemd service (24x7 auto-restart + boot startup)
log "Installing systemd unit ${SERVICE_FILE}..."
cp -f "${INSTALL_DIR}/watch-desk.service" "${SERVICE_FILE}"
sed -i "s|^ExecStart=.*|ExecStart=$(command -v node) ${INSTALL_DIR}/src/server/apiServer.js|" "${SERVICE_FILE}"
systemctl daemon-reload
systemctl enable "${APP_NAME}" >> "${LOG_FILE}" 2>&1
systemctl restart "${APP_NAME}"

# Wait briefly for health endpoint
for _ in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || die "Watch Desk failed health check on port ${PORT}. Run: journalctl -u ${APP_NAME} -n 50"

# 10. Configure Nginx reverse proxy + SELinux + firewalld
log "Configuring Nginx reverse proxy (${NGINX_CONF})..."
STATE_FILE="${INSTALL_DIR}/.install-state"
if [[ -f "${STATE_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${STATE_FILE}" || true
fi
NGINX_WAS_ENABLED="${NGINX_WAS_ENABLED:-$(systemctl is-enabled nginx >/dev/null 2>&1 && echo true || echo false)}"
SET_SEBOOL_HTTPD="${SET_SEBOOL_HTTPD:-false}"
CREATED_FIREWALL_HTTP="${CREATED_FIREWALL_HTTP:-false}"
CREATED_FIREWALL_HTTPS="${CREATED_FIREWALL_HTTPS:-false}"
ENABLED_CERTBOT_TIMER="${ENABLED_CERTBOT_TIMER:-false}"

mkdir -p "$(dirname "${NGINX_CONF}")"
# Backup original /etc/nginx/nginx.conf once and ensure its default block does not hijack port 80
if [[ -f /etc/nginx/nginx.conf ]] && grep -q "default_server" /etc/nginx/nginx.conf; then
  [[ ! -f /etc/nginx/nginx.conf.watchdesk.bak ]] && cp -p /etc/nginx/nginx.conf /etc/nginx/nginx.conf.watchdesk.bak
  sed -i 's/ default_server//g' /etc/nginx/nginx.conf
fi
sed -e "s|__SERVER_NAME__|${SERVER_NAME}|g" -e "s|__PORT__|${PORT}|g" \
  "${INSTALL_DIR}/nginx-watch-desk.conf.template" > "${NGINX_CONF}"

if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
  if command -v getsebool >/dev/null 2>&1 && getsebool httpd_can_network_connect 2>/dev/null | grep -q "off$"; then
    SET_SEBOOL_HTTPD="true"
  fi
  log "Allowing Nginx -> localhost proxy under SELinux..."
  setsebool -P httpd_can_network_connect 1 >> "${LOG_FILE}" 2>&1
fi

nginx -t >> "${LOG_FILE}" 2>&1 || die "Nginx configuration test failed."
systemctl enable nginx >> "${LOG_FILE}" 2>&1
systemctl restart nginx

if systemctl is-active --quiet firewalld 2>/dev/null; then
  log "Opening HTTP/HTTPS in firewalld..."
  if ! firewall-cmd --permanent --query-service=http >/dev/null 2>&1; then
    firewall-cmd --permanent --add-service=http >> "${LOG_FILE}" 2>&1 && CREATED_FIREWALL_HTTP="true" || true
  fi
  if ! firewall-cmd --permanent --query-service=https >/dev/null 2>&1; then
    firewall-cmd --permanent --add-service=https >> "${LOG_FILE}" 2>&1 && CREATED_FIREWALL_HTTPS="true" || true
  fi
  firewall-cmd --reload >> "${LOG_FILE}" 2>&1 || true
fi

# 11. Optional Let's Encrypt HTTPS setup
HTTPS_STATUS="HTTP only (run certbot after DNS points here)"
if [[ "${ENABLE_HTTPS}" == "true" && -n "${DOMAIN}" ]]; then
  log "Installing Certbot for HTTPS (${DOMAIN})..."
  if ! rpm -q epel-release >/dev/null 2>&1; then
    dnf install -y epel-release >> "${LOG_FILE}" 2>&1 || \
      dnf install -y https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm >> "${LOG_FILE}" 2>&1 || true
  fi
  dnf install -y certbot python3-certbot-nginx >> "${LOG_FILE}" 2>&1 || true
  if command -v certbot >/dev/null 2>&1 && [[ -n "${EMAIL}" ]]; then
    if certbot --nginx --non-interactive --agree-tos -m "${EMAIL}" -d "${DOMAIN}" --redirect >> "${LOG_FILE}" 2>&1; then
      if ! systemctl is-enabled certbot-renew.timer >/dev/null 2>&1; then
        ENABLED_CERTBOT_TIMER="true"
      fi
      systemctl enable --now certbot-renew.timer >> "${LOG_FILE}" 2>&1 || true
      HTTPS_STATUS="HTTPS active via Let's Encrypt (${DOMAIN})"
    else
      SCHEME="http"
      log "WARNING: Certbot failed (ensure DNS for ${DOMAIN} points to this server and port 80/443 are reachable). Run later: sudo certbot --nginx -d ${DOMAIN}"
    fi
  else
    SCHEME="http"
    log "WARNING: Certbot or email missing. Run later: sudo certbot --nginx -d ${DOMAIN}"
  fi
fi

cat > "${STATE_FILE}" <<EOF
INSTALL_DOMAIN='${DOMAIN:-${INSTALL_DOMAIN:-}}'
NGINX_WAS_ENABLED='${NGINX_WAS_ENABLED}'
SET_SEBOOL_HTTPD='${SET_SEBOOL_HTTPD}'
CREATED_FIREWALL_HTTP='${CREATED_FIREWALL_HTTP}'
CREATED_FIREWALL_HTTPS='${CREATED_FIREWALL_HTTPS}'
ENABLED_CERTBOT_TIMER='${ENABLED_CERTBOT_TIMER}'
EOF
chmod 600 "${STATE_FILE}"

# 12. Optional self-hosted voice alerts (Asterisk). Runs from the root-owned release
#     directory, not the service-owned copy in ${INSTALL_DIR}.
VOICE_STATUS="not installed (re-run with --with-voice --voice-cidr <CIDR> to add)"
if [[ "${WITH_VOICE}" == "true" ]]; then
  log "Installing self-hosted voice alerts (Asterisk) for voice network ${VOICE_CIDR}..."
  bash "${DEPLOY_DIR}/asterisk/install-asterisk.sh" --voice-cidr "${VOICE_CIDR}" --app-dir "${INSTALL_DIR}" \
    || die "Voice setup failed. See ${INSTALL_DIR}/voice-install.log or /tmp/watchdesk-asterisk-install.log"
  VOICE_STATUS="Asterisk installed, phones allowed from ${VOICE_CIDR} (see voice-install.log)"
fi

mv -f "${LOG_FILE}" "${INSTALL_DIR}/install.log" 2>/dev/null || true

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
if [[ "${HTTPS_STATUS}" == HTTPS* ]]; then
  ACCESS_URL="https://${DOMAIN}"
else
  ACCESS_URL="http://${HOST_IP:-localhost}"
fi

cat <<EOF

====================================================================
  Watch Desk v$(cat "${INSTALL_DIR}/VERSION") installed and running 24x7!
====================================================================
  Service Status : sudo systemctl status ${APP_NAME}
  Live Logs      : sudo journalctl -u ${APP_NAME} -f
  Install Path   : ${INSTALL_DIR}
  Config (.env)  : ${INSTALL_DIR}/.env
  Nginx Site     : ${NGINX_CONF} (${HTTPS_STATUS})
  Web Console    : ${ACCESS_URL}
  Voice Alerts   : ${VOICE_STATUS}

  Next Steps:
  1. Open ${ACCESS_URL} in your browser.
  2. Sign in as default Admin (admin / Admin@123) and change password + enroll 2FA immediately.
  3. Create Duty Engineer accounts under Settings -> User Management.
EOF
