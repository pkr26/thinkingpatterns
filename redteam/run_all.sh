#!/usr/bin/env bash
# Red-team campaign runner — every audit, in order, results to redteam/results/.
# Usage: bash redteam/run_all.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
PY=../.venv/bin/python
NODEBIN=../.tools/node/bin

rm -f results/*.json

declare -a FAILED=()
run_campaign() {
  if ! "$@"; then
    FAILED+=("$*")
    echo "WARN: campaign $* exited non-zero" >&2
  fi
}

echo "== backend in-process campaigns =="
run_campaign "$PY" a_crypto.py
run_campaign "$PY" b_auth.py
run_campaign "$PY" c_api.py
run_campaign "$PY" e_crisis.py
run_campaign "$PY" e2_brain.py
run_campaign "$PY" g_infra.py
run_campaign "$PY" g_voice.py
run_campaign "$PY" h_privacy.py

echo "== fake-LLM egress campaign =="
run_campaign "$PY" d_llm.py

echo "== live multi-worker campaign (spawns uvicorn --workers 2 on :8971) =="
run_campaign "$PY" c1_multiworker.py

echo "== mobile campaign (real shipping modules under vitest) =="
(cd ../mobile && PATH="$NODEBIN:$PATH" node_modules/.bin/vitest run \
   --config redteam.vitest.config.ts redteam)
mobile_rc=$?
if [ "$mobile_rc" -ne 0 ]; then
  echo "WARN: mobile vitest campaign exited $mobile_rc" >&2
  FAILED+=("mobile-vitest(rc=$mobile_rc)")
fi

if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "WARN: ${#FAILED[@]} campaign(s) exited non-zero this run: ${FAILED[*]}" >&2
fi

echo
echo "== verdict summary =="
summary_rc=0
"$PY" validate_results.py results || summary_rc=$?
if [ "${#FAILED[@]}" -gt 0 ] || [ "$summary_rc" -ne 0 ]; then
  exit 1
fi
