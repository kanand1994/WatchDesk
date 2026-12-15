#!/usr/bin/env bash
set -euo pipefail

# Watch Desk RHEL 9.x Uninstaller
# Usage:
#   sudo ./uninstall.sh           # Stops & removes service + Nginx config, keeps /opt/watch-desk/data & .env
#   sudo ./uninstall.sh --purge   # Stops & removes everything including /opt/watch-desk

APP_NAME="watch-desk"
INSTALL_DIR="/opt/${APP_NAME}"
SERVICE_FILE="/etc/systemd/system/${APP_NAME}.service"
NGINX_CONF="/etc/nginx/conf.d/${APP_NAME}.conf"
PURGE="false"

[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo ./uninstall.sh" >&2; exit 1; }
[[ "${1:-}" == "--purge" ]] && PURGE="true"

if systemctl list-unit-files | grep -q "^${APP_NAME}.service"; then
  systemctl stop "${APP_NAME}" || true
  systemctl disable "${APP_NAME}" || true
fi

rm -f "${SERVICE_FILE}"
systemctl daemon-reload

if [[ -f "${NGINX_CONF}" ]]; then
  rm -f "${NGINX_CONF}"
  nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
fi

if [[ "${PURGE}" == "true" ]]; then
  rm -rf "${INSTALL_DIR}"
  id -u watchdesk >/dev/null 2>&1 && userdel watchdesk || true
  echo "Removed ${APP_NAME} completely (including data and .env)."
else
  echo "Stopped and unregistered ${APP_NAME}. Data and .env preserved in ${INSTALL_DIR}."
fi
