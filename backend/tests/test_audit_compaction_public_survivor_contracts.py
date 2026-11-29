"""Native compacted journal bytes and diagnostic output across repeated owners."""

from pathlib import Path

import pytest

from app.api import _audit


def test_compaction_preserves_latest_native_evidence_across_repeated_owner_lookups(
    tmp_path, monkeypatch
):
    journal = tmp_path / "journal"
    stamp = "2026-10-01T00:00:00+00:00"
    first = "0" * 32

    def line(owner, sequence=1):
        return f"{owner} {sequence} {'b' * 64} {'c' * 64} {stamp}\n"

    others = [f"{owner:032x}" for owner in range(1, 1025)]
    journal.write_text(
        line(first) + "".join(line(owner) for owner in others) + line(first, 2) + line(first, 3)
    )
    replace = _audit.os.replace

    def publish_private_file(source, target):
        temporary = Path(source)
        assert temporary.parent == journal.parent
        assert temporary.name.startswith(".")
        assert temporary.stat().st_mode & 0o777 == 0o600
        replace(source, target)

    monkeypatch.setattr(_audit.os, "replace", publish_private_file)
    assert _audit.compact_audit_journal(str(journal), "2026-10-03T00:00:00+00:00") == (
        1025,
        2,
    )
    assert journal.read_text() == "".join(line(owner) for owner in others) + line(first, 3)
    with _audit.build_journal_evidence_index(str(journal)) as reader:
        assert reader.get(first) == _audit.JournalEvidence(3, "b" * 64, "c" * 64, stamp, False)
        assert len(reader.all_evidence()) == 1025


def test_failed_compaction_tempfile_releases_only_the_owned_index(tmp_path, monkeypatch):
    journal = tmp_path / "journal"
    contents = f"{'a' * 32} 1 {'b' * 64} {'c' * 64} 2026-10-01T00:00:00+00:00\n"
    journal.write_text(contents)
    index = _audit.build_journal_evidence_index(str(journal))
    index_path = Path(index.path)
    assert index_path.is_file()
    descriptor_closes = []

    def fail_creation(**kwargs):
        raise OSError("simulated tempfile creation failure")

    monkeypatch.setattr(_audit, "_build_journal_evidence_index_unlocked", lambda _path: index)
    monkeypatch.setattr(_audit.tempfile, "mkstemp", fail_creation)
    monkeypatch.setattr(_audit.os, "close", descriptor_closes.append)
    with pytest.raises(OSError, match="^simulated tempfile creation failure$"):
        _audit.compact_audit_journal(str(journal), "2026-10-03T00:00:00+00:00")

    assert not descriptor_closes
    assert not index_path.exists()
    assert journal.read_text() == contents
