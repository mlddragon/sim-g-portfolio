#!/usr/bin/env bash
# Decides whether the development Deploy run builds and repoints, printing
# `deploy=true` or `deploy=false` for $GITHUB_OUTPUT and the reason on stderr
# (and in the step summary when there is one).
#
# Development runs exactly what production runs between releases (owner
# ruling 2026-12-10: only the data differs). Every build gives new digests,
# so a commit that changes only prose since the last deployed commit (docs,
# top-level Markdown, the promotion record) leaves development where it is.
# The prose paths are CI's own pull-request skip list (ci.yml paths-ignore;
# a contract test keeps the two equal).
#
# The last deployed commit is the newest live `sim-g-release` artifact, which
# only a successful Deploy run publishes. When anything is in doubt (no
# artifact, a run that is not Deploy, a compare that fails, diverges or lists
# too many files) it deploys: a needless build costs minutes, a missed one
# leaves development behind main. A run started by hand always deploys.
#
# Inputs: DEPLOY_SHA, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, and GitHub read
# access for `gh api` (GH_TOKEN). GitHub REST reads only; no cloud credential.
set -euo pipefail

prose=(
  'docs/**'
  '*.md'
  '.github/ISSUE_TEMPLATE/**'
  '.github/pull_request_template.md'
  'deploy/promotion/production.json'
)

say() {
  echo "deploy scope: $1" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    echo "$1" >>"${GITHUB_STEP_SUMMARY}"
  fi
}
decide() {
  say "$2"
  echo "deploy=$1"
  exit 0
}

sha="${DEPLOY_SHA:-}"
repo="${GITHUB_REPOSITORY:-}"
[[ "${sha}" =~ ^[0-9a-f]{40}$ ]] || { echo "deploy scope: DEPLOY_SHA must be a commit id" >&2; exit 1; }
[[ "${repo}" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || { echo "deploy scope: unexpected repository" >&2; exit 1; }

if [[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]]; then
  decide true "started by hand: building ${sha}"
fi

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

gh api "repos/${repo}/actions/artifacts?name=sim-g-release&per_page=30" >"${work}/artifacts.json" 2>/dev/null ||
  decide true "the release artifacts could not be listed: building ${sha}"

# The newest live artifact from this repository's main: "<run id> <commit>".
run=""
deployed=""
read -r run deployed < <(python3 -I - "${work}/artifacts.json" <<'PY' || true
import json, re, sys
found = []
for a in json.load(open(sys.argv[1])).get("artifacts", []):
    w = a.get("workflow_run") or {}
    if (a.get("name") == "sim-g-release" and not a.get("expired")
            and w.get("head_branch") == "main"
            and w.get("repository_id") is not None
            and w.get("repository_id") == w.get("head_repository_id")
            and re.fullmatch(r"[0-9a-f]{40}", str(w.get("head_sha", "")))
            and isinstance(w.get("id"), int)):
        found.append((str(a.get("created_at", "")), w["id"], w["head_sha"]))
if found:
    _, run, sha = max(found)
    print(run, sha)
PY
) || true
[[ -n "${deployed:-}" ]] || decide true "no live release artifact names a deployed commit: building ${sha}"

gh api "repos/${repo}/actions/runs/${run}" >"${work}/run.json" 2>/dev/null ||
  decide true "Deploy run ${run} could not be read: building ${sha}"
python3 -I - "${work}/run.json" "${deployed}" <<'PY' || decide true "run ${run} is not a successful Deploy of ${deployed}: building ${sha}"
import json, sys
run = json.load(open(sys.argv[1]))
assert run.get("name") == "Deploy" and run.get("path") == ".github/workflows/deploy.yml.example"
assert run.get("head_branch") == "main" and run.get("head_sha") == sys.argv[2]
assert run.get("status") == "completed" and run.get("conclusion") == "success"
PY

gh api "repos/${repo}/compare/${deployed}...${sha}?per_page=100" >"${work}/compare.json" 2>/dev/null ||
  decide true "could not compare ${deployed} with ${sha}: building"

verdict="$(python3 -I - "${work}/compare.json" "${prose[@]}" <<'PY' || echo "build the compare answer is malformed"
import json, re, sys
compare = json.load(open(sys.argv[1]))
status = compare.get("status")
if status == "identical":
    print("skip already deployed")
    sys.exit()
if status != "ahead":
    print(f"build the commit is {status} of the deployed one")
    sys.exit()
files = [f.get("filename", "") for f in compare.get("files", [])]
if not files:
    print("build the compare lists no files")
    sys.exit()
if len(files) >= 300:
    print("build too many changed files to check")
    sys.exit()
# GitHub path globs: ** crosses directories, * stays within one.
def regex(glob):
    out = ""
    i = 0
    while i < len(glob):
        if glob.startswith("**", i):
            out += ".*"
            i += 2
        elif glob[i] == "*":
            out += "[^/]*"
            i += 1
        else:
            out += re.escape(glob[i])
            i += 1
    return re.compile(out)
patterns = [regex(g) for g in sys.argv[2:]]
code = [f for f in files if not any(p.fullmatch(f) for p in patterns)]
if code:
    print("build changed beyond prose: " + ", ".join(code[:5]))
else:
    print(f"skip only prose changed ({len(files)} files)")
PY
)"

case "${verdict}" in
  skip\ *) decide false "development stays on ${deployed}: ${verdict#skip }" ;;
  *) decide true "building ${sha} (deployed: ${deployed}): ${verdict#build }" ;;
esac
