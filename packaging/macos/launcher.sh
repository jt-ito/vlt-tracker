#!/bin/bash
# Keep the library in Application Support, not inside the app bundle.
DIR="$HOME/Library/Application Support/VLT Tracker"
mkdir -p "$DIR"
cd "$DIR" || exit 1
exec "$(dirname "$0")/../Resources/vlt-tracker"
