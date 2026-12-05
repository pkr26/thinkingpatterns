"""Detect patterns against the journal writer's own baseline. The engine derives signals
from writing dates, text and explicit tags, controls for repeated statistical tests,
and tracks evidence across recomputes. update is deterministic for a given state,
entry set and date. The caller encrypts the returned state. See docs/research.md for
the methods and references.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from . import crisis, phrases as phrase_miner, statsig
from .patterns import DAY_NAMES, SENTENCE_RE, WORD_RE, JournalEntry, Pattern

STATE_VERSION = 2

# --- analysis window ---------------------------------------------------------
WINDOW_DAYS = 180
MAX_WINDOW_ENTRIES = 4_000
MAX_SENTENCES_PER_ENTRY = 40
MAX_WINDOW_SENTENCES = 4_000
MIN_SENTENCE_TOKENS = 4

# --- evidence model ----------------------------------------------------------
HALF_LIFE_DAYS = 45.0  # recent mentions outweigh old ones; the brain forgets
EVIDENCE_FULL = 8.0  # decayed mentions that saturate strength
STRONG_EVIDENCE = 10  # occurrences that may surface on first qualification

# Statistical claim kinds vs direct-measurement kinds. A statistical claim
# ("work days read lower", "mood carries over more than usual") can fluke
# through the gates on pure noise — measured: ~half of pure-noise corpora
# surfaced at least one such card when a single strong qualification was
# enough. These kinds therefore surface only after re-qualifying on >= 2
# DISTINCT recompute days (the replication gate, enforced in
# _merge_lifecycle). Direct-measurement kinds (recurring_phrase, rumination,
# topic presence) REPORT what is literally in the text — a repeated sentence
# is there or it isn't, no null hypothesis to fluke past — so they keep
# first-qualification surfacing at STRONG_EVIDENCE. The asymmetry is
# deliberate: replication discipline applies to inference, not to counting.
STATISTICAL_KINDS = frozenset(
    {
        "temporal",
        "mood_correlation",
        "link",
        "inertia",
        "instability",
        "mood_shift",
        # Statistical findings need independent confirmation before they can surface as
        # cards.
        "cadence",
        "avoidance",
        "energy_inertia",
        "pa_inertia",
        "na_inertia",
        "energy_mood_coupling",
        "sense_making",
        "activity_diversity",
    }
)

# Date-based claims need new observations. Window statistics need enough elapsed time for
# the windows to sample different data.
EVIDENCE_DATE_KINDS = frozenset(
    {
        "temporal",
        "mood_correlation",
        "link",
        "avoidance",
        "sense_making",
        "activity_diversity",
        "topic",
    }
)
WINDOW_STAT_KINDS = frozenset(
    {
        "inertia",
        "instability",
        "mood_shift",
        "cadence",
        "energy_inertia",
        "pa_inertia",
        "na_inertia",
        "energy_mood_coupling",
    }
)
REPLICATION_MIN_SPREAD_DAYS = 2

# Separate window-based confirmations far enough that the two EWMA windows do not merely
# repeat the same excursion.
WINDOW_STAT_REPLICATION_MIN_SPREAD_DAYS = 7

# Keep unrecognized stored pattern kinds out of the promotion lifecycle.
KNOWN_PATTERN_KINDS: frozenset[str] = (
    STATISTICAL_KINDS
    | EVIDENCE_DATE_KINDS
    | WINDOW_STAT_KINDS
    | {"topic", "rumination", "recurring_phrase"}
)


def _is_statistical(kind: str, detail: dict[str, Any]) -> bool:
    """Return whether this finding needs statistical replication, including rising topic
    trends.
    """
    if kind in STATISTICAL_KINDS:
        return True
    return kind == "topic" and detail.get("trend") == "rising"


# --- statistical gates -------------------------------------------------------
ALPHA = 0.05
TEMPORAL_MIN_N = 8
TEMPORAL_MIN_DAY_K = 4  # per-weekday floor before a weekday is tested at all
TEMPORAL_MIN_FRACTION = 0.35
# Narrow a weekday to a time of day only when enough entries report a dominant writing
# window.
TEMPORAL_MIN_TOD_N = 3
TEMPORAL_MIN_TOD_FRACTION = 0.7
# A word in ~every entry is journaling boilerplate ("unique day", "ordinary
# notes"), not a life topic — presence claims are capped from above too.
TOPIC_PRESENCE_MAX_SHARE = 0.95
MOOD_MIN_PER_SIDE = 8
MOOD_MIN_DELTA = 0.2
MOOD_MIN_EFFECT = 0.5  # Cohen's d
MOOD_SD_FLOOR = 0.05  # lexicon mood always carries at least this measurement noise
LINK_MIN_PER_SIDE = 8  # lagged day-after links: transitions per side
LINK_MAX_GAP_DAYS = 2  # "next day" survives a one-day skip in journaling
# Use day-after phrasing only when one-day gaps dominate the measured exposures.
LINK_DAY_AFTER_SHARE = 0.70
PHRASE_MIN_OCCURRENCES = 3
PHRASE_MIN_SPAN_DAYS = 7
PHRASE_MIN_DISTINCT_DAYS = 3

# --- within-person baseline (Bolger & Laurenceau 2013) -------------------------
BASELINE_HALF_WINDOW = 7  # personal baseline = +/- this many days around a day
BASELINE_MIN_NEIGHBORS = 4  # neighbors required before the day itself is excluded

# --- mood dynamics (Kuppens 2010; Houben 2015) ---------------------------------
INERTIA_MIN_PAIRS = 10  # consecutive-day pairs per window to trust r1
INERTIA_RECENT_MIN = 0.45  # recent carryover correlation strong enough to mention
INERTIA_DELTA = 0.25  # ... and risen by this much vs the earlier window
INERTIA_RECENT_DAYS = 28
INSTABILITY_MIN_DAYS = 10
INSTABILITY_RECENT_DAYS = 28
INSTABILITY_SD_FLOOR = 0.12
INSTABILITY_RATIO = 1.6  # recent spread vs earlier spread

# --- rumination (Ehring & Watkins 2008; Al-Mosaiwi & Johnstone 2018) -----------
RUMINATION_NEGATIVITY_MAX = -0.30  # cluster mean sentiment at or below → a worry
RUMINATION_MIN_NEGATORS = 2  # ... or non-positive + negation-heavy phrasing

# --- mood trajectory (EWMA control chart, Smit/Schat/Ceulemans 2023) -----------
MOOD_SHIFT_MIN_DAYS = 21
MOOD_SHIFT_BASELINE_MIN = 10
MOOD_SHIFT_LAMBDA = 0.18  # inside the validated 0.05–0.25 band
# This limit multiplier is calibrated for the five-point EWMA run rule on autocorrelated
# daily observations.
MOOD_SHIFT_LIMIT = 3.1
MOOD_SHIFT_TAIL = 5  # most recent EWMA points inspected
MOOD_SHIFT_RUN = 3  # beyond-limit points required in the tail
MOOD_SHIFT_MIN_SHIFT = 0.15
MOOD_SHIFT_SIGMA_FLOOR = 0.05

# The calibrated run-rule alarm probability the mood_shift detector reports
# into the Benjamini-Hochberg family (item 2): P(the exact alarm rule fires
# on one recompute | null), measured by the same one-off simulation that
# set MOOD_SHIFT_LIMIT (100,000 replications per cell, L=3.1, seed 20260926).
# Rows: phi_hat 0.0/0.2/0.4/0.6/0.8. Columns: total charted days
# n = 21/40/90/180 (n_tail = n - baseline quarter; every eligible chart has
# n >= 21 so the scanned tail is always >= 5 points and the last-5 window is
# fully populated — the table needs no small-tail branch). Monotone in phi
# by construction; the n=180 row was isotonic-maxed at fit time (the raw
# phi=0 cell 0.00222 exceeded the phi=0.2 cell 0.00183 — Monte Carlo noise,
# reconciled to the running max so the interpolator can never decrease as
# autocorrelation rises).
_MOOD_SHIFT_ALARM_TABLE: tuple[tuple[float, ...], ...] = (
    (0.02272, 0.03439, 0.00689, 0.00222),
    (0.02451, 0.03635, 0.00766, 0.00222),
    (0.02909, 0.04083, 0.00896, 0.00224),
    (0.03285, 0.05212, 0.01199, 0.00295),
    (0.03460, 0.07566, 0.01889, 0.00366),
)
_MOOD_SHIFT_ALARM_PHIS = (0.0, 0.2, 0.4, 0.6, 0.8)
_MOOD_SHIFT_ALARM_NS = (21, 40, 90, 180)
# Ceiling for phi_hat > 0.8 (linear extrapolation from the 0.6-0.8 slope,
# capped): near the phi clamp the inflation cap [1,16] bites and measured
# rates jump (phi=0.95, n=40: 0.21), so the extrapolation is capped at a
# deliberately conservative 0.25 — overstating p only suppresses a claim.
_MOOD_SHIFT_ALARM_MAX = 0.25
# Magnitude conditioning, same one-off simulation: among null alarms that
# FIRED, the fraction whose triggering EWMA point lay at least z beyond the
# limit (columns = the same n grid; each cell is the max over the phi grid,
# so the factor is conservative in phi).
#   p_alarm = table(phi_hat, n) * S(n, z_obs)
# is then P0(alarm AND |z_last| >= z_obs) — a valid selection-adjusted
# p-value for the OBSERVED alarm: the joint event implies the alarm (the
# table bounds it) and implies the excursion (the marginal-conditional
# product bounds it), so the product of the calibrated marginal with the
# calibrated conditional is the calibrated joint. Without this factor
# every alarm would report the unconditional ~0.2-7.6% rate and an honest
# 9-sigma sustained decline could never top a Benjamini-Hochberg family —
# "reasonable detection power" (the review's own requirement for L) means
# the p must fall with the excursion's magnitude. A barely-clearing alarm
# (z_obs ~= L) still reports ~= the unconditional rate: conservative
# exactly where the review wanted conservatism. For z > 6 the factor
# continues along the normal tail ratio erfc(z/sqrt2)/erfc(6/sqrt2) —
# the correct asymptotic shape, and a shrink-only continuation.
_MOOD_SHIFT_ALARM_ZS = (3.1, 3.3, 3.5, 4.0, 4.5, 5.0, 6.0)
_MOOD_SHIFT_ALARM_S: tuple[tuple[float, ...], ...] = (
    (1.000, 0.917, 0.813, 0.554, 0.358, 0.219, 0.084),
    (1.000, 0.897, 0.786, 0.543, 0.353, 0.229, 0.105),
    (1.000, 0.820, 0.667, 0.324, 0.157, 0.074, 0.016),
    (1.000, 0.797, 0.612, 0.224, 0.094, 0.029, 0.008),
)
_MOOD_SHIFT_P_FLOOR = 1e-12

# Use a conservative autocorrelation estimate for the probability lookup. The estimate that
# sets control limits is deliberately shrunk.
_MOOD_SHIFT_PHI_EFF_K = 2.0
_MOOD_SHIFT_PHI_EFF_MAX = 0.99


def _ewma_alarm_probability(phi_hat: float, n_points: int, z_obs: float) -> float:
    """Interpolate the calibrated null alarm probability for the chart length and
    autocorrelation. Clamp inputs to the calibration grid.
    """
    phis, ns = _MOOD_SHIFT_ALARM_PHIS, _MOOD_SHIFT_ALARM_NS
    table = _MOOD_SHIFT_ALARM_TABLE
    # --- phi side: collapse the 5 rows into one interpolated row of 4.
    if phi_hat <= phis[0]:
        row: list[float] = list(table[0])
    else:
        hi = next((i for i in range(1, len(phis)) if phi_hat <= phis[i]), len(phis))
        if hi < len(phis):
            lo = hi - 1
            w = _interp_fraction(phis[lo], phis[hi], phi_hat)
            row = [table[lo][col] + w * (table[hi][col] - table[lo][col]) for col in range(len(ns))]
        else:
            # Beyond the last knot: extrapolate each column along its own
            # 0.6->0.8 slope (rates keep rising with phi), then cap.
            over = (phi_hat - phis[-1]) / (phis[-1] - phis[-2])
            row = [
                min(
                    _MOOD_SHIFT_ALARM_MAX,
                    table[-1][col] + over * (table[-1][col] - table[-2][col]),
                )
                for col in range(len(ns))
            ]
    # --- n side: interpolate along the collapsed row (clamped to the grid).
    n = max(ns[0], min(ns[-1], n_points))
    j = max(i for i in range(len(ns) - 1) if n >= ns[i])
    wn = _interp_fraction(ns[j], ns[j + 1], n)
    marginal = row[j] + wn * (row[j + 1] - row[j])
    # --- magnitude conditioning: interpolate S over z on the same n grid
    # (s_table is indexed [n_row][z_column]; j/wn carry the n position).
    zs, s_table = _MOOD_SHIFT_ALARM_ZS, _MOOD_SHIFT_ALARM_S
    if z_obs <= zs[0]:
        factor = 1.0
    elif z_obs >= zs[-1]:
        s6 = s_table[j][-1] + wn * (s_table[j + 1][-1] - s_table[j][-1])
        ratio = math.erfc(z_obs / math.sqrt(2.0)) / math.erfc(zs[-1] / math.sqrt(2.0))
        factor = s6 * min(1.0, ratio)
    else:
        zk = max(k for k in range(len(zs) - 1) if z_obs >= zs[k])
        wz = _interp_fraction(zs[zk], zs[zk + 1], z_obs)
        s_lo = s_table[j][zk] + wn * (s_table[j + 1][zk] - s_table[j][zk])
        s_hi = s_table[j][zk + 1] + wn * (s_table[j + 1][zk + 1] - s_table[j][zk + 1])
        factor = s_lo + wz * (s_hi - s_lo)
    return max(_MOOD_SHIFT_P_FLOOR, min(_MOOD_SHIFT_ALARM_MAX, marginal * factor))


def _interp_fraction(lo: float, hi: float, value: float) -> float:
    """The fraction of the way from lo to hi that value sits (0..1)."""
    if hi <= lo:
        return 0.0
    return (value - lo) / (hi - lo)


# Once a stored mood shift's evidence is this many days old, the EWMA
# baseline re-anchors PAST it (see _mood_reanchor_day): a stable,
# months-old improvement must not keep qualifying cards whose copy says
# "lately" — statistically true, conversationally false.
MOOD_SHIFT_REANCHOR_DAYS = 21

# --- lifecycle ---------------------------------------------------------------
GRACE_DAYS = 7  # unqualified days before active → fading
ARCHIVE_DAYS = 45  # unqualified days before fading → archived
DROP_DAYS = 90  # archived patterns are dropped after this
PROMOTE_AGE_DAYS = 7  # candidate → emerging by age without re-qualification
CONFIRM_AGE_DAYS = 21  # emerging → confirmed by age

# For languages without a supported text lexicon, keep explicit mood tags and skip
# unsupported text-derived claims.
LANGUAGE_MIN_TOKENS = 50  # too little text to judge a language honestly
LANGUAGE_HIT_FLOOR = 0.10  # ~10% recognized = English with names/slang;
# Latin-script non-English prose lands ~2-5%
LANGUAGE_LATIN_SHARE_FLOOR = 0.5  # text scoring needs a majority of tokenizable letters


def _analysis_language(tokens: list[str], latin_letters: int, letters: int, has_text: bool) -> str:
    """Conservative EN/ES eligibility, including letters WORD_RE cannot tokenize.

    This is a coverage gate, not general language identification. A supported
    quotation inside predominantly unsupported-script prose cannot enable text
    scoring. Emoji/numbers/punctuation are not letters in this denominator.
    """
    if not has_text:
        return "en"
    if not letters or latin_letters / letters <= LANGUAGE_LATIN_SHARE_FLOOR:
        return "other"
    scored = [token for token in tokens if len(token) >= 3]
    if not scored:
        return "other"
    en_share = sum(token in _KNOWN_TOKENS for token in scored) / len(scored)
    es_share = sum(token in _KNOWN_TOKENS_ES for token in scored) / len(scored)
    if es_share >= LANGUAGE_HIT_FLOOR and es_share > en_share:
        return "es"
    return "en" if en_share >= LANGUAGE_HIT_FLOOR else "other"


# --- store bounds --------------------------------------------------------------
HISTORY_DAYS = 90
EVIDENCE_DATES_CAP = 60
QUALIFICATION_DAYS_CAP = 60
MAX_STORED_PATTERNS = 200
MAX_SURFACED = 20
NEW_PATTERN_WINDOW_DAYS = 7
# Muted patterns remain available after visible cards and cannot contribute a question.
MUTED_STORED_CAP = 100
MUTED_SURFACED_CAP = 10

ACTIVE_STATES = ("candidate", "emerging", "confirmed")
SURFACED_STATES = ("emerging", "confirmed", "fading")
STATE_RANK = {"confirmed": 0, "emerging": 1, "fading": 2}

# --- lexicon (superset of v1: explicit variants + light stemming) ---------------
THEME_LEXICON: dict[str, tuple[str, ...]] = {
    "work": (
        "work",
        "job",
        "boss",
        "deadline",
        "meeting",
        "office",
        "project",
        "client",
        "interview",
        "presentation",
        "colleague",
        "shift",
        "overtime",
        "career",
        "manager",
        "commute",
        "workload",
        "email",
        "promotion",
        "layoff",
        "understaffed",
        "burnout",
    ),
    "sleep": (
        "sleep",
        "insomnia",
        "tired",
        "exhausted",
        "nightmare",
        "restless",
        "fatigue",
        "nap",
        "awake",
        "bed",
        "sleepy",
        "asleep",
        "wake",
        "bedtime",
        "dream",
        "sleepless",
    ),
    "social": (
        "friend",
        "party",
        "social",
        "lonely",
        "alone",
        "gathered",
        "hangout",
        "hang",
        "gather",
        "isolated",
        "isolation",
        "company",
        "meetup",
        "connected",
        "connection",
    ),
    "family": (
        "family",
        "mom",
        "dad",
        "mother",
        "father",
        "sister",
        "brother",
        "parents",
        "partner",
        "wife",
        "husband",
        "kids",
        "home",
        "son",
        "daughter",
        "grandma",
        "grandpa",
        "grandmother",
        "grandfather",
        "uncle",
        "aunt",
        "cousin",
        "marriage",
        "divorce",
        "baby",
        "toddler",
    ),
    "health": (
        "health",
        "gym",
        "exercise",
        "workout",
        "run",
        "sick",
        "ill",
        "doctor",
        "headache",
        "pain",
        "walk",
        "yoga",
        "stretch",
        "medicine",
        "meds",
        "migraine",
        "injury",
        "dentist",
        "therapy",
    ),
    "money": (
        "money",
        "bills",
        "rent",
        "debt",
        "salary",
        "budget",
        "expensive",
        "broke",
        "afford",
        "save",
        "loan",
        "credit",
        "paycheck",
        "tax",
        "overdraft",
        "insurance",
        "cheap",
    ),
    "study": (
        "school",
        "exam",
        "study",
        "class",
        "college",
        "university",
        "homework",
        "assignment",
        "test",
        "quiz",
        "lecture",
        "semester",
        "thesis",
        "dissertation",
        "revision",
        "teacher",
        "professor",
        "grade",
        "fail",
    ),
    "food": (
        "eat",
        "food",
        "meal",
        "cook",
        "appetite",
        "hungry",
        "breakfast",
        "lunch",
        "dinner",
        "snack",
        "coffee",
        "tea",
        "sugar",
        "junk",
        "takeaway",
        "restaurant",
    ),
    "weather": (
        "rain",
        "rainy",
        "cold",
        "grey",
        "gray",
        "sunny",
        "storm",
        "winter",
        "summer",
        "weather",
        "fog",
        "foggy",
        "heat",
        "humid",
        "wind",
        "windy",
        "snow",
        "snowy",
        "drizzle",
        "freezing",
        "cloud",
        "cloudy",
        "autumn",
    ),
}
THEME_WORDS: dict[str, str] = {
    word: theme for theme, words in THEME_LEXICON.items() for word in words
}

# Spanish journals use the same canonical theme names with Spanish vocabulary.
THEME_LEXICON_ES: dict[str, tuple[str, ...]] = {
    "work": (
        "trabajo",
        "trabajos",
        "empleo",
        "jefe",
        "jefa",
        "oficina",
        "reunion",
        "reuniones",
        "proyecto",
        "proyectos",
        "cliente",
        "clientes",
        "entrevista",
        "presentacion",
        "colega",
        "turno",
        "jornada",
        "gerente",
        "correo",
        "ascenso",
        "despido",
        "nomina",
        "curro",
        "sobrecarga",
    ),
    "sleep": (
        "sueno",
        "suenos",
        "dormir",
        "duermo",
        "dormi",
        "insomnio",
        "desvelo",
        "desvelado",
        "pesadilla",
        "pesadillas",
        "cama",
        "siesta",
        "descanso",
        "descansar",
        "despertar",
        "desperte",
        "cansancio",
        "cansado",
        "cansada",
        "agotado",
        "agotada",
        "fatiga",
    ),
    "social": (
        "amigo",
        "amiga",
        "amigos",
        "amigas",
        "fiesta",
        "fiestas",
        "social",
        "soledad",
        "aislado",
        "aislamiento",
        "compania",
        "companero",
        "conocer",
        "conocidos",
    ),
    "family": (
        "familia",
        "mama",
        "papa",
        "madre",
        "padre",
        "hermano",
        "hermana",
        "padres",
        "pareja",
        "esposa",
        "marido",
        "esposo",
        "hijo",
        "hija",
        "hijos",
        "hijas",
        "casa",
        "abuela",
        "abuelo",
        "tio",
        "tia",
        "primo",
        "prima",
        "boda",
        "divorcio",
        "bebe",
        "nino",
        "nina",
    ),
    "health": (
        "salud",
        "gimnasio",
        "ejercicio",
        "entrenamiento",
        "entrenar",
        "correr",
        "enfermo",
        "enferma",
        "enfermedad",
        "medico",
        "doctor",
        "doctora",
        "dolor",
        "dolores",
        "caminar",
        "paseo",
        "yoga",
        "medicina",
        "medicamento",
        "migrana",
        "lesion",
        "dentista",
        "terapia",
        "terapeuta",
        "gripe",
        "resfriado",
    ),
    "money": (
        "dinero",
        "factura",
        "facturas",
        "alquiler",
        "deuda",
        "deudas",
        "sueldo",
        "salario",
        "presupuesto",
        "caro",
        "caros",
        "carisimo",
        "carisima",
        "arruinado",
        "ahorro",
        "ahorros",
        "hipoteca",
        "prestamo",
        "banco",
        "gasto",
        "gastos",
        "impuesto",
        "impuestos",
        "bancarrota",
    ),
    "study": (
        "estudio",
        "estudios",
        "estudiar",
        "examen",
        "examenes",
        "clase",
        "clases",
        "universidad",
        "escuela",
        "colegio",
        "instituto",
        "deberes",
        "tarea",
        "tareas",
        "apuntes",
        "profesor",
        "profesora",
        "estudiante",
        "lectura",
        "leer",
        "aprender",
        "tesis",
        "master",
        "doctorado",
        "repaso",
        "repasar",
        "biblioteca",
    ),
    "food": (
        "comida",
        "comidas",
        "comer",
        "comi",
        "cena",
        "cenar",
        "desayuno",
        "almuerzo",
        "merienda",
        "hambre",
        "apetito",
        "antojo",
        "antojos",
        "cocinar",
        "receta",
        "recetas",
        "restaurante",
        "dieta",
        "azucar",
        "cafe",
        "postre",
        "postres",
        "dulce",
        "dulces",
        "chocolate",
        "pizza",
        "verduras",
        "fruta",
        "frutas",
        "carne",
        "pescado",
        "pan",
        "alcohol",
        "cerveza",
        "vino",
    ),
    "weather": (
        "lluvia",
        "llueve",
        "llovio",
        "soleado",
        "sol",
        "calor",
        "frio",
        "fria",
        "nieve",
        "nevar",
        "nevando",
        "viento",
        "ventoso",
        "tormenta",
        "tormentas",
        "humedo",
        "humedad",
        "nublado",
        "nube",
        "nubes",
        "niebla",
        "llovizna",
        "primavera",
        "verano",
        "otono",
        "invierno",
    ),
}
THEME_WORDS_ES: dict[str, str] = {
    word: theme for theme, words in THEME_LEXICON_ES.items() for word in words
}

# Use VADER-style graded valence on its native range. Journal-specific overrides take
# precedence over dictionary values.
from .sentiment_lexicon import EMOJI_VALENCES, VADER_BASE  # noqa: E402

# English and Spanish scoring resolve shared vocabulary in the detected language.
from .sentiment_lexicon_es import (  # noqa: E402
    ABSOLUTIST_WORDS_ES,
    BUT_WORDS_ES,
    INTENSIFIERS_ES,
    LANGUAGE_FUNCTION_WORDS_ES,
    NEGATORS_ES,
    SENSE_WORDS_ES,
    VADER_BASE_ES,
)

CURATED_SENTIMENT: dict[str, float] = {
    # positive — mild
    "okay": 0.9,
    "ok": 0.9,
    "alright": 0.9,
    "fine": 0.8,
    "decent": 1.1,
    "calm": 1.5,
    "quiet": 0.6,
    "settled": 1.2,
    "steady": 1.0,
    "neutral": 0.0,
    "pleasant": 1.9,
    "mild": 0.4,
    "gentle": 1.1,
    "easy": 1.0,
    "simple": 0.6,
    "comfortable": 1.6,
    "content": 1.9,
    "peaceful": 2.2,
    "relieved": 1.9,
    "rested": 1.8,
    "refreshed": 2.0,
    "grounded": 1.6,
    "balanced": 1.3,
    "accepted": 1.2,
    "safe": 1.6,
    "secure": 1.5,
    "warm": 1.4,
    "cozy": 1.8,
    "soft": 0.7,
    "lighter": 1.4,
    "bright": 1.5,
    "clear": 0.9,
    # positive — moderate
    "good": 1.9,
    "nice": 1.5,
    "better": 1.7,
    "improved": 1.6,
    "happy": 3.0,
    "glad": 2.2,
    "joy": 2.8,
    "joyful": 2.9,
    "cheerful": 2.4,
    "smiled": 2.3,
    "smile": 2.3,
    "laugh": 2.4,
    "laughed": 2.4,
    "fun": 2.3,
    "playful": 2.0,
    "enjoy": 2.1,
    "enjoyed": 2.2,
    "love": 3.2,
    "loved": 2.9,
    "liked": 1.8,
    "hope": 2.0,
    "hopeful": 2.3,
    "optimistic": 2.2,
    "excited": 2.8,
    "eager": 2.0,
    "curious": 1.5,
    "interested": 1.2,
    "engaged": 1.5,
    "motivated": 2.3,
    "productive": 1.9,
    "proud": 2.6,
    "accomplished": 2.3,
    "confident": 2.4,
    "capable": 1.9,
    "strong": 1.8,
    "energetic": 2.4,
    "active": 1.3,
    "alive": 1.9,
    "grateful": 2.8,
    "thankful": 2.8,
    "appreciate": 2.2,
    "blessed": 2.5,
    "lucky": 1.8,
    "amused": 1.8,
    "connected": 1.8,
    "supported": 2.0,
    "understood": 1.8,
    "heard": 1.4,
    "relaxed": 1.9,
    "helpful": 1.6,
    "generous": 1.8,
    "creative": 1.7,
    "progress": 1.5,
    "win": 1.9,
    "won": 1.9,
    # positive — strong
    "great": 3.1,
    "wonderful": 3.2,
    "amazing": 3.3,
    "awesome": 3.3,
    "fantastic": 3.4,
    "excellent": 3.1,
    "beautiful": 2.9,
    "delight": 2.8,
    "delighted": 2.9,
    "thrilled": 3.1,
    "ecstatic": 3.5,
    "bliss": 3.2,
    "perfect": 2.9,
    "incredible": 2.9,
    "phenomenal": 3.0,
    # negative — mild
    "bad": -1.9,
    "meh": -0.9,
    "off": -0.8,
    # At -1.3 the particle sense
    # ("took it down", "wrote it down", "calmed down") scored a whole
    # cluster past the -0.30 rumination bar on its own — a chore journal
    # surfaced as a "repeated worry". VADER's own weight for the
    # affective sense is -0.153 (x4 scale = -0.6): "feeling down" stays
    # mildly negative, "down" as direction no longer carries a cluster.
    "down": -0.6,
    "low": -1.2,
    "flat": -0.8,
    "dull": -1.1,
    "bored": -1.2,
    "tired": -1.7,
    "sleepy": -1.0,
    "slow": -0.7,
    "heavy": -1.3,
    "grey": -0.6,
    "gray": -0.6,
    "bleak": -1.9,
    "gloomy": -1.8,
    "mehh": -1.0,
    # Treat "stop" as neutral so the negation in "can't stop" cannot turn a persistent
    # negative state into a positive one.
    "stop": 0.0,
    "awkward": -1.3,
    "annoyed": -1.7,
    "irritated": -1.8,
    "frustrated": -2.0,
    "uneasy": -1.6,
    "tense": -1.7,
    "restless": -1.5,
    "unsettled": -1.6,
    "wary": -1.4,
    "skeptical": -1.0,
    "disappointed": -2.1,
    "underwhelmed": -1.4,
    "inconvenient": -1.2,
    "guilty": -2.1,
    "ashamed": -2.5,
    "embarrassed": -2.0,
    "regret": -2.0,
    "lonely": -2.4,
    "alone": -1.4,
    "isolated": -2.2,
    "disconnected": -1.8,
    "unhappy": -2.2,
    "dissatisfied": -1.8,
    "stuck": -2.0,
    "trapped": -2.4,
    "hollow": -2.0,
    "empty": -2.1,
    "numb": -2.3,
    "distant": -1.4,
    "withdrawn": -1.9,
    # negative — moderate
    "sad": -2.5,
    "downcast": -2.3,
    "sorrow": -2.6,
    "grief": -2.9,
    "grieving": -2.9,
    "hurt": -2.3,
    "aching": -2.0,
    "cry": -2.2,
    "cried": -2.4,
    "crying": -2.4,
    "tears": -2.2,
    "weep": -2.4,
    "miss": -1.5,
    "loss": -2.2,
    "anxious": -2.7,
    "anxiety": -2.6,
    "nervous": -2.0,
    "worry": -2.1,
    "worried": -2.3,
    "stress": -2.0,
    "stressed": -2.4,
    "pressured": -2.1,
    "overloaded": -2.3,
    "overwhelmed": -2.9,
    "swamped": -2.1,
    "angry": -2.7,
    "anger": -2.6,
    "mad": -2.2,
    "upset": -2.3,
    "bitter": -2.1,
    "resentment": -2.3,
    "resentful": -2.2,
    "hate": -2.8,
    "dislike": -1.7,
    "afraid": -2.5,
    "scared": -2.5,
    "fear": -2.5,
    "fearful": -2.4,
    "dread": -2.6,
    "panic": -3.0,
    "panicky": -2.9,
    "hopeless": -3.3,
    "helpless": -3.0,
    "worthless": -3.4,
    "useless": -3.1,
    "failure": -2.9,
    "failed": -2.6,
    "failing": -2.7,
    "miserable": -2.9,
    "awful": -3.0,
    "terrible": -3.1,
    "horrible": -3.1,
    "worse": -2.3,
    "worst": -3.0,
    "exhausted": -2.8,
    "drained": -2.7,
    "burnt": -2.4,
    "burnout": -2.6,
    "fatigue": -2.2,
    "insomnia": -2.6,
    "nightmare": -2.8,
    "draining": -2.0,
    "hazy": -1.1,
    "foggy": -1.2,
    "scattered": -1.5,
    "distracted": -1.4,
    "overthinking": -2.1,
    "spiraling": -2.7,
    "ruminate": -1.9,
    "ruminating": -2.0,
    "migraine": -2.2,
    "headache": -1.9,
    "sick": -1.9,
    "ill": -1.9,
    "pain": -2.1,
    "unwell": -2.0,
    # negative — strong
    "depressed": -3.4,
    "depression": -3.2,
    "despair": -3.4,
    "devastated": -3.4,
    "heartbroken": -3.2,
    "anguish": -3.3,
    "tormented": -3.2,
    "unbearable": -3.3,
    "intolerable": -3.2,
    "disgusted": -2.6,
    "disgust": -2.5,
    "contempt": -2.4,
    "furious": -3.1,
    "rage": -3.0,
    "livid": -3.0,
    "terrified": -3.1,
    "petrified": -3.0,
    "suicidal": -3.8,
    "unreal": -1.6,
    "impossible": -2.1,
}

# The active graded lexicon: VADER breadth + curated authority.
# The ENGLISH-only lexicon: the language-DETECTION set is built from it
# (not the merged lookup), so Spanish prose cannot inflate English hits.
SENTIMENT_LEXICON_EN: dict[str, float] = {**VADER_BASE, **CURATED_SENTIMENT}


def _fold_canonicalize_lexicon(mapping: dict[str, float]) -> dict[str, float]:
    """Keep merged lexicon values consistent with their diacritic-folded lookup keys."""
    import unicodedata

    for key in [
        k
        for k in mapping
        if unicodedata.normalize("NFD", k) != k
        and "".join(c for c in unicodedata.normalize("NFD", k) if unicodedata.category(c) != "Mn")
        in mapping
    ]:
        folded = "".join(
            c for c in unicodedata.normalize("NFD", key) if unicodedata.category(c) != "Mn"
        )
        if mapping[folded] != mapping[key]:
            mapping[key] = mapping[folded]
    return mapping


# The runtime lookup: English wins every collision by merge order.
SENTIMENT_LEXICON: dict[str, float] = _fold_canonicalize_lexicon(
    {**VADER_BASE_ES, **SENTIMENT_LEXICON_EN}
)
# Resolve collisions in favor of Spanish when scoring a Spanish corpus.
SENTIMENT_LEXICON_ES: dict[str, float] = _fold_canonicalize_lexicon(
    {**SENTIMENT_LEXICON_EN, **VADER_BASE_ES}
)

# Intensifiers/downtoners (VADER booster conventions, multiplicative).
# "hardly"/"barely" are NOT downtoners: VADER treats them as negations
# ("hardly good" ≈ "not good"). Listing them here AND in NEGATORS applied
# both rules at once (0.7x booster times the -0.74 flip) — negation-only.
INTENSIFIERS: dict[str, float] = {
    "very": 1.4,
    "so": 1.2,
    "really": 1.25,
    "extremely": 1.6,
    "incredibly": 1.6,
    "absolutely": 1.6,
    "completely": 1.55,
    "totally": 1.5,
    "utterly": 1.6,
    "deeply": 1.45,
    "truly": 1.3,
    "quite": 1.15,
    "pretty": 1.15,
    "super": 1.4,
    "highly": 1.4,
    "insanely": 1.5,
    "unbelievably": 1.55,
    "slightly": 0.75,
    "somewhat": 0.8,
    "mildly": 0.75,
    "almost": 0.85,
    "little": 0.9,
}
NEGATION_SCALAR = -0.74  # VADER's damped flip: "not good" < "bad"

# Negating a strong negative describes absence of that state. A neutral contribution avoids
# assigning positive affect.
STRONG_NEGATION_ABS = 2.5
# In a phrase such as "can't stop crying", the state is ongoing. Preserve its polarity.
PERSEVERATIVE_FRAMES = frozenset({"stop", "quit", "dejar"})
BUT_WORDS_EN = frozenset({"but", "however", "although", "though", "yet"})
BUT_WORDS = BUT_WORDS_EN | BUT_WORDS_ES
INTENSIFIERS = {**INTENSIFIERS_ES, **INTENSIFIERS}

SENTIMENT_SCALE = 4.0  # max lexicon magnitude maps onto [-1, 1]

NEGATORS = frozenset(
    {
        "not",
        "no",
        "never",
        "nothing",
        "none",
        "nobody",
        "nowhere",
        "cannot",
        "can't",
        "won't",
        "don't",
        "doesn't",
        "didn't",
        "isn't",
        "aren't",
        "wasn't",
        "weren't",
        "haven't",
        "hasn't",
        "hadn't",
        "wouldn't",
        "couldn't",
        "shouldn't",
        "hardly",
        "barely",
        "rarely",
    }
)
NEGATORS_EN = NEGATORS
NEGATORS = NEGATORS_EN | NEGATORS_ES
# Scope negators to the detected language so ordinary words in the other language cannot
# invert sentiment.


def _negators_for(language: str | None) -> frozenset[str]:
    if language == "en":
        return NEGATORS_EN
    return NEGATORS


# Absolutist language (Al-Mosaiwi & Johnstone 2018): elevated in
# anxiety/depression and suicidal-ideation text; reported to the user as a
# self-reflection observation only — never as a risk score.
ABSOLUTIST_WORDS = frozenset(
    {
        "always",
        "never",
        "nothing",
        "everything",
        "everyone",
        "nobody",
        "none",
        "every",
        "must",
        "completely",
        "totally",
        "absolutely",
        "entirely",
        "constantly",
        "forever",
        "unbearable",
        "impossible",
        "unreal",
        "wholly",
        "undeniably",
    }
)
ABSOLUTIST_WORDS_EN = ABSOLUTIST_WORDS
ABSOLUTIST_WORDS = ABSOLUTIST_WORDS_EN | ABSOLUTIST_WORDS_ES

# Discover recurring topics outside the fixed theme vocabulary.
SLEEP_CHANNEL_THEME = "poor sleep"
SLEEP_MIN_RATED_NIGHTS = 10  # distinct rated nights before the split is claimable

# Use intervals between writing days to measure cadence.
AVOIDANCE_MIN_OBSERVED = 10  # theme-days with an observable next-day outcome
AVOIDANCE_MIN_SKIPS = 5
AVOIDANCE_MIN_LIFT = 0.20  # skips share must exceed base rate by this
# RHYTHM: the regularity of the journaling rhythm itself (gap spread,
# recent vs the user's earlier norm) — the same comparative shape as the
# instability detector, applied to gaps between writing days.
CADENCE_MIN_DAYS = 12  # journaling days per window half

# Repeated mid-sentence names can anchor a pattern to a particular person.
PERSON_MIN_DISTINCT_DAYS = 6
PERSON_MIN_TOTAL_MENTIONS = 8
# Bound distinct person candidates because each candidate runs through the theme detectors
# across the corpus.
PERSON_MAX_CANDIDATES = 24

TOPIC_MIN_ENTRIES = 6  # entries mentioning it before it can be tested
TOPIC_MIN_DISTINCT_DAYS = 4
TOPIC_RISING_MIN_RECENT = 5  # recent-half mentions for a rising claim
TOPIC_RISING_MIN_SHARE = 0.18  # share of recent entries it must reach
TOPIC_RISING_MIN_GAIN = 0.12  # ... above the earlier-half base rate
TOPIC_MIN_PER_HALF = 10  # entries per half before a trend is claimable
TOPIC_PRESENCE_MIN_ENTRIES = 20
TOPIC_PRESENCE_MIN_SHARE = 0.30
TOPIC_PRESENCE_MIN_DAYS = 10
# A presence claim must recur in varied context: the token FOLLOWING each
# occurrence differs across occurrences. Templated boilerplate ("another
# ordinary journal scribble…") has one follower per slot and is filtered;
# a real topic ("guitar") attaches to whatever the day contained.
TOPIC_PRESENCE_MIN_CONTEXTS = 4
# Second anti-boilerplate bar (small-vocab corpora defeat the follower bar:
# a 40-word vocabulary hands every content word enough distinct followers).
# When the run's OWN recurring-phrase clusters already cover this share of
# a candidate's evidence days, the occurrences are a repeated SENTENCE —
# the phrase detector surfaces that sentence as recurring_phrase, and a
# presence card on top would be the same measurement wearing a second hat.
TOPIC_PRESENCE_CLUSTER_COVER = 0.8
TOPIC_MAX_CANDIDATES = 12  # tested per run (by document frequency)
# Bound distinct tags across the corpus as well as tags per entry.
TAG_MAX_THEMES = 24
TOPIC_MAX_SIGNALS = 6  # surfaced per run, rising first

# Function words, auxiliaries, time/filler boilerplate and mood carriers —
# none of them can be a life topic. Deliberately broad: a false negative
# (a real topic skipped) costs little, a false positive costs trust.
TOPIC_STOPWORDS = frozenset(
    {
        # pronouns / determiners / auxiliaries / prepositions / conjunctions
        "about",
        "after",
        "again",
        "all",
        "also",
        "although",
        "always",
        "another",
        "any",
        "anyone",
        "anything",
        "are",
        "around",
        "back",
        "because",
        "been",
        "before",
        "being",
        "both",
        "but",
        "came",
        "can",
        "cannot",
        "come",
        "could",
        "did",
        "didn",
        "does",
        "doesn",
        "doing",
        "done",
        "down",
        "else",
        "even",
        "every",
        "everyone",
        "everything",
        "few",
        "for",
        "from",
        "get",
        "gets",
        "getting",
        "give",
        "gives",
        "go",
        "goes",
        "going",
        "gone",
        "got",
        "had",
        "has",
        "hasn",
        "have",
        "haven",
        "having",
        "her",
        "here",
        "hers",
        "herself",
        "him",
        "himself",
        "his",
        "how",
        "into",
        "isn",
        "itself",
        "just",
        "keep",
        "keeps",
        "kept",
        "know",
        "known",
        "knows",
        "least",
        "less",
        "let",
        "like",
        "made",
        "make",
        "makes",
        "making",
        "many",
        "more",
        "most",
        "much",
        "must",
        "myself",
        "never",
        "next",
        "none",
        "nothing",
        "now",
        "off",
        "once",
        "one",
        "only",
        "other",
        "others",
        "our",
        "ours",
        "ourselves",
        "out",
        "over",
        "own",
        "put",
        "really",
        "said",
        "same",
        "say",
        "saying",
        "says",
        "see",
        "seem",
        "seemed",
        "seems",
        "seen",
        "several",
        "shall",
        "she",
        "should",
        "since",
        "some",
        "someone",
        "something",
        "still",
        "such",
        "take",
        "takes",
        "taking",
        "tell",
        "tells",
        "than",
        "that",
        "their",
        "theirs",
        "them",
        "themselves",
        "then",
        "there",
        "these",
        "they",
        "thing",
        "things",
        "think",
        "thinking",
        "this",
        "those",
        "though",
        "through",
        "thus",
        "too",
        "took",
        "under",
        "until",
        "upon",
        "very",
        "want",
        "wanted",
        "wants",
        "was",
        "wasn",
        "way",
        "well",
        "went",
        "were",
        "weren",
        "what",
        "when",
        "where",
        "whether",
        "which",
        "while",
        "who",
        "whom",
        "whose",
        "why",
        "will",
        "with",
        "within",
        "without",
        "won",
        "would",
        "yeah",
        "yes",
        "yet",
        "you",
        "your",
        "yours",
        "yourself",
        # time / journal boilerplate
        "today",
        "yesterday",
        "tomorrow",
        "morning",
        "afternoon",
        "evening",
        "night",
        "day",
        "days",
        "week",
        "weeks",
        "month",
        "months",
        "year",
        "years",
        "hour",
        "hours",
        "minute",
        "minutes",
        "time",
        "times",
        "moment",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
        "january",
        "february",
        "march",
        "april",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
        "weekend",
        "tonight",
        "lately",
        "recently",
        "maybe",
        "kind",
        "sort",
        "stuff",
        "little",
        "bit",
        "pretty",
        "quite",
        "somewhat",
        "actually",
        "maybe",
        # mood/feeling carriers (the sentiment layer owns them)
        "feel",
        "feels",
        "felt",
        "feeling",
        "feelings",
        "emotion",
        "emotions",
        "mood",
        "mind",
        "head",
        "heart",
        "soul",
        "life",
        "living",
        "live",
        "love",
        "hate",
        "okay",
        "ok",
        "fine",
        "good",
        "bad",
        "better",
        "worse",
        "best",
        "worst",
        "great",
        "nice",
        "hard",
        "easy",
        "weird",
        "strange",
        # dropped from the sentiment lexicon for context-dependence; still never
        # a life topic ("stayed present", "a present for mom")
        "present",
        # high-frequency journal verbs/nouns that are never life topics
        "people",
        "person",
        "told",
        "ask",
        "asked",
        "asking",
        "call",
        "called",
        "calling",
        "talk",
        "talked",
        "talking",
        "spend",
        "spent",
        "spending",
        "watch",
        "watched",
        "watching",
        "happen",
        "happened",
        "happening",
        "remember",
        "remembered",
        "start",
        "started",
        "starting",
        "stop",
        "stopped",
        "stopping",
        "thought",
        "thoughts",
        "wonder",
        "wondered",
        "wondering",
        "wait",
        "waited",
        "waiting",
        "try",
        "tried",
        "trying",
        "turn",
        "turned",
        "turning",
        "find",
        "found",
        "finding",
        "lot",
        "lots",
        "whole",
        "part",
        "kinda",
        "sorta",
        "someone's",
        "everyone's",
    }
)

IRREGULAR_FORMS: dict[str, str] = {
    "slept": "sleep",
    "overslept": "sleep",
    "ate": "eat",
    "overate": "eat",
    "ran": "run",
    "cried": "cry",
    "woke": "wake",
    "awoke": "wake",
    "met": "meet",
    "paid": "pay",
    "said": "say",
    "felt": "feel",
    "grieved": "grieve",
    "missed": "miss",
    "loathed": "loathe",
    # Handle "dying" explicitly because it is too short for the general suffix rule.
    "dying": "die",
}

BOOSTER_SCOPE = 3  # tokens before a sentiment word that may boost or negate it


# The high-frequency English function-word core. TOPIC_STOPWORDS
# deliberately omits the shortest words (its eligibility rule already
# filters len < 4), so the language gate carries its own frequency list —
# these are the words that make English prose READ as English (~40-50% of
# tokens in any English sentence) regardless of content.
_LANGUAGE_FUNCTION_WORDS: frozenset[str] = frozenset(
    {
        "a",
        "am",
        "an",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "been",
        "being",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "doing",
        "for",
        "from",
        "had",
        "has",
        "have",
        "he",
        "her",
        "here",
        "hers",
        "him",
        "his",
        "i",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "me",
        "much",
        "must",
        "my",
        "no",
        "not",
        "of",
        "on",
        "or",
        "our",
        "out",
        "over",
        "she",
        "so",
        "some",
        "such",
        "than",
        "that",
        "the",
        "their",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "to",
        "up",
        "us",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
    }
)

# Every token the engine has an opinion about (function words, sentiment,
# themes, negators, absolutists, irregulars). The language gate asks: of
# the window's tokens, what share are these? English prose runs ~35-55%
# (function-word density); Latin-script non-English prose ~2-8% even with
# the handful of shared short words ("in", "a", "so").
_KNOWN_TOKENS: frozenset[str] = (
    frozenset(TOPIC_STOPWORDS)
    | _LANGUAGE_FUNCTION_WORDS
    | frozenset(SENTIMENT_LEXICON_EN)
    | frozenset(NEGATORS_EN)
    | frozenset(ABSOLUTIST_WORDS_EN)
    | frozenset(IRREGULAR_FORMS)
    | {word for words in THEME_LEXICON.values() for word in words}
)
# Compare English and Spanish function-word shares to choose the scoring lexicon.
_KNOWN_TOKENS_ES: frozenset[str] = (
    LANGUAGE_FUNCTION_WORDS_ES
    | frozenset(VADER_BASE_ES)
    | frozenset(NEGATORS_ES)
    | frozenset(ABSOLUTIST_WORDS_ES)
    | frozenset(SENSE_WORDS_ES)
)

# Normalize emoji spellings so optional variation selectors do not change their valence.
_VS16 = "\ufe0f"
_EMOJI_BASE_TO_KEY: dict[str, str] = {}
for _emoji_key in EMOJI_VALENCES:  # dict order: deterministic on every run
    _emoji_base = _emoji_key.removesuffix(_VS16)
    # A fully-qualified (VS16-bearing) key is the canonical spelling of a
    # shared base; a bare key never displaces it (insertion-order stable
    # either way — the map has one spelling per base today, this just
    # fixes the rule if that ever changes).
    if _emoji_base not in _EMOJI_BASE_TO_KEY or _emoji_key.endswith(_VS16):
        _EMOJI_BASE_TO_KEY[_emoji_base] = _emoji_key
del _emoji_key, _emoji_base
_EMOJI_SCAN_RE = re.compile(
    "|".join(
        re.escape(base) + _VS16 + "?"
        for base in sorted(_EMOJI_BASE_TO_KEY, key=lambda b: (-len(b), b))
    )
)


def _emoji_tokens(text: str) -> list[str]:
    """The entry's emoji as canonical EMOJI_VALENCES keys, one per occurrence.

    VS16-canonicalized and deduped by base (see the block comment above):
    "❤" and "❤️" both yield "❤️", exactly once per occurrence.
    """
    return [
        _EMOJI_BASE_TO_KEY[m.group(0).removesuffix(_VS16)] for m in _EMOJI_SCAN_RE.finditer(text)
    ]


# --- NLP primitives -------------------------------------------------------------

# Cache character folds for repeated accented letters in the journal window.
_FOLD_CACHE: dict[str, str] = {}
_FOLD_CACHE_LIMIT = 4096


def _fold_sentiment_text(text: str) -> str:
    """Fold Latin diacritics and typographic apostrophes before tokenizing so spelling
    variants remain whole words.
    """
    if text.isascii():
        return text  # fast path: pure-ASCII English needs no folding
    text = text.replace("\u2019", "'")
    # Compose FIRST: a decomposed (NFD) accent is a BARE combining mark,
    # which per-char folding cannot see — "depresió n" (NFD) must fold
    # exactly like the precomposed "depresión" (the crisis engine's
    # pipeline composes for the same reason).
    text = unicodedata.normalize("NFKC", text)
    out: list[str] = []
    for ch in text:
        folded = _FOLD_CACHE.get(ch)
        if folded is None:
            decomposed = unicodedata.normalize("NFKD", ch)
            base = decomposed[0]
            if (
                len(decomposed) > 1
                and ord(base) < 0x0250
                and all("\u0300" <= c <= "\u036f" for c in decomposed[1:])
            ):
                folded = base
            else:
                folded = ch
            if len(_FOLD_CACHE) >= _FOLD_CACHE_LIMIT:
                _FOLD_CACHE.clear()
            _FOLD_CACHE[ch] = folded
        out.append(folded)
    return "".join(out)


def word_forms(token: str) -> list[str]:
    """Deterministic morphological candidates for one token.

    Order matters only for determinism: theme/sentiment lookups accept
    the FIRST form present in the lexicon. The rules are deliberately
    light ("working"→"work", "studies"→"study", "running"→"run",
    "slept"→"sleep"); a real lemmatizer is not worth its weight here
    because lookups fall back to exact match anyway.
    """
    forms = [token]
    if token in IRREGULAR_FORMS:
        forms.append(IRREGULAR_FORMS[token])
    t = token
    if len(t) > 4 and t.endswith("ies"):
        forms.append(t[:-3] + "y")
    if len(t) > 3 and t.endswith("es"):
        forms.append(t[:-2])
    if len(t) > 3 and t.endswith("s") and not t.endswith("ss"):
        forms.append(t[:-1])
    if len(t) > 5 and t.endswith("ing"):
        base = t[:-3]
        forms.append(base)
        if len(base) > 3 and base[-1] == base[-2] and base[-1] not in "aeiouy":
            forms.append(base[:-1])
        forms.append(base + "e")
    if len(t) > 4 and t.endswith("ed"):
        base = t[:-2]
        forms.append(base)
        if len(base) > 3 and base[-1] == base[-2] and base[-1] not in "aeiouy":
            forms.append(base[:-1])
        forms.append(base + "e")
    seen: set[str] = set()
    deduplicated: list[str] = []
    for form in forms:
        if form not in seen:
            seen.add(form)
            deduplicated.append(form)
    return deduplicated


def theme_for(token: str, language: str = "en") -> str | None:
    """Look up a theme using the detected language's vocabulary."""
    lexicon = THEME_WORDS_ES if language == "es" else THEME_WORDS
    for form in word_forms(token):
        theme = lexicon.get(form)
        if theme is not None:
            return theme
    return None


