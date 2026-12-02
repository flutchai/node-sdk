#!/usr/bin/env bash
# Installs a packed SDK tarball into a fresh npm project with the given NestJS
# major and imports it from ESM and CommonJS.
#   scripts/smoke-install.sh <path/to/flutchai-flutch-sdk-X.Y.Z.tgz> <10|11|12>
set -euo pipefail

TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
NEST="${2:-11}"

case "$NEST" in
  10) CONFIG=3; SWAGGER=7 ;;
  11) CONFIG=4; SWAGGER=11 ;;
  12) CONFIG=12; SWAGGER=12 ;;
  *) echo "unsupported NestJS major: $NEST" >&2; exit 2 ;;
esac

DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
cd "$DIR"
npm init -y >/dev/null

npm install --no-audit --no-fund \
  "$TARBALL" \
  "@nestjs/common@^$NEST" "@nestjs/core@^$NEST" "@nestjs/platform-express@^$NEST" \
  "@nestjs/config@^$CONFIG" "@nestjs/swagger@^$SWAGGER" \
  reflect-metadata @langchain/core @langchain/langgraph

echo "NestJS $(node -p "require('@nestjs/core/package.json').version"), SDK $(node -p "require('@flutchai/flutch-sdk/package.json').version")"

node --input-type=module -e '
import "reflect-metadata";
const sdk = await import("@flutchai/flutch-sdk");
for (const name of ["UniversalGraphModule", "AbstractGraphBuilder", "createStaticMessage"]) {
  if (typeof sdk[name] !== "function") throw new Error(`ESM: ${name} is missing`);
}
if ("CallbackRegistry" in sdk) throw new Error("ESM: callbacks are still exported");
console.log("ESM import ok");
'

node -e '
require("reflect-metadata");
const sdk = require("@flutchai/flutch-sdk");
for (const name of ["UniversalGraphModule", "AbstractGraphBuilder", "createStaticMessage"]) {
  if (typeof sdk[name] !== "function") throw new Error(`CJS: ${name} is missing`);
}
console.log("CJS require ok");
'
