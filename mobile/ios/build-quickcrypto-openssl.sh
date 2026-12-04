#!/usr/bin/env bash
# Build QuickCrypto's symbol-prefixed OpenSSL for iOS from authenticated inputs.
# The upstream build recipe's symbol aliasing covers assembly as well as C.
set -euo pipefail
export LC_ALL=C
ios_dir="${1:?expected QuickCrypto iOS directory}"
work="$(mktemp -d "$ios_dir/.fathom-openssl.XXXXXX")"
trap 'rm -rf "$work"' EXIT
version=3.6.5
archive_sha=a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98
recipe_sha=a088605be773452a5bfd5afa509d73fc4a5b332194f752947177355061bed2cb
recipe_rev=2b191e329d03e2dfa64a193d8b20c64659f5dd3e
root="$work/recipe"
build="$root/build/openssl-apple"
mkdir -p "$root/scripts" "$build"
fetch() {
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --retry 3 --max-time 300 --output "$2" "$1"
}
fetch "https://github.com/openssl/openssl/releases/download/openssl-$version/openssl-$version.tar.gz" "$work/source.tgz"
fetch "https://raw.githubusercontent.com/margelo/react-native-quick-crypto/$recipe_rev/scripts/build-openssl-apple.sh" "$work/upstream.sh"
(cd "$work" && printf '%s  source.tgz\n%s  upstream.sh\n' "$archive_sha" "$recipe_sha" | shasum -a 256 -c -)
tar xzf "$work/source.tgz" -C "$build"

# Keep the device and universal simulator slices. The authenticated recipe
# uses the extracted source in its fresh work directory without fetching again.
sed -E '/^  "(macos|tvos|xros)-/d' "$work/upstream.sh" > "$root/scripts/build-openssl-apple.sh"
/bin/bash "$root/scripts/build-openssl-apple.sh" "$version"
dist="$build/dist"
cp "$build/openssl-$version/LICENSE.txt" "$dist/OpenSSL-LICENSE.txt"
test -s "$dist/QuickCryptoOpenSSL.xcframework/Info.plist"
test -s "$dist/quickcrypto_openssl_prefix.h"
# Publish only complete products. CocoaPods stops before project generation
# if downloading, verifying or compiling any architecture fails.
if [[ -d "$ios_dir/fathom-openssl" ]]; then mv "$ios_dir/fathom-openssl" "$work/previous"; fi
if ! mv "$dist" "$ios_dir/fathom-openssl"; then
  if [[ -d "$work/previous" ]]; then mv "$work/previous" "$ios_dir/fathom-openssl"; fi
  exit 1
fi
