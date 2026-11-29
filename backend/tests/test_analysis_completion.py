"""Small journal-analysis calls complete within a bounded worker lifetime."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest


def cluster_repetitions():
    from tests.test_phrases import test_near_duplicates_cluster_across_days

    test_near_duplicates_cluster_across_days()


def classify_ordinary_text():
    from app.services.crisis import matches_dialog, matches_suppress

    text = "I took a long walk and watered the plants."
    assert not matches_dialog(text)
    assert not matches_suppress(text)


@pytest.mark.parametrize("check", ["cluster_repetitions", "classify_ordinary_text"])
def test_short_journal_analysis_finishes(check):
    completed = subprocess.run(
        [sys.executable, "-B", "-m", "tests.test_analysis_completion", check],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=8,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr


if __name__ == "__main__":
    checks = {
        "cluster_repetitions": cluster_repetitions,
        "classify_ordinary_text": classify_ordinary_text,
    }
    checks[sys.argv[1]]()
