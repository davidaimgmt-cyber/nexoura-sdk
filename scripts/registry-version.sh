#!/usr/bin/env bash
# registry-version.sh <name> <version>: exit 0 only when the npm registry answers that <name>@<version> does not exist
# (HTTP 404 for the whole package, or HTTP 200 without that version). An existing version, any other status, a network
# error or an unreadable answer exits 1: fail closed. No token: the registry's public read.
set -euo pipefail
die() { echo "::error::$*"; exit 1; }
name="${1:?package name}"; version="${2:?version}"
[[ "$name" =~ ^@[a-z0-9-]+/[a-z0-9._-]+$ ]] || die "bad package name $name"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version $version is not x.y.z"
body="$(mktemp)"; trap 'rm -f "$body"' EXIT
code="$(curl -sS --proto '=https' --tlsv1.2 --retry 3 -o "$body" -w '%{http_code}' \
  -H 'Accept: application/vnd.npm.install-v1+json' "https://registry.npmjs.org/${name/\//%2f}")" || die "the registry could not be read"
case "$code" in
  404) echo "registry-version: $name is not on npm yet"; exit 0 ;;
  200) ;;
  *) die "the registry answered HTTP $code for $name" ;;
esac
has="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!d||typeof d.versions!=="object") process.exit(3); console.log(Object.hasOwn(d.versions, process.argv[2]))' "$body" "$version")" \
  || die "the registry's answer for $name is not readable"
[[ "$has" == false ]] || die "$name@$version is already on npm: bump the version"
echo "registry-version: $name@$version is not on npm yet"
