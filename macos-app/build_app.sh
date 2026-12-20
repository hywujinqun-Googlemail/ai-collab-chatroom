#!/bin/zsh
set -euo pipefail
cd -- "${0:A:h}"

REPO_DIR="$(cd .. && pwd)"
DIST_DIR="${REPO_DIR}/dist"
mkdir -p "${DIST_DIR}"
FINAL_APP="${DIST_DIR}/AI协作室.app"
TMP_BUILD_BASE="$(mktemp -d "${TMPDIR:-/tmp}/aichat_build.XXXXXX")"
ICONSET_DIR="${TMP_BUILD_BASE}/AppIcon.iconset"
STAGE_APP="${TMP_BUILD_BASE}/AI协作室.app"
CONTENTS_DIR="${STAGE_APP}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

cleanup() {
  rm -rf "${TMP_BUILD_BASE}"
}
trap cleanup EXIT

mkdir -p "${ICONSET_DIR}" "${MACOS_DIR}" "${RESOURCES_DIR}"

swift make_icon.swift "${ICONSET_DIR}"
iconutil -c icns "${ICONSET_DIR}" -o "${RESOURCES_DIR}/AppIcon.icns"

swiftc -O -swift-version 5 main.swift \
  -framework Cocoa -framework WebKit -framework UserNotifications \
  -o "${MACOS_DIR}/AICollabChatroom"

cat > "${CONTENTS_DIR}/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>AI协作室</string>
  <key>CFBundleExecutable</key>
  <string>AICollabChatroom</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>io.github.ai-collab-chatroom</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>AI协作室</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

xattr -cr "${STAGE_APP}"
codesign --force --deep --sign - "${STAGE_APP}"
rm -rf "${FINAL_APP}"
ditto --noextattr --norsrc "${STAGE_APP}" "${FINAL_APP}"
echo "Built successfully: ${FINAL_APP}"
