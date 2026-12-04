#!/usr/bin/env bash
# check-environment.sh <environment> [--reviewers]: the GitHub-side controls the publish job relies on, checked by the
# `check` job (no environment) before `publish` can start. The environment must exist with deployment branches
# "Selected branches and tags" and exactly one rule, the branch main. --reviewers: at least one required reviewer.
# A missing environment fails here (GitHub would create it, unprotected, when a job names it).
# Needs GH_TOKEN (github.token with actions: read), gh and jq. Fails closed.
set -euo pipefail
die() { echo "::error::$*"; exit 1; }
env_name="${1:?environment name}"; shift
[[ "$env_name" =~ ^[a-z0-9-]+$ ]] || die "bad environment name"
reviewers=0
for a in "$@"; do
  case "$a" in
    --reviewers) reviewers=1 ;;
    *) die "unknown option $a" ;;
  esac
done
gh_api() { gh api -H "Accept: application/vnd.github+json" "$1" 2>/dev/null; }
env_json="$(gh_api "repos/$GITHUB_REPOSITORY/environments/$env_name")" \
  || die "Cannot read the '$env_name' environment: create it with deployment branches 'Selected branches and tags' = main."
if (( reviewers )); then
  n="$(jq '[.protection_rules[]? | select(.type == "required_reviewers") | (.reviewers | length)] | add // 0' <<<"$env_json")"
  (( n >= 1 )) || die "The '$env_name' environment has no required reviewers."
fi
jq -e '.deployment_branch_policy == {"protected_branches": false, "custom_branch_policies": true}' <<<"$env_json" >/dev/null \
  || die "The '$env_name' environment's deployment branches must be 'Selected branches and tags' with the single rule main, not $(jq -c '.deployment_branch_policy' <<<"$env_json")."
policies="$(gh_api "repos/$GITHUB_REPOSITORY/environments/$env_name/deployment-branch-policies")" \
  || die "Cannot read the '$env_name' environment's deployment branch policies (actions: read)."
jq -e '.total_count == 1 and ([.branch_policies[]? | {name, type: (.type // "branch")}] == [{"name": "main", "type": "branch"}])' <<<"$policies" >/dev/null \
  || die "The '$env_name' environment must allow exactly one deployment branch rule, the branch main; it has $(jq -c '[.branch_policies[]? | {name, type}]' <<<"$policies")."
echo "check-environment: '$env_name' exists; deployment branches: main only$( (( reviewers )) && echo "; required reviewers" )"
