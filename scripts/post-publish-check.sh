#!/usr/bin/env bash
# post-publish-check.sh <name> <version> <integrity> (design check C2): after `npm publish`, the registry must serve
# <name>@<version> with dist.integrity equal to the tarball's sha512 that `check` built, and with a provenance
# attestation (dist.attestations.provenance, SLSA provenance v1). Polls for up to about 5 minutes; fails closed.
set -euo pipefail
die() { echo "::error::$*"; exit 1; }
name="${1:?name}"; version="${2:?version}"; integrity="${3:?integrity}"
body="$(mktemp)"; trap 'rm -f "$body"' EXIT
url="https://registry.npmjs.org/${name/\//%2f}/$version"
for i in $(seq 1 30); do
  if code="$(curl -sS --proto '=https' --tlsv1.2 -o "$body" -w '%{http_code}' "$url")" && [[ "$code" == 200 ]]; then
    got="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const a=d.dist?.attestations; console.log([d.dist?.integrity ?? "", a?.url ?? "", a?.provenance?.predicateType ?? ""].join(" "))' "$body")" || got=""
    read -r g_int g_url g_type <<<"$got" || true
    if [[ -n "${g_int:-}" ]]; then
      [[ "$g_int" == "$integrity" ]] || die "npm serves $name@$version with integrity $g_int, not the checked tarball's $integrity"
      if [[ -n "${g_url:-}" && "${g_type:-}" == "https://slsa.dev/provenance/v1" ]]; then
        echo "post-publish-check: $name@$version integrity $g_int; provenance $g_type ($g_url)"
        exit 0
      fi
    fi
  fi
  sleep 10
done
die "$name@$version: no matching integrity and provenance attestation on the registry after 5 minutes"
