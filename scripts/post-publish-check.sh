#!/usr/bin/env bash
# post-publish-check.sh <name> <version> <integrity>: after a maintainer approved the staged version, the registry must
# serve <name>@<version> with dist.integrity equal to the given sha512, with a provenance attestation
# (dist.attestations.provenance, SLSA provenance v1), and as dist-tags.latest. Polls for up to about 5 minutes; fails
# closed.
set -euo pipefail
die() { echo "::error::$*"; exit 1; }
name="${1:?name}"; version="${2:?version}"; integrity="${3:?integrity}"
body="$(mktemp)"; trap 'rm -f "$body"' EXIT
pkg="https://registry.npmjs.org/${name/\//%2f}"
get() { local code; code="$(curl -sS --proto '=https' --tlsv1.2 -o "$body" -w '%{http_code}' "$1")" && [[ "$code" == 200 ]]; }
why="the version is not public (is it approved on npmjs.com?)"
for i in $(seq 1 30); do
  if get "$pkg/$version"; then
    got="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const a=d.dist?.attestations; console.log([d.dist?.integrity ?? "", a?.url ?? "", a?.provenance?.predicateType ?? ""].join(" "))' "$body")" || got=""
    g_int=""; g_url=""; g_type=""
    read -r g_int g_url g_type <<<"$got" || true
    if [[ -n "$g_int" ]]; then
      [[ "$g_int" == "$integrity" ]] || die "npm serves $name@$version with integrity $g_int, not the checked tarball's $integrity"
      why="no SLSA provenance attestation"
      if [[ -n "$g_url" && "$g_type" == "https://slsa.dev/provenance/v1" ]]; then
        why="the latest tag could not be read"
        if get "$pkg"; then
          latest="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))["dist-tags"]?.latest ?? "")' "$body")" || latest=""
          if [[ "$latest" == "$version" ]]; then
            echo "post-publish-check: $name@$version is public and latest; integrity $g_int; provenance $g_type ($g_url)"
            exit 0
          fi
          why="the latest tag is '$latest'"
        fi
      fi
    fi
  fi
  sleep 10
done
die "$name@$version: $why after 5 minutes"
