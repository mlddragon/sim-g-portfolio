#!/usr/bin/env bash
# The production evidence gate (VM design section 10), run by
# .github/workflows/promote.yml.example before federation. It reads the promotion
# record committed on main and requires:
#   - four well-formed image digests (the dev-validated ones);
#   - a CI run on main, for a push of the record's source commit, that
#     succeeded (CI runs the unit, contract, integration and acceptance
#     suites: the automated acceptance evidence);
#   - a manual-readiness record in the repository that names the gateway
#     digest;
#   - a dev QA pass on that exact gateway digest, as a readiness line
#     "Dev QA: passed <YYYY-MM-DD> by <tester> on <gateway digest>" (owner
#     ruling 2026-12-13: a merge whose dev QA passes is approved for that
#     weekend's window). Only when: now may instead carry
#     "Dev QA: waived (<reason>)", the emergency path with the owner's typed
#     OK; when: hold needs neither;
#   - for a release staged for the unattended window (SIM_G_WHEN=window), no
#     migration added since the previous record that is marked
#     "-- release: attended (...)" (overnight releases, part 4): the window
#     rolls back by restarting the previous gateway on the migrated
#     database, which only additive migrations allow. Such a release goes
#     out with when: now while the owner watches.
# The production environment's required reviewers are GitHub's own gate,
# applied before this job starts. Prints the four digests for the next step.
#
# Input: GH_TOKEN (the job's token, actions: read); SIM_G_WHEN (Promote's
# input). Needs the repository's history (checkout fetch-depth: 0).
set -euo pipefail

cd "$(dirname "$0")/../.."

record=deploy/promotion/production.json
fail() {
  echo "promotion evidence: $1" >&2
  exit 1
}
[[ -f "${record}" && ! -L "${record}" ]] || fail "no promotion record at ${record}"

python3 -I - "${record}" <<'PY' || fail "the promotion record is malformed"
import json, re, sys
record = json.load(open(sys.argv[1]))
assert set(record) == {"sourceCommit", "ciRunId", "images", "manualReadiness"}, sorted(record)
assert re.fullmatch(r"[0-9a-f]{40}", record["sourceCommit"])
assert isinstance(record["ciRunId"], int) and record["ciRunId"] > 0
names = {"family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot"}
assert set(record["images"]) == names, sorted(record["images"])
for digest in record["images"].values():
    assert re.fullmatch(r"^sha256:[0-9a-f]{64}$", digest)
assert re.fullmatch(r"docs/evidence/[a-z0-9-]+\.md", record["manualReadiness"])
PY

field() { python3 -I -c 'import json,sys; v=json.load(open(sys.argv[1])); [v := v[k] for k in sys.argv[2:]]; print(v)' "${record}" "$@"; }
source="$(field sourceCommit)"
run="$(field ciRunId)"
readiness="$(field manualReadiness)"
gateway="$(field images family-brain-gateway)"

gh run view "${run}" --repo "${GITHUB_REPOSITORY}" \
  --json conclusion,headSha,headBranch,event,workflowName >"${RUNNER_TEMP:-/tmp}/ci-run.json" ||
  fail "CI run ${run} was not found"
python3 -I - "${RUNNER_TEMP:-/tmp}/ci-run.json" "${source}" <<'PY' || fail "CI run ${run} is not a successful CI run of ${source} on main"
import json, sys
run = json.load(open(sys.argv[1]))
source = sys.argv[2]
conclusion, headSha, headBranch = run["conclusion"], run["headSha"], run["headBranch"]
event, workflowName = run["event"], run["workflowName"]
assert conclusion == "success" and headSha == source and headBranch == "main"
assert event == "push" and workflowName == "CI"
PY

[[ -f "${readiness}" && ! -L "${readiness}" ]] || fail "no manual-readiness record at ${readiness}"
grep -qF "${gateway}" "${readiness}" || fail "the manual-readiness record does not name the gateway digest"

when="${SIM_G_WHEN:-now}"
[[ "${when}" =~ ^(window|now|hold)$ ]] || fail "SIM_G_WHEN must be window, now or hold"

# Dev QA must have passed on the very image production will run.
qa_passed="^Dev QA: passed [0-9]{4}-[0-9]{2}-[0-9]{2} by [A-Za-z][A-Za-z0-9 .-]* on ${gateway}\$"
qa_waived='^Dev QA: waived \(.+\)$'
if [[ "${when}" != hold ]] && ! grep -qE "${qa_passed}" "${readiness}"; then
  if [[ "${when}" == now ]] && grep -qE "${qa_waived}" "${readiness}"; then
    echo "promotion evidence: dev QA waived for this emergency release" >&2
  else
    fail "the manual-readiness record has no dev QA pass on ${gateway} (a line \"Dev QA: passed <YYYY-MM-DD> by <tester> on ${gateway}\"); only when: now may waive it"
  fi
fi
if [[ "${when}" == window ]]; then
  # The record before this one names what production runs now.
  previous_commit="$(git log --format=%H -n 2 -- "${record}" | sed -n 2p)"
  if [[ -n "${previous_commit}" ]]; then
    previous="$(git show "${previous_commit}:${record}" |
      python3 -I -c 'import json,sys; print(json.load(sys.stdin)["sourceCommit"])')" ||
      fail "the previous promotion record is unreadable"
    [[ "${previous}" =~ ^[0-9a-f]{40}$ ]] || fail "the previous promotion record is malformed"
    attended=()
    while IFS= read -r migration; do
      [[ -n "${migration}" ]] || continue
      if git show "${source}:${migration}" | grep -qE '^-- release: attended \(.+\)$'; then
        attended+=("${migration#migrations/}")
      fi
    done < <(git diff --name-only --diff-filter=A "${previous}" "${source}" -- migrations/)
    ((${#attended[@]} == 0)) ||
      fail "this release adds an attended migration (${attended[*]}): promote it with when: now while you watch"
  fi
fi

python3 -I -c '
import json, sys
images = json.load(open(sys.argv[1]))["images"]
for name in ("family-brain-gateway", "sim-g-postgres", "nginx-unprivileged", "certbot"):
    print(f"{name}={images[name]}")
' "${record}"
