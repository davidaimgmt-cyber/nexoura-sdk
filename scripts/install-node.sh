#!/usr/bin/env bash
# install-node.sh: installs the pinned Node release on a linux-x64 runner and puts it first on PATH (design check C4).
# The tarball is checked against the sha256 from nodejs.org's SHASUMS256.txt for this release, recorded below; any
# other hash, or a node or npm version other than the pins, fails the job. No actions/setup-node, no registry-url, so
# no .npmrc and no npm token in the environment (C3).
set -euo pipefail
NODE_VERSION=v24.23.0
NODE_SHA256=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369 # node-v24.23.0-linux-x64.tar.xz
NPM_VERSION=11.21.3 # bundled with NODE_VERSION; trusted publishing needs npm >= 11.5.1 and Node >= 22.14.0
die() { echo "::error::$*"; exit 1; }
[[ "$(uname -s)-$(uname -m)" == Linux-x86_64 ]] || die "install-node.sh supports linux-x64 runners only"
dir="${RUNNER_TEMP:?RUNNER_TEMP}/node-$NODE_VERSION"
tarball="node-$NODE_VERSION-linux-x64.tar.xz"
mkdir -p "$dir"
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$dir/$tarball" "https://nodejs.org/dist/$NODE_VERSION/$tarball"
echo "$NODE_SHA256  $dir/$tarball" | sha256sum -c --strict - || die "$tarball does not match its pinned sha256"
tar -xJf "$dir/$tarball" -C "$dir" --strip-components=1 --no-same-owner
rm -f "$dir/$tarball"
[[ "$("$dir/bin/node" --version)" == "$NODE_VERSION" ]] || die "node is not $NODE_VERSION"
[[ "$(PATH="$dir/bin:$PATH" "$dir/bin/npm" --version)" == "$NPM_VERSION" ]] || die "npm is not $NPM_VERSION"
echo "$dir/bin" >>"${GITHUB_PATH:?GITHUB_PATH}"
echo "install-node: node $NODE_VERSION (sha256 $NODE_SHA256), npm $NPM_VERSION"
