"""The installer gates operations on the exact tagged checkout and verified artifacts."""

import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
TAG = "v1.2.3"
REPO = "example/fathom"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def release(tmp_path):
    repo = tmp_path / "source"
    bin_dir = tmp_path / "bin"
    assets = tmp_path / "assets"
    for directory in (repo / "deploy", bin_dir, assets):
        directory.mkdir(parents=True)
    for name in ("release.sh", "verify-release-env.sh"):
        shutil.copy2(ROOT / "deploy" / name, repo / "deploy" / name)
    (repo / "deploy/backup-offsite").mkdir()
    (repo / "deploy/backup-offsite/check-freshness.sh").write_text(
        "#!/bin/sh\nexit 0\n"
    )
    (repo / "docker-compose.yml").write_text("services: {}\n")

    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()

    git("init", "-q")
    git("add", ".")
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
    )
    git("tag", TAG)
    subjects = []
    for name in ("web", "portal"):
        archive = assets / f"mindpattern-{name}-{TAG}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            entry = tarfile.TarInfo("dist/index.html")
            content = b"synthetic page"
            entry.size = len(content)
            tar.addfile(entry, io.BytesIO(content))
        subjects.append({"name": archive.name, "digest": {"sha256": digest(archive)}})
    refs = {
        name: f"ghcr.io/example/{name}@sha256:{'a' * 64}"
        for name in ("api", "db", "backup")
    }
    envfile = assets / f"mindpattern-release-{TAG}.env"
    envfile.write_text(
        "".join(
            f"MINDPATTERN_{key.upper()}_IMAGE={value}\n" for key, value in refs.items()
        )
    )
    for path in [envfile, *assets.glob("*.tar.gz")]:
        (assets / (path.name + ".sha256")).write_text(f"{digest(path)}  {path.name}\n")
    (assets / f"mindpattern-browser-{TAG}.provenance.json").write_text(
        json.dumps(
            {
                "_type": "https://in-toto.io/Statement/v1",
                "predicateType": "https://slsa.dev/provenance/v1",
                "subject": subjects,
                "predicate": {
                    "buildDefinition": {
                        "buildType": "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
                        "resolvedDependencies": [
                            {
                                "uri": f"https://github.com/{REPO}",
                                "digest": {"gitCommit": git("rev-parse", "HEAD")},
                            }
                        ],
                    }
                },
            }
        )
    )
    for path in list(assets.iterdir()):
        (assets / (path.name + ".sigstore.json")).write_text(digest(path))
    (bin_dir / "cosign").write_text("""#!/usr/bin/env python3
import hashlib,os,pathlib,sys
args=sys.argv[1:]
identity="https://github.com/example/fathom/.github/workflows/release.yml@refs/tags/v1.2.3"
assert args[args.index("--certificate-identity")+1]==identity
assert args[args.index("--certificate-oidc-issuer")+1]=="https://token.actions.githubusercontent.com"
if args[0]=="verify-blob":
    p=pathlib.Path(args[-1]); assert hashlib.sha256(p.read_bytes()).hexdigest()==pathlib.Path(args[args.index("--bundle")+1]).read_text()
else:
    assert args[0]=="verify" and "@sha256:" in args[-1]
""")
    (bin_dir / "docker").write_text("""#!/usr/bin/env python3
import json,os,sys
args=sys.argv[1:]
if args[0]=="buildx": sys.exit(0)
assert all("MINDPATTERN_"+k+"_IMAGE" not in os.environ for k in ("API","BACKUP","DB"))
if "config" in args:
    refs=json.loads(os.environ["TEST_REFS"])
    services={s:{"image":refs.get(s,refs["api"])} for s in ("api","db-roles","migrate","recovery","db","backup")}
    if os.environ.get("WRONG_IMAGE"): services[os.environ["WRONG_IMAGE"]]["image"]="mismatch"
    print(json.dumps({"services":services}))
elif "up" in args or "run" in args: open(os.environ["STARTED"],"w").close()
else: raise SystemExit(1)
""")
    if not shutil.which("sha256sum"):
        (bin_dir / "sha256sum").write_text('#!/bin/sh\nexec shasum -a 256 "$@"\n')
    for exe in bin_dir.iterdir():
        exe.chmod(0o755)
    started = tmp_path / "started"
    env = dict(
        os.environ,
        PATH=f"{bin_dir}:{os.environ['PATH']}",
        TEST_REFS=json.dumps(refs),
        STARTED=str(started),
    )

    def run(action, *args, **overrides):
        return subprocess.run(
            [repo / "deploy/release.sh", action, REPO, TAG, assets, *args],
            env={**env, **overrides},
            check=False,
            capture_output=True,
            text=True,
        )

    return repo, assets, started, run


