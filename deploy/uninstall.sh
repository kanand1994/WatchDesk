#!/usr/bin/env bash
set -euo pipefail

# Watch Desk RHEL 9.x Uninstaller
# Usage:
#   sudo ./uninstall.sh              # Complete removal of all files, services, Nginx config, certs, firewall/SELinux changes, and watchdesk user
#   sudo ./uninstall.sh --keep-data  # Remove service/code/configs while preserving /opt/watch-desk/data, browser-sessions, Logs, and .env

APP_NAME="watch-desk"
SERVICE_USER="watchdesk"
INSTALL_DIR="/opt/${APP_NAME}"
SERVICE_FILE="/etc/systemd/system/${APP_NAME}.service"
NGINX_CONF="/etc/nginx/conf.d/${APP_NAME}.conf"
NGINX_BAK="/etc/nginx/nginx.conf.watchdesk.bak"
STATE_FILE="${INSTALL_DIR}/.install-state"
KEEP_DATA="false"
PURGE_BACKUPS="false"
IN_UNIT="false"

[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo ./uninstall.sh" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep-data) KEEP_DATA="true"; shift ;;
    --purge) KEEP_DATA="false"; shift ;;
    --purge-backups) PURGE_BACKUPS="true"; shift ;;
    --in-unit) IN_UNIT="true"; shift ;;
    -h|--help)
      cat <<EOF
Usage: sudo ./uninstall.sh [options]
  (default)        Completely remove Watch Desk files, systemd service, Nginx config, TLS cert, firewall/SELinux rules, and watchdesk user
  --keep-data      Uninstall services & code while keeping /opt/watch-desk/{data,browser-sessions,Logs,.env}
  --purge-backups  Also remove /opt/watch-desk-backup snapshots
EOF
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "${PURGE_BACKUPS}" == "true" && "${IN_UNIT}" != "true" ]] && command -v systemd-run >/dev/null 2>&1 && systemctl is-active --quiet systemd-journald >/dev/null 2>&1; then
  EXTRA_ARGS=(--purge-backups --in-unit)
  [[ "${KEEP_DATA}" == "true" ]] && EXTRA_ARGS+=(--keep-data)
  systemd-run --quiet --no-block --unit="watch-desk-uninstall-$(date +%s)" /bin/bash "${BASH_SOURCE[0]}" "${EXTRA_ARGS[@]}" && exit 0
fi
trap '' HUP TERM
[[ "${IN_UNIT}" == "true" ]] && sleep 1

INSTALL_DOMAIN=""
NGINX_WAS_ENABLED=""
SET_SEBOOL_HTTPD="false"
CREATED_FIREWALL_HTTP="false"
CREATED_FIREWALL_HTTPS="false"
ENABLED_CERTBOT_TIMER="false"

