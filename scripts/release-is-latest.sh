#!/usr/bin/env bash
# Determines whether a release tag is the newest stable release and prints
# `is_latest=true|false` on stdout (suitable for `>> "$GITHUB_OUTPUT"`).
# Human-readable notices go to stderr so they stay out of step outputs.
#
# Usage: release-is-latest.sh <tag> [repo-dir]
#   <tag>       Release tag to evaluate (e.g. v3.20.1).
#   [repo-dir]  Git directory to list tags from (default: current directory).
#
# Rules:
# - Prerelease tags (semver `-rc.N` / `-beta.N` suffixes) are NEVER latest:
#   they must not move `:latest` image tags or GitHub's "Latest" badge.
# - Otherwise the tag must be >= the highest existing stable `v<maj>.<min>.<pat>`
#   tag in the repo (prereleases and non-semver tags are ignored).
set -euo pipefail

TAG="${1:?usage: release-is-latest.sh <tag> [repo-dir]}"
REPO_DIR="${2:-.}"
VERSION="${TAG#v}"

notice() {
  echo "$1" >&2
}

# Prerelease check first: with GNU `sort -V`, versions like 3.20.1-rc.1 sort
# AFTER 3.20.0, so comparing a prerelease against stable tags alone would
# incorrectly claim `:latest`.
case "$VERSION" in
  *[-+]*)
    notice "::notice::Tag ${TAG} is a prerelease or build-suffixed release; keeping :latest and the Latest badge on the newest stable release."
    echo "is_latest=false"
    exit 0
    ;;
esac

git -C "$REPO_DIR" fetch --tags --force --quiet origin 2>/dev/null || true
HIGHEST_STABLE=$(git -C "$REPO_DIR" tag --list 'v[0-9]*.[0-9]*.[0-9]*' | grep -Ev -- '-' | sort -V | tail -n 1 || true)

if [ -z "$HIGHEST_STABLE" ] || [ "$(printf '%s\n%s\n' "${HIGHEST_STABLE#v}" "$VERSION" | sort -V | tail -n 1)" = "$VERSION" ]; then
  echo "is_latest=true"
else
  notice "::notice::Tag ${TAG} is older than ${HIGHEST_STABLE}; skipping :latest image tags and the Latest release badge."
  echo "is_latest=false"
fi