def test_release_checks_gate_static_install_and_startup(release):
    repo, _, started, run = release
    assert run("install-static").returncode == 0
    assert (repo / "portal/dist/index.html").read_text() == "synthetic page"
    assert (repo / "web/dist/index.html").read_text() == "synthetic page"
    assert (
        run(
            "compose", "operator.env", "up", MINDPATTERN_DB_IMAGE="old-image"
        ).returncode
        == 0
    )
    assert started.exists()


@pytest.mark.parametrize(
    "failure", ["signature", "resolved-image", "checkout", "offsite-probe"]
)
def test_unverified_release_never_starts_services(release, failure):
    repo, assets, started, run = release
    if failure == "signature":
        (assets / f"mindpattern-portal-{TAG}.tar.gz.sigstore.json").write_text(
            "invalid"
        )
        assert run("install-static").returncode != 0
        assert not (repo / "portal").exists()
    if failure == "offsite-probe":
        (repo / "deploy/backup-offsite/check-freshness.sh").write_text("# changed")
    if failure == "checkout":
        (repo / "docker-compose.yml").write_text("changed")
    result = run(
        "compose",
        "operator.env",
        "up",
        WRONG_IMAGE="backup" if failure == "resolved-image" else "",
    )
    assert result.returncode != 0 and not started.exists()


@pytest.mark.parametrize(
    "arguments",
    [
        ("-f", "another-compose.yml", "up"),
        ("up", "--env-file", "alternate.env"),
        ("--profile", "unreviewed", "up"),
        ("up", "--build"),
    ],
)
def test_compose_invocation_cannot_change_verified_model(release, arguments):
    _, _, started, run = release
    assert run("compose", "operator.env", *arguments).returncode != 0
    assert not started.exists()


def test_verified_backup_profile_can_start(release):
    _, _, started, run = release
    assert (
        run(
            "compose", "operator.env", "--profile", "backups", "up", "-d", "backup"
        ).returncode
        == 0
    )
    assert started.exists()


@pytest.mark.parametrize(
    "step", ["migrate", "--approve-recovery", "--reconcile-recovery"]
)
def test_verifies_documented_quarantine_commands(release, tmp_path, step):
    _, _, started, run = release
    if step == "migrate":
        command = ["migrate", "python", "provision_db_roles.py", "migrate-recovery"]
    else:
        command = [
            "--volume",
            f"{tmp_path}:/recovery:ro",
            "recovery",
            "./docker-entrypoint.sh",
            step,
            "--evidence",
            "/recovery",
        ]
    assert (
        run("compose", "operator.env", "run", "--rm", "--no-deps", *command).returncode
        == 0
    )
    assert started.exists()


def test_rejects_unreviewed_recovery_volume(release, tmp_path):
    _, _, started, run = release
    args = [
        "run",
        "--rm",
        "--no-deps",
        "--volume",
        f"{tmp_path}:/recovery:rw",
        "recovery",
        "./docker-entrypoint.sh",
        "--approve-recovery",
        "--evidence",
        "/recovery",
    ]
    assert run("compose", "operator.env", *args).returncode != 0
    assert not started.exists()
