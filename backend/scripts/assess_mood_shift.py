"""Paired engineering diagnostic for alternatives to the EWMA lag estimate.

Run from backend/ with the locked development environment, for example:
    python scripts/assess_mood_shift.py --stage chart --cohort holdout --users 1000
    python scripts/assess_mood_shift.py --stage pipeline --cohort holdout --users 96

The chart stage uses the real detector and its existing probability table.
The pipeline stage uses the real analysis, correction, and persisted pattern
lifecycle. Alternative estimates are installed only during the detector call in
these subprocesses. Their results are exploratory since the probability table
was fitted for the shipped chart, and synthetic data does not establish how a
clinical population responds to a displayed observation.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from pathlib import Path
from statistics import median
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services import brain  # noqa: E402
from app.services.patterns import JournalEntry  # noqa: E402

START = date(2026, 2, 2)
SEEDS = {
    "development": 44_201_023,
    "holdout": 87_500_231,
    "replication": 126_834_675,
    "guard_holdout": 153_199_513,
}
INITIAL_ESTIMATORS = ("current", "baseline", "difference", "guarded_difference")
GUARD_CUTOFFS = (0.001, 0.003, 0.01, 0.05)
GUARD_GRID = tuple(2 ** (i / 2) for i in range(17))
TEXT = (
    "I made something to eat when I got home.",
    "I read a few pages after lunch.",
    "I watered the plant before I went out.",
    "Preparé un té y miré por la ventana.",
    "Me quedé en casa y leí un rato.",
)
RATINGS = (-1.0, -0.5, 0.0, 0.5, 1.0)


@dataclass(frozen=True)
class Process:
    name: str
    phi: float
    missing: float = 0.0
    duplicate: float = 0.0
    weekday: float = 0.0
    cadence: int = 3
    quantized: bool = False
    changing_variance: bool = False
    heavy_tail: bool = False


PROCESSES = (
    Process("iid", 0.0),
    Process("moderate_ar", 0.55),
    Process("strong_ar", 0.8),
    Process("irregular_weekday", 0.55, 0.23, 0.15, 0.2),
    Process("irregular_daily", 0.55, 0.23, 0.15, 0.2, cadence=1),
    Process("irregular_weekly", 0.55, 0.23, 0.15, 0.2, cadence=7),
    Process("quantized", 0.55, 0.23, 0.15, 0.2, quantized=True),
    Process("changing_variance", 0.55, 0.1, changing_variance=True),
    Process("heavy_tail", 0.55, 0.1, heavy_tail=True),
)
PIPELINE_PROCESSES = (
    "moderate_ar",
    "strong_ar",
    "irregular_weekday",
    "irregular_weekly",
    "quantized",
    "changing_variance",
)


@dataclass(frozen=True)
class Scenario:
    process: Process
    shift: float
    drift_days: int = 0
    onset: int = 90
    horizon: int = 48


def possible_scenarios(stage: str) -> list[Scenario]:
    if stage == "chart":
        return [Scenario(process, shift) for process in PROCESSES for shift in (0.0, 0.36, 0.6)] + [
            Scenario(PROCESSES[3], 0.6, drift_days=21)
        ]
    return [
        Scenario(process, shift)
        for process in PROCESSES
        if process.name in PIPELINE_PROCESSES
        for shift in (0.0, 0.6)
    ] + [Scenario(PROCESSES[3], 0.6, drift_days=21)]


def generate(scenario: Scenario, seed: int) -> list[JournalEntry]:
    process = scenario.process
    noise = random.Random(seed)
    writing = random.Random(seed + 1)
    content = random.Random(seed + 2)
    # Keep all three streams identical across variants and between paired
    # null and planted scenarios. They diverge only by their declared input.
    deviation = noise.gauss(0.0, 1.0)
    innovation_scale = math.sqrt(1.0 - process.phi**2)
    entries = []
    for index in range(scenario.onset + scenario.horizon):
        innovation = noise.gauss(0.0, 1.0)
        if process.heavy_tail:
            # Unit variance before truncation for Student t with four degrees of freedom.
            denominator = sum(noise.gauss(0.0, 1.0) ** 2 for _ in range(4))
            innovation *= math.sqrt(2.0 / denominator)
        deviation = process.phi * deviation + innovation_scale * innovation
        missed = writing.random() < process.missing
        duplicate = writing.random() < process.duplicate
        title, second = content.choice(TEXT), content.choice(TEXT)
        if missed:
            continue
        day = START + timedelta(days=index)
        level = scenario.shift if index >= scenario.onset else 0.0
        if scenario.drift_days:
            level *= min(1.0, max(0.0, (index - scenario.onset + 1) / scenario.drift_days))
        scale = 0.28 if process.changing_variance and index >= scenario.onset else 0.18
        weekday = process.weekday if day.weekday() == 0 else -process.weekday / 6.0
        rating = max(-1.0, min(1.0, scale * deviation - weekday - level))
        if process.quantized:
            rating = min(RATINGS, key=lambda value: abs(value - rating))
        tags = ("work",) if process.weekday and day.weekday() == 0 else ()
        entries.append(JournalEntry(title, day, sentiment=rating, tags=tags))
        if duplicate:
            entries.append(JournalEntry(second, day, sentiment=rating, tags=tags))
    return entries


def baseline_lag(values: list[float]) -> float | None:
    return lag1(values[: max(brain.MOOD_SHIFT_BASELINE_MIN, len(values) // 4)])


def difference_lag(values: list[float]) -> float | None:
    # For stationary, regularly sampled AR(1) data, the lag-one correlation
    # of the first differences is -(1-phi)/2. Sampling gaps, variance changes,
    # and discrete ratings can all change that relation.
    r = lag1([b - a for a, b in zip(values, values[1:])])
    return None if r is None else 1.0 + 2.0 * r


def guarded_difference_lag(values: list[float]) -> float | None:
    estimates = [r for r in (baseline_lag(values), difference_lag(values)) if r is not None]
    return max(estimates, default=None)


def prefix_lag(values: list[float]) -> float | None:
    # Reserve the newest 21 observations for possible change evidence. Fall
    # back to the full series when the older prefix has fewer than eight.
    prefix = values[:-21]
    return lag1(prefix if len(prefix) >= 8 else values)


def guarded_prefix_lag(values: list[float]) -> float | None:
    estimates = [r for r in (prefix_lag(values), difference_lag(values)) if r is not None]
    return max(estimates, default=None)


lag1 = brain._lag1_autocorr
detector = brain._detect_mood_shift
ESTIMATORS: dict[str, Callable[[list[float]], float | None]] = {
    "current": lag1,
    "baseline": baseline_lag,
    "difference": difference_lag,
    "guarded_difference": guarded_difference_lag,
    "prefix": prefix_lag,
    "guarded_prefix": guarded_prefix_lag,
}


def trial(
    scenario: Scenario,
    stage: str,
    estimator: str,
    entries: list[JournalEntry],
    guard_factor: float,
) -> tuple[int | None, int | None, int, int]:
    def run_detector(day_sentiments: list[tuple[date, float]]) -> list[brain._Signal]:
        return detect_with(day_sentiments, estimator, guard_factor)

    state = brain.fresh_state()
    first_correct = first_alarm = None
    observations = alarms = 0
    onset_day = START + timedelta(days=scenario.onset)
    # Preserved candidate state starts with a pre-change analysis. It could
    # otherwise hide carryover from an alarm seen before the planted shift.
    with patch.object(brain, "_detect_mood_shift", run_detector):
        for day in range(
            scenario.onset - 21, scenario.onset + scenario.horizon, scenario.process.cadence
        ):
            until = START + timedelta(days=day)
            available = [entry for entry in entries if entry.entry_date <= until]
            daily = {
                entry.entry_date: entry.sentiment
                for entry in available
                if entry.sentiment is not None
            }
            if len(daily) < 30:
                continue
            if stage == "pipeline":
                result = brain.update(state, available, until)
                state = result.new_state
                cards = [card for card in result.surfaced if card.kind == "mood_shift"]
                alarm = bool(cards)
                # A card already present before the event does not count as
                # detecting it until the chart supplies post-onset evidence.
                supported_lower = any(
                    s.detail["direction"] == "lower"
                    and date.fromisoformat(s.detail["last_seen"]) >= onset_day
                    for s in cards
                )
            else:
                # Duplicates above repeat the same daily rating. This carries
                # the same value as the production daily mean for this corpus.
                signals = [
                    signal
                    for signal in run_detector(sorted(daily.items()))
                    if signal.gate_ok and signal.pvalue is not None and signal.pvalue <= brain.ALPHA
                ]
                alarm = bool(signals)
                supported_lower = any(
                    s.detail["direction"] == "lower" and s.evidence_days[-1] >= onset_day
                    for s in signals
                )
            if day < scenario.onset:
                continue
            observations += 1
            if alarm:
                alarms += 1
                if first_alarm is None:
                    first_alarm = day - scenario.onset
            if first_correct is None and supported_lower:
                first_correct = day - scenario.onset
    return first_alarm, first_correct, observations, alarms


def detect_with(
    series: list[tuple[date, float]], estimator: str, guard_factor: float = 1.0
) -> list[brain._Signal]:
    with patch.object(brain, "_lag1_autocorr", ESTIMATORS[estimator]):
        signals = detector(series)
    if estimator == "guarded_prefix" and guard_factor > 1.0:
        for signal in signals:
            if signal.pvalue is not None:
                signal.pvalue = min(1.0, signal.pvalue * guard_factor)
                signal.detail["p_value"] = round(signal.pvalue, 6)
    return signals


def wilson_upper(events: int, count: int) -> float:
    z = 1.96
    fraction = events / count
    variance = fraction * (1.0 - fraction) / count
    return (fraction + z**2 / (2 * count) + z * math.sqrt(variance + z**2 / (4 * count**2))) / (
        1.0 + z**2 / count
    )


def evaluate(task: tuple[Scenario, str, str, int, tuple[str, ...], float]) -> dict:
    scenario, stage, cohort, users, estimators, guard_factor = task
    results: dict[str, list[tuple[int | None, int | None, int, int]]] = {
        estimator: [] for estimator in estimators
    }
    for user in range(users):
        entries = generate(scenario, SEEDS[cohort] + 4 * user)
        for estimator in estimators:
            results[estimator].append(trial(scenario, stage, estimator, entries, guard_factor))
    summary = {}
    for estimator, records in results.items():
        first_days = [correct for _, correct, _, _ in records if correct is not None]
        excess = sum(
            alarm is not None and old_alarm is None
            for (alarm, _, _, _), (old_alarm, _, _, _) in zip(
                records, results["current"], strict=True
            )
        )
        prevented = sum(
            alarm is None and old_alarm is not None
            for (alarm, _, _, _), (old_alarm, _, _, _) in zip(
                records, results["current"], strict=True
            )
        )
        summary[estimator] = {
            "users_with_alarm": sum(record[0] is not None for record in records),
            "users_with_lower_alarm": len(first_days),
            "median_lower_delay_days": median(first_days) if first_days else None,
            "recomputes": sum(record[2] for record in records),
            "recomputes_with_alarm": sum(record[3] for record in records),
            "new_alarm_users": excess,
            "prevented_alarm_users": prevented,
            "new_alarm_users_wilson95_upper_fraction": wilson_upper(excess, users),
        }
    return {"scenario": asdict(scenario), "users": users, "results": summary}


def collect_guard_scores(task: tuple[Process, str, int]) -> tuple[str, list[tuple[float, float]]]:
    process, cohort, count = task
    scenario = Scenario(process, 0.0)
    pairs = []
    for user in range(count):
        entries = generate(scenario, SEEDS[cohort] + 4 * user)
        daily = {e.entry_date: e.sentiment for e in entries if e.sentiment is not None}
        best = {"current": 1.0, "guarded_prefix": 1.0}
        for offset in range(0, scenario.horizon, process.cadence):
            until = START + timedelta(days=scenario.onset + offset)
            series = sorted((day, value) for day, value in daily.items() if day <= until)
            if len(series) < 30:
                continue
            for estimator in best:
                for signal in detect_with(series, estimator):
                    if signal.gate_ok and signal.pvalue is not None:
                        best[estimator] = min(best[estimator], signal.pvalue)
        pairs.append((best["current"], best["guarded_prefix"]))
    return process.name, pairs


def check_guard(scores: dict[str, list[tuple[float, float]]], factor: float) -> dict:
    cutoffs = []
    all_pass = True
    for cutoff in GUARD_CUTOFFS:
        cells = {}
        deltas = []
        for name, pairs in scores.items():
            count = len(pairs)
            shipped = sum(old <= cutoff for old, _ in pairs)
            guarded = sum(new * factor <= cutoff for _, new in pairs)
            new_only = sum(old > cutoff and new * factor <= cutoff for old, new in pairs)
            upper = wilson_upper(new_only, count)
            all_pass &= upper <= 0.01
            deltas.append((guarded - shipped) / count)
            cells[name] = {
                "users": count,
                "current_alarm_users": shipped,
                "guarded_alarm_users": guarded,
                "new_alarm_users": new_only,
                "new_alarm_users_wilson95_upper_fraction": upper,
            }
        average_delta = math.fsum(deltas) / len(deltas)
        all_pass &= average_delta <= 0.0
        cutoffs.append(
            {"cutoff": cutoff, "equal_weighted_net_delta": average_delta, "cells": cells}
        )
    return {"pass": all_pass, "guard_factor": factor, "cutoffs": cutoffs}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--stage", choices=("chart", "pipeline", "guard-fit", "guard-check"), required=True
    )
    parser.add_argument("--cohort", choices=SEEDS, required=True)
    parser.add_argument("--users", type=int, required=True)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--process", choices=[entry.name for entry in PROCESSES])
    parser.add_argument("--estimators", nargs="+", choices=ESTIMATORS, default=INITIAL_ESTIMATORS)
    parser.add_argument("--guard-factor", type=float, default=1.0)
    args = parser.parse_args()
    if args.users < 1 or args.workers < 1 or "current" not in args.estimators:
        parser.error("use positive user and worker counts and include the current estimate")
    if not math.isfinite(args.guard_factor) or args.guard_factor < 1.0:
        parser.error("the guard factor must be finite and at least one")
    if args.stage in ("guard-fit", "guard-check"):
        if args.process is not None:
            parser.error("guard validation requires all processes")
        required_cohort = "development" if args.stage == "guard-fit" else "guard_holdout"
        if args.cohort != required_cohort:
            parser.error(f"{args.stage} uses the {required_cohort} cohort")
        score_tasks = [(process, args.cohort, args.users) for process in PROCESSES]
        with ProcessPoolExecutor(max_workers=args.workers) as executor:
            scores = dict(executor.map(collect_guard_scores, score_tasks))
        factors = GUARD_GRID if args.stage == "guard-fit" else (args.guard_factor,)
        results = [check_guard(scores, factor) for factor in factors]
        selected = next((result for result in results if result["pass"]), None)
        report = {
            "stage": args.stage,
            "cohort": args.cohort,
            "seed": SEEDS[args.cohort],
            "tested_factors": factors,
            "selected": selected,
            "results": results,
        }
        print(json.dumps(report, sort_keys=True))
        return
    scenarios = [
        item for item in possible_scenarios(args.stage) if args.process in (None, item.process.name)
    ]
    if not scenarios:
        parser.error("that process is unavailable for the requested stage")
    estimators = tuple(dict.fromkeys(args.estimators))
    study_tasks = [
        (item, args.stage, args.cohort, args.users, estimators, args.guard_factor)
        for item in scenarios
    ]
    with ProcessPoolExecutor(max_workers=args.workers) as executor:
        for result in executor.map(evaluate, study_tasks):
            row = {
                "stage": args.stage,
                "cohort": args.cohort,
                "seed": SEEDS[args.cohort],
                "guard_factor": args.guard_factor,
                **result,
            }
            print(json.dumps(row, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
