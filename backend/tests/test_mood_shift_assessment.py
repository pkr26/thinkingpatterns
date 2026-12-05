"""The research CLI keeps paired measurements and reports the declared cohorts."""

import io
import json
import os
import subprocess
import sys
from dataclasses import FrozenInstanceError, replace
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from scripts import assess_mood_shift as study

BACKEND = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    ("stage", "cohort"),
    [("guard-fit", "development"), ("guard-check", "guard_holdout")],
)
def test_guard_validation_refuses_to_filter_out_null_processes(monkeypatch, capsys, stage, cohort):
    monkeypatch.setattr(
        sys,
        "argv",
        ["study", "--stage", stage, "--cohort", cohort, "--users", "1", "--process", "iid"],
    )
    with pytest.raises(SystemExit) as failure:
        study.main()
    assert failure.value.code == 2
    assert (
        capsys.readouterr().err.splitlines()[-1]
        == "study: error: guard validation requires all processes"
    )


def test_unavailable_pipeline_process_refuses_before_starting_workers(monkeypatch, capsys):
    def unexpected_worker_pool(**_):
        pytest.fail("an unavailable study scenario must never start workers")

    monkeypatch.setattr(study, "ProcessPoolExecutor", unexpected_worker_pool)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "study",
            "--stage",
            "pipeline",
            "--cohort",
            "development",
            "--users",
            "1",
            "--process",
            "heavy_tail",
        ],
    )
    with pytest.raises(SystemExit) as failure:
        study.main()
    assert failure.value.code == 2
    assert (
        capsys.readouterr().err.splitlines()[-1]
        == "study: error: that process is unavailable for the requested stage"
    )


