#!/bin/sh
# Confirms the pinned builder image (worker/builder-image.digest) has the variant this host needs, before going live.
#   check-builder-arch.sh [PLATFORM]       default linux/arm64 (the Oracle Always Free ARM VM)
# It reads the registry's manifest list (`docker buildx imagetools inspect`, read-only, no pull, no model provider), then
# pulls the pinned image for this host and runs `uname -m` in it. Exit 0 only if both succeed.
set -eu
cd "$(dirname "$0")/../.."
WANT="${1:-linux/arm64}"
IMAGE=$(cat worker/builder-image.digest)
case "$IMAGE" in node:22-alpine@sha256:*|alpine@sha256:*) ;; *) echo "builder-image.digest is not a pinned digest: $IMAGE" >&2; exit 1 ;; esac
if ! docker buildx imagetools inspect "$IMAGE" 2>/dev/null | grep -q "Platform:[[:space:]]*$WANT"; then
  echo "FAIL: $IMAGE has no $WANT variant in its manifest list" >&2
  echo "fix: re-pin worker/builder-image.digest to a multi-arch digest (docker buildx imagetools inspect node:22-alpine) and update worker/builder-image.sbom.txt" >&2
  exit 1
fi
echo "manifest list lists $WANT for $IMAGE"
# Only meaningful when this host IS that platform; a cross-arch run would need emulation and proves nothing about the VM.
HOSTARCH=$(uname -m)
case "$WANT:$HOSTARCH" in
  linux/arm64:aarch64|linux/amd64:x86_64)
    docker pull -q "$IMAGE" >/dev/null
    GOT=$(docker run --rm --network none --read-only --cap-drop ALL "$IMAGE" uname -m)
    echo "ran the pinned image on this host: uname -m = $GOT"
    [ "$GOT" = "$HOSTARCH" ] || { echo "FAIL: container reports $GOT on a $HOSTARCH host" >&2; exit 1; } ;;
  *) echo "host is $HOSTARCH, so the run check is skipped (manifest check only)" ;;
esac
echo "builder image ok for $WANT"
