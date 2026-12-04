#!/usr/bin/env bash
# Validate the monitoring stack WITHOUT docker.
#
# What it checks:
#   1. promtool (if on PATH): full semantic validation —
#        promtool check config prometheus.yml   (also loads rule_files)
#        promtool check rules  alerts.yml
#      The config check runs against a staged copy whose bearer_token_file
#      path is rewritten to a placeholder file: the committed config points
#      at the CONTAINER path /etc/prometheus/metrics-token, which cannot
#      exist on the host.
#   2. Always: YAML syntax + structure of every file in this directory
#      (and ../backup-offsite/docker-compose.yml when present), using the
#      repo virtualenv's python (../../.venv) with PyYAML, falling back to
#      any python3 that imports yaml. The structural pass ALSO derives the
#      exported metric list from backend/app/metrics.py's render() itself
#      (read-only) and verifies that every alert expression references
#      only names the API actually exports (plus Prometheus' own up /
#      probe_success and the textfile heartbeat) — so neither an alert nor
#      the grounding check itself can silently drift from the exposition.
#      It further fails if the mindpattern-api job stops using
#      bearer_token_file (the ${VAR} env-expansion class of breakage).
#   3. sh -n syntax checks for the backup probes (shellcheck if present).
#
# Exit 0 = everything checked passed. Exit 1 = at least one check failed.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)
cd "$SCRIPT_DIR"

# --- optional --production: enforce the digest-pinning contract (G-7) -------
PRODUCTION=0
if [ "${1:-}" = "--production" ]; then
  PRODUCTION=1
fi

status=0
note() { printf 'verify: %s\n' "$*"; }
fail() { printf 'verify: FAIL: %s\n' "$*" >&2; status=1; }

