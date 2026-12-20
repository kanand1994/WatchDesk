#!/usr/bin/env bash
set -euo pipefail

# Builds a clean, Linux-ready release archive:
#   dist/watch-desk-<version>.tar.gz

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

VERSION="$(node -p "const p=require('./package.json'); p.releaseVersion || p.version")"
PATCH_NUM="$(node -p "const p=require('./package.json'); p.patchNumber || 1")"
PKG_NAME="watch-desk-${VERSION}"
DIST_DIR="${ROOT_DIR}/dist"
STAGE_PARENT="${DIST_DIR}/.stage"
STAGE_DIR="${STAGE_PARENT}/${PKG_NAME}"
ARCHIVE_PATH="${DIST_DIR}/${PKG_NAME}.tar.gz"

echo "Running unit tests before packaging..."
npm test

echo "Staging ${PKG_NAME} (Patch #${PATCH_NUM})..."
rm -rf "${STAGE_PARENT}"
mkdir -p "${STAGE_DIR}"

echo "${VERSION}" > "${STAGE_DIR}/VERSION"
echo "${PATCH_NUM}" > "${STAGE_DIR}/PATCH"
cp -f index.js package.json package-lock.json .env.example README.md CHANGELOG.md "${STAGE_DIR}/"
cp -f deploy/install.sh deploy/uninstall.sh deploy/patch.sh deploy/watch-desk.service deploy/nginx-watch-desk.conf.template "${STAGE_DIR}/"
chmod 755 "${STAGE_DIR}/install.sh" "${STAGE_DIR}/uninstall.sh" "${STAGE_DIR}/patch.sh"

for dir in src public sounds scripts; do
  cp -r "${dir}" "${STAGE_DIR}/${dir}"
done
rm -f "${STAGE_DIR}/scripts/package-release.sh"
cp -r deploy/asterisk "${STAGE_DIR}/asterisk"
chmod 755 "${STAGE_DIR}/asterisk/install-asterisk.sh"

# Remove macOS / dev / local state artifacts and extended attributes (e.g. com.apple.provenance)
find "${STAGE_DIR}" -name ".DS_Store" -delete
find "${STAGE_DIR}" -name "*.png" -delete
command -v xattr >/dev/null 2>&1 && xattr -cr "${STAGE_DIR}" 2>/dev/null || true

# Generate sha256 manifest compatible with RHEL sha256sum -c
(
  cd "${STAGE_DIR}"
  find . -type f ! -name "integrity.sha256" | sort | while IFS= read -r rel; do
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "${rel}"
    else
      shasum -a 256 "${rel}"
    fi
  done > integrity.sha256
)

# COPYFILE_DISABLE=1 + --no-xattrs (when supported) prevent macOS ._* / xattr headers on Linux
rm -f "${ARCHIVE_PATH}"
if COPYFILE_DISABLE=1 tar --no-xattrs -cf /dev/null "${STAGE_DIR}/VERSION" 2>/dev/null; then
  COPYFILE_DISABLE=1 tar --no-xattrs -C "${STAGE_PARENT}" -czf "${ARCHIVE_PATH}" "${PKG_NAME}"
else
  COPYFILE_DISABLE=1 tar -C "${STAGE_PARENT}" -czf "${ARCHIVE_PATH}" "${PKG_NAME}"
fi
rm -rf "${STAGE_PARENT}"

ls -lh "${ARCHIVE_PATH}"
echo "Created deployable archive: ${ARCHIVE_PATH}"
