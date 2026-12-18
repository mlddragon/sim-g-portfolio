#!/usr/bin/env bash
# Writes deploy/promotion/production.json from a development Deploy run,
# using GitHub alone: the run's `sim-g-release` artifact (written by
# push-images.sh) carries the four digests, the source commit and CI's run id.
# No Google sign-in or cloud credential is needed; only read access to this
# repository's Actions (`gh auth login`, or GH_TOKEN). It uses REST calls
# (`gh api`) only.
#
# Usage: scripts/deploy/write-promotion-record.sh [--gateway-only] <deploy-run-id> <readiness-record>
#   <readiness-record>  docs/evidence/<date>-production-readiness.md; it must
#                       name the printed gateway digest before Promote runs.
#   --gateway-only      take only the run's gateway digest and keep the
#                       PostgreSQL, nginx and certbot digests of the record on
#                       main (what production runs), so an image-only release
#                       needs no host.env switch and the watcher installs it
#                       alone. Refused unless the run's commit descends from
#                       that record's commit and nothing under
#                       deploy/vm/postgres/ or deploy/vm/edge/ changed since.
#
# It checks what the Promote gate (check-promotion-evidence.sh) checks, plus
# that the run is a successful Deploy on main whose artifact matches it, and
# writes nothing unless every check passes.
set -euo pipefail

cd "$(dirname "$0")/../.."

fail() {
  echo "promotion record: $1" >&2
  exit 1
}

gateway_only=false
if [[ "${1:-}" == --gateway-only ]]; then
  gateway_only=true
  shift
fi
[[ $# -eq 2 ]] || fail "usage: $0 [--gateway-only] <deploy-run-id> <docs/evidence/…-production-readiness.md>"
run="$1"
readiness="$2"
[[ "${run}" =~ ^[1-9][0-9]{0,19}$ ]] || fail "the Deploy run id must be a number"
[[ "${readiness}" =~ ^docs/evidence/[a-z0-9-]+\.md$ ]] ||
  fail "the readiness record must be docs/evidence/<name>.md"
repo="${GITHUB_REPOSITORY:-example-owner/sim-g}"
[[ "${repo}" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || fail "unexpected repository ${repo}"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

gh api "repos/${repo}/actions/runs/${run}" >"${work}/run.json" ||
  fail "Deploy run ${run} was not found"
gh api "repos/${repo}/actions/runs/${run}/artifacts" >"${work}/artifacts.json" ||
  fail "the artifacts of run ${run} could not be listed"

artifact="$(python3 -I - "${work}/run.json" "${work}/artifacts.json" <<'PY'
import json, sys
run = json.load(open(sys.argv[1]))
if not (run.get("name") == "Deploy" and run.get("path") == ".github/workflows/deploy.yml.example"):
    sys.exit("not a run of the Deploy workflow")
if run.get("head_branch") != "main":
    sys.exit("the run is not on main")
if run.get("status") != "completed" or run.get("conclusion") != "success":
    sys.exit("the run did not succeed")
found = [a for a in json.load(open(sys.argv[2])).get("artifacts", [])
         if a.get("name") == "sim-g-release"]
if len(found) != 1:
    sys.exit("the run has no sim-g-release artifact (a skipped deploy, or a run from before it existed)")
if found[0].get("expired"):
    sys.exit("the run's sim-g-release artifact has expired")
print(int(found[0]["id"]))
PY
)" || fail "Deploy run ${run} cannot be promoted"

gh api "repos/${repo}/actions/artifacts/${artifact}/zip" >"${work}/release.zip" ||
  fail "the sim-g-release artifact could not be downloaded"

# Validates the artifact against the run and prints the CI run id.
ci="$(python3 -I - "${work}/release.zip" "${work}/run.json" "${run}" "${work}/release.json" <<'PY'
import json, re, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    info = z.getinfo("sim-g-release.json")
    if info.file_size > 4096:
        sys.exit("the release file is too large")
    release = json.loads(z.read(info))
run = json.load(open(sys.argv[2]))
assert set(release) == {"sourceCommit", "ciRunId", "deployRunId", "images"}, sorted(release)
assert re.fullmatch(r"[0-9a-f]{40}", release["sourceCommit"])
assert release["sourceCommit"] == run["head_sha"], "the artifact names another commit"
assert release["deployRunId"] == int(sys.argv[3]), "the artifact names another run"
assert isinstance(release["ciRunId"], int) and release["ciRunId"] > 0
names = {"family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot"}
assert set(release["images"]) == names, sorted(release["images"])
for digest in release["images"].values():
    assert re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
json.dump(release, open(sys.argv[4], "w"))
print(release["ciRunId"])
PY
)" || fail "the sim-g-release artifact is malformed"

gh api "repos/${repo}/actions/runs/${ci}" >"${work}/ci.json" || fail "CI run ${ci} was not found"
python3 -I - "${work}/ci.json" "${work}/release.json" <<'PY' || fail "CI run ${ci} is not a successful CI run of the source commit on main"
import json, sys
ci = json.load(open(sys.argv[1]))
source = json.load(open(sys.argv[2]))["sourceCommit"]
assert ci["name"] == "CI" and ci["path"] == ".github/workflows/ci.yml"
assert ci["conclusion"] == "success" and ci["head_sha"] == source
assert ci["head_branch"] == "main" and ci["event"] == "push"
PY

if [[ "${gateway_only}" == true ]]; then
  # What production runs: the record on main, which Promote last used.
  gh api -H 'Accept: application/vnd.github.raw+json' \
    "repos/${repo}/contents/deploy/promotion/production.json?ref=main" >"${work}/current.json" ||
    fail "the promotion record on main could not be read"
  current="$(python3 -I - "${work}/current.json" <<'PY'
import json, re, sys
record = json.load(open(sys.argv[1]))
assert re.fullmatch(r"[0-9a-f]{40}", record["sourceCommit"])
names = {"family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot"}
assert set(record["images"]) == names, sorted(record["images"])
for digest in record["images"].values():
    assert re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
print(record["sourceCommit"])
PY
)" || fail "the promotion record on main is malformed"
  source="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceCommit"])' "${work}/release.json")"
  gh api "repos/${repo}/compare/${current}...${source}?per_page=100" >"${work}/compare.json" ||
    fail "could not compare ${current} with ${source}"
  python3 -I - "${work}/compare.json" <<'PY' || fail "--gateway-only does not fit this release"
