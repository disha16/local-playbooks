#!/usr/bin/env bash
# Builds the Mac screenshot recorder. Needs only Apple's Swift compiler (Xcode or its command line tools).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/engine-bin/darwin-arm64"
mkdir -p "$out"
swiftc -O -target arm64-apple-macosx13.0 "$root/recorder/main.swift" -o "$out/playbooks-recorder"
"$out/playbooks-recorder" --version
