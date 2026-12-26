#!/usr/bin/env bash
# stage-publish.sh <absolute tarball path> <name> <version> <integrity>: puts the tarball in npm's staging area with
# provenance (trusted publishing; no token). The version is NOT public after this: a maintainer approves or rejects it
# on npmjs.com with 2FA. The stage id is written to GITHUB_OUTPUT before any check, so a run that fails here still says
# which staged version to reject. Fails closed: no usable stage id, or another name, version or integrity.
set -euo pipefail
die() { echo "::error::$*"; exit 1; }
tarball="${1:?tarball}"; name="${2:?name}"; version="${3:?version}"; integrity="${4:?integrity}"
[[ "$tarball" == /* && -f "$tarball" ]] || die "the tarball must be an absolute path to a file"
work="$(mktemp -d)"; trap 'rm -rf -- "$work"' EXIT
: >"$work/npmrc"
cd "$work" # no .npmrc and no package.json here
NPM_CONFIG_USERCONFIG="$work/npmrc" npm stage publish "$tarball" --provenance --access public --tag latest --ignore-scripts --json >"$work/out.json" \
  || die "npm did not confirm the stage of $name@$version. Nothing is public. If it is in 'Staged Packages' on npmjs.com, reject it"
node -e '
  const [file, name] = process.argv.slice(1)
  let p = {}
  try { p = JSON.parse(require("fs").readFileSync(file, "utf8"))?.[name] ?? {} } catch {}
  const s = (v) => String(v ?? "").replace(/[^A-Za-z0-9@/+=._-]/g, "").slice(0, 200) || "-"
  console.log([s(p.stageId), s(p.id), s(p.integrity)].join(" "))' "$work/out.json" "$name" >"$work/got"
read -r stage_id got_id got_integrity <"$work/got"
echo "stage-publish: npm answered stage id $stage_id for $got_id ($got_integrity)"
echo "stage_id=$stage_id" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT}"
reject="reject the staged version on npmjs.com"
[[ "$stage_id" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || die "npm gave no usable stage id: $reject"
[[ "$got_id" == "$name@$version" ]] || die "npm staged $got_id, not $name@$version: $reject"
[[ "$got_integrity" == "$integrity" ]] || die "npm staged integrity $got_integrity, not the checked tarball's $integrity: $reject"
echo "stage-publish: $name@$version is staged and NOT public"
