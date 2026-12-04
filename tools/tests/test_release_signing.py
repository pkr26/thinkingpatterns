"""Exercise the actual signing job's subject selection with a recording signer."""

import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess

import yaml

ROOT = Path(__file__).resolve().parents[2]
JOBS = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text())["jobs"]


def test_signing_identity_and_secret_scan_precede_publication():
    assert [name for name, job in JOBS.items() if job.get("permissions", {}).get("id-token") == "write"] == ["sign"]
    assert {"verify", "image", "postgres", "backend-native-postgres", "production-integration", "secrets"} <= set(JOBS["sign"]["needs"])
    assert "secrets" in JOBS["image"]["needs"]
    assert JOBS["release-notes"]["needs"] == "sign"
    assert JOBS["secrets"]["uses"] == "./.github/workflows/secret-scan.yml"
    for name in ("sign", "release-notes"):
        assert all("checkout@" not in step.get("uses", "") for step in JOBS[name]["steps"])


def test_ci_and_release_wait_for_the_isolated_restore_database():
    for workflow, job_name in (("ci.yml", "docker"), ("release.yml", "production-integration")):
        jobs = yaml.safe_load((ROOT / ".github/workflows" / workflow).read_text())["jobs"]
        step = next(step for step in jobs[job_name]["steps"] if step.get("name") == "Create, authenticate, and actually restore a backup")
        script = step["run"].replace("\\\n", "")
        start = script.split("restore_id=$(", 1)[1].split(")", 1)[0]
        assert shlex.split(start) == [
            "docker", "run", "--rm", "-d", "--network", "none", "-e",
            "POSTGRES_HOST_AUTH_METHOD=trust", "$db_image", "-c", "listen_addresses=",
        ]
        cleanup = script.split("cleanup_restore() {", 1)[1].split("}", 1)[0]
        assert shlex.split(cleanup.split(">", 1)[0]) == [
            "docker", "rm", "--force", "--volumes", "$restore_id",
        ]
        assert "trap cleanup_restore EXIT" in script
        readiness = script.split("restore_ready() {", 1)[1].split("}", 1)[0]
        assert shlex.split(readiness) == [
            "docker", "exec", "$restore_id", "sh", "-ceu",
            'test "$(cat /proc/1/comm)" = postgres && exec pg_isready -h /var/run/postgresql -U postgres',
        ]
        before_restore, _ = script.split('docker exec -i "$restore_id" pg_restore --no-owner --no-privileges --exit-on-error', 1)
        assert "restore_ready >/dev/null\n" in before_restore


def test_signer_authenticates_exact_archives_checksums_provenance_and_images(tmp_path):
    script = next(step["run"] for step in JOBS["sign"]["steps"] if step.get("name") == "Sign verified release subjects")
    tag = "v1.2.3-test"
    archives = {f"mindpattern-{app}-{tag}.tar.gz": app.encode() for app in ("portal", "web")}
    for name, data in archives.items():
        (tmp_path / name).write_bytes(data)
    signer = tmp_path / "cosign"
    signer.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$SIGN_LOG"\n')
    signer.chmod(0o755)
    log = tmp_path / "signed"
    env = dict(os.environ, SIGN_LOG=str(log), PATH=str(tmp_path) + ":" + os.environ["PATH"],
               GITHUB_REPOSITORY="Org/Project", GITHUB_REF_NAME=tag, GITHUB_REF=f"refs/tags/{tag}",
               GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="2", GITHUB_SHA="c"*40,
               API_DIGEST="sha256:"+"1"*64, BACKUP_DIGEST="sha256:"+"2"*64, DB_DIGEST="sha256:"+"3"*64)
    bad = subprocess.run(["bash", "-c", script], cwd=tmp_path, env={**env, "DB_DIGEST": "wrong"})
    assert bad.returncode and not log.exists()
    subprocess.run(["bash", "-c", script], cwd=tmp_path, env=env, check=True)
    provenance_name = f"mindpattern-browser-{tag}.provenance.json"
    release_env = f"mindpattern-release-{tag}.env"
    provenance = json.loads((tmp_path / provenance_name).read_text())
    assert {s["name"]: s["digest"]["sha256"] for s in provenance["subject"]} == {
        name: hashlib.sha256(data).hexdigest() for name, data in archives.items()
    }
    assert provenance["predicate"]["buildDefinition"]["resolvedDependencies"][0]["digest"] == {"gitCommit": env["GITHUB_SHA"]}
    subjects = list(archives) + [release_env]
    for name in subjects:
        assert (tmp_path / (name + ".sha256")).read_text().split() == [
            hashlib.sha256((tmp_path / name).read_bytes()).hexdigest(), name
        ]
    subprocess.run([str(ROOT / "deploy/verify-release-env.sh"), release_env], cwd=tmp_path, check=True)
    blobs = subjects + [name + ".sha256" for name in subjects] + [provenance_name]
    expected = {f"sign-blob --yes --bundle {name}.sigstore.json {name}" for name in blobs}
    image_refs = [line.split("=", 1)[1] for line in (tmp_path / release_env).read_text().splitlines()]
    assert image_refs == [f"ghcr.io/org/project{suffix}@{env[key]}" for suffix, key in
                          [("", "API_DIGEST"), ("-backup", "BACKUP_DIGEST"), ("-db", "DB_DIGEST")]]
    assert set(log.read_text().splitlines()) == expected | {f"sign --yes {ref}" for ref in image_refs}