def _word_valence(token: str, language: str | None = None) -> float:
    # Emoji are their own tokens (extracted alongside WORD_RE); they have
    # no word forms and live in their own graded map.
    emoji = EMOJI_VALENCES.get(token)
    if emoji is not None:
        return emoji
    lexicon = SENTIMENT_LEXICON_ES if language == "es" else SENTIMENT_LEXICON
    for form in word_forms(token):
        valence = lexicon.get(form)
        if valence is not None:
            return valence
    return 0.0


def _valence_walk(tokens: list[str], language: str | None = None) -> list[float]:
    """Return each word's graded valence in sequence, applying the same language rules
    for overall sentiment and its positive and negative components.
    """
    sentiments: list[float] = []
    negators = _negators_for(language)
    # "but" re-weighting: find the LAST contrastive; damp before, boost after.
    split = max((i for i, t in enumerate(tokens) if t in BUT_WORDS), default=-1)
    segments: list[tuple[list[str], float]] = []
    if split >= 0:
        segments = [
            (tokens[:split], 0.5),
            (tokens[split + 1 :], 1.5),
        ]
    else:
        segments = [(tokens, 1.0)]

    for seg, seg_weight in segments:
        for i, token in enumerate(seg):
            # A negator acting on a scored word should not also contribute its own signed
            # valence.
            if token in negators:
                ahead = seg[i + 1 : i + 1 + BOOSTER_SCOPE]
                working = any(
                    t not in negators and _word_valence(t, language) != 0.0 for t in ahead
                )
                if working:
                    continue
                own = _word_valence(token, language)
                if own != 0.0:
                    boost = 1.0
                    for prev in seg[max(0, i - BOOSTER_SCOPE) : i]:
                        if prev in INTENSIFIERS:
                            boost *= INTENSIFIERS[prev]
                    sentiments.append(max(-4.0, min(4.0, own * boost)) * seg_weight)
                continue
            valence = _word_valence(token, language)
            if valence == 0.0:
                continue
            window = seg[max(0, i - BOOSTER_SCOPE) : i]
            # Apply negation once after collecting boosters. Perseverative phrases preserve
            # the state being described.
            boost = 1.0
            negated = False
            perseverative = False
            for prev in window:
                if prev in INTENSIFIERS:
                    boost *= INTENSIFIERS[prev]
                if prev in negators:
                    negated = True
                if prev in PERSEVERATIVE_FRAMES:
                    perseverative = True
            valence *= boost
            if negated and not perseverative:
                # A negated strong negative contributes zero.
                if valence <= -STRONG_NEGATION_ABS:
                    continue
                valence *= NEGATION_SCALAR
            valence = max(-4.0, min(4.0, valence)) * seg_weight
            sentiments.append(valence)
    return sentiments