if [[ -f "${STATE_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${STATE_FILE}" || true
fi

if [[ -z "${INSTALL_DOMAIN}" && -f "${NGINX_CONF}" ]]; then
  INSTALL_DOMAIN="$(awk '/server_name/{for(i=2;i<=NF;i++){gsub(";","",$i); if($i!="watchdesk.local" && $i!="_"){print $i; exit}}}' "${NGINX_CONF}" 2>/dev/null || true)"
fi

echo "Uninstalling ${APP_NAME}..."

# Move out of /opt/watch-desk before removing directories
cd /tmp

# 1. Stop, disable, and remove systemd unit + symlinks
if systemctl list-unit-files | grep -q "^${APP_NAME}.service"; then
  systemctl stop "${APP_NAME}" || true
  systemctl disable "${APP_NAME}" || true
fi
rm -f "${SERVICE_FILE}" "/etc/systemd/system/multi-user.target.wants/${APP_NAME}.service"
systemctl daemon-reload
systemctl reset-failed "${APP_NAME}" >/dev/null 2>&1 || true

# Terminate any leftover processes owned by service user (e.g. headless Chromium)
if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  pkill -TERM -u "${SERVICE_USER}" >/dev/null 2>&1 || true
  sleep 1
  pkill -KILL -u "${SERVICE_USER}" >/dev/null 2>&1 || true
fi

# 2. Remove Certbot TLS certificate & timer if created for Watch Desk
if [[ -n "${INSTALL_DOMAIN}" ]] && command -v certbot >/dev/null 2>&1; then
  if [[ -d "/etc/letsencrypt/live/${INSTALL_DOMAIN}" ]]; then
    certbot delete --non-interactive --cert-name "${INSTALL_DOMAIN}" >/dev/null 2>&1 || true
  fi
fi
if [[ "${ENABLED_CERTBOT_TIMER}" == "true" ]]; then
  systemctl stop certbot-renew.timer >/dev/null 2>&1 || true
  systemctl disable certbot-renew.timer >/dev/null 2>&1 || true
fi

# 3. Remove Watch Desk Nginx config and restore original nginx.conf if backed up
rm -f "${NGINX_CONF}"
if [[ -f "${NGINX_BAK}" ]]; then
  mv -f "${NGINX_BAK}" /etc/nginx/nginx.conf
fi

if systemctl list-unit-files | grep -q "^nginx.service"; then
  OTHER_SITES="$(find /etc/nginx/conf.d -maxdepth 1 -name '*.conf' 2>/dev/null | wc -l || echo 0)"
  if [[ "${NGINX_WAS_ENABLED}" == "false" && "${OTHER_SITES}" -eq 0 ]]; then
    systemctl stop nginx >/dev/null 2>&1 || true
    systemctl disable nginx >/dev/null 2>&1 || true
  elif systemctl is-active --quiet nginx 2>/dev/null; then
    nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
  fi
fi

# 4. Revert firewalld & SELinux changes made by installer
if systemctl is-active --quiet firewalld 2>/dev/null; then
  RELOAD_FW="false"
  if [[ "${CREATED_FIREWALL_HTTP}" == "true" ]]; then
    firewall-cmd --permanent --remove-service=http >/dev/null 2>&1 || true
    RELOAD_FW="true"
  fi
  if [[ "${CREATED_FIREWALL_HTTPS}" == "true" ]]; then
    firewall-cmd --permanent --remove-service=https >/dev/null 2>&1 || true
    RELOAD_FW="true"
  fi
  [[ "${RELOAD_FW}" == "true" ]] && firewall-cmd --reload >/dev/null 2>&1 || true
fi

if [[ "${SET_SEBOOL_HTTPD}" == "true" ]] && command -v setsebool >/dev/null 2>&1; then
  setsebool -P httpd_can_network_connect 0 >/dev/null 2>&1 || true
fi

# 5. Remove installed files, logs, sudoers rule, and system user
rm -f "/tmp/${APP_NAME}-install.log" "/etc/sudoers.d/${APP_NAME}-uninstall"
if [[ "${KEEP_DATA}" == "true" ]]; then
  for item in VERSION COMMIT index.js package.json package-lock.json .env.example README.md CHANGELOG.md \
              install.sh uninstall.sh patch.sh watch-desk.service nginx-watch-desk.conf.template \
              integrity.sha256 install.log .install-state \
              src public sounds scripts node_modules .playwright-browsers; do
    rm -rf "${INSTALL_DIR:?}/${item}"
  done
  echo "Uninstalled ${APP_NAME} services and code. Data, sessions, Logs, and .env kept in ${INSTALL_DIR}."
else
  rm -rf "${INSTALL_DIR}"
  if [[ "${PURGE_BACKUPS}" == "true" ]]; then
    rm -rf "/opt/${APP_NAME}-backup"
  fi
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    userdel "${SERVICE_USER}" >/dev/null 2>&1 || true
  fi
  if getent group "${SERVICE_USER}" >/dev/null 2>&1; then
    groupdel "${SERVICE_USER}" >/dev/null 2>&1 || true
  fi
  echo "Completely removed ${APP_NAME} (files, services, Nginx config, certificates, and ${SERVICE_USER} user)."
fi
