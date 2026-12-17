#!/bin/sh
# Builds native/build/Glider.app from native/Glider.swift (needs Xcode Command Line Tools).
set -e
cd "$(dirname "$0")/../native"
APP=build/Glider.app
mkdir -p "$APP/Contents/MacOS"
cp Info.plist "$APP/Contents/Info.plist"
swiftc -O -swift-version 5 main.swift Voice.swift Island.swift Windows.swift Privacy.swift SysAudio.swift Card.swift Settings.swift Background.swift -o "$APP/Contents/MacOS/Glider"
# Dev builds: identify by bundle id (not binary hash) so macOS keeps permissions across rebuilds.
# Release builds must be signed with a Developer ID instead: set GLIDER_SIGN_ID.
if [ -n "$GLIDER_SIGN_ID" ]; then
  codesign --force --options runtime --sign "$GLIDER_SIGN_ID" "$APP"
else
  codesign --force --sign - --identifier dev.glider.helper -r='designated => identifier "dev.glider.helper"' "$APP"
fi
# Install where people (and the System Settings "+" picker) can find it.
DEST="$HOME/Applications/Glider.app"
mkdir -p "$HOME/Applications"
rm -rf "$DEST"
cp -R "$APP" "$DEST"
echo "installed $DEST"
