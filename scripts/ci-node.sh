#!/usr/bin/env bash
set -eu

cd "$RUNNER_TEMP"
archive=node-v22.23.5-linux-x64.tar.xz
curl --fail --silent --show-error --location --retry 3 "https://nodejs.org/dist/v22.23.5/$archive" -o "$archive"
echo "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8  $archive" | sha256sum --check
tar -xJf "$archive"
echo "$RUNNER_TEMP/${archive%.tar.xz}/bin" >> "$GITHUB_PATH"