def test_chart_cli_reports_disjoint_current_and_candidate_measurements():
    environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    result = subprocess.run(
        [
            sys.executable,
            "scripts/assess_mood_shift.py",
            "--stage",
            "chart",
            "--cohort",
            "development",
            "--users",
            "1",
            "--workers",
            "1",
            "--process",
            "iid",
        ],
        cwd=BACKEND,
        env=environment,
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    rows = [json.loads(line) for line in result.stdout.splitlines()]
    assert [row["scenario"]["shift"] for row in rows] == [0.0, 0.36, 0.6]
    for row in rows:
        assert row["stage"] == "chart" and row["cohort"] == "development"
        assert row["seed"] == 44_201_023 and row["users"] == 1
        assert row["guard_factor"] == 1.0
        assert row["scenario"]["process"]["name"] == "iid"
        assert all(
            row["scenario"]["process"][key] is False
            for key in ("quantized", "changing_variance", "heavy_tail")
        )
        assert set(row["results"]) == {"current", "baseline", "difference", "guarded_difference"}
        assert all(result["recomputes"] == 16 for result in row["results"].values())
        assert {result["new_alarm_users"] for result in row["results"].values()} == {0}
    assert rows[0]["results"]["current"]["users_with_alarm"] == 0
    assert rows[2]["results"]["current"]["median_lower_delay_days"] == 6
    assert rows[2]["results"]["difference"]["median_lower_delay_days"] == 3
    assert result.stdout.splitlines() == [json.dumps(row, sort_keys=True) for row in rows]


@pytest.mark.parametrize("process", study.PROCESSES, ids=lambda process: process.name)
def test_synthetic_shift_preserves_paired_sampling_and_pre_shift_history(process):
    unshifted = study.Scenario(process, shift=0.0)
    shifted = study.Scenario(process, shift=0.6, drift_days=10)
    null = study.generate(unshifted, 2121)
    change = study.generate(shifted, 2121)

    assert 0 < len(null) == len(change) <= unshifted.onset + unshifted.horizon + 40
    assert [row.entry_date for row in null] == [row.entry_date for row in change]
    onset = study.START + timedelta(days=unshifted.onset)
    assert [row for row in null if row.entry_date < onset] == [
        row for row in change if row.entry_date < onset
    ]
    pairs = [(a.sentiment, b.sentiment) for a, b in zip(null, change, strict=True)]
    assert all(-1.0 <= after <= before <= 1.0 for before, after in pairs)
    assert any(after < before for before, after in pairs)
    if process.quantized:
        assert {row.sentiment for row in change} <= {-1.0, -0.5, 0.0, 0.5, 1.0}
    if process.weekday:
        assert {row.entry_date.weekday() for row in null if row.tags == ("work",)} == {0}


def test_guard_counts_newly_alerted_users_separately_from_net_difference():
    pairs = [(0.002, 0.08), (0.08, 0.002)] + [(1.0, 1.0)] * 398

    report = study.check_guard({"one synthetic process": pairs}, 1.0)
    cutoffs = {row["cutoff"]: row for row in report["cutoffs"]}
    assert list(cutoffs) == [0.001, 0.003, 0.01, 0.05]
    at_three_per_thousand = cutoffs[0.003]
    assert at_three_per_thousand["equal_weighted_net_delta"] == 0.0
    assert at_three_per_thousand["cells"]["one synthetic process"] == {
        "users": 400,
        "current_alarm_users": 1,
        "guarded_alarm_users": 1,
        "new_alarm_users": 1,
        "new_alarm_users_wilson95_upper_fraction": pytest.approx(0.01402364),
    }
    assert report["pass"] is False
    assert study.check_guard({"one synthetic process": pairs}, 32.0)["pass"] is True


def test_guard_preserves_an_early_cutoff_refusal_and_includes_boundary_alarms():
    pairs = [(0.003, 0.001)] + [(1.0, 1.0)] * 398
    report = study.check_guard({"synthetic": pairs}, 1.0)
    assert report["guard_factor"] == 1.0
    strict, broader = report["cutoffs"][:2]
    assert strict["cells"]["synthetic"]["new_alarm_users"] == 1
    at_boundary = broader["cells"]["synthetic"]
    assert at_boundary["current_alarm_users"] == at_boundary["guarded_alarm_users"] == 1
    assert at_boundary["new_alarm_users"] == 0
    assert report["pass"] is False


def test_guard_accepts_the_declared_upper_confidence_limit(monkeypatch):
    # Use a real equality case without allocating hundreds of millions of pairs.
    at_limit = study.wilson_upper(2_102_639, 210_546_875)
    assert at_limit == 0.01
    monkeypatch.setattr(study, "wilson_upper", lambda *_: at_limit)
    report = study.check_guard({"synthetic": [(1.0, 1.0)]}, 1.0)
    assert report["pass"] is True


def test_chart_does_not_credit_carried_alarm_as_post_shift_evidence(monkeypatch):
    scenario = study.Scenario(study.Process("daily", 0.0, cadence=1), shift=0.0)
    entries = study.generate(scenario, 823)
    onset = study.START + timedelta(days=scenario.onset)

    def retained_signal(series, *_):
        last_date = series[-1][0]
        supported_day = (
            onset if last_date >= onset + timedelta(days=2) else onset - timedelta(days=1)
        )
        return [
            SimpleNamespace(
                gate_ok=True,
                pvalue=0.001,
                evidence_days=[supported_day],
                detail={"direction": "lower"},
            )
        ]

    monkeypatch.setattr(study, "detect_with", retained_signal)
    assert study.trial(scenario, "chart", "current", entries, 1.0) == (0, 2, 48, 48)


def test_pipeline_report_distinguishes_new_and_prevented_user_alarms():
    process = next(regime for regime in study.PROCESSES if regime.name == "heavy_tail")
    scenario = study.Scenario(process, shift=0.6, drift_days=21)

    report = study.evaluate(
        (scenario, "pipeline", "replication", 1, ("current", "guarded_prefix"), 2.0)
    )

    assert report["users"] == 1 and report["scenario"]["drift_days"] == 21
    current, candidate = (report["results"][name] for name in ("current", "guarded_prefix"))
    assert current["users_with_alarm"] == 0 and current["recomputes"] == 16
    assert candidate["users_with_alarm"] == candidate["users_with_lower_alarm"] == 1
    assert candidate["new_alarm_users"] == 1 and candidate["prevented_alarm_users"] == 0
    assert candidate["median_lower_delay_days"] == 27
    assert candidate["recomputes"] == 16 and candidate["recomputes_with_alarm"] == 7


def test_study_inputs_are_immutable_and_shift_ramps_from_the_first_onset_day():
    process = study.Process("paired", 0.0)
    control = study.Scenario(process, shift=0.0, onset=32, horizon=6)
    shifted = replace(control, shift=0.4, drift_days=4)
    with pytest.raises(FrozenInstanceError):
        process.cadence = 1
    with pytest.raises(FrozenInstanceError):
        shifted.shift = 0.6

    null = study.generate(control, 101)
    drift = study.generate(shifted, 101)
    assert null[:32] == drift[:32]
    assert [
        a.sentiment - b.sentiment for a, b in zip(null[32:], drift[32:], strict=True)
    ] == pytest.approx([0.1, 0.2, 0.3, 0.4, 0.4, 0.4])

    variance = study.generate(
        replace(control, process=replace(process, changing_variance=True)), 101
    )
    assert variance[:32] == null[:32]
    assert [entry.sentiment for entry in variance[32:]] == pytest.approx(
        [entry.sentiment * (0.28 / 0.18) for entry in null[32:]]
    )


def test_paired_text_is_reproducible_from_the_separate_content_stream():
    entries = study.generate(
        study.Scenario(study.Process("daily", 0.0), 0.0, onset=4, horizon=2), 101
    )
    assert [entry.text for entry in entries] == [
        "Preparé un té y miré por la ventana.",
        "I made something to eat when I got home.",
        "I made something to eat when I got home.",
        "Preparé un té y miré por la ventana.",
        "I made something to eat when I got home.",
        "I made something to eat when I got home.",
    ]


def test_generation_preserves_probability_boundaries_and_bounded_rating_scale(monkeypatch):
    seed = 100
    generator = study.random.Random

    def random_stream(stream_seed):
        if stream_seed == seed:
            noise = iter([0.0, -10.0, -3.0, 0.0, 3.0, 10.0])
            return SimpleNamespace(gauss=lambda *_: next(noise))
        if stream_seed == seed + 1:
            return SimpleNamespace(random=lambda: 0.0)
        return generator(stream_seed)

    monkeypatch.setattr(study.random, "Random", random_stream)
    process = study.Process("bounded", 0.0)
    scenario = study.Scenario(process, shift=0.0, onset=0, horizon=5)
    rows = study.generate(scenario, seed)
    assert [row.entry_date for row in rows] == [study.START + timedelta(days=i) for i in range(5)]
    assert [row.sentiment for row in rows] == pytest.approx([-1.0, -0.54, 0.0, 0.54, 1.0])
    discrete = study.generate(replace(scenario, process=replace(process, quantized=True)), seed)
    assert [row.sentiment for row in discrete] == [-1.0, -0.5, 0.0, 0.5, 1.0]


def test_trial_starts_at_full_baseline_and_credits_only_supported_lower_pipeline_alarms(
    monkeypatch,
):
    scenario = study.Scenario(
        study.Process("daily", 0.0, cadence=1), shift=0.0, onset=31, horizon=4
    )
    entries = study.generate(scenario, 101)
    onset = study.START + timedelta(days=scenario.onset)
    updates = []

    def update(state, selected, until):
        assert selected[-1].entry_date == until
        updates.append(until)
        details = {
            onset: ("higher", onset),
            onset + timedelta(days=1): ("lower", onset - timedelta(days=1)),
            onset + timedelta(days=2): ("lower", onset),
        }
        cards = []
        if until in details:
            direction, observed = details[until]
            cards.append(
                SimpleNamespace(
                    kind="mood_shift",
                    detail={
                        "direction": direction,
                        "last_seen": observed.isoformat(),
                    },
                )
            )
        return SimpleNamespace(new_state=state, surfaced=cards)

    monkeypatch.setattr(study.brain, "update", update)
    assert study.trial(scenario, "pipeline", "current", entries, 1.0) == (0, 2, 4, 3)
    assert updates == [study.START + timedelta(days=day) for day in range(29, 35)]


def test_chart_applies_both_detector_gate_and_inclusive_probability_threshold(monkeypatch):
    scenario = study.Scenario(
        study.Process("daily", 0.0, cadence=1), shift=0.0, onset=32, horizon=3
    )
    entries = study.generate(scenario, 947)
    onset = study.START + timedelta(days=scenario.onset)

    def detected(series, *_):
        day = series[-1][0]
        gate, probability = {
            onset: (True, 0.8),
            onset + timedelta(days=1): (False, study.brain.ALPHA / 2),
            onset + timedelta(days=2): (True, study.brain.ALPHA),
        }.get(day, (False, 0.8))
        return [
            SimpleNamespace(
                gate_ok=gate, pvalue=probability, detail={"direction": "lower"}, evidence_days=[day]
            )
        ]

    monkeypatch.setattr(study, "detect_with", detected)
    assert study.trial(scenario, "chart", "current", entries, 1.0) == (2, 2, 3, 1)


def test_guard_factor_scales_only_guarded_prefix_and_accepts_a_factor_between_one_and_two(
    monkeypatch,
):
    monkeypatch.setattr(
        study, "detector", lambda _: [SimpleNamespace(pvalue=0.125, detail={"p_value": 0.125})]
    )
    assert study.detect_with([], "guarded_prefix")[0].pvalue == pytest.approx(0.125)
    scaled = study.detect_with([], "guarded_prefix", 1.5)[0]
    assert scaled.pvalue == pytest.approx(0.1875)
    assert scaled.detail["p_value"] == pytest.approx(0.1875)
    assert study.detect_with([], "current", 1.5)[0].pvalue == pytest.approx(0.125)


def test_paired_report_uses_each_users_seed_and_counts_alarms_separately_from_lower_evidence(
    monkeypatch,
):
    scenario = study.Scenario(study.Process("paired", 0.0), shift=0.36)
    seeds = []
    paired_inputs = []

    def generate(selected, seed):
        assert selected == scenario
        seeds.append(seed)
        return [seed]

    def trial(selected, stage, estimator, entries, factor):
        assert (selected, stage, factor) == (scenario, "chart", 1.5)
        paired_inputs.append((estimator, entries))
        if estimator == "current":
            return (0, None, 4, 1) if len(seeds) == 1 else (None, None, 4, 0)
        return (None, None, 4, 0) if len(seeds) == 1 else (1, 2, 4, 1)

    monkeypatch.setattr(study, "generate", generate)
    monkeypatch.setattr(study, "trial", trial)
    result = study.evaluate((scenario, "chart", "development", 2, ("current", "baseline"), 1.5))
    assert seeds == [44_201_023, 44_201_027]
    assert [name for name, _ in paired_inputs] == ["current", "baseline"] * 2
    assert paired_inputs[0][1] is paired_inputs[1][1]
    assert paired_inputs[2][1] is paired_inputs[3][1]
    metrics = result["results"]
    assert metrics["current"]["users_with_alarm"] == 1
    assert metrics["current"]["users_with_lower_alarm"] == 0
    assert (
        metrics["baseline"]["new_alarm_users"] == metrics["baseline"]["prevented_alarm_users"] == 1
    )
    assert metrics["baseline"]["median_lower_delay_days"] == 2


@pytest.mark.parametrize("first_ready", [0, 1])
def test_guard_scoring_uses_post_onset_complete_windows_and_leaves_alarm_free_scores_at_one(
    monkeypatch, first_ready
):
    process = study.Process("sparse", 0.0, cadence=1)
    onset = study.START + timedelta(days=90)
    seeds = []
    days = []

    def generate(scenario, seed):
        assert scenario.shift == 0.0
        seeds.append(seed)
        first_date = -30 + first_ready
        return [
            SimpleNamespace(
                entry_date=onset + timedelta(days=day), sentiment=None if day == first_date else 0.0
            )
            for day in range(first_date, 3)
        ]

    def detect(series, estimator):
        day = series[-1][0]
        days.append((len(seeds), estimator, day, tuple(value for _, value in series)))
        if len(seeds) == 2:
            return []
        if day == onset + timedelta(days=first_ready):
            value = 0.003 if estimator == "current" else 0.001
            return [SimpleNamespace(gate_ok=True, pvalue=value)]
        return [
            SimpleNamespace(gate_ok=False, pvalue=0.00001),
            SimpleNamespace(gate_ok=True, pvalue=None),
        ]

    monkeypatch.setattr(study, "generate", generate)
    monkeypatch.setattr(study, "detect_with", detect)
    assert study.collect_guard_scores((process, "development", 2)) == (
        "sparse",
        [(0.003, 0.001), (1.0, 1.0)],
    )
    assert seeds == [44_201_023, 44_201_027]
    assert days[0][:3] == (1, "current", onset + timedelta(days=first_ready))
    assert days[0][3] == (0.0,) * 30 and all(None not in item[3] for item in days)


def test_guard_scores_include_the_final_recompute_with_its_current_day_rating(monkeypatch):
    process = study.Process("daily", 0.0, cadence=1)
    final_day = study.START + timedelta(days=137)
    monkeypatch.setattr(
        study,
        "generate",
        lambda *_: [
            SimpleNamespace(entry_date=study.START + timedelta(days=day), sentiment=0.0)
            for day in range(138)
        ],
    )

    def detect(series, _):
        if series[-1][0] == final_day:
            return [SimpleNamespace(gate_ok=True, pvalue=0.002)]
        return []

    monkeypatch.setattr(study, "detect_with", detect)
    assert study.collect_guard_scores((process, "development", 1)) == ("daily", [(0.002, 0.002)])


@pytest.mark.parametrize(
    ("arguments", "error"),
    [
        (
            ["--cohort", "development", "--users", "1"],
            "the following arguments are required: --stage",
        ),
        (["--stage", "chart", "--users", "1"], "the following arguments are required: --cohort"),
        (
            ["--stage", "chart", "--cohort", "development"],
            "the following arguments are required: --users",
        ),
    ],
)
def test_cli_requires_stage_cohort_and_user_count(monkeypatch, capsys, arguments, error):
    monkeypatch.setattr(sys, "argv", ["study", *arguments])
    with pytest.raises(SystemExit) as failure:
        study.main()
    assert failure.value.code == 2
    assert capsys.readouterr().err.splitlines()[-1] == f"study: error: {error}"


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        (["--users", "0"], "use positive user and worker counts and include the current estimate"),
        (
            ["--workers", "0"],
            "use positive user and worker counts and include the current estimate",
        ),
        (
            ["--estimators", "prefix"],
            "use positive user and worker counts and include the current estimate",
        ),
        (["--guard-factor", "nan"], "the guard factor must be finite and at least one"),
        (["--guard-factor", "0.5"], "the guard factor must be finite and at least one"),
        (["--stage", "guard-check"], "guard-check uses the guard_holdout cohort"),
    ],
)
def test_cli_rejections_preserve_exact_diagnostics(monkeypatch, capsys, overrides, error):
    arguments = ["study", "--stage", "chart", "--cohort", "development", "--users", "1", *overrides]
    monkeypatch.setattr(sys, "argv", arguments)
    with pytest.raises(SystemExit) as failure:
        study.main()
    assert failure.value.code == 2
    assert capsys.readouterr().err.splitlines()[-1] == f"study: error: {error}"


