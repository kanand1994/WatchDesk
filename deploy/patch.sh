#!/usr/bin/env bash
set -euo pipefail

# Watch Desk In-Place Patch Updater for RHEL 9.x
# Updates application code only while strictly preserving:
#   /opt/watch-desk/data/, browser-sessions/, Logs/, .env, node_modules/, .playwright-browsers/
# Usage:
#   sudo ./patch.sh

APP_NAME="watch-desk"
SERVICE_USER="watchdesk"
INSTALL_DIR="/opt/${APP_NAME}"
NGINX_CONF="/etc/nginx/conf.d/${APP_NAME}.conf"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/index.js" ]]; then
  SOURCE_DIR="${SCRIPT_DIR}"
elif [[ -f "${SCRIPT_DIR}/../index.js" ]]; then
  SOURCE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  echo "ERROR: Cannot locate Watch Desk files from ${SCRIPT_DIR}" >&2
  exit 1
fi

[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo ./patch.sh" >&2; exit 1; }
[[ -d "${INSTALL_DIR}/data" ]] || { echo "ERROR: ${INSTALL_DIR} is not installed yet. Run sudo ./install.sh first." >&2; exit 1; }

if [[ -f "${SOURCE_DIR}/integrity.sha256" ]]; then
  echo "Verifying package integrity..."
  (cd "${SOURCE_DIR}" && sha256sum -c integrity.sha256 --quiet)
fi

BACKUP_DIR="/opt/${APP_NAME}-backup/$(date '+%Y%m%d-%H%M%S')"
echo "Backing up data, .env, and Nginx config to ${BACKUP_DIR}..."
mkdir -p "${BACKUP_DIR}"
cp -a "${INSTALL_DIR}/data" "${BACKUP_DIR}/data"
[[ -f "${INSTALL_DIR}/.env" ]] && cp -a "${INSTALL_DIR}/.env" "${BACKUP_DIR}/.env"
[[ -f "${NGINX_CONF}" ]] && cp -a "${NGINX_CONF}" "${BACKUP_DIR}/${APP_NAME}.conf"

LOCK_CHANGED="false"
if [[ ! -f "${INSTALL_DIR}/package-lock.json" ]] || ! cmp -s "${SOURCE_DIR}/package-lock.json" "${INSTALL_DIR}/package-lock.json"; then
  LOCK_CHANGED="true"
fi

if systemctl is-active --quiet "${APP_NAME}" 2>/dev/null; then
  echo "Stopping ${APP_NAME} service..."
  systemctl stop "${APP_NAME}"
fi

echo "Applying code patch to ${INSTALL_DIR} (preserving users, DB, sessions, logs, and .env)..."
for file in VERSION PATCH index.js package.json package-lock.json .env.example README.md CHANGELOG.md integrity.sha256; do
  [[ -f "${SOURCE_DIR}/${file}" ]] && cp -f "${SOURCE_DIR}/${file}" "${INSTALL_DIR}/${file}"
done
for file in install.sh uninstall.sh patch.sh watch-desk.service nginx-watch-desk.conf.template; do
  if [[ -f "${SOURCE_DIR}/${file}" ]]; then
    cp -f "${SOURCE_DIR}/${file}" "${INSTALL_DIR}/${file}"
  elif [[ -f "${SOURCE_DIR}/deploy/${file}" ]]; then
    cp -f "${SOURCE_DIR}/deploy/${file}" "${INSTALL_DIR}/${file}"
  fi
done
chmod 755 "${INSTALL_DIR}/install.sh" "${INSTALL_DIR}/uninstall.sh" "${INSTALL_DIR}/patch.sh" 2>/dev/null || true
ASTERISK_SRC=""
if [[ -d "${SOURCE_DIR}/asterisk" ]]; then
  ASTERISK_SRC="${SOURCE_DIR}/asterisk"
elif [[ -d "${SOURCE_DIR}/deploy/asterisk" ]]; then
  ASTERISK_SRC="${SOURCE_DIR}/deploy/asterisk"
fi
if [[ -n "${ASTERISK_SRC}" ]]; then
  rm -rf "${INSTALL_DIR:?}/asterisk"
  cp -r "${ASTERISK_SRC}" "${INSTALL_DIR}/asterisk"
fi

for dir in src public sounds scripts; do
  rm -rf "${INSTALL_DIR:?}/${dir}"
  cp -r "${SOURCE_DIR}/${dir}" "${INSTALL_DIR}/${dir}"
done

if [[ "${LOCK_CHANGED}" == "true" || ! -d "${INSTALL_DIR}/node_modules" ]]; then
  echo "Dependencies changed; running npm ci --omit=dev..."
  (cd "${INSTALL_DIR}" && npm ci --omit=dev)
fi

# v1.2 routes phone alerts through ALERT_PHONE_PROVIDER (unset = self-hosted Asterisk).
# Existing installs keep Grafana Cloud OnCall until an admin switches deliberately.
if [[ -f "${INSTALL_DIR}/.env" ]] && ! grep -qE '^ALERT_PHONE_PROVIDER=' "${INSTALL_DIR}/.env"; then
  echo "Pinning ALERT_PHONE_PROVIDER=grafana in .env (keeps the current Grafana Cloud OnCall phone alerts)..."
  printf '\n# Phone alert provider: asterisk | grafana | none (added by patch.sh v1.2)\nALERT_PHONE_PROVIDER=grafana\n' >> "${INSTALL_DIR}/.env"
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"
[[ -f "${INSTALL_DIR}/.env" ]] && chmod 600 "${INSTALL_DIR}/.env"

if [[ -f "${NGINX_CONF}" ]] && grep -q "location = /api/events" "${NGINX_CONF}"; then
  echo "Updating Nginx SSE path (/api/events -> /api/stream)..."
  sed -i 's|location = /api/events|location = /api/stream|g' "${NGINX_CONF}"
  nginx -t && systemctl reload nginx
fi

echo "Starting ${APP_NAME} service..."
systemctl start "${APP_NAME}"

PORT="3000"
if [[ -f "${INSTALL_DIR}/.env" ]]; then
  ENV_PORT="$(grep -E '^PORT=' "${INSTALL_DIR}/.env" | tail -n 1 | cut -d= -f2 | tr -d '[:space:]' || true)"
  [[ -n "${ENV_PORT}" ]] && PORT="${ENV_PORT}"
fi

for _ in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    PATCH_VAL="$(cat "${INSTALL_DIR}/PATCH" 2>/dev/null || echo "1")"
    echo "Patch applied successfully! Watch Desk v$(cat "${INSTALL_DIR}/VERSION") (Patch #${PATCH_VAL}) is running on port ${PORT}."
    echo "Backup saved at: ${BACKUP_DIR}"
    if [[ -f "${INSTALL_DIR}/.voice-install-state" && -n "${ASTERISK_SRC}" ]]; then
      VOICE_CIDR_HINT="$(grep -E '^VOICE_CIDR_INSTALLED=' "${INSTALL_DIR}/.voice-install-state" | cut -d"'" -f2 || true)"
      echo "Voice alerts: Asterisk configs were NOT changed. To apply this release's Asterisk templates run:"
      echo "  sudo bash ${ASTERISK_SRC}/install-asterisk.sh --configs-only --voice-cidr ${VOICE_CIDR_HINT:-<CIDR>}"
    fi
    exit 0
  fi
  sleep 1
done

echo "WARNING: Service started but health check on port ${PORT} timed out. Check: sudo journalctl -u ${APP_NAME} -n 50" >&2
exit 1
