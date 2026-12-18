#!/usr/bin/env bash
# Run by push-images.sh in development's deploy, after it signed in to the
# registry; never by hand and never for production. Builds the development
# front door (src/front-door, the Dockerfile's front-door stage) only when its
# inputs changed: the tag is a hash of them, and a tag the registry already
# holds is reused. Prints the image by digest, the value of the development
# Terraform variable front_door_image. The front door is never part of a
# release, so nothing here touches the release pointers.
#
# Inputs, from the deploy workflow:
#   SIM_G_REGISTRY      <region>-docker.pkg.dev/<project>/sim-g
set -euo pipefail

cd "$(dirname "$0")/../.."

fail() {
  echo "push-front-door: $1" >&2
  exit 1
}

registry="${SIM_G_REGISTRY:-}"
[[ "${registry}" =~ ^[a-z0-9-]+-docker\.pkg\.dev/[a-z][a-z0-9-]{4,28}[a-z0-9]/sim-g$ ]] ||
  fail "SIM_G_REGISTRY must be <region>-docker.pkg.dev/<project>/sim-g"

# Everything the image is made from. The compiled files depend on the
# TypeScript settings; the Dockerfile holds the stage and its base.
inputs=(Dockerfile tsconfig.json tsconfig.build.json src/front-door/*.ts)
for input in "${inputs[@]}"; do
  [[ -f "${input}" ]] || fail "missing input ${input}"
done
hash="$(sha256sum "${inputs[@]}" | sha256sum)"
tag="front-door-${hash:0:12}"
[[ "${tag}" =~ ^front-door-[0-9a-f]{12}$ ]] || fail "unexpected tag"
remote="${registry}/sim-g-front-door:${tag}"

if docker manifest inspect "${remote}" >/dev/null 2>&1; then
  docker pull --quiet "${remote}" >/dev/null
  built="unchanged; reused"
else
  docker build --quiet --platform linux/amd64 --target front-door \
    --tag sim-g-deploy-front-door . >/dev/null
  docker tag sim-g-deploy-front-door "${remote}"
  docker push --quiet "${remote}" >/dev/null
  built="built and pushed"
fi
digests="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${remote}")"
image="$(grep -m1 -E "^${registry//./\\.}/sim-g-front-door@sha256:[0-9a-f]{64}$" <<<"${digests}")" ||
  fail "no front door digest"

# The backticks are the summary's Markdown code fence.
# shellcheck disable=SC2016
printf 'Front door (development only, %s):\n```\nfront_door_image = "%s"\n```\n' "${built}" "${image}"