def test_chart_cli_flushes_each_ordered_record_before_requesting_the_next(monkeypatch):
    class Output(io.StringIO):
        flushed_records = 0

        def flush(self):
            actual = self.getvalue().splitlines()
            assert len(actual) == self.flushed_records + 1
            assert actual[-1] == json.dumps(json.loads(actual[-1]), sort_keys=True)
            self.flushed_records += 1
            return super().flush()

    output = Output()

    class SequentialPool:
        def __init__(self, *, max_workers):
            assert max_workers == 4

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def map(self, operation, tasks):
            assert operation is study.evaluate
            for index, (scenario, stage, cohort, count, estimators, _) in enumerate(tasks):
                assert output.flushed_records == index
                assert (stage, cohort, count, estimators) == (
                    "chart",
                    "development",
                    1,
                    ("current",),
                )
                yield {"scenario": {"shift": scenario.shift}, "results": {"current": {}}}

    monkeypatch.setattr(study, "ProcessPoolExecutor", SequentialPool)
    monkeypatch.setattr(sys, "stdout", output)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "study",
            "--stage",
            "chart",
            "--cohort",
            "development",
            "--users",
            "1",
            "--process",
            "iid",
            "--estimators",
            "current",
        ],
    )
    study.main()
    assert output.flushed_records == 3


def test_guard_fit_report_selects_the_first_passing_factor(monkeypatch, capsys):
    cells = [(1.0, 1.0)] * 1_000 + [(1.0, 0.04)]

    class SequentialPool:
        def __init__(self, *, max_workers):
            assert max_workers == 1

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def map(self, operation, tasks):
            assert operation is study.collect_guard_scores
            for process, cohort, count in tasks:
                assert (cohort, count) == ("development", 1001)
                yield process.name, cells

    monkeypatch.setattr(study, "ProcessPoolExecutor", SequentialPool)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "study",
            "--stage",
            "guard-fit",
            "--cohort",
            "development",
            "--users",
            "1001",
            "--workers",
            "1",
        ],
    )
    study.main()
    emitted = capsys.readouterr().out.strip()
    report = json.loads(emitted)
    assert emitted == json.dumps(report, sort_keys=True)
    assert report["tested_factors"] == list(study.GUARD_GRID)
    assert report["results"][0]["pass"] is False
    assert report["selected"] == report["results"][1]
