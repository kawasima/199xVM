#!/usr/bin/env bash
# build-shim.sh — compile the 199xVM JDK shim classes and produce a class bundle.
#
# Output: jdk-shim/out/   (compiled .class files)
#         jdk-shim/bundle.bin  (bundle format: repeated [u32 len][class bytes])
#
# Usage:
#   ./build-shim.sh

set -euo pipefail

SHIM_SRC="jdk-shim"
OUT_DIR="$SHIM_SRC/out"
BUNDLE="$SHIM_SRC/bundle.bin"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "Compiling JDK shim classes..."
# Every source under jdk-shim is a shim class: compile them all.
SOURCES="$(mktemp)"
trap 'rm -f "$SOURCES"' EXIT
find "$SHIM_SRC" -path "$OUT_DIR" -prune -o -name '*.java' -print | sort > "$SOURCES"
javac --patch-module java.base="$SHIM_SRC" \
      -sourcepath "$SHIM_SRC" \
      -d "$OUT_DIR" \
      "@$SOURCES"

# Build bundle.bin from compiled classes.
: > "$BUNDLE"
count=0
while IFS= read -r -d '' classfile; do
  size=$(wc -c < "$classfile")
  printf "$(printf '\\x%02x\\x%02x\\x%02x\\x%02x' \
    $(( (size >> 24) & 0xff )) \
    $(( (size >> 16) & 0xff )) \
    $(( (size >>  8) & 0xff )) \
    $(( size & 0xff )))" >> "$BUNDLE"
  cat "$classfile" >> "$BUNDLE"
  count=$((count + 1))
done < <(find "$OUT_DIR" -name '*.class' -print0 | sort -z)

total=$(wc -c < "$BUNDLE")
echo "Bundled $count shim classes → $BUNDLE ($total bytes)"