import json, sys
compare = json.load(open(sys.argv[1]))
if compare.get("status") not in ("ahead", "identical"):
    sys.exit("the run's commit does not descend from production's")
files = [f["filename"] for f in compare.get("files", [])]
if len(files) >= 300:
    sys.exit("too many changed files to check; promote all four images")
changed = [f for f in files if f.startswith(("deploy/vm/postgres/", "deploy/vm/edge/"))]
if changed:
    sys.exit("the PostgreSQL or ingress images changed: " + ", ".join(changed))
PY
else
  printf '{}' >"${work}/current.json"
fi

python3 -I - "${work}/release.json" "${readiness}" deploy/promotion/production.json \
  "${gateway_only}" "${work}/current.json" <<'PY'
import json, os, sys
release = json.load(open(sys.argv[1]))
images = dict(release["images"])
if sys.argv[4] == "true":
    kept = json.load(open(sys.argv[5]))["images"]
    for name in ("sim-g-postgres", "nginx-unprivileged", "certbot"):
        images[name] = kept[name]
    print("gateway only: PostgreSQL, nginx and certbot stay on production's digests")
record = {
    "sourceCommit": release["sourceCommit"],
    "ciRunId": release["ciRunId"],
    "images": {name: images[name] for name in
               ("family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot")},
    "manualReadiness": sys.argv[2],
}
tmp = sys.argv[3] + ".tmp"
with open(tmp, "w") as out:
    json.dump(record, out, indent=2)
    out.write("\n")
os.replace(tmp, sys.argv[3])
print(f"wrote {sys.argv[3]} for {release['sourceCommit']} (CI run {release['ciRunId']})")
print(f"gateway digest for {sys.argv[2]}: {release['images']['family-brain-gateway']}")
PY

if [[ -f "${readiness}" ]] && ! grep -qF "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["images"]["family-brain-gateway"])' "${work}/release.json")" "${readiness}"; then
  echo "promotion record: note: ${readiness} does not name the gateway digest yet; Promote will refuse until it does" >&2
fi
