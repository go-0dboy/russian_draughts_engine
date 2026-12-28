#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
mkdir -p reports/6-3
export ZIG_GLOBAL_CACHE_DIR="$PWD/reports/6-3/zig-cache"
"${ZIG:-zig}" c++ -target wasm32-freestanding -O3 -nostdlib -fno-exceptions -fno-rtti -Wl,--no-entry -Wl,--export=init -Wl,--export=generate -Wl,--export-memory tools/wasm/kings.cpp -o reports/6-3/kings.wasm
