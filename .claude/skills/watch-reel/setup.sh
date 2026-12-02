#!/bin/bash
# watch-reel: install on demand (~30 s). Everything lands in /root/.cache/igwatch.
set -e
D=/root/.cache/igwatch; M=sherpa-onnx-moonshine-base-en-int8
mkdir -p "$D" && chmod 700 "$D"
cp "$(dirname "$0")/igwatch.py" "$D/igwatch.py"
# yt-dlp moves fast with YouTube: always take the latest, with its JS challenge solver.
pip install -q -U "yt-dlp[default]" sherpa-onnx pillow 2>&1 | grep -v "as the 'root' user" || true
[ -d "$D/$M" ] || curl -sSL "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$M.tar.bz2" | tar xj -C "$D"
echo "watch-reel ready"