def sentiment_score(tokens: list[str], language: str | None = None) -> float:
    """Return deterministic, VADER-style sentiment in [-1, 1], accounting for
    intensifiers, negation and contrast.
    """
    sentiments = _valence_walk(tokens, language)
    if not sentiments:
        return 0.0
    # Accumulate left to right to match JavaScript floating-point results across clients.
    total = 0.0
    for v in sentiments:
        total += v
    return max(-1.0, min(1.0, total / SENTIMENT_SCALE))


def sentiment_components(tokens: list[str], language: str | None = None) -> tuple[float, float]:
    """Return positive and negative affect magnitudes in [0, 1] from the same valence
    walk. Independent totals preserve mixed affect.
    """
    sentiments = _valence_walk(tokens, language)
    if not sentiments:
        return (0.0, 0.0)
    # Accumulate left to right to match JavaScript floating-point results across clients.
    positive_total = 0.0
    negative_total = 0.0
    for v in sentiments:
        if v > 0:
            positive_total += v
        elif v < 0:
            negative_total += v
    positive = positive_total / SENTIMENT_SCALE
    negative = -negative_total / SENTIMENT_SCALE
    return (max(0.0, min(1.0, positive)), max(0.0, min(1.0, negative)))


def absolutist_density(tokens: list[str]) -> float:
    """Absolutist words per 100 tokens (Al-Mosaiwi & Johnstone 2018)."""
    if not tokens:
        return 0.0
    hits = sum(1 for t in tokens if t in ABSOLUTIST_WORDS)
    return round(100.0 * hits / len(tokens), 2)


def _dominant_tod(tod_seen: list[str]) -> tuple[str, int]:
    """Return the most frequent writing-window bucket and its count. Lexicographic order
    breaks ties across platforms.
    """
    dominant = max(sorted(set(tod_seen)), key=lambda b: tod_seen.count(b))
    return dominant, tod_seen.count(dominant)


def extract_themes(tokens: list[str], language: str = "en") -> set[str]:
    return {theme for theme in (theme_for(t, language) for t in tokens) if theme is not None}


def sentences_of(text: str) -> list[str]:
    """Normalized sentences of at least MIN_SENTENCE_TOKENS tokens."""
    out: list[str] = []
    for raw in SENTENCE_RE.findall(text):
        # Fold before tokenizing so accented words and typographic apostrophes stay intact.
        tokens = WORD_RE.findall(_fold_sentiment_text(raw.lower()))
        if len(tokens) >= MIN_SENTENCE_TOKENS:
            out.append(" ".join(tokens))
        if len(out) >= MAX_SENTENCES_PER_ENTRY:
            break
    return out


# --- within-person baseline (Bolger & Laurenceau 2013) ---------------------------


def _personal_baselines(day_sentiments: list[tuple[date, float]]) -> dict[date, float]:
    """Each day's personal mood baseline: mean of neighbouring days.

    A ±7-day window around each day (excluding the day itself once
    enough neighbours exist) absorbs slow trends — the confound that
    made v2 report spurious mood correlations during any sustained dip
    or climb. Group means never enter: this is the user's own norm.
    """
    moods = dict(day_sentiments)
    days = sorted(moods)
    if not days:
        return {}
    global_mean = sum(moods.values()) / len(moods)
    out: dict[date, float] = {}
    for day in days:
        neighbours = [
            moods[other]
            for other in days
            if other != day and abs((other - day).days) <= BASELINE_HALF_WINDOW
        ]
        if len(neighbours) >= BASELINE_MIN_NEIGHBORS:
            out[day] = sum(neighbours) / len(neighbours)
        else:
            window = [
                moods[other] for other in days if abs((other - day).days) <= BASELINE_HALF_WINDOW
            ]
            out[day] = (sum(window) / len(window)) if window else global_mean
    return out


def _strip_weekday_effects(day_residuals: dict[date, float]) -> dict[date, float]:
    """Remove within-person weekday effects from mood residuals before testing theme
    associations. Each observed day's residual is centered on its weekday's mean.
    """
    by_weekday: dict[int, list[float]] = {}
    for day in sorted(day_residuals):
        by_weekday.setdefault(day.weekday(), []).append(day_residuals[day])
    weekday_means = {wd: sum(vals) / len(vals) for wd, vals in sorted(by_weekday.items())}
    return {
        day: value - weekday_means[day.weekday()] for day, value in sorted(day_residuals.items())
    }


