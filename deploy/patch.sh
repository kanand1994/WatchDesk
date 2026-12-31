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

get_version_from_dir() {
  local dir="$1"
  local ver=""
  if [[ -f "${dir}/VERSION" ]]; then
    ver="$(tr -d '[:space:]' < "${dir}/VERSION")"
  elif [[ -f "${dir}/package.json" ]] && command -v node >/dev/null 2>&1; then
    ver="$(node -p "const p=require(process.argv[1]); p.releaseVersion || p.version || ''" "${dir}/package.json" 2>/dev/null || true)"
  fi
  ver="${ver#v}"
  echo "${ver:-unknown}"
}

CURRENT_VER="$(get_version_from_dir "${INSTALL_DIR}")"
NEW_VER="$(get_version_from_dir "${SOURCE_DIR}")"

echo "Current version on server is v${CURRENT_VER}."
read -r -p "Do you want to update it to v${NEW_VER}? [yes/No]: " CONFIRM || CONFIRM=""
if [[ ! "${CONFIRM}" =~ ^[Yy][Ee][Ss]$ ]]; then
  echo "Update cancelled. Watch Desk remains on v${CURRENT_VER}."
  exit 0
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
  echo "Marking active shift (if any) for automatic resume after patch..."
  PATCH_RESUME_FILE="${INSTALL_DIR}/data/.patch-resume"
  echo "v${NEW_VER}" > "${PATCH_RESUME_FILE}"
  chown "${SERVICE_USER}:${SERVICE_USER}" "${PATCH_RESUME_FILE}" 2>/dev/null || true
  echo "Stopping ${APP_NAME} service..."
  systemctl stop "${APP_NAME}"
fi

echo "Applying update to ${INSTALL_DIR} (preserving users, DB, sessions, logs, and .env)..."
rm -f "${INSTALL_DIR}/PATCH"
for file in VERSION COMMIT index.js package.json package-lock.json .env.example README.md CHANGELOG.md integrity.sha256; do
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

for dir in src public sounds scripts; do
  rm -rf "${INSTALL_DIR:?}/${dir}"
  cp -r "${SOURCE_DIR}/${dir}" "${INSTALL_DIR}/${dir}"
done

if [[ "${LOCK_CHANGED}" == "true" || ! -d "${INSTALL_DIR}/node_modules" ]]; then
  echo "Dependencies changed; running npm ci --omit=dev..."
  (cd "${INSTALL_DIR}" && npm ci --omit=dev)
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"
[[ -f "${INSTALL_DIR}/.env" ]] && chmod 600 "${INSTALL_DIR}/.env"
if [[ -f "${INSTALL_DIR}/uninstall.sh" ]]; then
  chown root:root "${INSTALL_DIR}/uninstall.sh"
  chmod 755 "${INSTALL_DIR}/uninstall.sh"
fi
rm -f "/etc/sudoers.d/${APP_NAME}-uninstall"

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

HEALTH_OK="false"
HEALTH_JSON=""
for _ in $(seq 1 15); do
  if HEALTH_JSON="$(curl -fsS "http://127.0.0.1:${PORT}/api/health" 2>/dev/null)"; then
    HEALTH_OK="true"
    break
  fi
  sleep 1
done

if [[ "${HEALTH_OK}" != "true" ]]; then
  echo "WARNING: Service started but health check on port ${PORT} timed out. Check: sudo journalctl -u ${APP_NAME} -n 50" >&2
  exit 1
fi

TOTAL_CHECKS=0
PASSED_CHECKS=0
FAILED_CHECKS=()

run_check() {
  local name="$1"
  shift
  TOTAL_CHECKS=$((TOTAL_CHECKS + 1))
  if "$@" >/dev/null 2>&1; then
    PASSED_CHECKS=$((PASSED_CHECKS + 1))
  else
    FAILED_CHECKS+=("${name}")
  fi
}

check_writable_as_service_user() {
  su -s /bin/sh "${SERVICE_USER}" -c "test -w '$1'"
}

run_check "service-active" systemctl is-active --quiet "${APP_NAME}"
run_check "health-endpoint" test "${HEALTH_OK}" = "true"
run_check "health-version" grep -q "\"version\":\"${NEW_VER}\"" <<< "${HEALTH_JSON}"
run_check "install-dir-owner" test "$(stat -c '%U:%G' "${INSTALL_DIR}" 2>/dev/null || true)" = "${SERVICE_USER}:${SERVICE_USER}"
run_check "data-dir-owner" test "$(stat -c '%U:%G' "${INSTALL_DIR}/data" 2>/dev/null || true)" = "${SERVICE_USER}:${SERVICE_USER}"
run_check "env-mode-600" test "$(stat -c '%a' "${INSTALL_DIR}/.env" 2>/dev/null || true)" = "600"
run_check "patch-sh-exec" test -x "${INSTALL_DIR}/patch.sh"
run_check "install-sh-exec" test -x "${INSTALL_DIR}/install.sh"
run_check "uninstall-sh-exec" test -x "${INSTALL_DIR}/uninstall.sh"
run_check "data-writable" check_writable_as_service_user "${INSTALL_DIR}/data"
run_check "logs-writable" check_writable_as_service_user "${INSTALL_DIR}/Logs"
run_check "sessions-writable" check_writable_as_service_user "${INSTALL_DIR}/browser-sessions"
run_check "nginx-config" bash -c "nginx -t && systemctl is-active --quiet nginx"

COMMIT_ID="unknown"
if [[ -f "${INSTALL_DIR}/COMMIT" ]]; then
  COMMIT_ID="$(tr -d '[:space:]' < "${INSTALL_DIR}/COMMIT")"
fi

echo ""
echo "Watch Desk v${NEW_VER}"
echo "Previous version : v${CURRENT_VER}"
echo "Release commit   : ${COMMIT_ID:-unknown}"
if [[ "${PASSED_CHECKS}" -eq "${TOTAL_CHECKS}" ]]; then
  echo "Checks           : all ${TOTAL_CHECKS} checks OK."
  echo "Backup           : ${BACKUP_DIR}"
  exit 0
else
  echo "Checks           : ${PASSED_CHECKS}/${TOTAL_CHECKS} checks OK (failed: ${FAILED_CHECKS[*]})." >&2
  echo "Backup           : ${BACKUP_DIR}" >&2
  exit 1
fi
