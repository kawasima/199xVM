#!/usr/bin/env bash
# build-shim.sh — compile the 199xVM JDK shim classes and produce the shim bundle.
#
# Output: jdk-shim/out/   (compiled .class files and resources)
#         jdk-shim/bundle.bin  (an uncompressed JAR: the classes and resources
#                               of the bootstrap class loader)
#
# Every file under a package directory of jdk-shim that is not a .java source
# is a resource of java.base and goes into the bundle at the same path, as
# java.base's resources are in the JDK's runtime image. jdk-shim/lib holds the
# files the JDK reads from <java.home>/lib, which the VM has no file system
# for: lib/tzdb.dat, the time zone database of JDK 25, is read as the resource
# /lib/tzdb.dat by TzdbZoneRulesProvider and ZoneInfoFile.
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

# Resources: every non-source file under a package directory.
(cd "$SHIM_SRC" && find . -path ./out -prune -o -path './*/*' -type f ! -name '*.java' -print) |
  while IFS= read -r resource; do
    mkdir -p "$OUT_DIR/$(dirname "$resource")"
    cp "$SHIM_SRC/$resource" "$OUT_DIR/$resource"
  done

# The VM reads the entries in place, so they are stored, not deflated.
rm -f "$BUNDLE"
jar --create --no-manifest --no-compress --file "$BUNDLE" -C "$OUT_DIR" .

count=$(find "$OUT_DIR" -name '*.class' | wc -l | tr -d ' ')
total=$(wc -c < "$BUNDLE" | tr -d ' ')
echo "Bundled $count shim classes → $BUNDLE ($total bytes)"
