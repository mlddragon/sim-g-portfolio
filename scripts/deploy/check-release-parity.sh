#!/usr/bin/env bash
# Compares what development was last deployed with (the newest live
# `sim-g-release` artifact of a successful Deploy run on main) against what
# production was promoted with (deploy/promotion/production.json on main),
# image by image. GitHub reads only (`gh api`, REST): no cloud sign-in.
#
# Owner ruling 2026-12-10: between releases development runs exactly what
# production runs; during a release, development runs the candidate first.
#
# Usage: scripts/deploy/check-release-parity.sh
# Exit: 0 in sync; 2 the digests differ (the summary says whether development
# is ahead of production's commit, as during a release, or out of step);
# 1 the check could not run.
#
# Run it where artifact downloads work (the Mac, or an Actions job): the zip
# download redirects to blob storage, which the cloud container's proxy blocks.
set -euo pipefail

fail() {
  echo "release parity: $1" >&2
  exit 1
}

repo="${GITHUB_REPOSITORY:-example-owner/sim-g}"
[[ "${repo}" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || fail "unexpected repository ${repo}"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

gh api "repos/${repo}/actions/artifacts?name=sim-g-release&per_page=30" >"${work}/artifacts.json" ||
  fail "the release artifacts could not be listed"
picked="$(python3 -I - "${work}/artifacts.json" <<'PY'
import json, re, sys
found = []
for a in json.load(open(sys.argv[1])).get("artifacts", []):
    w = a.get("workflow_run") or {}
    if (a.get("name") == "sim-g-release" and not a.get("expired")
            and w.get("head_branch") == "main"
            and w.get("repository_id") is not None
            and w.get("repository_id") == w.get("head_repository_id")
            and re.fullmatch(r"[0-9a-f]{40}", str(w.get("head_sha", "")))
            and isinstance(w.get("id"), int) and isinstance(a.get("id"), int)):
        found.append((str(a.get("created_at", "")), a["id"], w["id"], w["head_sha"]))
if not found:
    sys.exit("no live sim-g-release artifact from main")
_, artifact, run, sha = max(found)
print(artifact, run, sha)
PY
)" || fail "development's last deploy cannot be found"
read -r artifact run deployed <<<"${picked}"

gh api "repos/${repo}/actions/runs/${run}" >"${work}/run.json" || fail "Deploy run ${run} was not found"
python3 -I - "${work}/run.json" "${deployed}" <<'PY' || fail "run ${run} is not a successful Deploy on main"
import json, sys
run = json.load(open(sys.argv[1]))
assert run.get("name") == "Deploy" and run.get("path") == ".github/workflows/deploy.yml.example"
assert run.get("head_branch") == "main" and run.get("head_sha") == sys.argv[2]
assert run.get("status") == "completed" and run.get("conclusion") == "success"
PY

gh api "repos/${repo}/actions/artifacts/${artifact}/zip" >"${work}/release.zip" ||
  fail "the sim-g-release artifact could not be downloaded"
gh api -H 'Accept: application/vnd.github.raw+json' \
  "repos/${repo}/contents/deploy/promotion/production.json?ref=main" >"${work}/record.json" ||
  fail "the promotion record on main could not be read"

python3 -I - "${work}/release.zip" "${work}/record.json" "${deployed}" "${run}" >"${work}/summary.txt" <<'PY' || fail "the release file or the promotion record is malformed"
import json, re, sys, zipfile
names = ("family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot")
with zipfile.ZipFile(sys.argv[1]) as z:
    info = z.getinfo("sim-g-release.json")
    assert info.file_size <= 4096
    release = json.loads(z.read(info))
record = json.load(open(sys.argv[2]))
assert release["sourceCommit"] == sys.argv[3], "the artifact names another commit"
for doc in (release, record):
    assert re.fullmatch(r"[0-9a-f]{40}", doc["sourceCommit"])
    assert set(doc["images"]) == set(names), sorted(doc["images"])
    for digest in doc["images"].values():
        assert re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
print(f"development: {release['sourceCommit']} (Deploy run {sys.argv[4]})")
print(f"production record: {record['sourceCommit']}")
differs = 0
for name in names:
    dev, prod = release["images"][name], record["images"][name]
    if dev == prod:
        print(f"  {name}: same {dev}")
    else:
        differs += 1
        print(f"  {name}: DIFFERS development {dev} production {prod}")
print(f"differs={differs}")
print(f"prod_commit={record['sourceCommit']}")
PY

differs="$(sed -n 's/^differs=//p' "${work}/summary.txt")"
prod_commit="$(sed -n 's/^prod_commit=//p' "${work}/summary.txt")"
grep -v -e '^differs=' -e '^prod_commit=' "${work}/summary.txt"

if [[ "${differs}" == 0 ]]; then
  echo "in sync: development runs production's digests"
  exit 0
fi

status="unknown"
if gh api "repos/${repo}/compare/${prod_commit}...${deployed}?per_page=1" >"${work}/compare.json" 2>/dev/null; then
  status="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status","unknown"))' "${work}/compare.json")" || status="unknown"
fi
case "${status}" in
  ahead) echo "development is ahead: a release candidate (or a rebuild) newer than production's commit; ${differs} image(s) differ" ;;
  identical) echo "out of step: same commit, ${differs} image(s) rebuilt with other digests (a gateway-only record keeps older ones)" ;;
  *) echo "out of step: development's commit is ${status} of production's; ${differs} image(s) differ" ;;
esac
exit 2