if [ "$PRODUCTION" -eq 1 ]; then
  note "--production: enforcing the digest-pinned image contract"
  # 2026-09-21 audit G-7: the "pin before production" comment on the
  # operator overlays was unenforced. Under --production every image
  # reference in the production compose and BOTH overlays must be either
  # the required-env form (no mutable default) or repo:tag@sha256:<64hex>.
  for compose_file in ../../docker-compose.yml \
                      docker-compose.yml \
                      ../backup-offsite/docker-compose.yml; do
    while IFS= read -r image_line; do
      image_ref="${image_line#*image: }"
      image_ref="${image_ref%%#*}"
      if [ -z "$image_ref" ]; then
        continue
      fi
      # 2026-09-28 audit: the old `case` pattern's unquoted `?` was a GLOB
      # wildcard, so ANY ${VAR:...} — including ${VAR:-mutable-default} —
      # passed as "required-env form". Match a real regex instead:
      # ^${VAR:? (required, shell-errors when unset) with a plain variable
      # name, explicitly rejecting the :- mutable-default spelling; pinned
      # digests stay the other accepted form.
      if [[ "$image_ref" =~ ^\$\{[A-Za-z0-9_]+:\? ]] && [[ "$image_ref" != *':-'* ]]; then
        # required-env form (${VAR:?message}) — no mutable default to pin
        :
      elif [[ "$image_ref" =~ @sha256:[a-f0-9]{64}[[:space:]]*$ ]]; then
        :
      else
        fail "--production: $compose_file serves a mutable image ref: $image_ref (pin its digest; see the file's pinning notes)"
      fi
    done < <(grep -E '^[[:space:]]*image:[[:space:]]+[^[:space:]]' "$compose_file" || true)
  done
  if [ -f grafana-image/Dockerfile ]; then
    while read -r _ image_ref _; do
      if [[ ! "$image_ref" =~ @sha256:[a-f0-9]{64}$ ]]; then
        fail "--production: grafana-image/Dockerfile uses an unpinned base: $image_ref"
      fi
    done < <(grep -Ei '^[[:space:]]*FROM[[:space:]]' grafana-image/Dockerfile)
  else
    fail "--production: grafana-image/Dockerfile is missing"
  fi
  if [ "$status" -eq 0 ]; then
    note "--production digest assertion: OK"
  fi
fi

# --- interpreter for the YAML/structure pass -------------------------------
PY=""
for candidate in "$SCRIPT_DIR/../../.venv/bin/python" python3; do
  if command -v "$candidate" >/dev/null 2>&1 \
     && "$candidate" -c 'import yaml' >/dev/null 2>&1; then
    PY="$candidate"
    break
  fi
done
if [ -n "$PY" ]; then
  note "YAML interpreter: $PY ($( "$PY" -c 'import yaml; print("PyYAML", yaml.__version__)' ))"
else
  fail "no python with PyYAML found (expected ../../.venv/bin/python or python3); cannot validate YAML"
fi

# --- promtool (optional, semantic) ------------------------------------------
if command -v promtool >/dev/null 2>&1; then
  note "promtool $(promtool --version 2>&1 | head -n 1): check config + check rules"
  # The committed config points bearer_token_file at the CONTAINER path
  # /etc/prometheus/metrics-token. Stage a copy with that path rewritten
  # to a placeholder file (and alerts.yml reachable from both resolution
  # bases promtool is known to use for rule_files) so the check is honest
  # about the config as shipped.
  promtool_tmp=$(mktemp -d)
  mkdir -p "$promtool_tmp/etc/prometheus"
  sed "s|/etc/prometheus/metrics-token|$promtool_tmp/etc/prometheus/metrics-token|" \
    prometheus.yml > "$promtool_tmp/etc/prometheus/prometheus.yml"
  cp alerts.yml "$promtool_tmp/etc/prometheus/"
  cp alerts.yml "$promtool_tmp/"
  printf 'verify-placeholder-token' > "$promtool_tmp/etc/prometheus/metrics-token"
  if (cd "$promtool_tmp" && promtool check config etc/prometheus/prometheus.yml); then
    note "promtool check config prometheus.yml: OK"
  else
    fail "promtool check config prometheus.yml"
  fi
  rm -rf "$promtool_tmp"
  if promtool check rules alerts.yml; then
    note "promtool check rules alerts.yml: OK"
  else
    fail "promtool check rules alerts.yml"
  fi
  if promtool test rules alert-tests.yml; then
    note "promtool alert fault scenarios: OK"
  else
    fail "promtool alert fault scenarios"
  fi
else
  note "promtool not on PATH — skipping semantic validation (YAML syntax + structure still checked below)"
fi

# --- YAML syntax + structure + metric grounding -----------------------------
if [ -n "$PY" ]; then
  if "$PY" - "$SCRIPT_DIR" <<'PYEOF'
import re
import sys
from pathlib import Path

import yaml

base = Path(sys.argv[1])

# Derive the exported metric list from backend/app/metrics.py ITSELF
# (read-only) instead of a hand-copied set: parse the render() method —
# the single place exposition lines are emitted — and collect every
# mindpattern_* name literal it writes. Drift (a metric added to or
# removed from the exposition) then fails or relaxes this check in lock
# step, instead of silently leaving a removed metric "grounded".
metrics_src = (base / ".." / ".." / "backend" / "app" / "metrics.py").read_text(
    encoding="utf-8"
)
render_match = re.search(
    r"^    def render\(.*?(?=^    def |^class |\Z)", metrics_src, re.M | re.S
)
if not render_match:
    errors = ["could not locate render() in backend/app/metrics.py"]
    EXPORTED = set()
else:
    # Skip comment lines and "# TYPE ..." string literals: the base
    # histogram family named there is not itself a series — only the
    # _bucket/_count/_sum exposition lines are.
    render_code = "\n".join(
        line for line in render_match.group(0).splitlines()
        if not line.lstrip().startswith("#")
    )
    render_code = re.sub(r'"# TYPE [^"]*"', '""', render_code)
    EXPORTED = set(re.findall(r"mindpattern_[a-zA-Z0-9_:]+", render_code))
    print(f"verify: metrics.py render() exports: {', '.join(sorted(EXPORTED))}")
TEXTFILE = {
    "mindpattern_backup_last_success_timestamp_seconds",  # backup-heartbeat.sh
    "mindpattern_offsite_backup_probe_ok",  # deploy/backup-offsite/check-freshness.sh
    "mindpattern_offsite_backup_timestamp_seconds",
    "mindpattern_offsite_backup_probe_timestamp_seconds",
    "mindpattern_offsite_backup_max_age_seconds",
    "mindpattern_offsite_backup_probe_max_gap_seconds",
}
# Provided by Prometheus itself, the blackbox jobs (including the tls
# module's certificate-expiry gauge), and the opt-in node_exporter
# profile's filesystem series — grounded by their exporters, not by
# metrics.py. These names appear only in commented OPTIONAL alert groups
# (disk-full, TLS-cert expiry); enabling one of those groups makes its
# expressions check against this set exactly like any other rule.
BUILTIN = {
    "up",
    "probe_success",
    "probe_ssl_earliest_cert_expiry",  # blackbox `tls` module
    "node_filesystem_avail_bytes",     # node_exporter (`node` profile)
    "node_filesystem_size_bytes",      # node_exporter (`node` profile)
}

errors = []

def load(rel):
    path = base / rel
    try:
        with path.open("r", encoding="utf-8") as fh:
            doc = yaml.safe_load(fh)
        print(f"verify: yaml parse OK: {rel}")
        return doc
    except FileNotFoundError:
        errors.append(f"missing file: {rel}")
        return None
    except yaml.YAMLError as exc:
        errors.append(f"yaml parse FAILED: {rel}: {exc}")
        return None

prom = load("prometheus.yml")
if isinstance(prom, dict):
    if not isinstance(prom.get("global"), dict):
        errors.append("prometheus.yml: missing global section")
    jobs = prom.get("scrape_configs")
    if not isinstance(jobs, list) or not jobs:
        errors.append("prometheus.yml: scrape_configs must be a non-empty list")
    else:
        for job in jobs:
            if not isinstance(job, dict) or not job.get("job_name"):
                errors.append("prometheus.yml: every scrape config needs a job_name")
        if not any(j.get("job_name") == "mindpattern-api" for j in jobs):
            errors.append("prometheus.yml: no mindpattern-api scrape job")
        else:
            api_job = next(j for j in jobs if j.get("job_name") == "mindpattern-api")
            # The credential MUST travel by bearer_token_file: Prometheus
            # does not env-expand config contents, so `bearer_token: ${VAR}`
            # would send the literal string and 401 every scrape.
            if str(api_job.get("bearer_token", "")).find("$") != -1 or (
                api_job.get("bearer_token") and not api_job.get("bearer_token_file")
            ):
                errors.append(
                    "prometheus.yml: mindpattern-api uses bearer_token (env vars are "
                    "NOT expanded — use bearer_token_file)"
                )
            if api_job.get("bearer_token_file") != "/etc/prometheus/metrics-token":
                errors.append(
                    "prometheus.yml: mindpattern-api must use "
                    "bearer_token_file: /etc/prometheus/metrics-token "
                    "(mounted by the monitoring compose configs: entry)"
                )
    rules = prom.get("rule_files")
    if not isinstance(rules, list) or "alerts.yml" not in rules:
        errors.append("prometheus.yml: rule_files must include alerts.yml")
    # 2026-09-26 infra audit: the default stack must DETECT a broken DB path
    # (the /readyz synthetic probe is default-on) and DELIVER alerts
    # (alertmanager is wired) — both were three-file opt-ins before, and the
    # default deployment could see neither.
    if not any(j.get("job_name") == "mindpattern-blackbox" for j in jobs if isinstance(j, dict)):
        errors.append(
            "prometheus.yml: the mindpattern-blackbox /readyz job must be "
            "default-on (2026-09-26 infra audit)"
        )
    else:
        bb_job = next(j for j in jobs if j.get("job_name") == "mindpattern-blackbox")
        bb_targets = [
            t
            for sc in bb_job.get("static_configs", [])
            for t in (sc.get("targets") or [])
        ]
        if not any(str(t).endswith("/readyz") for t in bb_targets):
            errors.append(
                "prometheus.yml: mindpattern-blackbox must probe http://api:8000/readyz"
            )
    alerting = prom.get("alerting")
    am_targets = []
    if isinstance(alerting, dict):
        for am in alerting.get("alertmanagers", []) or []:
            for sc in am.get("static_configs", []) or []:
                am_targets += sc.get("targets") or []
    if not any(str(t).startswith("alertmanager:") for t in am_targets):
        errors.append(
            "prometheus.yml: the alerting block must target the alertmanager "
            "service (2026-09-26 infra audit: alerts evaluated but never "
            "delivered was the finding)"
        )

alerts = load("alerts.yml")
if isinstance(alerts, dict):
    groups = alerts.get("groups")
    seen_names = set()
    n_alerts = 0
    if not isinstance(groups, list) or not groups:
        errors.append("alerts.yml: groups must be a non-empty list")
    else:
        for group in groups:
            gname = group.get("name", "<unnamed>")
            for rule in group.get("rules", []):
                name = rule.get("alert")
                if not name:
                    errors.append(f"alerts.yml: rule in group {gname} has no alert name")
                    continue
                n_alerts += 1
                if name in seen_names:
                    errors.append(f"alerts.yml: duplicate alert name {name}")
                seen_names.add(name)
                severity = (rule.get("labels") or {}).get("severity")
                if severity not in {"S1", "S2", "S3"}:
                    errors.append(f"alerts.yml: {name} severity must be S1/S2/S3 (got {severity!r})")
                runbook = (rule.get("annotations") or {}).get("runbook")
                if not runbook:
                    errors.append(f"alerts.yml: {name} has no runbook annotation")
                expr = rule.get("expr")
                if not expr or not str(expr).strip():
                    errors.append(f"alerts.yml: {name} has an empty expr")
                    continue
                tokens = set(re.findall(r"[a-zA-Z_][a-zA-Z0-9_:]*", str(expr)))
                used = sorted(t for t in tokens if t.startswith("mindpattern_"))
                bad = sorted(t for t in used if t not in EXPORTED | TEXTFILE)
                if bad:
                    errors.append(
                        f"alerts.yml: {name} references metric(s) metrics.py does NOT export: {', '.join(bad)}"
                    )
                grounded = sorted(tokens & (EXPORTED | TEXTFILE | BUILTIN))
                if not grounded:
                    errors.append(f"alerts.yml: {name} expr references no known metric")
                else:
                    print(f"verify: alert {name} [{severity}] grounded in: {', '.join(grounded)}")
    print(f"verify: alerts.yml: {n_alerts} alert rule(s) across {len(groups)} group(s)")
    # 2026-09-26 infra audit: the /readyz alert is default-on with its probe.
    if "MindPatternReadyzProbeFailing" not in seen_names:
        errors.append(
            "alerts.yml: MindPatternReadyzProbeFailing must be an ACTIVE rule "
            "(the blackbox probe is part of the default stack)"
        )
else:
    errors.append("alerts.yml: not a rule-file mapping (expected groups:)")

# --- provisioned Grafana dashboards: JSON + metric grounding --------------
# Same discipline as alerts.yml (2026-09-21 follow-up): every panel
# expression must reference only names metrics.py actually exports (plus
# the textfile heartbeat), and every panel must point at the provisioned
# datasource uid — a dashboard that drifts from the exposition fails here,
# not at 3am on a blank chart.
import json  # noqa: E402 — local to this pass on purpose

for db_rel in sorted((base / "grafana" / "dashboards").glob("*.json")):
    rel = f"grafana/dashboards/{db_rel.name}"
    try:
        dashboard = json.loads(db_rel.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        errors.append(f"{rel}: JSON parse FAILED: {exc}")
        continue
    panels = dashboard.get("panels")
    if not isinstance(panels, list) or not panels:
        errors.append(f"{rel}: no panels")
        continue
    n_exprs = 0
    for panel in panels:
        if not isinstance(panel, dict) or not panel.get("title"):
            errors.append(f"{rel}: every panel needs a title")
            continue
        ds = panel.get("datasource")
        if not isinstance(ds, dict) or ds.get("uid") != "mindpattern-prometheus":
            errors.append(
                f"{rel}: panel {panel['title']!r} must use the provisioned "
                "datasource uid mindpattern-prometheus"
            )
        for target in panel.get("targets") or []:
            expr = target.get("expr") if isinstance(target, dict) else None
            if not expr or not str(expr).strip():
                continue
            n_exprs += 1
            tokens = set(re.findall(r"[a-zA-Z_][a-zA-Z0-9_:]*", str(expr)))
            used = sorted(t for t in tokens if t.startswith("mindpattern_"))
            bad = sorted(t for t in used if t not in EXPORTED | TEXTFILE)
            if bad:
                errors.append(
                    f"{rel}: panel {panel['title']!r} references metric(s) "
                    f"metrics.py does NOT export: {', '.join(bad)}"
                )
    print(f"verify: dashboard {rel}: {len(panels)} panel(s), {n_exprs} grounded expression(s)")

# --- blackbox exporter modules: YAML + shape ---------------------------
# blackbox-modules.yml replaces the pinned image's stock module config;
# every scrape job that names a module (http_2xx for /readyz, tls for
# cert expiry) resolves against THIS file, so a typo'd module name must
# fail here rather than as a 400 on the targets page at 3am.
bb = load("blackbox-modules.yml")
declared_modules: set[str] = set()
if isinstance(bb, dict):
    modules = bb.get("modules")
    if not isinstance(modules, dict) or not modules:
        errors.append("blackbox-modules.yml: modules must be a non-empty mapping")
    else:
        declared_modules = set(modules)
        for mname, module in modules.items():
            if not isinstance(module, dict) or not module.get("prober"):
                errors.append(f"blackbox-modules.yml: module {mname!r} needs a prober")
else:
    errors.append("blackbox-modules.yml: not a module mapping (expected modules:)")
# 2026-09-26 audit follow-up: the module-shape check above promised that
# "a typo'd module name must fail here" but never looked at prometheus.yml.
# Cross-check every module the scrape config NAMES — in live jobs AND in
# the documented (commented) optional jobs, since those lines are what an
# operator un-comments — against the declared module set. The scan is over
# the raw file text precisely so commented jobs are covered too.
prom_text = (base / "prometheus.yml").read_text(encoding="utf-8")
named = set(re.findall(r"module:\s*\[([A-Za-z0-9_]+)\]", prom_text))
for mname in sorted(named):
    if mname not in declared_modules:
        errors.append(
            f"prometheus.yml names module {mname!r} which blackbox-modules.yml does NOT declare"
        )
if named:
    print(f"verify: prometheus.yml module references grounded: {', '.join(sorted(named))}")

for rel in [
    "docker-compose.yml",
    "grafana/provisioning/datasources/datasource.yml",
    "grafana/provisioning/dashboards/dashboards.yml",
    "alertmanager/alertmanager.example.yml",
    "../backup-offsite/docker-compose.yml",
]:
    path = base / rel
    if not path.exists():
        if rel.startswith("../"):
            print(f"verify: yaml skip (not present): {rel}")
            continue
        errors.append(f"missing file: {rel}")
        continue
    doc = load(rel)
    if rel.endswith("docker-compose.yml") and isinstance(doc, dict):
        if not isinstance(doc.get("services"), dict) or not doc["services"]:
            errors.append(f"{rel}: no services")
            continue
        for svc_name, svc in doc["services"].items():
            if not isinstance(svc, dict):
                errors.append(f"{rel}: service {svc_name} must be a mapping")
                continue
            if rel == "docker-compose.yml" and svc_name == "grafana":
                if svc.get("build") != {"context": "./grafana-image"} or svc.get("image"):
                    errors.append(f"{rel}: build Grafana from the pinned grafana-image Dockerfile")
            elif not svc.get("image"):
                errors.append(f"{rel}: service {svc_name} has no image")
        if rel == "../backup-offsite/docker-compose.yml":
            worker = doc["services"]["backup-offsite"]
            if not re.fullmatch(r"\$\{MINDPATTERN_API_IMAGE:\?[^{}]*\}", str(worker.get("image", ""))):
                errors.append("backup-offsite must use the release API image")
            image_mounts = [v for v in worker.get("volumes", []) if isinstance(v, dict) and v.get("type") == "image"]
            if len(image_mounts) != 1:
                errors.append("backup-offsite must have one rclone executable image mount")
            else:
                donor = image_mounts[0]
                if (
                    not re.fullmatch(r"rclone/rclone:[a-zA-Z0-9._-]+@sha256:[a-f0-9]{64}", str(donor.get("source", "")))
                    or donor.get("target") != "/usr/local/bin/rclone"
                    or donor.get("read_only") is not True
                    or donor.get("image") != {"subpath": "usr/local/bin/rclone"}
                ):
                    errors.append("backup-offsite must mount only the pinned rclone binary read-only")
        # 2026-09-26 infra audit: alertmanager ships in the default stack,
        # digest-pinned like every other image, with its receiver config on
        # the fail-closed configs: mount (a missing alertmanager.yml must
        # refuse `up`, not silently page nobody).
        if "alertmanager" in doc["services"] and rel == "docker-compose.yml":
            am = doc["services"]["alertmanager"]
            if not re.fullmatch(r"prom/alertmanager:[a-zA-Z0-9._-]*distroless@sha256:[a-f0-9]{64}", str(am.get("image", ""))):
                errors.append("docker-compose.yml: Alertmanager requires a digest-pinned upstream distroless image")
            if am.get("healthcheck", {}).get("test") != ["CMD", "/bin/amtool", "--alertmanager.url=http://127.0.0.1:9093", "cluster", "show"]:
                errors.append("docker-compose.yml: Alertmanager must probe the local status API without a shell")
            if am.get("user") != "${ALERTMANAGER_RUNTIME_USER:-65532:65534}" or "46006" not in am.get("group_add", []):
                errors.append("docker-compose.yml: Alertmanager requires access to its state volume and receiver configuration")
            mounted = {c.get("source") for c in am.get("configs", []) or []}
            if "alertmanager_config" not in mounted:
                errors.append(
                    "docker-compose.yml: alertmanager must mount alertmanager_config "
                    "(fail-closed receiver wiring)"
                )
            declared = {c for c in (doc.get("configs") or {})}
            if "alertmanager_config" not in declared:
                errors.append("docker-compose.yml: configs: must declare alertmanager_config")
        # 2026-09-27 re-audit (single-form limits sweep): BOTH overlays must
        # keep exactly ONE resource-limit form per service — the compose v2
        # top-level mem_limit/cpus/pids_limit keys, like the production
        # file. A deploy.resources block alongside them is a duplicate
        # source of truth (the two forms can disagree, and which one wins
        # is a non-obvious merge detail); every service must also carry a
        # memory ceiling at all.
        if rel in ("docker-compose.yml", "../backup-offsite/docker-compose.yml"):
            bad_deploy = sorted(
                name for name, svc in doc["services"].items() if "deploy" in (svc or {})
            )
            if bad_deploy:
                errors.append(
                    f"{rel}: service(s) {', '.join(bad_deploy)} define deploy.resources — "
                    "remove the deploy block and keep top-level mem_limit/cpus/pids_limit only"
                )
            no_mem = sorted(
                name for name, svc in doc["services"].items() if "mem_limit" not in (svc or {})
            )
            if no_mem:
                errors.append(
                    f"{rel}: service(s) {', '.join(no_mem)} define no mem_limit — "
                    "every overlay service needs a top-level memory ceiling"
                )
            if not (bad_deploy or no_mem):
                print(f"verify: {rel}: single-form limits OK (no deploy.resources, mem_limit everywhere)")

if errors:
    for e in errors:
        print(f"verify: FAIL: {e}", file=sys.stderr)
    sys.exit(1)
print("verify: structure + metric grounding OK")
PYEOF
  then
    note "YAML structure pass: OK"
  else
    fail "YAML structure pass (see messages above)"
  fi
fi

# --- shell scripts ------------------------------------------------------------
backup_probes=(check-backup-pair.sh check-backup-freshness.sh backup-heartbeat.sh
  check-offsite-backup-freshness.sh ../backup-offsite/check-freshness.sh)
for sh_file in "${backup_probes[@]}"; do
  if sh -n "$sh_file"; then
    note "sh -n $sh_file: OK"
  else
    fail "sh -n $sh_file"
  fi
done
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck "${backup_probes[@]}"; then
    note "shellcheck: OK"
  else
    fail "shellcheck"
  fi
else
  note "shellcheck not on PATH — skipped (sh -n syntax check still ran)"
fi

# --- metrics token sinks (2026-09-28 audit L-4) -------------------------------
# The api reads its bearer token from deploy/secrets/metrics_token; the
# monitoring stack reads a COPY from ../monitoring/token (this script's
# directory). When BOTH exist they must be byte-identical — divergence
# 401s every scrape silently. One file alone is fine (the stacks can be
# deployed separately); CI generates both and asserts the same equality.
if [ -f ../secrets/metrics_token ] && [ -f token ]; then
  if cmp -s ../secrets/metrics_token token; then
    note "metrics token sinks agree (deploy/secrets + deploy/monitoring)"
  else
    fail "metrics token DIVERGED between deploy/secrets/metrics_token and deploy/monitoring/token — every /metrics scrape would 401; regenerate ONE value into both"
  fi
else
  note "metrics token sink check skipped (needs both deploy/secrets/metrics_token and deploy/monitoring/token)"
fi

if [ "$status" -eq 0 ]; then
  note "ALL CHECKS PASSED"
else
  note "CHECKS FAILED (see above)"
fi
exit "$status"