def _pearson(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    dx = [x - mx for x in xs]
    dy = [y - my for y in ys]
    sxx = sum(v * v for v in dx)
    syy = sum(v * v for v in dy)
    if sxx <= 0.0 or syy <= 0.0:
        return None
    return sum(a * b for a, b in zip(dx, dy)) / math.sqrt(sxx * syy)


def _lag1_autocorr(values: list[float]) -> float | None:
    """Lag-1 autocorrelation of a value sequence; None when unmeasurable.

    Used to inflate the EWMA control limits for autocorrelated mood (the
    iid variance formula understates the run-to-run spread); needs enough
    consecutive pairs and actual variance to mean anything.
    """
    if len(values) < 8:
        return None
    return _pearson(values[:-1], values[1:])


def _daily_lag1_autocorr(day_values: dict[date, float]) -> float | None:
    """Lag-1 autocorrelation over CONSECUTIVE calendar days only.

    The deflation heuristic behind the link/mood tests' effective sample
    size. Unlike _lag1_autocorr (positional, EWMA-tuned), only true
    next-day pairs count — a 5-day gap is not lag-1 dependence. An
    approximation either way: one shared nuisance estimate for every
    theme's test, computed once per run.
    """
    days = sorted(day_values)
    pairs = [
        (day_values[d1], day_values[d2]) for d1, d2 in zip(days, days[1:]) if (d2 - d1).days == 1
    ]
    if len(pairs) < 8:
        return None
    return _pearson([a for a, _ in pairs], [b for _, b in pairs])


# --- pattern store ----------------------------------------------------------------


@dataclass
class StoredPattern:
    """The persistent, per-pattern memory (serialized into the encrypted store)."""

    pid: str
    kind: str
    label: str
    first_seen: str
    last_seen: str
    first_qualified: str
    last_qualified: str
    occurrences: int
    state: str
    qualification_days: list[str]
    evidence_dates: list[str]
    feedback: dict
    detail: dict

    def to_dict(self) -> dict:
        return {
            "pid": self.pid,
            "kind": self.kind,
            "label": self.label,
            "first_seen": self.first_seen,
            "last_seen": self.last_seen,
            "first_qualified": self.first_qualified,
            "last_qualified": self.last_qualified,
            "occurrences": self.occurrences,
            "state": self.state,
            "qualification_days": self.qualification_days,
            "evidence_dates": self.evidence_dates,
            "feedback": self.feedback,
            "detail": self.detail,
        }


def fresh_state() -> dict:
    return {"v": STATE_VERSION, "patterns": {}, "history": [], "muted": {}}


def _parse_iso(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        return None


def _stored_dates(raw: Any, limit: int) -> list[str]:
    if not isinstance(raw, list):
        return []
    days = {_parse_iso(value) for value in raw}
    return sorted(day for day in days if day is not None)[-limit:]


def _stored_from_dict(raw: Any, pid: str) -> StoredPattern | None:
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    label = raw.get("label")
    if not isinstance(kind, str) or not isinstance(label, str):
        return None
    # Retain unrecognized pattern kinds for continuity while keeping them out of the active
    # lifecycle.
    kind_is_known = kind in KNOWN_PATTERN_KINDS
    detail_raw = raw.get("detail")
    feedback_raw = raw.get("feedback")
    detail: dict[Any, Any] = dict(detail_raw) if isinstance(detail_raw, dict) else {}
    feedback = (
        {
            key: min(99, count)
            for key, count in feedback_raw.items()
            if isinstance(key, str) and type(count) is int and count >= 0
        }
        if isinstance(feedback_raw, dict)
        else {}
    )
    state = raw.get("state")
    if not isinstance(state, str) or state not in SURFACED_STATES + ("candidate", "archived"):
        state = "candidate"
    if not kind_is_known and state != "archived":
        state = "archived"
    try:
        occurrences = int(raw.get("occurrences", 0) or 0)
        if occurrences < 0:
            occurrences = 0
    except (TypeError, ValueError, OverflowError):
        return None  # a corrupt record must degrade to amnesia, not a 500
    return StoredPattern(
        pid=pid,
        kind=kind,
        label=label[:200],
        first_seen=_parse_iso(raw.get("first_seen")) or "1970-01-01",
        last_seen=_parse_iso(raw.get("last_seen")) or "1970-01-01",
        first_qualified=_parse_iso(raw.get("first_qualified")) or "",
        last_qualified=_parse_iso(raw.get("last_qualified")) or "",
        occurrences=occurrences,
        state=state,
        qualification_days=_stored_dates(raw.get("qualification_days"), QUALIFICATION_DAYS_CAP),
        evidence_dates=_stored_dates(raw.get("evidence_dates"), EVIDENCE_DATES_CAP),
        feedback=feedback,
        detail=detail,
    )


def load_state(raw: bytes | None) -> dict:
    """Parse the encrypted-store plaintext; any defect means a fresh brain.

    The store is our own ciphertext, but it crossed a JSON boundary and
    years of schema evolution — a corrupt store must degrade to amnesia,
    never to a crash or a fabricated pattern.
    """
    if raw is None:
        return fresh_state()
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return fresh_state()
    if not isinstance(parsed, dict):
        return fresh_state()
    if not isinstance(parsed.get("v"), int) or parsed["v"] > STATE_VERSION:
        return fresh_state()
    patterns_raw = parsed.get("patterns")
    patterns: dict[str, StoredPattern] = {}
    if isinstance(patterns_raw, dict):
        for pid, record in patterns_raw.items():
            stored = _stored_from_dict(record, str(pid))
            if stored is not None:
                patterns[stored.pid] = stored
    history_raw = parsed.get("history")
    history: list[Any] = history_raw if isinstance(history_raw, list) else []
    clean_history = [
        h
        for h in history
        if isinstance(h, list) and len(h) == 2 and isinstance(h[0], str) and isinstance(h[1], list)
    ][:HISTORY_DAYS]
    # Accept only valid muted pattern IDs and bound how many can enter the saved state.
    muted_raw = parsed.get("muted")
    muted: dict[str, bool] = {}
    if isinstance(muted_raw, dict):
        for pid, flag in list(muted_raw.items())[:MUTED_STORED_CAP]:
            if isinstance(pid, str) and 1 <= len(pid) <= 128 and flag is True:
                muted[pid] = True
    return {"v": STATE_VERSION, "patterns": patterns, "history": clean_history, "muted": muted}


def dump_state(state: dict) -> bytes:
    """Serialize state in a stable key order, validating JSON-shaped records supplied by
    direct callers.
    """
    patterns: dict[str, StoredPattern] = {}
    for pid, rec in state.get("patterns", {}).items():
        if isinstance(rec, StoredPattern):
            patterns[pid] = rec
            continue
        if isinstance(pid, str):
            normalized = _stored_from_dict(rec, pid)
            if normalized is not None:
                patterns[pid] = normalized
    payload = {
        "v": state.get("v", STATE_VERSION),
        "patterns": {pid: rec.to_dict() for pid, rec in patterns.items()},
        "history": state.get("history") or [],
        # Persist mute preferences across the copy of state taken at each recompute.
        "muted": state.get("muted") or {},
    }
    return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")


# --- detectors ----------------------------------------------------------------------


@dataclass
class _Signal:
    """One detector's claim this run.

    ``pvalue`` is set whenever a significance test RAN — including for
    candidates whose effect-size gates fail. Selection-then-test (running
    BH only over gate survivors) invalidates FDR control: the gates select
    FOR extremeness, so the family must count every test, and the gates
    apply to the corrected survivors (``gate_ok``). ``fallback`` carries
    the direct-measurement variant of a topic signal (a persistent
    presence) for when its tested rising claim does not survive.
    """

    pid: str
    kind: str
    label: str
    occurrences: int
    pvalue: float | None  # None = qualifies on its own (non-statistical family)
    detail: dict
    evidence_days: list[date]
    gate_ok: bool = True
    fallback: _Signal | None = None


def _decay_strength(evidence: list[date], today: date) -> float:
    """Decayed evidence density: mentions with a 45-day half-life, saturating at 1."""
    # Each day's weight is capped at 1.0: a future-dated evidence day (which
    # entry-date validation should already prevent) must not push the
    # exponent positive — 2.0 ** +7900 is an OverflowError that would escape
    # as a 500 on every future recompute. Past days keep exact half-life.
    weight = sum(2.0 ** min(0.0, -((today - day).days) / HALF_LIFE_DAYS) for day in evidence)
    return min(1.0, weight / EVIDENCE_FULL)


# Common words and months can also be given names. Their lowercase forms
# never count as person evidence.
_NAME_HOMOGRAPHS = frozenset(
    {
        "may",
        "bill",
        "sue",
        "rob",
        "pat",
        "mark",
        "frank",
        "grace",
        "rose",
        "jack",
        "reed",
        "miles",
        "art",
        "will",
        "ray",
        "vic",
        "dan",
        "jan",
        "june",
        "april",
        "august",
    }
)
# Words the engine already recognizes and calendar months need a clear
# person reference. "I met June" can name someone. "I travel in June"
# supplies calendar evidence only.
_NAMES_REQUIRING_CONTEXT = (_NAME_HOMOGRAPHS & _KNOWN_TOKENS) | {"jan", "may"}
_PERSON_CONTACT_WORDS = frozenset(
    {
        "asked",
        "called",
        "greeted",
        "invited",
        "met",
        "saw",
        "see",
        "texted",
        "thanked",
        "told",
        "visited",
    }
)
_PERSON_CONTACT_PATTERN = r"\b(?i:" + "|".join(sorted(_PERSON_CONTACT_WORDS)) + r")\s+"


def _mentions_name(text: str, name: str) -> bool:
    """Match a person candidate, requiring capitalization and context for ambiguous names."""
    if name in _NAME_HOMOGRAPHS:
        capital = name[0].upper() + name[1:]
        prefix = _PERSON_CONTACT_PATTERN if name in _NAMES_REQUIRING_CONTEXT else r"\b"
        return re.search(rf"{prefix}{re.escape(capital)}\b", text) is not None
    return re.search(rf"\b{re.escape(name)}\b", text, re.IGNORECASE) is not None


def _select_tag_themes(
    tag_entries_count: dict[str, int], tag_distinct_days: dict[str, set[date]]
) -> set[str]:
    """The tag vocabulary that rides the theme machinery this run.

    Tags are client-controlled (<=8 per entry, unbounded across a corpus),
    and every distinct tag costs the per-theme O(entries) detectors a full
    pass — so the tested set is capped (TAG_MAX_THEMES) exactly like topic
    and person candidates. Most distinct days first, then mentions, then
    tag: a total, deterministic order for any corpus size.
    """
    if len(tag_distinct_days) <= TAG_MAX_THEMES:
        return set(tag_distinct_days)
    ranked = sorted(
        tag_distinct_days,
        key=lambda tag: (-len(tag_distinct_days[tag]), -tag_entries_count[tag], tag),
    )
    return set(ranked[:TAG_MAX_THEMES])


def _person_candidates(window: list[JournalEntry]) -> set[str]:
    """Recurring proper-name/possessive candidates, deterministically.

    A candidate is either a mid-sentence capitalized token (sentence
    initials are excluded — first token of the entry AND the first token
    after a . ! ? terminator — they are just ordinary sentence starts)
    outside the usual vocabulary or a known name in a phrase such as "met
    June". Candidates must clear PERSON_MIN_DISTINCT_DAYS across
    PERSON_MIN_TOTAL_MENTIONS.
    """
    counts: dict[str, int] = {}
    days: dict[str, set[date]] = {}
    for entry in window:
        raw = entry.text.split()
        found: set[str] = set()
        for i, token in enumerate(raw):
            clean = token.strip(".,!?:;()\"'")
            low = clean.lower()
            if not clean or not clean[0].isupper() or not low.isalpha():
                continue
            # Sentence initials carry no signal: the entry's first token,
            # and the first token after a . ! ? terminator (Telegram-style
            # journals make every fragment start look like a name).
            if i == 0 or raw[i - 1].endswith((".", "!", "?")):
                continue
            if low in _NAMES_REQUIRING_CONTEXT:
                if raw[i - 1].lower() not in _PERSON_CONTACT_WORDS:
                    continue
            elif low in _KNOWN_TOKENS or theme_for(low) is not None:
                continue
            # A mid-sentence capitalized alpha token is a plausible person
            # mention; "my <relation>" is only one of its spellings, so the
            # unigram alone records it (a set makes a bigram re-add a no-op).
            found.add(low)
        for name in found:
            counts[name] = counts.get(name, 0) + 1
            days.setdefault(name, set()).add(entry.entry_date)
    qualified = {
        name
        for name, n in counts.items()
        if n >= PERSON_MIN_TOTAL_MENTIONS and len(days.get(name, set())) >= PERSON_MIN_DISTINCT_DAYS
    }
    if len(qualified) <= PERSON_MAX_CANDIDATES:
        return qualified
    # Cardinality ceiling (see PERSON_MAX_CANDIDATES): the theme machinery
    # rescans the corpus once per surviving name, so the qualified set must
    # be bounded no matter how the corpus was constructed. Most-mentioned
    # first, then most distinct days, then name — a total, deterministic
    # order, mirroring the topic candidate cap.
    ranked = sorted(qualified, key=lambda name: (-counts[name], -len(days[name]), name))
    return set(ranked[:PERSON_MAX_CANDIDATES])


# Use Spanish relationship words to anchor people when capitalization cannot identify
# recurring names.
_ES_RELATION_NOUNS: tuple[str, ...] = (
    "madre",
    "padre",
    "hermano",
    "hermana",
    "hijo",
    "hija",
    "abuelo",
    "abuela",
    "tio",
    "tia",
    "primo",
    "prima",
    "jefe",
    "jefa",
    "esposa",
    "esposo",
    "marido",
    "suegra",
    "suegro",
)
_ES_RELATION_RE = re.compile(
    r"\b(?:" + "|".join(rf"mi {noun}" for noun in _ES_RELATION_NOUNS) + r")\b"
)


def _mentions_es_relation(text: str, phrase: str) -> bool:
    """Word-boundary mention of an ES relation phrase on FOLDED text."""
    return re.search(rf"\b{re.escape(phrase)}\b", _fold_sentiment_text(text.lower())) is not None


def _person_mention(text: str, name: str, language: str) -> bool:
    """Mention check for the active language's person-anchor set."""
    if language == "es":
        return _mentions_es_relation(text, name)
    return _mentions_name(text, name)


def _person_candidates_es(window: list[JournalEntry]) -> set[str]:
    """Recurring Spanish possessive-relation candidates, deterministically.

    Same floors as the EN anchor (PERSON_MIN_TOTAL_MENTIONS /
    PERSON_MIN_DISTINCT_DAYS / PERSON_MAX_CANDIDATES): a relation becomes
    a person anchor only when the user writes "mi madre"-style bigrams
    across enough distinct days. Word-boundary regex over the FOLDED text
    ("mi tia" does not match "mi tiazas"); iteration over the fixed,
    sorted candidate set keeps every ordering deterministic.
    """
    counts: dict[str, int] = {}
    days: dict[str, set[date]] = {}
    for entry in window:
        folded = _fold_sentiment_text(entry.text.lower())
        found = set(_ES_RELATION_RE.findall(folded))
        for phrase in found:
            counts[phrase] = counts.get(phrase, 0) + 1
            days.setdefault(phrase, set()).add(entry.entry_date)
    qualified = {
        phrase
        for phrase, n in counts.items()
        if n >= PERSON_MIN_TOTAL_MENTIONS
        and len(days.get(phrase, set())) >= PERSON_MIN_DISTINCT_DAYS
    }
    if len(qualified) <= PERSON_MAX_CANDIDATES:
        return qualified
    ranked = sorted(qualified, key=lambda phrase: (-counts[phrase], -len(days[phrase]), phrase))
    return set(ranked[:PERSON_MAX_CANDIDATES])


def _detect_themes(
    per_entry: list[tuple[JournalEntry, list[str], set[str], float, float, bool]],
    weekday_days: dict[int, int],
    total_days: int,
    lag1: float | None = None,
    language: str = "en",
    entry_languages: dict[int, str] | None = None,
) -> list[_Signal]:
    """Base-rate-corrected weekday concentration + within-person mood ties.

    Two v2 flaws fixed here:

      * the weekday test asked only about the argmax day — selecting the
        best of 7 and testing it once understated the p-value ~7x. Every
        weekday with a testable base rate is now tested and ALL of the
        tests enter the Benjamini-Hochberg family — including the ones
        whose effect gates fail (selecting on the statistic before
        correcting is selection-then-test and voids FDR control; the
        gates filter the corrected survivors instead).
      * mood correlations ran on raw sentiment, so any slow mood trend
        manufactured spurious ties (probe_brain.py: five false claims at
        p <= 1e-6). They now run on residuals against the user's own
        rolling baseline (Bolger & Laurenceau 2013, within-person
        centering) — a theme only ties to mood if its days read
        different from the user's norm AT THAT MOMENT.

    ``lag1``: autocorrelation of the daily residual series, used to
    deflate per-group n in the mood Welch test — day residuals are not
    independent observations when mood carries over day to day.
    """
    analysis_language = language
    signals: list[_Signal] = []
    themes = sorted({theme for _, _, themes, _, _, _ in per_entry for theme in themes})
    for theme in themes:
        all_with = [
            (e, t, th, s, raw, tagged) for e, t, th, s, raw, tagged in per_entry if theme in th
        ]
        without_theme = [(e, s) for e, _, th, s, _, _ in per_entry if theme not in th]

        # Exclude theme vocabulary from inferred mood on theme-bearing days so the same
        # words cannot generate both sides of a correlation.
        def _tie_mood(
            entry: JournalEntry, tokens: list[str], residual: float, raw: float, tagged: bool
        ) -> float | None:
            # Supported minority entries were scored with their own lexicon.
            # Remove the same language's theme words before testing a tie;
            # the window's majority language cannot describe their grammar.
            language = (entry_languages or {}).get(id(entry), analysis_language)
            if tagged or not tokens:
                return residual
            kept = [t for t in tokens if theme_for(t, language) != theme]
            if len(kept) == len(tokens):
                return residual
            if not kept:
                return None
            return residual + (sentiment_score(kept, language) - raw)

        with_theme: list[tuple[JournalEntry, float]] = []
        clean_scores: dict[int, float | None] = {}
        contaminated = False
        theme_lag1 = lag1
        for e, toks, _th, s, raw, tagged in all_with:
            tie = _tie_mood(e, toks, s, raw, tagged)
            clean_scores[id(e)] = None if tie is None else raw + (tie - s)
            if tie is None or abs(tie - s) > 1e-12:
                contaminated = True
            if tie is not None:
                with_theme.append((e, tie))
        if contaminated:
            # Removing a theme's sentiment words from just today's value
            # leaves them inside neighbouring rolling baselines. Excluding
            # the day itself then amplifies this remaining lexical contrast
            # into a false association. Rebuild this theme's baseline and
            # weekday adjustment from the independent, theme-stripped moods.
            # Explicit ratings and themes without scored words keep the
            # original residual path above.
            independent: list[tuple[JournalEntry, float, bool]] = []
            clean_day_buckets: dict[date, list[float]] = {}
            for e, _t, th, _s, raw, _tagged in per_entry:
                clean = clean_scores.get(id(e), raw)
                if clean is None or (not e.text and e.sentiment is None):
                    continue
                independent.append((e, clean, theme in th))
                clean_day_buckets.setdefault(e.entry_date, []).append(clean)
            clean_days = sorted(
                (day, sum(values) / len(values)) for day, values in clean_day_buckets.items()
            )
            clean_baselines = _personal_baselines(clean_days)
            clean_residuals = {
                day: mood - clean_baselines.get(day, mood) for day, mood in clean_days
            }
            clean_associations = _strip_weekday_effects(clean_residuals)
            theme_lag1 = _daily_lag1_autocorr(clean_associations)
            clean_weekdays = {
                day: clean_residuals[day] - clean_associations[day] for day in clean_residuals
            }
            with_theme = []
            without_theme = []
            for e, clean, has_theme in independent:
                residual = (
                    clean
                    - clean_baselines.get(e.entry_date, clean)
                    - clean_weekdays.get(e.entry_date, 0.0)
                )
                (with_theme if has_theme else without_theme).append((e, residual))
        # Treat each writing day as one observation regardless of its number of entries.
        days = sorted({e.entry_date for e, _, _th, _s, _raw, _tagged in all_with})
        count = len(days)
        if count < TEMPORAL_MIN_N:
            continue

        # Weekday concentration: test EVERY candidate day, not just the max.
        weekday_counts: dict[int, int] = {}
        for day in days:
            weekday_counts[day.weekday()] = weekday_counts.get(day.weekday(), 0) + 1
        candidates: list[
            tuple[int, int, float, float, bool]
        ] = []  # (weekday, k, fraction, pvalue, gate_ok)
        for weekday in sorted(weekday_counts):
            base_rate = weekday_days.get(weekday, 0) / total_days
            if not 0.0 < base_rate < 1.0:
                continue  # the test itself is undefined here
            k = weekday_counts[weekday]
            fraction = k / count
            pvalue = statsig.binomial_sf(k, count, base_rate)
            gate_ok = k >= TEMPORAL_MIN_DAY_K and fraction >= TEMPORAL_MIN_FRACTION
            candidates.append((weekday, k, fraction, pvalue, gate_ok))
        # EVERY tested weekday enters the significance family, gate-passing
        # or not (selecting the argmax first and testing it alone understated
        # p-values by up to the number of weekdays). update() keeps, per
        # theme, only the best SURVIVOR after correction.
        for weekday, k, fraction, pvalue, gate_ok in candidates:
            # Refine the weekday label only when a single coarse writing window has
            # sufficient support.
            tod_detail: dict[str, str] = {}
            tod_seen = [
                e.tod
                for e, _t, _th, _s, _raw, _tagged in all_with
                if e.entry_date.weekday() == weekday and e.tod is not None
            ]
            if len(tod_seen) >= TEMPORAL_MIN_TOD_N:
                dominant, dominant_k = _dominant_tod(tod_seen)
                if dominant_k / len(tod_seen) >= TEMPORAL_MIN_TOD_FRACTION:
                    tod_detail = {"time_of_day": dominant}
            signals.append(
                _Signal(
                    pid=f"temporal:{theme}",
                    kind="temporal",
                    label=theme,
                    occurrences=count,
                    pvalue=pvalue,
                    detail={
                        "day": DAY_NAMES[weekday],
                        **tod_detail,
                        "day_count": k,
                        "day_fraction": round(fraction, 3),
                        "base_rate": round(weekday_days.get(weekday, 0) / total_days, 3),
                        "p_value": round(pvalue, 6),
                        "days_tested": len(candidates),
                    },
                    evidence_days=days,
                    gate_ok=gate_ok,
                )
            )

        # Group mood by day before testing. Entries written on the same day are correlated.
        def _day_means(pairs: list[tuple[JournalEntry, float]]) -> list[float]:
            buckets: dict[date, list[float]] = {}
            for e, s in pairs:
                buckets.setdefault(e.entry_date, []).append(s)
            return [sum(v) / len(v) for _, v in sorted(buckets.items())]

        # An entry with only activity tags can establish a theme exposure but supplies no
        # text-based mood observation.
        mood_with_theme = [(e, s) for e, s in with_theme if e.text or e.sentiment is not None]
        mood_without_theme = [(e, s) for e, s in without_theme if e.text or e.sentiment is not None]
        moods_with = _day_means(mood_with_theme)
        moods_without = _day_means(mood_without_theme)
        if len(moods_with) >= MOOD_MIN_PER_SIDE and len(moods_without) >= MOOD_MIN_PER_SIDE:
            delta = sum(moods_without) / len(moods_without) - sum(moods_with) / len(moods_with)
            effect = statsig.cohens_d(moods_with, moods_without, variance_floor=MOOD_SD_FLOOR)
            _, pvalue = statsig.welch_test(
                moods_with, moods_without, variance_floor=MOOD_SD_FLOOR, lag1=theme_lag1
            )
            signals.append(
                _Signal(
                    pid=f"mood_correlation:{theme}",
                    kind="mood_correlation",
                    label=theme,
                    occurrences=count,
                    pvalue=pvalue,
                    detail={
                        "mood_delta": round(delta, 3),
                        "direction": "lower" if delta > 0 else "higher",
                        "cohens_d": round(effect, 3),
                        "p_value": round(pvalue, 6),
                    },
                    evidence_days=days,
                    gate_ok=abs(delta) >= MOOD_MIN_DELTA and abs(effect) >= MOOD_MIN_EFFECT,
                )
            )
    return signals


def _detect_links(
    day_themes: dict[date, set[str]],
    day_residuals: dict[date, float],
    today: date,
    lag1: float | None = None,
) -> list[_Signal]:
    """Compare subsequent measured mood residuals for days with and without a theme.
    Evidence and gap counts determine whether a link supports next-day wording.
    """
    days = sorted(day_themes)
    transitions: list[tuple[date, date]] = []
    for prev, cur in zip(days, days[1:]):
        gap = (cur - prev).days
        if 1 <= gap <= LINK_MAX_GAP_DAYS:
            transitions.append((prev, cur))
    if len(transitions) < 2 * LINK_MIN_PER_SIDE:
        return []

    signals: list[_Signal] = []
    themes = sorted({t for theme_set in day_themes.values() for t in theme_set})
    for theme in themes:
        exposed_pairs = [(prev, cur) for prev, cur in transitions if theme in day_themes[prev]]
        # Require a measured mood outcome. An activity tag can establish the exposure on
        # its own.
        exposed = [day_residuals[cur] for _, cur in exposed_pairs if cur in day_residuals]
        unexposed = [
            day_residuals[cur]
            for prev, cur in transitions
            if theme not in day_themes[prev] and cur in day_residuals
        ]
        if len(exposed) < LINK_MIN_PER_SIDE or len(unexposed) < LINK_MIN_PER_SIDE:
            continue
        delta = sum(unexposed) / len(unexposed) - sum(exposed) / len(exposed)
        effect = statsig.cohens_d(exposed, unexposed, variance_floor=MOOD_SD_FLOOR)
        _, pvalue = statsig.welch_test(exposed, unexposed, variance_floor=MOOD_SD_FLOOR, lag1=lag1)
        # Count only measured pairs in both the gap distribution and its denominator.
        measured_pairs = [pair for pair in exposed_pairs if pair[1] in day_residuals]
        gap1 = sum(1 for prev, cur in measured_pairs if (cur - prev).days == 1)
        gap2 = len(measured_pairs) - gap1
        outcome_days = [cur for _, cur in exposed_pairs if cur in day_residuals]
        # Reserve day-after wording for a dominant majority of one-day gaps.
        day_after = gap1 > gap2 and gap1 >= LINK_DAY_AFTER_SHARE * len(exposed)
        signals.append(
            _Signal(
                pid=f"link:{theme}",
                kind="link",
                label=theme,
                occurrences=len(exposed),
                pvalue=pvalue,
                detail={
                    # 1 = "the day after"; anything else renders the honest
                    # lag-generic copy (see patterns.Pattern.describe).
                    "lag_days": 1 if day_after else 2,
                    "gap1_days": gap1,
                    "gap2_days": gap2,
                    "mood_delta": round(delta, 3),
                    "direction": "lower" if delta > 0 else "higher",
                    "cohens_d": round(effect, 3),
                    "p_value": round(pvalue, 6),
                    "n_after": len(exposed),
                    "n_other": len(unexposed),
                },
                evidence_days=outcome_days,
                gate_ok=abs(delta) >= MOOD_MIN_DELTA and abs(effect) >= MOOD_MIN_EFFECT,
            )
        )
    return signals


def _inertia_signal(
    series: list[tuple[date, float]],
    pid: str,
    kind: str,
    label: str,
    today: date,
    channel: str | None = None,
) -> _Signal | None:
    """Compare recent and earlier lag-one autocorrelation for a daily mood or energy
    series using a Fisher z difference test.
    """
    recent_cutoff = today - timedelta(days=INERTIA_RECENT_DAYS)
    consecutive: list[tuple[date, float, float]] = []
    for (d1, s1), (d2, s2) in zip(series, series[1:]):
        if 1 <= (d2 - d1).days <= 2:
            consecutive.append((d2, s1, s2))
    recent = [(s1, s2) for d, s1, s2 in consecutive if d > recent_cutoff]
    earlier = [(s1, s2) for d, s1, s2 in consecutive if d < recent_cutoff]
    if len(recent) < INERTIA_MIN_PAIRS or len(earlier) < INERTIA_MIN_PAIRS:
        return None
    r_recent = _pearson([a for a, _ in recent], [b for _, b in recent])
    r_earlier = _pearson([a for a, _ in earlier], [b for _, b in earlier])
    if r_recent is None or r_earlier is None:
        return None
    # The claim is COMPARATIVE ("carrying over more than usual"), so its
    # p-value must test the difference of the two windows' correlations
    # (Fisher z), not the weaker null r_recent = 0 — a user whose carryover
    # was always high has "inertia" under the old test even with no change
    # at all. The p enters the same Benjamini-Hochberg family as every
    # other claim this run, whether or not the effect gates pass.
    pvalue = statsig.fisher_z_difference_p(r_recent, len(recent), r_earlier, len(earlier))
    detail: dict[str, Any] = {
        "carryover_recent": round(r_recent, 3),
        "carryover_earlier": round(r_earlier, 3),
        "window_days": INERTIA_RECENT_DAYS,
        "p_value": round(pvalue, 6),
    }
    if channel:
        detail["channel"] = channel
    return _Signal(
        pid=pid,
        kind=kind,
        label=label,
        occurrences=len(recent),
        pvalue=pvalue,
        detail=detail,
        evidence_days=[d for d, _, _ in consecutive if d > recent_cutoff],
        gate_ok=(r_recent >= INERTIA_RECENT_MIN and r_recent - r_earlier >= INERTIA_DELTA),
    )


def _coupling_signal(
    a_residuals: dict[date, float],
    b_residuals: dict[date, float],
    today: date,
) -> _Signal | None:
    """Within-person COUPLING of two daily channels (energy ↔ mood): the
    Pearson correlation of their within-person residuals, recent vs the
    user's own earlier norm (Fisher z difference) — the same comparative
    machinery as inertia, applied across channels instead of across days.
    Surfaced only as a RISE ("moving together more than usual"), never as
    an absolute verdict; the evidence bar reuses the inertia constants
    deliberately (a cross-channel claim deserves at least as much proof).
    Returns None when either window lacks the minimum shared days."""
    recent_cutoff = today - timedelta(days=INERTIA_RECENT_DAYS)
    shared = sorted(set(a_residuals) & set(b_residuals))
    recent_days = [d for d in shared if d > recent_cutoff]
    earlier_days = [d for d in shared if d <= recent_cutoff]
    if len(recent_days) < INERTIA_MIN_PAIRS or len(earlier_days) < INERTIA_MIN_PAIRS:
        return None
    r_recent = _pearson(
        [a_residuals[d] for d in recent_days], [b_residuals[d] for d in recent_days]
    )
    r_earlier = _pearson(
        [a_residuals[d] for d in earlier_days], [b_residuals[d] for d in earlier_days]
    )
    if r_recent is None or r_earlier is None:
        return None
    pvalue = statsig.fisher_z_difference_p(r_recent, len(recent_days), r_earlier, len(earlier_days))
    return _Signal(
        pid="coupling:energy_mood",
        kind="energy_mood_coupling",
        label="energy and mood",
        occurrences=len(recent_days),
        pvalue=pvalue,
        detail={
            "coupling_recent": round(r_recent, 3),
            "coupling_earlier": round(r_earlier, 3),
            "window_days": INERTIA_RECENT_DAYS,
            "p_value": round(pvalue, 6),
            "channel": "energy_mood",
        },
        evidence_days=recent_days,
        gate_ok=(r_recent >= INERTIA_RECENT_MIN and r_recent - r_earlier >= INERTIA_DELTA),
    )


# LIWC-style causal+insight dictionary (deterministic, hand-curated to
# unambiguous forms — no stemming adventures). The evidence anchor: people
# whose writing INCREASES its use of causal ("because", "reason") and
# insight ("realize", "understand") words across sessions show the
# greatest health improvements — language moving from describing toward
# making sense (Pennebaker & Francis 1996; Campbell & Pennebaker 2003;
# Hevey 2014). Surfaced only as a within-person RISE, never a verdict.
SENSE_WORDS: frozenset[str] = frozenset(
    {
        # causal conjunction/nouns
        "because",
        "since",
        "reason",
        "reasons",
        "why",
        "cause",
        "causes",
        "caused",
        "effect",
        "effects",
        "therefore",
        "thus",
        "hence",
        "consequently",
        "result",
        "results",
        "resulted",
        "leads",
        "led",
        # insight/cognitive-processing verbs
        "realize",
        "realized",
        "realise",
        "realised",
        "understand",
        "understood",
        "consider",
        "considered",
        "recognize",
        "recognized",
        "recognise",
        "recognised",
        "learn",
        "learned",
        "learnt",
        "notice",
        "noticed",
        "insight",
        "perspective",
        "meaning",
        "explain",
        "explained",
        "figure",
        "figured",
        "reflect",
        "reflected",
    }
    | SENSE_WORDS_ES
)
SENSEMAKING_RECENT_DAYS = 28
SENSEMAKING_MIN_DAYS = 8  # density observations per window to trust a t-test
SENSEMAKING_RECENT_FLOOR = 0.8  # per-100-token density before any claim
SENSEMAKING_DELTA = 0.5  # ... and risen by this much vs the earlier window
SENSEMAKING_VARIANCE_FLOOR = 0.35  # measurement-noise floor for sparse text days


def _sense_density(tokens: list[str]) -> float | None:
    """Causal+insight words per 100 tokens. None when the entry is too
    short to measure honestly (fewer than 10 tokens)."""
    if len(tokens) < 10:
        return None
    hits = sum(1 for t in tokens if t in SENSE_WORDS)
    return 100.0 * hits / len(tokens)


def _detect_sense_making(day_densities: list[tuple[date, float]], today: date) -> _Signal | None:
    """The sense-making trajectory: per-day causal+insight word density,
    recent window vs the user's own earlier norm (Welch's t on per-day
    densities with a measurement-noise variance floor — the same shape as
    the mood-association tests). A comparative claim, never an absolute
    one: "leaning more on sense-making words than YOU used to"."""
    recent_cutoff = today - timedelta(days=SENSEMAKING_RECENT_DAYS)
    recent = [v for d, v in day_densities if d > recent_cutoff]
    earlier = [v for d, v in day_densities if d <= recent_cutoff]
    if len(recent) < SENSEMAKING_MIN_DAYS or len(earlier) < SENSEMAKING_MIN_DAYS:
        return None
    _, pvalue = statsig.welch_test(recent, earlier, variance_floor=SENSEMAKING_VARIANCE_FLOOR)
    mean_recent = sum(recent) / len(recent)
    mean_earlier = sum(earlier) / len(earlier)
    return _Signal(
        pid="sensemaking:causal_insight",
        kind="sense_making",
        label="sense-making words",
        occurrences=len(recent),
        pvalue=pvalue,
        detail={
            "density_recent": round(mean_recent, 2),
            "density_earlier": round(mean_earlier, 2),
            "window_days": SENSEMAKING_RECENT_DAYS,
            "p_value": round(pvalue, 6),
            "direction": "higher",
            "channel": "text",
        },
        evidence_days=[d for d, _ in day_densities if d > recent_cutoff],
        gate_ok=(
            mean_recent >= SENSEMAKING_RECENT_FLOOR
            and mean_recent - mean_earlier >= SENSEMAKING_DELTA
        ),
    )


# Measure activity variety with the Shannon entropy of weekly activity-tag frequencies in
# bits.
DIVERSITY_RECENT_WEEKS = 4
DIVERSITY_MIN_WEEKS = 4  # weekly entropy observations per window
DIVERSITY_DELTA = 0.35  # bits of entropy change vs the earlier window
DIVERSITY_VARIANCE_FLOOR = 0.25
DIVERSITY_MIN_TAG_DAYS = 2  # a week needs >= this many distinct tagged days
DIVERSITY_MIN_DISTINCT_TAGS = 2  # ... and >= this many distinct tags, to count


def _weekly_tag_entropies(tag_days: dict[str, set[date]]) -> list[tuple[date, float]]:
    """(week-start-monday, Miller-Madow-corrected entropy in bits) for every
    week that clears the volume floor, chronological.

    A week qualifies only with >= DIVERSITY_MIN_TAG_DAYS distinct tagged
    days AND >= DIVERSITY_MIN_DISTINCT_TAGS distinct tags (see the
    constants above). Entropy is the Miller-Madow bias-corrected
    estimator: H_mle + (m - 1) / (2 N ln 2) bits. Iteration is over
    sorted weeks and sorted tag sets — deterministic everywhere.
    """
    weeks: dict[date, dict[str, int]] = {}
    week_tag_days: dict[date, set[date]] = {}
    for tag, days in sorted(tag_days.items()):
        for d in days:
            week = d - timedelta(days=d.weekday())
            weeks.setdefault(week, {})
            weeks[week][tag] = weeks[week].get(tag, 0) + 1
            week_tag_days.setdefault(week, set()).add(d)
    out: list[tuple[date, float]] = []
    for week in sorted(weeks):
        counts = weeks[week]
        distinct_tags = len(counts)
        tagged_days = len(week_tag_days[week])
        if distinct_tags < DIVERSITY_MIN_DISTINCT_TAGS or tagged_days < DIVERSITY_MIN_TAG_DAYS:
            continue
        total = sum(counts.values())
        entropy = -sum((c / total) * math.log2(c / total) for c in counts.values() if c > 0)
        entropy += (distinct_tags - 1) / (2.0 * total * math.log(2.0))  # Miller-Madow
        out.append((week, entropy))
    return out


def _detect_activity_diversity(tag_days: dict[str, set[date]], today: date) -> _Signal | None:
    """The activity-diversity trajectory: weekly tag entropy, recent weeks
    vs the user's own earlier weeks (Welch's t with a noise floor). Both
    directions surface — narrowing and widening are different, equally
    honest observations."""
    distinct_tags = len(tag_days)
    if distinct_tags < 2:
        return None  # no variety to measure
    entropies = _weekly_tag_entropies(tag_days)
    cutoff = today - timedelta(days=7 * DIVERSITY_RECENT_WEEKS)
    recent = [v for d, v in entropies if d > cutoff]
    earlier = [v for d, v in entropies if d <= cutoff]
    if len(recent) < DIVERSITY_MIN_WEEKS or len(earlier) < DIVERSITY_MIN_WEEKS:
        return None
    _, pvalue = statsig.welch_test(recent, earlier, variance_floor=DIVERSITY_VARIANCE_FLOOR)
    mean_recent = sum(recent) / len(recent)
    mean_earlier = sum(earlier) / len(earlier)
    direction = "narrowed" if mean_recent < mean_earlier else "widened"
    return _Signal(
        pid="diversity:activity_tags",
        kind="activity_diversity",
        label="activity variety",
        occurrences=len(recent),
        pvalue=pvalue,
        detail={
            "entropy_recent": round(mean_recent, 2),
            "entropy_earlier": round(mean_earlier, 2),
            "window_weeks": DIVERSITY_RECENT_WEEKS,
            "p_value": round(pvalue, 6),
            "direction": direction,
            "channel": "activity_tags",
        },
        evidence_days=[d for d, _ in entropies if d > cutoff],
        gate_ok=abs(mean_recent - mean_earlier) >= DIVERSITY_DELTA,
    )


def _detect_mood_dynamics(
    day_sentiments: list[tuple[date, float]],
    day_residuals: dict[date, float],
    today: date,
) -> list[_Signal]:
    """Within-person mood dynamics: inertia and instability (Houben 2015).

    Emotional inertia — how strongly today's mood predicts tomorrow's —
    and affective instability are meta-analytically tied to lower
    wellbeing (Kuppens 2010; Houben et al. 2015). Both are surfaced only
    as a CHANGE from the user's own earlier norm ("more than usual for
    you"), never as an absolute verdict; individual cutoffs are not
    validated and we do not pretend otherwise.
    """
    signals: list[_Signal] = []
    recent_cutoff = today - timedelta(days=INERTIA_RECENT_DAYS)

    # --- inertia: lag-1 autocorrelation of daily mood, recent vs earlier.
    inertia = _inertia_signal(day_sentiments, "inertia:mood", "inertia", "day-to-day mood", today)
    if inertia is not None:
        signals.append(inertia)

    # --- instability: spread of within-person residuals, recent vs earlier.
    residual_days = sorted(day_residuals)
    recent_vals = [day_residuals[d] for d in residual_days if d > recent_cutoff]
    earlier_vals = [day_residuals[d] for d in residual_days if d <= recent_cutoff]
    if len(recent_vals) >= INSTABILITY_MIN_DAYS and len(earlier_vals) >= INSTABILITY_MIN_DAYS:
        sd_recent = statsig.sample_sd(recent_vals)
        sd_earlier = statsig.sample_sd(earlier_vals)
        # Include the Brown-Forsythe spread test in the multiple-testing family even when
        # effect-size gates fail.
        resid_phi = _daily_lag1_autocorr(day_residuals)
        pvalue = statsig.brown_forsythe_upper_p(
            recent_vals,
            earlier_vals,
            n_eff_x=statsig.effective_sample_size(len(recent_vals), resid_phi),
            n_eff_y=statsig.effective_sample_size(len(earlier_vals), resid_phi),
        )
        signals.append(
            _Signal(
                pid="instability:mood",
                kind="instability",
                label="daily mood",
                occurrences=len(recent_vals),
                pvalue=pvalue,
                detail={
                    "spread_recent": round(sd_recent, 3),
                    "spread_earlier": round(sd_earlier, 3),
                    "window_days": INSTABILITY_RECENT_DAYS,
                    "p_value": round(pvalue, 6),
                },
                evidence_days=[d for d in residual_days if d > recent_cutoff],
                gate_ok=(
                    sd_recent >= INSTABILITY_SD_FLOOR
                    and sd_recent >= INSTABILITY_RATIO * max(sd_earlier, 0.0)
                ),
            )
        )
    return signals


def _phrase_pid(kind: str, cluster_members: list[phrase_miner.SentenceRef]) -> str:
    """Derive the phrase pattern ID from the earliest member so changes to the
    representative sentence do not normally change the ID.
    """
    anchor = min(cluster_members, key=lambda r: (r.day, r.text))
    digest = hashlib.blake2b(anchor.text.encode("utf-8"), digest_size=6).hexdigest()
    return f"phrase:{digest}"


def _window_sentences(window: list[JournalEntry]) -> list[phrase_miner.SentenceRef]:
    """The window's clusterable sentences, budgeted newest-first.

    Fill the sentence budget NEWEST-first: when the cap bites, the
    sentences dropped are the oldest in the window — the same recency
    bias the window itself applies to entries. The final reverse keeps
    clustering input in chronological order, so results stay
    deterministic (and identical to before whenever the cap never hits).
    """
    sentences: list[phrase_miner.SentenceRef] = []
    for entry in reversed(window):
        for sentence in sentences_of(entry.text):
            sentences.append(phrase_miner.SentenceRef(text=sentence, day=entry.entry_date))
            if len(sentences) >= MAX_WINDOW_SENTENCES:
                break
        if len(sentences) >= MAX_WINDOW_SENTENCES:
            break
    sentences.reverse()
    return sentences


def _phrase_clusters(window: list[JournalEntry]) -> list[phrase_miner.PhraseCluster]:
    """The run's recurring-phrase clusters, computed ONCE per update.

    Both the phrase detector and the topic presence gate consume the same
    clustering — a word whose occurrences are all inside one repeated
    sentence is that sentence's story, not a topic (see _detect_topics).
    """
    return phrase_miner.near_duplicate_clusters(
        _window_sentences(window),
        min_size=PHRASE_MIN_OCCURRENCES,
        min_span_days=PHRASE_MIN_SPAN_DAYS,
        min_distinct_days=PHRASE_MIN_DISTINCT_DAYS,
    )


def _detect_phrases(
    clusters: list[phrase_miner.PhraseCluster],
    allow_rumination: bool = True,
    language: str | None = None,
    sentence_languages: dict[tuple[date, str], str] | None = None,
) -> list[_Signal]:
    """Near-duplicate clusters; negative ones surface as rumination.

    A recurring near-duplicate cluster is surfaced as a repeated *worry*
    when it reads negative (repetitive negative thinking, a transdiagnostic
    process — Ehring & Watkins 2008) or when it is non-positive and
    negation-heavy ("can't sleep, mind won't stop" — perseverative negative
    phrasing). Absolutist-word density (Al-Mosaiwi & Johnstone 2018) rides
    along in the detail. Non-negative repeats stay the neutral
    "recurring_phrase".

    ``allow_rumination=False`` (language gate): the negativity/negation
    classifiers are English, and scoring a language the lexicons do not
    know produces noise dressed as a worry. Repetition itself needs no
    lexicon, so clusters still surface for the tokenizable (Latin-script)
    languages — always as the neutral recurring_phrase kind.
    """
    signals: list[_Signal] = []
    for cluster in clusters:
        days = sorted({ref.day for ref in cluster.members})
        variants = sorted({ref.text for ref in cluster.members})
        # Score phrases using the corpus language's lexicon and negators.
        member_languages = [
            sentence_languages.get((ref.day, ref.text), "other")
            if sentence_languages is not None
            else language
            for ref in cluster.members
        ]
        member_sentiments = [
            sentiment_score(ref.text.split(), member_language)
            for ref, member_language in zip(cluster.members, member_languages)
        ]
        member_negators = [
            sum(1 for t in ref.text.split() if t in _negators_for(member_language))
            for ref, member_language in zip(cluster.members, member_languages)
        ]
        negativity = sum(member_sentiments) / len(member_sentiments)
        negators = sum(member_negators) / len(member_negators)
        # A supported-language window may contain unsupported entries.
        # Repetition remains observable there, but its stripped Latin
        # quotation cannot supply a negative-feeling classification. If
        # either source for a same-day phrase is unsupported, stay neutral.
        cluster_language_ok = "other" not in member_languages
        is_rumination = (
            allow_rumination
            and cluster_language_ok
            and (
                negativity <= RUMINATION_NEGATIVITY_MAX
                or (negativity <= 0.0 and negators >= RUMINATION_MIN_NEGATORS)
            )
        )
        kind = "rumination" if is_rumination else "recurring_phrase"
        tokens = " ".join(variants).split()
        anchor = min(cluster.members, key=lambda r: (r.day, r.text))
        detail: dict[str, Any] = {
            "span_days": cluster.span_days,
            "distinct_days": cluster.distinct_days,
            "first": days[0].isoformat(),
            "last": days[-1].isoformat(),
            "variants": variants[:3],
            # Keep the anchor text so an overlapping phrase cluster can recover its
            # identity after window rotation.
            "phrase_anchor": anchor.text[:200],
        }
        # Check every cluster variant before trimming the display list so a suppressed
        # phrase cannot disappear from the safety decision.
        if any(crisis.matches_suppress(variant) for variant in variants):
            detail["suppress_variant_seen"] = True
        if is_rumination:
            detail["negativity"] = round(negativity, 3)
            detail["mean_negators"] = round(negators, 2)
            detail["absolutist_per_100"] = absolutist_density(tokens)
        signals.append(
            _Signal(
                pid=_phrase_pid(kind, cluster.members),
                kind=kind,
                label=cluster.representative,
                occurrences=len(cluster.members),
                pvalue=None,
                detail=detail,
                evidence_days=days,
            )
        )
    return signals


def _detect_avoidance(
    day_themes: dict[date, set[str]],
    entry_days: set[date],
    today: date,
) -> list[_Signal]:
    """Test whether writing gaps after theme days differ from the user's ordinary
    writing rhythm.
    """
    days_sorted = sorted(entry_days)
    if len(days_sorted) < 2:
        return []
    last_day = days_sorted[-1]
    # Observable next-day transitions, bucketed by the FROM-day's weekday.
    weekday_skips: dict[int, int] = {}
    weekday_total: dict[int, int] = {}
    base_skips = 0
    base_total = 0
    for d in days_sorted:
        if d == last_day:
            break  # corpus ends here: censored
        next_day = d + timedelta(days=1)
        if next_day in entry_days:
            weekday_total[d.weekday()] = weekday_total.get(d.weekday(), 0) + 1
            base_total += 1
            continue  # wrote tomorrow: observable, not a skip
        weekday_skips[d.weekday()] = weekday_skips.get(d.weekday(), 0) + 1
        weekday_total[d.weekday()] = weekday_total.get(d.weekday(), 0) + 1
        base_total += 1
        base_skips += 1
    if base_total < 2 or not 0.0 < base_skips / base_total < 1.0:
        return []

    base_rate = base_skips / base_total

    def day_rate(d: date) -> float:
        total = weekday_total.get(d.weekday(), 0)
        if total < 3:
            return base_rate  # too few same-weekday references: the pooled rate
        return weekday_skips.get(d.weekday(), 0) / total

    signals: list[_Signal] = []
    themes = sorted({t for theme_set in day_themes.values() for t in theme_set})
    for theme in themes:
        observed = 0
        skips = 0
        skip_days: list[date] = []
        probs: list[float] = []
        for d in sorted(day_themes):
            if theme not in day_themes[d] or d == last_day:
                continue
            next_day = d + timedelta(days=1)
            if next_day in entry_days:
                observed += 1
                probs.append(day_rate(d))
                continue
            observed += 1
            skips += 1
            skip_days.append(d)
            probs.append(day_rate(d))
        if observed < AVOIDANCE_MIN_OBSERVED or skips < AVOIDANCE_MIN_SKIPS:
            continue
        share = skips / observed
        expected_rate = sum(probs) / observed
        pvalue = statsig.poisson_binomial_sf(skips, probs)
        signals.append(
            _Signal(
                pid=f"avoidance:{theme}",
                kind="avoidance",
                label=theme,
                occurrences=skips,
                pvalue=pvalue,
                detail={
                    "silences": skips,
                    "observed": observed,
                    "base_rate": round(base_rate, 3),
                    "expected_silences": round(sum(probs), 2),
                    "share": round(share, 3),
                    "p_value": round(pvalue, 6),
                },
                evidence_days=skip_days,
                gate_ok=share >= expected_rate + AVOIDANCE_MIN_LIFT,
            )
        )
    return signals


def _detect_cadence(entry_days: set[date], today: date) -> list[_Signal]:
    """Compare recent and earlier writing-gap regularity using the Brown-Forsythe spread
    test.
    """
    days_sorted = sorted(entry_days)
    recent_cutoff = today - timedelta(days=INERTIA_RECENT_DAYS)
    recent_days = [d for d in days_sorted if d > recent_cutoff]
    earlier_days = [d for d in days_sorted if d <= recent_cutoff]
    if len(recent_days) < CADENCE_MIN_DAYS or len(earlier_days) < CADENCE_MIN_DAYS:
        return []

    def gaps(day_list: list[date]) -> list[float]:
        return [float((b - a).days) for a, b in zip(day_list, day_list[1:])]

    recent_gaps = gaps(recent_days)
    earlier_gaps = gaps(earlier_days)
    if len(recent_gaps) < 3 or len(earlier_gaps) < 3:
        return []
    sd_recent = statsig.sample_sd(recent_gaps)
    sd_earlier = statsig.sample_sd(earlier_gaps)
    gap_phi = _lag1_autocorr(gaps(days_sorted))
    pvalue = statsig.brown_forsythe_upper_p(
        recent_gaps,
        earlier_gaps,
        n_eff_x=statsig.effective_sample_size(len(recent_gaps), gap_phi),
        n_eff_y=statsig.effective_sample_size(len(earlier_gaps), gap_phi),
    )
    return [
        _Signal(
            pid="cadence:rhythm",
            kind="cadence",
            label="writing rhythm",
            occurrences=len(recent_days),
            pvalue=pvalue,
            detail={
                "gap_spread_recent": round(sd_recent, 3),
                "gap_spread_earlier": round(sd_earlier, 3),
                "median_gap_recent": round(sorted(recent_gaps)[len(recent_gaps) // 2], 1),
                "p_value": round(pvalue, 6),
            },
            evidence_days=recent_days,
            gate_ok=(sd_recent >= 0.5 and sd_recent >= 1.5 * max(sd_earlier, 1e-9)),
        )
    ]


def _mood_reanchor_day(store: dict, today: date) -> date | None:
    """Return the latest mature evidence start for a previously established shift.

    The EWMA chart's baseline is the first quarter of the window — without
    this hook, a genuine shift that happened months ago keeps re-qualifying
    on every run as the window slides past it, and the card keeps saying
    your mood is lower/higher "lately" when it has been the new normal for
    a season. Once an established shift's first evidence is at least
    MOOD_SHIFT_REANCHOR_DAYS old, the chart starts a new baseline after
    that evidence. An unconfirmed shift keeps the original baseline
    available for its next qualification.
    """
    anchor: date | None = None
    for record in store["patterns"].values():
        if record.kind != "mood_shift" or record.state == "candidate":
            continue
        if record.state == "archived":
            days = record.qualification_days
            if len(days) < 2:
                continue
            # Promotion restarts first_qualified. The qualification spread
            # also preserves evidence of promotion once older days age out.
            spread = (date.fromisoformat(days[-1]) - date.fromisoformat(days[0])).days
            if (
                days[0] >= record.first_qualified
                and spread < WINDOW_STAT_REPLICATION_MIN_SPREAD_DAYS
            ):
                continue
        parsed = _parse_iso(record.first_seen)
        if parsed is None:
            continue
        start = date.fromisoformat(parsed)
        if today - start >= timedelta(days=MOOD_SHIFT_REANCHOR_DAYS):
            if anchor is None or start > anchor:
                anchor = start
    return anchor


def _detect_mood_shift(day_sentiments: list[tuple[date, float]]) -> list[_Signal]:
    """Detect sustained shifts from the user's daily mood baseline with an EWMA control
    chart. The baseline uses the first quarter of the window with at least ten
    observations.
    """
    n = len(day_sentiments)
    if n < MOOD_SHIFT_MIN_DAYS:
        return []
    baseline = day_sentiments[: max(MOOD_SHIFT_BASELINE_MIN, n // 4)]
    values = [s for _, s in baseline]
    mu = sum(values) / len(values)
    sigma = max(statsig.sample_sd(values), MOOD_SHIFT_SIGMA_FLOOR)
    sigma_ewma = sigma * math.sqrt(MOOD_SHIFT_LAMBDA / (2 - MOOD_SHIFT_LAMBDA))
    # Adjust EWMA variance for autocorrelation in the daily series.
    phi_raw = _lag1_autocorr([s for _, s in day_sentiments])
    # Clamp the correlation before division. A nearly constant series can round to one.
    phi_hat = 0.0
    if phi_raw is not None:
        phi_hat = max(0.0, min(phi_raw, 0.99) - 2.0 / math.sqrt(max(1, n - 1)))
    # Use separate estimates for widening the limits and looking up the alarm probability.
    phi_eff = phi_hat
    if phi_hat > 0.0:
        phi_eff = min(
            _MOOD_SHIFT_PHI_EFF_MAX,
            phi_hat + _MOOD_SHIFT_PHI_EFF_K / math.sqrt(max(1, n - 1)),
        )
    inflation = (1.0 + phi_eff) / (1.0 - phi_eff)
    sigma_ewma *= math.sqrt(min(max(inflation, 1.0), 16.0))
    upper = mu + MOOD_SHIFT_LIMIT * sigma_ewma
    lower = mu - MOOD_SHIFT_LIMIT * sigma_ewma

    ewma = mu
    signs: list[tuple[date, int]] = []
    last_ewma = mu
    for day, s in day_sentiments[len(baseline) :]:
        ewma = MOOD_SHIFT_LAMBDA * s + (1 - MOOD_SHIFT_LAMBDA) * ewma
        last_ewma = ewma
        sign = 1 if ewma > upper else (-1 if ewma < lower else 0)
        signs.append((day, sign))

    if not signs or signs[-1][1] == 0:
        return []
    tail = signs[-MOOD_SHIFT_TAIL:]
    last_sign = tail[-1][1]
    beyond = [day for day, sign in tail if sign == last_sign]
    if len(beyond) < MOOD_SHIFT_RUN:
        return []
    shift = last_ewma - mu
    direction = "lower" if last_sign < 0 else "higher"
    # The excursion IS a statistical claim (a control chart is a repeated
    # test): attach its p-value so it enters the BH family with everything
    # else instead of bypassing multiple-testing correction. The p is the
    # CALIBRATED per-recompute alarm probability of the exact run rule
    # (item 2a), magnitude-conditioned on the observed excursion — the
    # marginal normal tail of the last point ignored the scan that
    # selected it. The minimum meaningful shift is an effect gate and
    # filters the SURVIVORS — the test ran, so the family counts it.
    z_obs = abs(last_ewma - mu) / sigma_ewma if sigma_ewma > 0 else float(MOOD_SHIFT_LIMIT)
    # The p lookup indexes the SAME phi_eff the limits were widened with —
    # the table's calibration condition (limits widened with the row's phi)
    # is what makes the returned rate valid for this chart (see the
    # two-sided estimator comment above).
    pvalue = _ewma_alarm_probability(phi_eff, n, z_obs)
    return [
        _Signal(
            pid=f"mood_shift:{direction}",
            kind="mood_shift",
            label="recent mood",
            occurrences=len(beyond),
            pvalue=pvalue,
            detail={
                "direction": direction,
                "shift": round(shift, 3),
                "baseline": round(mu, 3),
                "current": round(last_ewma, 3),
                "beyond_limit_days": len(beyond),
                "p_value": round(pvalue, 6),
            },
            evidence_days=beyond,
            gate_ok=abs(shift) >= MOOD_SHIFT_MIN_SHIFT,
        )
    ]


# --- emergent topic discovery -------------------------------------------------------


def _cluster_covered_days(clusters: list[phrase_miner.PhraseCluster], label: str) -> set[date]:
    """Days on which a recurring-phrase cluster member contains *label*.

    Unigrams match on tokens; bigrams on ADJACENT token pairs (the label
    was mined from adjacent tokens, so the same adjacency is required here
    — a substring test would credit "xa b" with the bigram "a b").
    """
    covered: set[date] = set()
    for cluster in clusters:
        for ref in cluster.members:
            toks = ref.text.split()
            if " " in label:
                if any(f"{a} {b}" == label for a, b in zip(toks, toks[1:])):
                    covered.add(ref.day)
            elif label in toks:
                covered.add(ref.day)
    return covered


def _detect_topics(
    per_entry: list[tuple[JournalEntry, list[str], set[str], float]],
    phrase_clusters: list[phrase_miner.PhraseCluster],
    language: str = "en",
    entry_languages: dict[int, str] | None = None,
) -> list[_Signal]:
    """Discover recurring content n-grams the fixed lexicon does not cover.

    The theme lexicon knows nine universal themes; everything else a life
    revolves around — a new relationship, a startup, grief, guitar — must be
    found in the text itself. Candidates are unigrams and adjacent bigrams
    of content tokens (function words, theme words, sentiment carriers and
    absolutist markers are all excluded — those layers own them), recurring
    across enough entries and distinct days. A candidate surfaces either as
    RISING (recent-half share vs the user's own earlier-half base rate,
    exact binomial, into the run-wide Benjamini-Hochberg family — "X is
    taking up more space in your writing") or as a PERSISTENT presence (a
    direct measurement of share, ≥30% of entries — no null hypothesis
    applies).

    Three honesty rules worth calling out:

      * Every TESTABLE candidate's p-value is emitted pre-gate (the local
        Bonferroni this detector used to apply is subsumed by the
        run-wide family); the rising effect gates filter the corrected
        survivors downstream. A failing rising claim with a persistent
        presence still surfaces — as the presence variant (``fallback``).
      * Presence claims must clear a distinct-context bar: the same word
        followed by the same word every time ("another ordinary journal
        scribble…") is boilerplate, not a topic — measured: presence
        topics flooded pure-noise corpora (~5 cards/run) before the bar.
        Presence cards carry ``presence: true`` so the client can
        down-rank a measurement against tested claims.
      * …and a cluster-coverage bar on top of it (the follower bar is
        beatable: small-vocab noise hands every frequent word enough
        distinct followers — measured: 40/40 such runs surfaced 3–6
        presence cards, "'blanket' is a steady presence"). A candidate
        whose evidence days are ≥ TOPIC_PRESENCE_CLUSTER_COVER covered by
        the run's own recurring-phrase clusters has its occurrences
        explained by a repeated SENTENCE; the phrase detector already
        surfaces that sentence, so the presence claim is suppressed as
        the same measurement in a second hat. Rising (tested) claims are
        unaffected — a word can genuinely rise inside varied phrasing
        while a boilerplate sentence also repeats.
    """
    n = len(per_entry)
    if n < TOPIC_MIN_PER_HALF * 2:
        return []
    # Halves are split at the median entry DATE, not a fixed calendar offset:
    # a two-month journal has "earlier vs recent" just like an eight-month
    # one, and the comparison must work for both.
    split = per_entry[n // 2][0].entry_date

    doc_tokens: list[tuple[date, list[str]]] = []
    doc_languages: list[str] = []
    for entry, tokens, _, _ in per_entry:
        norm = [t[:-2] if t.endswith("'s") else t for t in tokens]
        doc_tokens.append((entry.entry_date, norm))
        doc_languages.append((entry_languages or {}).get(id(entry), language))
    recent_idx = {i for i, (d, _) in enumerate(doc_tokens) if d >= split}
    earlier_n = n - len(recent_idx)

    # A writing day contributes one trial regardless of how many entries mention the topic.
    all_days = {d for d, _ in doc_tokens}
    recent_days = {d for d in all_days if d >= split}
    earlier_days = all_days - recent_days
    recent_days_n = len(recent_days)
    earlier_days_n = len(earlier_days)

    # Exclude stopwords for the detected language so function words cannot become topic
    # cards.
    eligibility_stopwords: frozenset[str] = (
        TOPIC_STOPWORDS | LANGUAGE_FUNCTION_WORDS_ES if language == "es" else TOPIC_STOPWORDS
    )

    def eligible(token: str, entry_language: str) -> bool:
        if entry_language == "es" and token in LANGUAGE_FUNCTION_WORDS_ES:
            return False
        if token in eligibility_stopwords or token in NEGATORS or token in BUT_WORDS:
            return False
        if token in ABSOLUTIST_WORDS or token in INTENSIFIERS:
            return False
        if theme_for(token, entry_language) is not None:  # also catches theme inflections
            return False
        if any(f in SENTIMENT_LEXICON for f in word_forms(token)):
            return False
        return len(token) >= 4

    df_docs: dict[str, set[int]] = {}
    df_days: dict[str, set[date]] = {}
    followers: dict[str, set[str]] = {}
    for i, (day, tokens) in enumerate(doc_tokens):
        prev = None
        for j, tok in enumerate(tokens):
            if not eligible(tok, doc_languages[i]):
                prev = None
                continue
            following = tokens[j + 1] if j + 1 < len(tokens) else None
            for cand in (tok, f"{prev} {tok}") if prev else (tok,):
                df_docs.setdefault(cand, set()).add(i)
                df_days.setdefault(cand, set()).add(day)
                if following is not None:
                    followers.setdefault(cand, set()).add(following)
            prev = tok

    candidates: list[
        tuple[str, int, int, int, int, int]
    ] = []  # label, total, days, recent_df, recent_dd, earlier_dd
    for label, docs_hit in df_docs.items():
        total = len(docs_hit)
        days_n = len(df_days[label])
        if total < TOPIC_MIN_ENTRIES or days_n < TOPIC_MIN_DISTINCT_DAYS:
            continue
        recent_df = sum(1 for i in docs_hit if i in recent_idx)
        label_days = df_days[label]
        recent_dd = len(label_days & recent_days)
        earlier_dd = len(label_days & earlier_days)
        candidates.append((label, total, days_n, recent_df, recent_dd, earlier_dd))
    # Highest-document-frequency first: when "guitar" and "guitar practice"
    # both qualify downstream, the broader one wins and nested labels are
    # dropped (the dedupe itself happens post-correction in update()).
    candidates.sort(key=lambda c: (-c[1], c[0]))
    candidates = candidates[:TOPIC_MAX_CANDIDATES]

    recent_n = len(recent_idx)
    signals: list[_Signal] = []
    for label, total, days_n, recent_df, recent_dd, earlier_dd in candidates:
        share = total / n
        # The TESTED rising claim is day-level: what fraction of the half's
        # JOURNALING DAYS mention the topic (clustered entries cannot
        # inflate it). Entry shares stay in the detail for display.
        day_share_recent = recent_dd / recent_days_n if recent_days_n else 0.0
        day_share_earlier = earlier_dd / earlier_days_n if earlier_days_n else 0.0
        share_recent = recent_df / recent_n if recent_n else 0.0
        share_earlier = (total - recent_df) / earlier_n if earlier_n else 0.0
        pvalue: float | None = None
        gate_ok = False
        if recent_days_n >= TOPIC_MIN_PER_HALF and earlier_days_n >= TOPIC_MIN_PER_HALF:
            base = (earlier_dd + 0.5) / (earlier_days_n + 1)
            pvalue = statsig.binomial_sf(recent_dd, recent_days_n, base)
            gate_ok = (
                recent_dd >= TOPIC_RISING_MIN_RECENT
                and day_share_recent >= TOPIC_RISING_MIN_SHARE
                and day_share_recent >= base + TOPIC_RISING_MIN_GAIN
                # AND a substantial RELATIVE gain: the binomial p-value
                # conditions on a base estimated from the same window's
                # earlier half, so a chance-low earlier half makes an
                # ordinary recent half look "rising". Demanding the
                # recent rate roughly double the base keeps chance-low
                # baselines from manufacturing claims.
                and day_share_recent >= 2.0 * base + 0.05
            )
        is_presence = (
            total >= TOPIC_PRESENCE_MIN_ENTRIES
            and share >= TOPIC_PRESENCE_MIN_SHARE
            and share <= TOPIC_PRESENCE_MAX_SHARE
            and days_n >= TOPIC_PRESENCE_MIN_DAYS
            and len(followers.get(label, ())) >= TOPIC_PRESENCE_MIN_CONTEXTS
        )
        if is_presence:
            # Cluster-coverage bar: occurrences a repeated sentence already
            # explains (the engine surfaces that sentence as a phrase card)
            # must not double as a "steady presence" measurement.
            covered = _cluster_covered_days(phrase_clusters, label)
            if len(df_days[label] & covered) >= TOPIC_PRESENCE_CLUSTER_COVER * days_n:
                is_presence = False
        if pvalue is None and not is_presence:
            continue
        shared_detail: dict[str, Any] = {
            "entries": total,
            "distinct_days": days_n,
            "share": round(share, 3),
            "share_earlier": round(share_earlier, 3),
            "share_recent": round(share_recent, 3),
            "day_share_earlier": round(day_share_earlier, 3),
            "day_share_recent": round(day_share_recent, 3),
        }
        fallback: _Signal | None = None
        if is_presence:
            fallback = _Signal(
                pid=f"topic:{label}",
                kind="topic",
                label=label,
                occurrences=total,
                pvalue=None,
                detail={**shared_detail, "trend": "steady", "presence": True},
                evidence_days=sorted(df_days[label]),
            )
        if pvalue is None:
            # Untestable trend (thin halves): the presence variant, or
            # nothing, IS the signal.
            if fallback is not None:
                signals.append(fallback)
            continue
        signals.append(
            _Signal(
                pid=f"topic:{label}",
                kind="topic",
                label=label,
                occurrences=total,
                pvalue=pvalue,
                detail={**shared_detail, "trend": "rising", "p_value": round(pvalue, 6)},
                evidence_days=sorted(df_days[label]),
                gate_ok=gate_ok,
                fallback=fallback,
            )
        )
    return signals


# --- lifecycle merge ------------------------------------------------------------------

# The detail field that carries a claim's CORE semantics, per kind: when a
# re-qualification rewrites it, the claim itself has changed.
_SEMANTIC_DETAIL_KEYS = {
    "temporal": "day",  # the dominant weekday
    "mood_correlation": "direction",
    "link": "direction",
    "mood_shift": "direction",
}

# The near-duplicate family: pid anchored on an earliest member's text
# (see _phrase_pid), therefore exposed to anchor churn at the window and
# sentence-budget edges.
PHRASE_KINDS = frozenset({"rumination", "recurring_phrase"})


def _phrase_shingles(detail: dict) -> list[set[str]]:
    variants = detail.get("variants")
    texts = [detail.get("phrase_anchor")]
    if isinstance(variants, list):
        texts.extend(variants)
    return [phrase_miner.shingles(text.split()) for text in texts if isinstance(text, str) and text]


def _phrase_alias_pid(signal: _Signal, patterns: dict[str, StoredPattern]) -> str:
    """Reuse a stored phrase pattern ID when cluster overlap identifies an anchor
    outside the current window.
    """
    incoming = _phrase_shingles(signal.detail)
    if not incoming:
        return signal.pid
    best_pid: str | None = None
    best_score = phrase_miner.DEFAULT_JACCARD
    for record in patterns.values():
        if record.kind not in PHRASE_KINDS:
            continue
        stored = _phrase_shingles(record.detail)
        for left in incoming:
            for right in stored:
                if not left or not right:
                    continue
                score = len(left & right) / len(left | right)
                if score > best_score:
                    best_pid = record.pid
                    best_score = score
    return best_pid if best_pid is not None else signal.pid


def _semantic_flip(record: StoredPattern, signal: _Signal) -> bool:
    """True when a re-qualification rewrites the claim's core semantics
    (the dominant weekday flipped, a mood direction reversed)."""
    key = _SEMANTIC_DETAIL_KEYS.get(signal.kind)
    if key is None:
        return False
    old = record.detail.get(key)
    new = signal.detail.get(key)
    return old is not None and new is not None and old != new


def _iso(day: date) -> str:
    return day.isoformat()


def _replication_satisfied(record: StoredPattern, signal: _Signal) -> bool:
    """Require distinct qualification dates plus fresh evidence or sufficient movement
    of the analysis window, depending on the pattern kind.
    """
    if len(record.qualification_days) < 2:
        return False
    if record.kind in EVIDENCE_DATE_KINDS:
        # Count new evidence from the first qualification so intermediate recomputes cannot
        # reset progress.
        first_qualified = record.first_qualified
        if not first_qualified:
            return False
        new_days = sum(1 for day in signal.evidence_days if _iso(day) > first_qualified)
        return new_days >= 2
    spread = (
        date.fromisoformat(record.qualification_days[-1])
        - date.fromisoformat(record.qualification_days[0])
    ).days
    # Require fresh time coverage for window statistics and new observations for date-based
    # claims.
    minimum = (
        WINDOW_STAT_REPLICATION_MIN_SPREAD_DAYS
        if record.kind in WINDOW_STAT_KINDS
        else REPLICATION_MIN_SPREAD_DAYS
    )
    return spread >= minimum


def _merge_lifecycle(store: dict, qualified: list[_Signal], today: date) -> None:
    patterns: dict[str, StoredPattern] = store["patterns"]
    today_iso = _iso(today)
    qualified_pids = set()

    for signal in qualified:
        if signal.pid not in patterns and signal.kind in PHRASE_KINDS:
            # Reconnect an overlapping phrase cluster when the original anchor sentence
            # leaves the window.
            signal.pid = _phrase_alias_pid(signal, patterns)
        record = patterns.get(signal.pid)
        if record is not None and _semantic_flip(record, signal):
            # Semantic flip: the re-qualified claim contradicts the stored
            # one ("mostly on Sundays" → "mostly on Wednesdays"). Keeping
            # the pid would let the retired claim's evidence, age and
            # confirmation status prop up a claim that never earned them —
            # the label would silently change under an intact history. The
            # old record retires instead (a surfaced claim fades honestly;
            # a never-surfaced candidate archives quietly) and the flipped
            # signal continues under a fork pid: new candidate clock, and
            # for statistical kinds the replication gate re-applies.
            if record.state in ("emerging", "confirmed"):
                record.state = "fading"
            elif record.state == "candidate":
                record.state = "archived"
            base_pid = signal.pid
            # Older forks can expire before later forks. Search all remaining
            # IDs and prefer the earliest matching fork.
            semantic_key = _SEMANTIC_DETAIL_KEYS.get(signal.kind)
            reuse: StoredPattern | None = None
            if semantic_key is not None:
                target = signal.detail.get(semantic_key)
                fork_pid = re.compile(rf"{re.escape(base_pid)}~(?:[2-9]|[1-9][0-9]+)")
                reuse = min(
                    (
                        candidate
                        for pid, candidate in patterns.items()
                        if fork_pid.fullmatch(pid)
                        and candidate.kind == signal.kind
                        and candidate.detail.get(semantic_key) == target
                    ),
                    key=lambda candidate: (len(candidate.pid), candidate.pid),
                    default=None,
                )
            if reuse is not None:
                signal.pid = reuse.pid
                record = reuse
            else:
                suffix = 2
                while (
                    f"{base_pid}~{suffix}" in patterns or f"{base_pid}~{suffix}" in qualified_pids
                ):
                    suffix += 1
                signal.pid = f"{base_pid}~{suffix}"
                record = None
        qualified_pids.add(signal.pid)
        if record is None:
            record = StoredPattern(
                pid=signal.pid,
                kind=signal.kind,
                label=signal.label,
                first_seen=_iso(min(signal.evidence_days)),
                last_seen=_iso(max(signal.evidence_days)),
                first_qualified=today_iso,
                last_qualified=today_iso,
                occurrences=signal.occurrences,
                state="candidate",
                qualification_days=[],
                evidence_dates=[],
                feedback={},
                detail={},
            )
            patterns[signal.pid] = record
        record.kind = signal.kind
        # Cap at write time too (load caps at 200): a pattern label comes
        # from journal text and a 1 MiB single-sentence entry must not
        # become a 1 MiB stored label rendered on cards.
        record.label = signal.label[:200]
        record.occurrences = signal.occurrences
        record.detail = signal.detail
        record.first_seen = min(record.first_seen, _iso(min(signal.evidence_days)))
        record.last_seen = max(record.last_seen, _iso(max(signal.evidence_days)))
        record.last_qualified = today_iso
        record.first_qualified = record.first_qualified or today_iso
        days = sorted(set(record.qualification_days) | {today_iso})
        record.qualification_days = days[-QUALIFICATION_DAYS_CAP:]
        # Evidence accumulates the union of every run's days, capped to the
        # newest EVIDENCE_DATES_CAP. The replication gate's "new" comparison
        # anchors on first_qualified (stored on the record), not on this
        # set — the gate needs only the record and this run's signal.
        evidence = sorted(set(record.evidence_dates) | {_iso(d) for d in signal.evidence_days})
        record.evidence_dates = evidence[-EVIDENCE_DATES_CAP:]

        # Lifecycle promotion. DIRECT-measurement kinds: strong evidence
        # surfaces immediately; weaker signals must re-qualify on another
        # day (or age a week) first. STATISTICAL kinds get no instant or
        # age-based path. A statistical candidate needs a repeat qualification
        # with enough new evidence or time before it earns a card.
        if record.state == "candidate":
            spread = (
                date.fromisoformat(record.qualification_days[-1])
                - date.fromisoformat(record.qualification_days[0])
            ).days
            promoted = False
            if _is_statistical(record.kind, record.detail):
                if _replication_satisfied(record, signal):
                    promoted = True
            elif (
                record.occurrences >= STRONG_EVIDENCE
                or len(record.qualification_days) >= 2
                or (today - date.fromisoformat(record.first_qualified)).days >= PROMOTE_AGE_DAYS
                or spread >= PROMOTE_AGE_DAYS
            ):
                promoted = True
            if promoted:
                # Start the confirmation clock when the candidate becomes emerging.
                record.state = "emerging"
                record.first_qualified = today_iso
        if record.state == "emerging":
            if (today - date.fromisoformat(record.first_qualified)).days >= CONFIRM_AGE_DAYS:
                record.state = "confirmed"
        elif record.state in ("fading", "archived"):
            # Re-qualified: back in play, but as a fresh qualification —
            # the confirmation clock restarts here, or the next run's age
            # check would read the stale first_qualified and promote the
            # pattern straight to "confirmed" without re-proving itself.
            # Statistical kinds must also satisfy the evidence or time
            # requirement used for their initial promotion.
            if not _is_statistical(record.kind, record.detail) or _replication_satisfied(
                record, signal
            ):
                record.state = "emerging"
                record.first_qualified = today_iso

    # Age an unseen candidate without promoting it to a visible fading card.
    for pid in sorted(patterns):
        record = patterns[pid]
        if pid in qualified_pids:
            continue
        if not record.last_qualified:
            # Treat an invalid timestamp as stale so a corrupt record cannot stay visible
            # indefinitely.
            record.state = "archived"
            if (today - date.fromisoformat(record.first_seen or "1970-01-01")).days > DROP_DAYS:
                del patterns[pid]
            continue
        stale_days = (today - date.fromisoformat(record.last_qualified)).days
        if record.state == "candidate" and stale_days > GRACE_DAYS:
            record.state = "archived"
        if record.state in ACTIVE_STATES and stale_days > GRACE_DAYS:
            record.state = "fading"
        if record.state == "fading" and stale_days > ARCHIVE_DAYS:
            record.state = "archived"
        if record.state == "archived" and stale_days > DROP_DAYS:
            del patterns[pid]

    # Bounded store: evict archived-oldest first, then weakest.
    if len(patterns) > MAX_STORED_PATTERNS:
        ranked = sorted(
            patterns.items(),
            key=lambda kv: (
                kv[1].state != "archived",
                kv[1].last_qualified,
                kv[1].occurrences,
            ),
        )
        for pid, _ in ranked[: len(patterns) - MAX_STORED_PATTERNS]:
            del patterns[pid]


# --- the update entry point -------------------------------------------------------------


def _record_is_sensitive(record: StoredPattern) -> bool:
    """True when a surfaced pattern's own wording is suppress-tier crisis
    content (label, or any stored phrase variant — the representative is
    often the mildest phrasing of a darker cluster)."""
    if crisis.matches_suppress(record.label):
        return True
    # The detection-time flag covers variants omitted from the display list.
    if record.detail.get("suppress_variant_seen") is True:
        return True
    variants = record.detail.get("variants")
    if isinstance(variants, list):
        return any(
            isinstance(variant, str) and crisis.matches_suppress(variant) for variant in variants
        )
    return False


@dataclass
class BrainUpdate:
    new_state: dict
    surfaced: list[Pattern]
    stats: dict
    patterns_new: int
    patterns_fading: int


def update(
    state: dict,
    entries: list[JournalEntry],
    today: date,
    feedback: list[tuple[str, bool]] | None = None,
    muted: list[str] | None = None,
    unmuted: list[str] | None = None,
) -> BrainUpdate:
    """Fold the corpus into the persistent store; surface what earned it.

    Pure: the caller's ``state`` is never mutated. Copy-on-entry via a
    dump/load roundtrip — cheap (the store is capped at MAX_STORED_PATTERNS
    small records), and it doubles as normalization: whatever the caller
    held is re-validated exactly as if it had crossed the encrypted-store
    boundary. The recompute path reloads state from bytes each run anyway,
    so this changes nothing observable there.
    """
    if isinstance(state, dict) and isinstance(state.get("patterns"), dict):
        store = load_state(dump_state(state))
    else:
        store = fresh_state()

    cutoff = today - timedelta(days=WINDOW_DAYS)
    # Break same-day ties deterministically so floating-point sums do not depend on input
    # order.
    ordered = sorted(entries, key=lambda e: (e.entry_date, e.text))
    # The caller selects the calendar scope. This pure transform processes the supplied
    # dates without reference to a wall clock.
    window = [e for e in ordered if e.entry_date >= cutoff][-MAX_WINDOW_ENTRIES:]

    # Compute poor-sleep days before adding the synthetic theme to entries on those days.
    day_sleep_vals: dict[date, list[float]] = {}
    for entry in window:
        if entry.sleep_quality is not None:
            day_sleep_vals.setdefault(entry.entry_date, []).append(float(entry.sleep_quality))
    day_sleep_mean = {day: sum(v) / len(v) for day, v in day_sleep_vals.items()}
    poor_sleep_days: set[date] = set()
    if len(day_sleep_mean) >= SLEEP_MIN_RATED_NIGHTS:
        ordered_ratings = sorted(day_sleep_mean.values())
        mid = len(ordered_ratings) // 2
        median = (
            ordered_ratings[mid]
            if len(ordered_ratings) % 2 == 1
            else (ordered_ratings[mid - 1] + ordered_ratings[mid]) / 2
        )
        # Strictly below the user's own median = a rough night FOR THEM.
        poor_sleep_days = {day for day, q in day_sleep_mean.items() if q < median}
    tag_vocab: set[str] = set()
    tag_entries_count: dict[str, int] = {}
    tag_distinct_days: dict[str, set[date]] = {}
    for entry in window:
        tag_vocab.update(entry.tags)
        for tag in entry.tags:
            tag_entries_count[tag] = tag_entries_count.get(tag, 0) + 1
            tag_distinct_days.setdefault(tag, set()).add(entry.entry_date)
    # Cardinality ceiling for tag-derived themes (see TAG_MAX_THEMES):
    # ``tag_vocab`` stays complete for origin marking, but only the kept
    # tags ride the per-theme O(entries) detectors.
    kept_tags = _select_tag_themes(tag_entries_count, tag_distinct_days)

    # Tokenize first so language detection can choose the theme vocabulary before
    # extraction.
    entry_tokens: list[list[str]] = []
    entry_languages: list[str] = []
    window_latin_letters = 0
    window_letters = 0
    for entry in window:
        folded = _fold_sentiment_text(entry.text.lower())
        tokens = WORD_RE.findall(folded)
        latin_letters = sum("a" <= char <= "z" for char in folded)
        letters = sum(char.isalpha() for char in folded)
        window_latin_letters += latin_letters
        window_letters += letters
        entry_languages.append(_analysis_language(tokens, latin_letters, letters, bool(entry.text)))
        # Emoji ride along as their own tokens: they score mood through
        # EMOJI_VALENCES but never become themes or phrase shingles (the
        # theme/phrase lookups simply never match them). Counted per
        # OCCURRENCE on a VS16-canonicalized copy (item 10, see
        # _emoji_tokens): an entry of five sobs carries five sob tokens,
        # and a bare "❤" scores exactly like "❤️" — same grapheme, same
        # valence, counted once.
        tokens.extend(_emoji_tokens(entry.text))
        entry_tokens.append(tokens)

    # Unsupported languages can still use explicit mood tags.
    scored = [t for tokens in entry_tokens for t in tokens if len(t) >= 3]
    # Compare language-specific vocabulary coverage across the same token window.
    language = _analysis_language(
        scored, window_latin_letters, window_letters, any(entry.text for entry in window)
    )
    language_ok = language != "other"
    entry_language_by_id = {
        id(entry): entry_language for entry, entry_language in zip(window, entry_languages)
    }

    per_entry: list[tuple[JournalEntry, list[str], set[str], float]] = []
    for entry, tokens, entry_language in zip(window, entry_tokens, entry_languages):
        if entry.sentiment is not None and math.isfinite(entry.sentiment):
            # Client-supplied mood tag: clamped to the engine's scale. A
            # non-finite value (NaN poisons every average downstream) falls
            # back to scoring the text.
            sentiment = max(-1.0, min(1.0, entry.sentiment))
        else:
            sentiment = sentiment_score(tokens, entry_language)
        text_themes = (
            extract_themes(tokens, entry_language)
            if language_ok and entry_language != "other"
            else set()
        )
        themes = text_themes | (set(entry.tags) & kept_tags)
        if entry.entry_date in poor_sleep_days:
            themes.add(SLEEP_CHANNEL_THEME)
        per_entry.append((entry, tokens, themes, sentiment))

    # Compute person anchors once across the window, using the detected language's rules.
    person_window = [
        entry
        for entry, entry_language in zip(window, entry_languages)
        if entry_language == language
    ]
    if language == "en":
        person_names: set[str] = _person_candidates(person_window)
    elif language == "es":
        person_names = _person_candidates_es(person_window)
    else:
        person_names = set()
    if person_names:
        per_entry = [
            (
                entry,
                tokens,
                themes
                | {
                    n
                    for n in person_names
                    if entry_language == language and _person_mention(entry.text, n, language)
                },
                sentiment,
            )
            for (entry, tokens, themes, sentiment), entry_language in zip(
                per_entry, entry_languages
            )
        ]

    # Per-entry eligibility matters even in a supported-language window:
    # a minority of unsupported entries must not become fabricated mood.
    # Explicit finite ratings remain available regardless of script/text.
    eligible_entries = [
        item
        for item, entry_language in zip(per_entry, entry_languages)
        if (item[0].sentiment is not None and math.isfinite(item[0].sentiment))
        or (
            language_ok
            and entry_language != "other"
            and (bool(item[0].text) or item[0].sentiment is None)
        )
    ]

    day_buckets: dict[date, list[float]] = {}
    for entry, _, _, sentiment in eligible_entries:
        # Empty text with no explicit mood has no measured mood value.
        if not entry.text and entry.sentiment is None:
            continue
        day_buckets.setdefault(entry.entry_date, []).append(sentiment)
    day_sentiments = sorted((day, sum(v) / len(v)) for day, v in day_buckets.items())

    # Explicit energy reports form a separate daily channel.
    day_energy_buckets: dict[date, list[float]] = {}
    for entry in window:
        if entry.energy is not None and math.isfinite(entry.energy):
            day_energy_buckets.setdefault(entry.entry_date, []).append(
                max(-1.0, min(1.0, entry.energy))
            )
    day_energies = sorted((day, sum(v) / len(v)) for day, v in day_energy_buckets.items())

    # Track positive and negative affect separately so mixed feelings do not cancel each
    # other out.
    day_pa_buckets: dict[date, list[float]] = {}
    day_na_buckets: dict[date, list[float]] = {}
    if language_ok:
        for (entry, tokens, _, _), entry_language in zip(per_entry, entry_languages):
            if entry_language == "other":
                continue
            if entry.sentiment is not None:
                continue
            if not entry.text:
                # Skip entries that supply no affect evidence.
                continue
            pa, na = sentiment_components(tokens, entry_language)
            day_pa_buckets.setdefault(entry.entry_date, []).append(pa)
            day_na_buckets.setdefault(entry.entry_date, []).append(na)
    day_pa = sorted((day, sum(v) / len(v)) for day, v in day_pa_buckets.items())
    day_na = sorted((day, sum(v) / len(v)) for day, v in day_na_buckets.items())

    # Aggregate causal and insight-word densities by day.
    day_sense_buckets: dict[date, list[float]] = {}
    if language_ok:
        for (entry, tokens, _, _), entry_language in zip(per_entry, entry_languages):
            if entry_language == "other":
                continue
            density = _sense_density(tokens)
            if density is not None:
                day_sense_buckets.setdefault(entry.entry_date, []).append(density)
    day_sense = sorted((day, sum(v) / len(v)) for day, v in day_sense_buckets.items())

    # Keep the weekday denominator on the same eligible writing calendar as
    # the theme counts. A tag-only day can establish when an activity occurred
    # without contributing a zero mood to the separate mood comparison.
    calendar_days = {entry.entry_date for entry, _, _, _ in eligible_entries}
    weekday_days: dict[int, int] = {}
    for entry_day in calendar_days:
        weekday_days[entry_day.weekday()] = weekday_days.get(entry_day.weekday(), 0) + 1

    # Within-person residuals: each entry's mood minus the user's own rolling
    # baseline for that day. All mood ASSOCIATIONS run on these; level claims
    # (the EWMA chart) keep raw values, because "lower than your usual" is a
    # statement about levels, not deviations.
    baselines = _personal_baselines(day_sentiments)
    day_residuals = {day: mood - baselines.get(day, mood) for day, mood in day_sentiments}
    # Center residuals by weekday so a weekly rhythm alone cannot create a theme
    # association.
    assoc_residuals = _strip_weekday_effects(day_residuals)
    weekday_adjustment = {day: day_residuals[day] - assoc_residuals[day] for day in day_residuals}
    # Retain raw mood and its source so theme-word removal applies only to inferred values.
    residual_per_entry: list[tuple[JournalEntry, list[str], set[str], float, float, bool]] = [
        (
            entry,
            tokens,
            themes,
            sentiment
            - baselines.get(entry.entry_date, sentiment)
            - weekday_adjustment.get(entry.entry_date, 0.0),
            sentiment,
            entry.sentiment is not None and math.isfinite(entry.sentiment),
        )
        for entry, tokens, themes, sentiment in eligible_entries
    ]
    day_themes: dict[date, set[str]] = {}
    for entry, _, themes, _ in eligible_entries:
        day_themes.setdefault(entry.entry_date, set()).update(themes)

    signals: list[_Signal] = []
    if per_entry:
        # One nuisance estimate per run: lag-1 autocorrelation of the daily
        # WEEKDAY-DECONFOUNDED residual series (item 1: the same series the
        # mood/link Welch tests run on), deflating per-group n in those
        # tests (consecutive-day residuals are not independent evidence).
        resid_lag1 = _daily_lag1_autocorr(assoc_residuals)
        # The recurring-phrase clusters feed BOTH the phrase detector and
        # the topic presence gate (a presence a repeated sentence already
        # explains is the same measurement twice) — computed once per run.
        clusters = _phrase_clusters(window)
        sentence_languages: dict[tuple[date, str], str] = {}
        for entry_language in ("en", "es", "other"):
            # Each partition uses the same newest-first bound as clustering,
            # so it covers every member without retaining an unbounded map.
            for ref in _window_sentences(
                [entry for entry, lang in zip(window, entry_languages) if lang == entry_language]
            ):
                identity = (ref.day, ref.text)
                previous = sentence_languages.get(identity, entry_language)
                sentence_languages[identity] = (
                    entry_language if previous == entry_language else "other"
                )
        signals.extend(
            _detect_themes(
                residual_per_entry,
                weekday_days,
                len(calendar_days),
                resid_lag1,
                language,
                entry_language_by_id,
            )
        )
        signals.extend(
            _detect_phrases(
                clusters,
                allow_rumination=language_ok,
                language=language,
                sentence_languages=sentence_languages,
            )
        )
        # EWMA baseline re-anchor: once a stored shift is established, the
        # chart re-learns the new normal from post-shift data only.
        anchor = _mood_reanchor_day(store, today)
        shift_series = (
            day_sentiments
            if anchor is None
            else [(day, mood) for day, mood in day_sentiments if day > anchor]
        )
        signals.extend(_detect_mood_shift(shift_series))
        signals.extend(_detect_links(day_themes, assoc_residuals, today, resid_lag1))
        # Count every writing date, including days with no usable mood observation.
        entry_day_set = {entry.entry_date for entry in window}
        signals.extend(_detect_avoidance(day_themes, entry_day_set, today))
        signals.extend(_detect_cadence(entry_day_set, today))
        signals.extend(_detect_mood_dynamics(day_sentiments, day_residuals, today))
        energy_inertia = _inertia_signal(
            day_energies,
            "inertia:energy",
            "energy_inertia",
            "day-to-day energy",
            today,
            channel="energy",
        )
        if energy_inertia is not None:
            signals.append(energy_inertia)
        # PA/NA inertia: each affect stream gets its own carryover claim —
        # "your negative feelings have been carrying over" and "your
        # positive feelings have been carrying over" are different
        # observations, and neither is implied by the compound alone.
        pa_inertia = _inertia_signal(
            day_pa,
            "inertia:pa",
            "pa_inertia",
            "day-to-day positive feelings",
            today,
            channel="positive_affect",
        )
        if pa_inertia is not None:
            signals.append(pa_inertia)
        na_inertia = _inertia_signal(
            day_na,
            "inertia:na",
            "na_inertia",
            "day-to-day negative feelings",
            today,
            channel="negative_affect",
        )
        if na_inertia is not None:
            signals.append(na_inertia)
        # Energy ↔ mood coupling: cross-channel concordance on within-person
        # residuals, recent vs the user's own earlier norm. Needs both
        # channels present on enough shared days. Both channels are
        # weekday-deconfounded (item 1): two channels that share the user's
        # weekly rhythm would correlate through the calendar, not through
        # each other.
        energy_baselines = _personal_baselines(day_energies)
        energy_residuals = _strip_weekday_effects(
            {day: value - energy_baselines.get(day, value) for day, value in day_energies}
        )
        coupling = _coupling_signal(energy_residuals, assoc_residuals, today)
        if coupling is not None:
            signals.append(coupling)
        if language_ok:
            sense_making = _detect_sense_making(day_sense, today)
            if sense_making is not None:
                signals.append(sense_making)
        diversity = _detect_activity_diversity(tag_distinct_days, today)
        if diversity is not None:
            signals.append(diversity)
        if language_ok:
            text_entries = [
                item
                for item, entry_language in zip(per_entry, entry_languages)
                if entry_language != "other" and item[0].text
            ]
            signals.extend(_detect_topics(text_entries, clusters, language, entry_language_by_id))

    # Disclose whether a pattern uses patient-supplied tags.
    for signal in signals:
        # Attribute a tag to the pattern only when it contributed evidence.
        tag_days = tag_distinct_days.get(signal.label)
        if (
            signal.label in tag_vocab
            and tag_days is not None
            and any(day in tag_days for day in signal.evidence_days)
        ):
            signal.detail["source"] = "tag"
        if signal.label in person_names:
            signal.detail["source"] = "person"
        if signal.label == SLEEP_CHANNEL_THEME:
            signal.detail["channel"] = "sleep_quality"

    # Correct the full per-run family of candidates with a p-value.
    # Effect-size filters apply after correction. The mood-shift detector
    # supplies a candidate p-value when its chart satisfies the alarm rule.
    tested = [s for s in signals if s.pvalue is not None]
    pvalues: list[float] = []
    for signal in tested:
        # `tested` was filtered above; the explicit assertion lets the static
        # type retain the same invariant without weakening the runtime guard.
        assert signal.pvalue is not None
        pvalues.append(signal.pvalue)
    survivors = statsig.benjamini_hochberg(pvalues, q=ALPHA)
    surviving = {id(s) for s, keep in zip(tested, survivors) if keep}
    qualified: list[_Signal] = []
    for signal in signals:
        if signal.pvalue is None:
            qualified.append(signal)  # direct-measurement family
        elif id(signal) in surviving and signal.gate_ok:
            qualified.append(signal)  # tested claim survives correction
        elif signal.fallback is not None:
            qualified.append(signal.fallback)  # measured presence stands
    # Topic housekeeping happens post-correction: nested labels collapse
    # into the broader kept topic, rising claims outrank presence
    # measurements, and the per-run cap bounds what QUALIFIED — never the
    # family itself.
    ranked_topics = sorted(
        (s for s in qualified if s.kind == "topic"),
        key=lambda s: (s.pvalue is None, -s.occurrences, s.pid),
    )
    kept_tokens: set[str] = set()
    kept_topic_pids: set[str] = set()
    for topic in ranked_topics:
        toks = topic.label.split()
        if any(t in kept_tokens for t in toks) or len(kept_topic_pids) >= TOPIC_MAX_SIGNALS:
            continue
        kept_tokens.update(toks)
        kept_topic_pids.add(topic.pid)
    qualified = [s for s in qualified if s.kind != "topic" or s.pid in kept_topic_pids]
    # A theme may field several weekday candidates (all tested, all in the
    # family); only the best survivor becomes this run's pattern, and a
    # theme whose every candidate failed correction makes no claim.
    best_temporal: dict[str, _Signal] = {}
    for signal in qualified:
        if signal.kind != "temporal":
            continue
        current = best_temporal.get(signal.label)
        if current is None or signal.detail.get("day_count", 0) > current.detail.get(
            "day_count", 0
        ):
            best_temporal[signal.label] = signal
    if best_temporal:
        qualified = [s for s in qualified if s.kind != "temporal"]
        qualified.extend(best_temporal.values())
    qualified.sort(key=lambda s: s.pid)

    _merge_lifecycle(store, qualified, today)

    # Apply explicit question feedback to future question selection.
    if feedback:
        for pid, resonated in feedback[:100]:
            record = store["patterns"].get(pid)
            if record is None:
                continue
            key = "resonated" if resonated else "not_me"
            counts = dict(record.feedback)
            counts[key] = min(99, counts.get(key, 0) + 1)
            record.feedback = counts

    # Muting changes presentation while preserving the pattern's evidence and lifecycle.
    if muted or unmuted:
        muted_store = dict(store.get("muted") or {})
        for pid in (muted or [])[:100]:
            if isinstance(pid, str) and 1 <= len(pid) <= 128 and pid in store["patterns"]:
                muted_store[pid] = True
        for pid in (unmuted or [])[:100]:
            muted_store.pop(pid, None)
        while len(muted_store) > MUTED_STORED_CAP:
            muted_store.pop(next(iter(muted_store)))
        store["muted"] = muted_store

    surfaced_records: list[tuple[StoredPattern, float]] = []
    muted_records: list[tuple[StoredPattern, float]] = []
    for pid in sorted(store["patterns"]):
        record = store["patterns"][pid]
        if record.state not in SURFACED_STATES:
            continue
        evidence = [date.fromisoformat(d) for d in record.evidence_dates]
        surfaced_entry = (record, _decay_strength(evidence, today))
        if pid in (store.get("muted") or {}):
            muted_records.append(surfaced_entry)
        else:
            surfaced_records.append(surfaced_entry)
    for records in (surfaced_records, muted_records):
        records.sort(
            key=lambda item: (
                STATE_RANK.get(item[0].state, 3),
                -item[1],
                -item[0].occurrences,
                item[0].pid,
            )
        )
    surfaced_records = surfaced_records[:MAX_SURFACED]
    muted_records = muted_records[:MUTED_SURFACED_CAP]

    n_window_entries = len(per_entry)
    n_window_days = len({entry.entry_date for entry, _themes, _tokens, _score in per_entry})
    surfaced: list[Pattern] = []
    patterns_new = 0
    patterns_fading = 0
    for record, strength in surfaced_records + muted_records:
        is_muted = record.pid in (store.get("muted") or {})
        # A muted card is never "new" either: the flag exists to draw the
        # eye, and the eye is deliberately elsewhere.
        is_new = (
            bool(
                record.first_qualified
                and (today - date.fromisoformat(record.first_qualified)).days
                <= NEW_PATTERN_WINDOW_DAYS
            )
            and not is_muted
        )
        if is_new:
            patterns_new += 1
        if record.state == "fading":
            patterns_fading += 1
        surfaced.append(
            Pattern(
                kind=record.kind,
                label=record.label,
                occurrences=record.occurrences,
                confidence=round(strength, 3),
                detail={
                    **record.detail,
                    # Stable identity for external attachment (therapist notes):
                    # phrase-cluster pids are anchored on internal sentence
                    # refs, so kind+label alone cannot reconstruct them.
                    "pattern_pid": record.pid,
                    "pattern_state": record.state,
                    "strength": round(strength, 3),
                    "first_seen": record.first_seen,
                    "last_seen": record.last_seen,
                    "is_new": is_new,
                    "sample_days": n_window_days,
                    "sample_entries": n_window_entries,
                    # The days whose entries fed this pattern (capped at
                    # EVIDENCE_DATES_CAP). Powers the evidence drill-down: the
                    # patient's app and the therapist portal fetch the entries
                    # for exactly these dates. Dates only — never quotes text.
                    "evidence_dates": list(record.evidence_dates),
                    # Question-feedback taps (encrypted at rest with the rest
                    # of the state): powers feedback-aware question ranking.
                    "feedback": dict(record.feedback),
                    # Expose the saved mute preference with the card so clients can unmute
                    # it.
                    **({"muted": True} if is_muted else {}),
                    # Crisis interlock: when the wording itself is suppress-tier,
                    # the card is marked so the client renders the NON-QUOTING
                    # variant (and the question engine never touches it —
                    # enforced again there). Computed at surfacing time, never
                    # stored: the flag follows the current phrase contract.
                    **({"sensitive": True} if _record_is_sensitive(record) else {}),
                },
            )
        )

    history = store["history"]
    surfaced_pids = [r.pid for r, _ in surfaced_records]
    if not history or history[-1][0] != _iso(today):
        history.append([_iso(today), surfaced_pids])
        del history[:-HISTORY_DAYS]
    else:
        history[-1] = [_iso(today), surfaced_pids]

    # Average only entries with observed mood. An empty or truncated entry is not a neutral
    # observation.
    mood_observations = [
        item
        for item in eligible_entries
        if item[0].text or (item[0].sentiment is not None and math.isfinite(item[0].sentiment))
    ]
    sentiments = [s for _, _, _, s in mood_observations]
    explicit_mood = sum(
        entry.sentiment is not None and math.isfinite(entry.sentiment)
        for entry, _, _, _ in mood_observations
    )
    text_estimates = len(sentiments) - explicit_mood
    mood_source = (
        "mixed"
        if explicit_mood and text_estimates
        else "explicit_mood"
        if explicit_mood
        else "text_estimate"
        if text_estimates
        else "unavailable"
    )
    stats = {
        "total_entries": len(per_entry),
        # Expose the detected language so clients can explain when text analysis was
        # unavailable.
        "language": language,
        # Count writing days independently of mood tags and analysis language.
        "active_days": len({entry.entry_date for entry in window}),
        "avg_sentiment": round(sum(sentiments) / len(sentiments), 3) if sentiments else None,
        "mood_summary": {
            "observations": len(sentiments),
            "explicit_mood": explicit_mood,
            "text_estimates": text_estimates,
            "excluded_entries": len(per_entry) - len(sentiments),
            "source": mood_source,
        },
        "first_date": _iso(window[0].entry_date) if window else None,
        "last_date": _iso(window[-1].entry_date) if window else None,
    }
    return BrainUpdate(
        new_state=store,
        surfaced=surfaced,
        stats=stats,
        patterns_new=patterns_new,
        patterns_fading=patterns_fading,
    )
