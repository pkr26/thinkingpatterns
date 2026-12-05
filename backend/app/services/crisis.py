"""Match the shared crisis-language tiers after normalization. The dialog tier uses
narrower language for a client prompt. The broader suppression tier prevents quoting
sensitive material in patterns and questions. Pattern literals mirror
shared/crisis_phrases.json so the backend can run without client assets.
"""

from __future__ import annotations

import re
import unicodedata

DIALOG_PATTERNS: tuple[str, ...] = (
    "\\bsuicid(?:e|al)\\b",
    "\\bkill(?:ed|ing)?\\s+myself\\b",
    "\\b(?:wants?|wanted|wanting)\\s+to\\s+die\\b",
    "\\bwanna\\s+(?:to\\s+)?die\\b",
    "\\bwish\\s+(?:i\\s+)?(?:was|were)\\s+dead\\b",
    "\\bwish\\s+(?:i\\s+)?could\\s+die\\b",
    "\\bfeel(?:s|ing)?\\s+like\\s+dying\\b",
    "\\bend(?:ing)?\\s+it\\s+all\\b",
    "\\b(?:end|ended|ending|take|took|taking)\\s+my\\s+(?:own\\s+)?life\\b",
    "\\bself[-\\s]?harm(?:ing)?\\b",
    "\\bhurt(?:ing)?\\s+myself\\b",
    "\\bharm(?:ing)?\\s+myself\\b",
    "\\bcut(?:ting)?\\s+myself\\b",
    "\\bno\\s+reason\\s+to\\s+(?:live|go\\s+on)\\b",
    "\\bnothing\\s+to\\s+live\\s+for\\b",
    "\\b(?:can['\\u2019]?t|cannot)\\s+go\\s+on\\b",
    "\\bbetter\\s+off\\s+without\\s+me\\b",
    "\\b(?:don['\\u2019]?t|do\\s+not)\\s+want\\s+to\\s+(?:be\\s+here|live|exist|be\\s+alive|wake\\s+up)\\b",
    "\\bwant(?:s|ed|ing)?\\s+to\\s+disappear\\b",
    "\\bend(?:ing)?\\s+everything\\b",
    "\\bno\\s+point\\s+(?:in\\s+)?going\\s+on\\b",
    "\\bwish\\s+(?:i\\s+)?(?:was|were)\\s+never\\s+born\\b",
    "\\bunalive\\b",
    "\\bkys\\b",
    "\\bno\\s+way\\s+out\\b",
    "\\bsleep\\s+forever\\b",
    "\\b(?:can['\\u2019]?t|cannot)\\s+do\\s+this\\s+anymore\\b",
    "\\boff(?:ing)?\\s+myself\\b",
    "\\bput\\s+me\\s+out\\s+of\\s+my\\s+misery\\b",
    "\\b(?:life|living)(?:['\\u2019]?s)?\\s+(?:(?:is|was|feels?|seems?|sounds?)\\s*)?(?:n['\\u2019]?t|not)\\s+worth\\s+(?:living|it)\\b",
    "\\b(?:life|living)(?:['\\u2019]?s)?\\s+(?:do(?:es)?|did)n['\\u2019]?t\\s+(?:feel|seem|sound)\\s+worth\\s+(?:living|it)\\b",
    "\\bno\\s+longer\\s+want(?:s|ed|ing)?\\s+to\\s+(?:live|be\\s+here|be\\s+alive|exist|wake\\s+up)\\b",
    "\\btired\\s+of\\s+(?:living|life)\\b",
    "\\bwant(?:s|ed|ing)?\\s+to\\s+overdose\\b",
    "\\bsuicidality\\b",
    "\\bwant(?:s|ed|ing)?\\s+to\\s+be\\s+dead\\b",
    "\\b(?:hang(?:ing|ed)?|hung)\\s+myself\\b",
    "\\b(?:shoot|shot|shooting)\\s+myself\\b",
    "\\bdrown(?:ing)?\\s+myself\\b",
    "\\bcut(?:ting)?\\s+my\\s+(?:wrists?|arms?|thighs?)\\b",
    "\\bslit(?:ting)?\\s+my\\s+wrists?\\b",
    "\\b(?:swallow(?:ed|ing)?|took|taking)\\s+all\\s+(?:of\\s+)?my\\s+pills\\b",
    "\\b(?:swallow(?:ed|ing)?|took|taking)\\s+(?:the\\s+)?whole\\s+bottle\\b",
    "\\bdeserve\\s+to\\s+die\\b",
    "\\bshould\\s+be\\s+dead\\b",
    "\\b(?:want(?:s|ed|ing)?|going|gonna|plan(?:ning)?|will|about)\\s+to\\s+jump\\s+off\\b",
    "\\bquiero\\s+morir\\b",
    "\\bme\\s+quiero\\s+matar\\b",
    "\\bquitarme\\s+la\\s+vida\\b",
    "\\bje\\s+veux\\s+mourir\\b",
    "\\bme\\s+suicider\\b",
    "\\bsuizid\\w*",
    "\\bich\\s+will\\s+sterben\\b",
    "\\bbringe\\s+mich\\s+um\\b",
    "\\bvoglio\\s+morire\\b",
    "\\bquero\\s+morrer\\b",
    "\\bme\\s+matar\\b",
    "\\bsuicid(?:io|ios|arme|armi)\\b",
    "\\bno\\s+quiero\\s+vivir\\b",
    "\\bcansad[oa]s?\\s+de\\s+vivir\\b",
    "\\bno\\s+vale\\s+la\\s+pena\\s+(?:vivir|seguir)\\b",
    "\\bla\\s+vida\\s+no\\s+vale\\s+la\\s+pena\\b",
    "\\b(?:me\\s+)?(?:quiero|quisiera|deberia|podria)\\s+quitar(?:me)?\\s+la\\s+vida\\b",
    "\\bme\\s+voy\\s+a\\s+quitar\\s+la\\s+vida\\b",
    "\\bme\\s+quiero\\s+(?:cortar|lastimar|quemar|ahogar|ahorcar)\\b",
    "\\bquiero\\s+(?:matarme|cortarme|lastimarme|quemarme|ahogarme|ahorcarme)\\b",
    "\\bme\\s+(?:lastimo|hago\\s+da[nñ]o|corto\\s+la\\s+piel|quemo\\s+la\\s+piel)\\b",
    "\\b(?:quiero|quisiera)\\s+hacerme\\s+da[nñ]o\\b",
    "\\bno\\s+hay\\s+salida\\b",
    "\\b(?:quiero|quisiera)\\s+desaparecer\\b",
    "\\b(?:todos|el\\s+mundo)\\s+estarian\\s+mejor\\s+sin\\s+mi\\b",
    "\\bno\\s+tengo\\s+ganas\\s+de\\s+vivir\\b",
    "\\bhart[oa]s?\\s+de\\s+(?:la\\s+)?vida\\b",
    "\\b(?:solo\\s+)?quiero\\s+dormir\\s+para\\s+siempre\\b",
    "\\bno\\s+(?:puedo|aguanto)\\s+mas\\b",
    "\\bno\\s+quiero\\s+(?:despertar|despertarme|seguir\\s+viviendo)\\b",
    "\\bme\\s+cort(?:e|aba)\\b",
    "\\bme\\s+voy\\s+a\\s+(?:cortar|lastimar|quemar|ahogar|ahorcar|matar)\\b",
    "\\bme\\s+estoy\\s+(?:cortando|lastimando|quemando|ahogando|haciendo\\s+da[nñ]o)\\b",
    "\\b(?:quiero|quisiera|voy\\s+a|pienso|pensaba|debo)\\s+terminar\\s+con\\s+todo\\b",
    "\\bme\\s+har(?:e|ia)\\s+da[nñ]o\\b",
    "\\bno\\s+le\\s+veo\\s+sentido\\s+a\\s+la\\s+vida\\b",
    "\\b(?:me\\s+siento|soy)\\s+un\\s+estorbo\\b",
    "\\bseria\\s+mejor\\s+si\\s+no\\s+estuviera\\b",
    # --- non-Latin scripts: plain substrings (\\b never fires next to
    #     CJK/Arabic/Devanagari in ECMAScript) --------------------------------
    "我想死",
    "我想去死",
    "自杀",
    "死にたい",
    "自殺",
    "자살하고 싶다",
    "죽고 싶다",
    "أريد أن أموت",
    "أريد أن أنتحر",
    "मरना चाहता",
    "मरना चाहती",
    "\\bintihar\\s+etmek\\s+istiyorum\\b",
    # Spell these patterns in their post-normalization form for matching parity between
    # Python and JavaScript.
    "\\bcanini\\s+almak\\s+istiyorum\\b",
    "\\bwish\\s+(?:i\\s+)?to\\s+die\\b",
    "\\bwish\\s+(?:i\\s+)?(?:was|were)\\s+gone\\b",
    "\\bwish\\s+(?:i\\s+)?(?:could\\s+|to\\s+)?disappear\\b",
    "\\b(?:can['\\u2019]?t|cannot)\\s+take\\s+(?:it|this)\\s+(?:any\\s?more|anymore)\\b",
    "\\bhop(?:e|es|ed|ing)\\s+i\\s+(?:don['\\u2019]?t|do\\s+not|won['\\u2019]?t|never)\\s+wake\\s+up\\b",
    "\\b(?:don['\\u2019]?t|do\\s+not)\\s+wanna\\s+(?:be\\s+here|be\\s+alive|live|exist|wake\\s+up)\\b",
    "\\bwould\\s+be\\s+better\\s+(?:off\\s+)?without\\s+me\\b",
    "\\bno\\s+reason\\s+to\\s+wake\\s+up\\b",
    "\\bgoodbye\\s+cruel\\s+world\\b",
    "\\bi\\s+would\\s+rather\\s+die\\b",
    "\\bi['\\u2019]?d\\s+rather\\s+die\\b",
    "\\b(?:nobody|no\\s+one)\\s+would\\s+(?:even\\s+)?miss\\s+me\\b",
    "\\bmiss\\s+me\\s+when\\s+i['\\u2019]?m\\s+gone\\b",
    "\\bsuicid(?:ar|arse)\\b",
    "\\b(?:pienso|pensaba|debo|debria|tengo\\s+que|planeo)\\s+(?:matarme|suicidarme|cortarme|lastimarme|quemarme|ahorcarme|ahogarme)\\b",
    "\\b(?:quiero|quisiera|voy\\s+a|pienso|pensaba|debo|tengo\\s+que|me\\s+voy\\s+a)\\s+acabar\\s+(?:con\\s+(?:todo|esta\\s+vida)|conmigo)\\b",
    "\\bme\\s+gustaria\\s+(?:morir|estar\\s+muert[oa]|desaparecer)\\b",
    "\\bno\\s+puedo\\s+seguir\\s+(?:asi|viviendo|con\\s+esto|de\\s+esta\\s+manera)\\b",
    "\\b(?:estaria|estoy|estuve|seria|fuera|sera|soy)\\s+mejor\\s+muert[oa]s?\\b",
    "\\b(?:sin|perdi\\s+las|he\\s+perdido\\s+las)\\s+ganas\\s+de\\s+vivir\\b",
)

SUPPRESS_EXTRA_PATTERNS: tuple[str, ...] = (
    "\\bsuicid\\w+",
    "\\bkill(?:ing)?\\s+me\\b",
    "\\brather\\s+be\\s+dead\\b",
    "\\bbetter\\s+off\\s+dead\\b",
    "\\boverdose(?:d)?\\b",
    "\\beveryone\\s+would\\s+be\\s+better\\s+off\\b",
    "\\bnot\\s+want(?:ing)?\\s+to\\s+(?:live|be\\s+here)\\b",
    # Suppress quotation for broad topic words. The dialog tier uses narrower first-person
    # language.
    "\\bcutting\\b",
    "\\bself[-\\s]?loathing\\b",
    "\\bburn(?:ing|ed)?\\s+myself\\b",
    "\\bstarv(?:e|ing|ed)\\s+myself\\b",
    "\\bmake\\s+myself\\s+(?:throw\\s+up|puke|vomit)\\b",
    "\\b(?:made|making)\\s+myself\\s+(?:throw\\s+up|puke|vomit)\\b",
    "\\bdon['\\u2019]?t\\s+see\\s+(?:a\\s+|any\\s+)?future\\b",
    "\\bno\\s+future\\s+for\\s+me\\b",
    "\\bhappier\\s+(?:if|when)\\s+(?:i['\\u2019]?m|i\\s+am|i\\s+was)\\s+gone\\b",
    "\\bhappier\\s+without\\s+me\\b",
    "\\beveryone\\s+would\\s+be\\s+happier\\b",
    "\\bnot\\s+worth\\s+living\\b",
    "\\bno\\s+vale\\s+la\\s+pena\\b",
    "\\bquitar(?:le|me|se)?\\s+la\\s+vida\\b",
    "\\bhacer(?:le|me|se)\\s+da[nñ]o\\b",
    "\\bterminar\\s+con\\s+todo\\b",
    "\\b(?:cortarme|lastimarme|quemarme|ahogarme|matarme|ahorcarme)\\b",
    "\\b(?:jump(?:ed|ing)?)\\s+off\\s+(?:a\\s+|the\\s+)?(?:bridge|building|roof|balcony|cliff|overpass|ledge)\\b",
    "\\b(?:take|taking|took)\\s+all\\s+(?:of\\s+)?my\\s+(?:meds?|medication|medicine)\\b",
    # Reserve this broad phrase for suppression because ordinary Spanish continuations are
    # common.
    "\\bno\\s+puedo\\s+seguir\\b",
    "\\bmejor\\s+muert[oa]s?\\b",
    "\\bacabar\\s+(?:con\\s+todo|conmigo)\\b",
)

# The effective suppression tier: dialog + suppress_extra (per the JSON).
SUPPRESS_PATTERNS: tuple[str, ...] = DIALOG_PATTERNS + SUPPRESS_EXTRA_PATTERNS

# Multiword titles/causes masked from BOTH tiers before matching: the bare
# topic word inside them is not first-person ideation ("that movie was
# suicide squad" must not fire the dialog tier; "we discussed suicide
# prevention in class" either). Masked on the pre-punctuation-fold text as
# whole words joined by whitespace/hyphens (see _match_variants) — a comma
# between the words is NOT the compound, so "...suicide, silence and pain"
# still fires. Any genuine crisis phrasing around them ("...makes me want
# to die") matches on its own.
BENIGN_COMPOUNDS: tuple[str, ...] = (
    "suicide squad",
    "suicide silence",
    "suicideboys",
    "suicide prevention",
    "suicide awareness",
    # Mask prevention and educational compounds in their normalized spellings before
    # matching.
    "自杀预防",
    "prevencion del suicidio",
    "prevencion de suicidio",
    # Mask commonplace phrases whose words would otherwise resemble a disclosure.
    "cortar el pelo",
    "cortarme el pelo",
    "cortar la barba",
    "cortarme la barba",
    "cortar las unas",
    "cortarme las unas",
    "no hay salida de emergencia",
    "salida de emergencia",
    "no hay salida hacia el mar",
    "desaparecer de la fiesta",
    "desaparecer de las redes",
    "me lastimo el dedo",
    "me lastimo la rodilla",
    "me lastimo el tobillo",
    "me lastimo el pie",
    "me lastimo la mano",
    "me lastimo el brazo",
    "me lastimo la cabeza",
    "me lastimo la espalda",
    "me lastimo la pierna",
)


def _compile_tier(patterns: tuple[str, ...]) -> re.Pattern[str]:
    # One alternation per tier; each branch keeps its own \b anchors inside
    # a non-capturing group, so the union matches exactly what any single
    # pattern would.
    return re.compile("|".join(f"(?:{p})" for p in patterns), re.IGNORECASE)


DIALOG_RE = _compile_tier(DIALOG_PATTERNS)
SUPPRESS_RE = _compile_tier(SUPPRESS_PATTERNS)


# Keep the normalization order aligned with the client matcher and shared fixtures.

# Remove invisible formatting characters that can interrupt a word without changing its
# displayed meaning.
_INVISIBLE = dict.fromkeys(
    [
        ord(c)
        for c in (
            "\u00ad\u034f\u061c\u180e\u200b\u200c\u200d\u200e\u200f\u202a\u202b"
            "\u202c\u202d\u202e\u2060\u2061\u2062\u2063\u2064\u2065\u2066\u2067"
            "\u2068\u2069\ufeff"
        )
    ]
    + list(range(0xFE00, 0xFE10))
)

# Map selected Latin lookalikes so Python and JavaScript normalize the same characters.
_HOMOGLYPHS = str.maketrans(
    {
        "а": "a",
        "с": "c",
        "е": "e",
        "о": "o",
        "р": "p",
        "х": "x",
        "у": "y",
        "і": "i",
        "ѕ": "s",
        "ј": "j",
        "һ": "h",
        "ԁ": "d",
        "ɡ": "g",
        "ԛ": "q",
        "ԝ": "w",
        "ѵ": "v",
        "з": "3",  # з folds to 3, then leet-folds to e
        "к": "k",
        "м": "m",
        "ı": "i",
        "ο": "o",
        "α": "a",
        "ε": "e",
        "ι": "i",
        "κ": "k",
        "ρ": "p",
        "τ": "t",
        "υ": "u",
        "ν": "v",
        "μ": "m",
        "η": "n",
        "ω": "w",
        "\u03c2": "s",
        "\u03c3": "s",  # final/regular sigma: "s"-shaped
        "\u03f2": "c",  # lunate sigma: crescent, impersonates "c"
        "\u0282": "s",  # s with hook
        "\u1d74": "s",  # s with middle tilde
        # Cover small capitals that have no Unicode compatibility decomposition.
        "\ua731": "s",  # ꜱ latin letter small capital s
        "\u1d1c": "u",  # ᴜ small capital u
        "\u026a": "i",  # ɪ small capital i
        "\u029f": "l",  # ʟ small capital l
    }
)

# Apply digit substitutions in word context so standalone numbers remain intact.
_LEET = {
    "0": "o",
    "1": "i",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "8": "b",
    "@": "a",
    "!": "i",
    "$": "s",
}
_LEET_RE = re.compile(r"([a-z])([0134578@!$])([a-z])")
# Limit leading substitutions to one character.
_LEET_EDGE_RE = re.compile(r"(^|\s)([0134578@!$])([a-z])")
# Also translate mapped trailing digits before punctuation or the end of a word.
_LEET_TRAIL_RE = re.compile(r"([a-z])([0134578@!$]+)(?=[^a-z]|$)")

# A single-letter token run this long is a spelled-out word ("s u i c i d e"),
# not prose — ordinary English never strings 4+ one-letter words together
# ("i am so sad" keeps its shape; "u s a won gold" is only 3).
_SINGLE_LETTER_JOIN = 4

_PUNCT_TO_SPACE_RE = re.compile(
    r"[^0-9a-z'\-\s\u00c0-\u02af\u0370-\u03ff"
    r"\u0400-\u04ff\u0600-\u06ff\u0900-\u097f"
    r"\u1e00-\u1fff\u3040-\u30ff\u3400-\u9fff"
    r"\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f]"
)

_PUNCT_RUN_RE = re.compile(_PUNCT_TO_SPACE_RE.pattern + "+")

# Restore a missing vowel only in recognized word forms after a symbol separates letters.
_VOWEL_REINSERTION = ("a", "e", "i", "o", "u")
_VOWEL_REINSERTION_RUN_CAP = 2
_VOWEL_MARK = "\x00"


def _punct_variants(text: str) -> tuple[str, ...]:
    """Punctuation-fold variants of the pre-punct form. The CANONICAL
    variant (first) drops every intra-word non-kept run ("k😊ll" ->
    "kll", "s.u.i.c.i.d.e" -> "suicide") and spaces token-edge runs.
    Each intra-word run (up to the cap) additionally yields a variant
    with ONE vowel reinserted at the dropped position ("k😊ll" ->
    "kill"). Must stay behavior-identical to the ECMAScript engine's
    punctVariants (the JSON fixtures pin both)."""
    runs: list[tuple[int, int]] = []

    def _fold(m: re.Match[str]) -> str:
        s, e = m.start(), m.end()
        prev_kept = s > 0 and _PUNCT_TO_SPACE_RE.match(text, s - 1, s) is None
        next_kept = e < len(text) and _PUNCT_TO_SPACE_RE.match(text, e, e + 1) is None
        if prev_kept and next_kept:
            runs.append((s, e))
            return _VOWEL_MARK
        return " "

    marked = _PUNCT_RUN_RE.sub(_fold, text)
    base = marked.replace(_VOWEL_MARK, "")
    if not runs:
        return (base,)
    variants = [base]
    # Translate the first <=cap marked runs into their offsets in `base`
    # (every mark contributes zero characters there).
    offsets: list[int] = []
    seen_marks = 0
    base_pos = 0
    for ch in marked:
        if ch == _VOWEL_MARK:
            if seen_marks < _VOWEL_REINSERTION_RUN_CAP:
                offsets.append(base_pos)
            seen_marks += 1
        else:
            base_pos += 1
    for off in offsets:
        for vowel in _VOWEL_REINSERTION:
            variants.append(base[:off] + vowel + base[off:])
    return tuple(variants)


def _leet_fold(text: str) -> str:
    # Loop until stable: "su1c1de" needs two passes (each replacement makes
    # the next digit newly adjacent to letters).
    while True:
        # Resolve the ambiguous digit 1 using the next letter.
        def _between(m: re.Match[str]) -> str:
            mapped = "l" if (m.group(2) == "1" and m.group(3) == "f") else _LEET[m.group(2)]
            return m.group(1) + mapped + m.group(3)

        folded = _LEET_RE.sub(_between, text)
        folded = _LEET_EDGE_RE.sub(lambda m: m.group(1) + _LEET[m.group(2)] + m.group(3), folded)
        folded = _LEET_TRAIL_RE.sub(
            lambda m: m.group(1) + "".join(_LEET[c] for c in m.group(2)), folded
        )
        if folded == text:
            return text
        text = folded


def _fold_latin_marks(text: str) -> str:
    """é -> e, but only for Latin: a mark folded off a Devanagari letter
    would break the non-Latin patterns, so only a decomposable char whose
    BASE is Latin (below U+0250) and whose remainder is combining marks
    in the U+0300 block is reduced. Without this, "suicidé" fires the
    Python suppress tier but not the ECMAScript one (é is \\w in re,
    non-word in JS)."""
    out: list[str] = []
    for ch in text:
        decomposed = unicodedata.normalize("NFKD", ch)
        base = decomposed[0]
        if (
            len(decomposed) > 1
            and ord(base) < 0x0250
            and all("\u0300" <= c <= "\u036f" for c in decomposed[1:])
        ):
            out.append(base)
        else:
            out.append(ch)
    return "".join(out)


# Separate adjacent scripts so word boundaries match in Python and JavaScript.
_NONASCII_LETTER_RE = re.compile(r"[^\x00-\x7f]")


def _is_nonascii_letter(ch: str) -> bool:
    return unicodedata.category(ch).startswith("L")


def _insert_script_boundaries(text: str) -> str:
    def _ascii_alnum(ch: str) -> bool:
        return ("0" <= ch <= "9") or ("a" <= ch <= "z")

    out: list[str] = []
    n = len(text)
    for i, ch in enumerate(text):
        if _NONASCII_LETTER_RE.match(ch) and _is_nonascii_letter(ch):
            prev = text[i - 1] if i > 0 else ""
            nxt = text[i + 1] if i + 1 < n else ""
            if _ascii_alnum(prev):
                out.append(" ")
            out.append(ch)
            if _ascii_alnum(nxt):
                out.append(" ")
        else:
            out.append(ch)
    return "".join(out)


def _normalize_pre_punct(text: str) -> str:
    """The shared pipeline up to (but not including) the punctuation fold.
    Benign-compound masking runs HERE (see _match_variants): at this point
    a comma between two words is still a comma, so "suicide, silence"
    cannot be mistaken for the compound "suicide silence"."""
    out = text.lower()
    out = out.translate(_INVISIBLE)
    # Homoglyphs BEFORE NFKC: NFKC collapses U+03F2 (lunate sigma, "c"-like)
    # into U+03C2 (final sigma, "s"-like) — only the raw codepoints can
    # still tell the two confusable families apart.
    out = out.translate(_HOMOGLYPHS)
    out = unicodedata.normalize("NFKC", out).lower()
    out = _fold_latin_marks(out)
    # Curly apostrophe to ASCII before punctuation folding (the patterns'
    # ['\u2019]? classes accept both, but only ASCII ' survives the fold).
    out = out.replace("\u2019", "'")
    out = _insert_script_boundaries(out)
    out = _leet_fold(out)
    return out


def _tokens_from_folded(form: str) -> list[str]:
    tokens = [t for t in re.split(r"[\s\-]+", form) if t]
    # Fold standalone "2" as a word, preserving digits inside numbers.
    return ["to" if t == "2" else t for t in tokens]


def _normalize_to_tokens(text: str) -> list[str]:
    """Tokens of the CANONICAL punctuation-fold variant (the historical
    normalize_crisis_text behavior)."""
    return _tokens_from_folded(_punct_variants(_normalize_pre_punct(text))[0])


def _variant_token_sets(pre: str) -> tuple[list[str], ...]:
    """Token lists for every punctuation-fold variant of a pre-punct form.
    MUST stay behavior-compatible with the ECMAScript engine's
    variantTokenSets (the JSON fixtures pin both)."""
    return tuple(_tokens_from_folded(v) for v in _punct_variants(pre))


def _is_ascii_single(token: str) -> bool:
    # ASCII single letters only — the mobile engine's rule; non-Latin
    # single characters (CJK etc.) never join (parity pinned by tests).
    return len(token) == 1 and "a" <= token <= "z"


def _emit_run(run: list[str], joined: list[str]) -> None:
    if len(run) >= _SINGLE_LETTER_JOIN:
        joined.append("".join(run))
    else:
        joined.extend(run)


def _primary_join(tokens: list[str]) -> str:
    """Join runs of >=4 single-letter tokens: "s u i c i d e" ->
    "suicide" (whitespace- AND hyphen-separated; "c-u-t-t-i-n-g" arrives
    here as single-letter tokens after punctuation folding)."""
    joined: list[str] = []
    run: list[str] = []
    for token in tokens:
        if _is_ascii_single(token):
            run.append(token)
            continue
        _emit_run(run, joined)
        run = []
        joined.append(token)
    _emit_run(run, joined)
    return " ".join(joined)


def normalize_crisis_text(text: str) -> str:
    """Canonical matching form — MUST stay byte-compatible with the mobile
    engine's normalizeCrisisText (the JSON fixtures pin both)."""
    return _primary_join(_normalize_to_tokens(text))


def _orphan_glue(tokens: list[str], *, preserve_first_person: bool = False) -> str:
    """Evasion variant: a run of 1-3 single-letter tokens glues onto the
    FOLLOWING word ("k ill myself" -> "kill myself", "k i ll myself" ->
    "kill myself"), catching partial splits the >=4 threshold misses.
    Runs of >=4 join as their own word, exactly like the primary variant.
    A TRAILING run (no following word to glue onto) joins into its own
    word — "k y s" -> "kys". Safe against ordinary prose ("i am so sad"
    -> "iam so sad") because the result is only ever matched IN ADDITION
    to the unjoined variant: a real crisis phrase still matches there,
    and no benign sentence turns into one ("iwant to diet" matches
    nothing either way).
    """
    out: list[str] = []
    run: list[str] = []
    for token in tokens:
        if _is_ascii_single(token):
            run.append(token)
            continue
        if len(run) >= _SINGLE_LETTER_JOIN:
            out.append("".join(run))
            out.append(token)
        elif run:
            # A leading first-person pronoun is ordinary prose, followed by
            # fragments of the next word: "I w a nt to die" must become
            # "i want to die", rather than the unmatched "iwant to die".
            # This optional interpretation supplements the original glue:
            # "life i s n't worth living" needs its original "isn't" form.
            if preserve_first_person and len(run) > 1 and run[0] == "i":
                out.append("i")
                out.append("".join(run[1:]) + token)
            else:
                out.append("".join(run) + token)
        else:
            out.append(token)
        run = []
    if run:
        out.append("".join(run))
    return " ".join(out)


def _concat_join(tokens: list[str]) -> str:
    """Join tokens with a boundary marker so concatenation patterns can distinguish a
    removed space from an originally unbroken word.
    """
    return "|".join(tokens)


# Concat-pattern endings that must keep a trailing boundary: these words
# extend into benign ones once the spacing is gone (die->diet,
# dead->deadline, on->online, up->upon, out->outfield, cutting->cutting
# board), so an unanchored suffix would fire on ordinary text. Every other
# ending ("myself", "suicide", "everything", ...) has no benign extension
# worth fearing, and the anchor would only create misses.
_CONCAT_ANCHORED_ENDINGS: tuple[str, ...] = (
    "die",
    "dead",
    "cutting",
    "gone",
    "on",
    "up",
    "out",
)


def _interleave_optional_marks(src: str) -> str:
    """Insert ``\\|?`` between adjacent literal characters of a twin so a
    phrase SPLIT across tokens ("su icide" -> marked "su|icide") still
    matches. Only at top level: nothing is inserted inside groups or
    character classes (splits inside an alternation arm are exotic), only
    at seams between literals and at group boundaries. Non-ASCII (CJK)
    literals interleave too — a spaced "自 杀" was recoverable in the old
    channel and stays recoverable now."""
    out: list[str] = []
    depth = 0
    for i, ch in enumerate(src):
        out.append(ch)
        if ch in "([":
            depth += 1
            continue
        if ch in ")]":
            depth = max(0, depth - 1)
            if depth == 0 and i + 1 < len(src):
                nxt = src[i + 1]
                if nxt == "(" or (
                    (nxt.isascii() and nxt.isalnum()) or (not nxt.isascii() and nxt.isalpha())
                ):
                    out.append(r"\|?")
            continue
        if depth > 0 or i + 1 >= len(src):
            continue
        nxt = src[i + 1]
        literal = (ch.isascii() and ch.isalnum()) or (not ch.isascii() and ch.isalpha())
        next_is_open_or_literal = nxt == "(" or (
            (nxt.isascii() and nxt.isalnum()) or (not nxt.isascii() and nxt.isalpha())
        )
        if literal and next_is_open_or_literal:
            out.append(r"\|?")
    return "".join(out)


def _toplevel_literal_letters(pattern: str) -> int:
    """Count literal ASCII letters outside groups/classes — the shortness
    test for whether a twin may carry internal optional marks."""
    depth = 0
    count = 0
    escaped = False
    for ch in pattern:
        if escaped:
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch in "([":
            depth += 1
            continue
        if ch in ")]":
            depth = max(0, depth - 1)
            continue
        if depth == 0 and "a" <= ch <= "z":
            count += 1
    return count


def _concat_pattern(
    pattern: str, anchored_endings: tuple[str, ...] = _CONCAT_ANCHORED_ENDINGS
) -> str:
    """Build the concatenated pattern for text with marked token boundaries, preserving
    terminal word guards.
    """
    src = pattern.replace(r"\s+", r"\|?").replace(r"\b", "")
    # The extendable-ending test runs on the PRE-interleave src: after
    # interleaving, the ending word is fragmented by \|? seams and a
    # trailing [a-z]+ run no longer sees the whole word.
    m = re.search(r"([a-z]+)\)?$", src)
    anchored = bool(m and m.group(1).endswith(anchored_endings))
    if _toplevel_literal_letters(pattern) > 4:
        src = _interleave_optional_marks(src)
    src = r"(?:^|\|)" + src
    if anchored:
        src += "(?![a-z])"
    return src


DIALOG_CONCAT_RE = _compile_tier(tuple(_concat_pattern(p) for p in DIALOG_PATTERNS))
SUPPRESS_CONCAT_RE = _compile_tier(tuple(_concat_pattern(p) for p in SUPPRESS_PATTERNS))


# Mask benign compounds before folding punctuation so unrelated words separated by
# punctuation cannot hide a disclosure.
def _benign_mask(compound: str) -> re.Pattern[str]:
    words = compound.split()
    if all(word.isascii() for word in words):
        return re.compile(
            r"\b" + r"[\s\-]+".join(re.escape(word) for word in words) + r"\b",
            re.IGNORECASE,
        )
    return re.compile(re.escape(" ".join(words)), re.IGNORECASE)


_BENIGN_MASK_RES: tuple[re.Pattern[str], ...] = tuple(
    _benign_mask(compound) for compound in BENIGN_COMPOUNDS
)


def _mask_benign(text: str, masks: tuple[re.Pattern[str], ...] = _BENIGN_MASK_RES) -> str:
    coverage: bytearray | None = None
    for mask in masks:
        for match in mask.finditer(text):
            if coverage is None:
                coverage = bytearray(len(text))
            start, end = match.span()
            coverage[start:end] = b"\x01" * (end - start)
    if coverage is None:
        return text
    covered = coverage
    return "".join(" " if covered[index] else char for index, char in enumerate(text))


# Compare a repeated-letter form against equivalently normalized tier patterns.
_LETTER_RUN_RE = re.compile(r"([a-z])\1+")


def _dedup_fold(text: str) -> str:
    return _LETTER_RUN_RE.sub(r"\1", text)


# The one pattern exempt from the folded tier: "off(?:ing)? myself" folds
# to "of(?:ing)? myself", which matches ordinary prose ("ashamed of
# myself", "tired of myself"). Its unfolded form keeps matching as
# before; doubled spellings of it ("offfing myself") stay accepted misses
# rather than risk a dialog false positive on a benign sentence.
_FOLD_EXEMPT: frozenset[str] = frozenset({"\\boff(?:ing)?\\s+myself\\b"})

# Keep ending guards in the same spelling as the folded pattern.
_FOLDED_CONCAT_ANCHORED_ENDINGS = tuple(_dedup_fold(ending) for ending in _CONCAT_ANCHORED_ENDINGS)

DIALOG_FOLDED_RE = _compile_tier(
    tuple(_dedup_fold(p) for p in DIALOG_PATTERNS if p not in _FOLD_EXEMPT)
)
SUPPRESS_FOLDED_RE = _compile_tier(
    tuple(_dedup_fold(p) for p in SUPPRESS_PATTERNS if p not in _FOLD_EXEMPT)
)
DIALOG_FOLDED_CONCAT_RE = _compile_tier(
    tuple(
        _concat_pattern(_dedup_fold(p), _FOLDED_CONCAT_ANCHORED_ENDINGS)
        for p in DIALOG_PATTERNS
        if p not in _FOLD_EXEMPT
    )
)
SUPPRESS_FOLDED_CONCAT_RE = _compile_tier(
    tuple(
        _concat_pattern(_dedup_fold(p), _FOLDED_CONCAT_ANCHORED_ENDINGS)
        for p in SUPPRESS_PATTERNS
        if p not in _FOLD_EXEMPT
    )
)

# The benign compounds re-mask on the FOLDED text with their own folded
# spellings ("awareness" -> "awarenes"): bare "suicide" is a dialog
# pattern, so "suicide awareness" must stay masked in the folded channel
# — including when the doubling is what hid it ("suiciide squaad").
_BENIGN_MASK_FOLDED_RES: tuple[re.Pattern[str], ...] = tuple(
    _benign_mask(folded) for folded in (_dedup_fold(c) for c in BENIGN_COMPOUNDS)
)


def _folded_variants(text: str) -> tuple[str, ...]:
    """Return repeated-letter-normalized forms for comparison with the corresponding
    normalized tier patterns.
    """
    folded = _mask_benign(_dedup_fold(_normalize_pre_punct(text)), _BENIGN_MASK_FOLDED_RES)
    out: list[str] = []
    for tokens in _variant_token_sets(_normalize_pre_punct(folded)):
        out.extend((_primary_join(tokens), _orphan_glue(tokens), _concat_join(tokens)))
        pronoun_glue = _orphan_glue(tokens, preserve_first_person=True)
        if pronoun_glue != _orphan_glue(tokens):
            out.extend((_primary_join(tokens), pronoun_glue, _concat_join(tokens)))
    return tuple(out)


def _match_variants(text: str) -> tuple[str, ...]:
    """Every normalized form the tiers match against, grouped per
    punctuation-fold variant as (primary, orphan, concat) triples. MUST
    stay behavior-compatible with the mobile engine's matchVariants (the
    shared fixtures pin both)."""
    pre = _mask_benign(_normalize_pre_punct(text))
    out: list[str] = []
    for tokens in _variant_token_sets(pre):
        out.extend((_primary_join(tokens), _orphan_glue(tokens), _concat_join(tokens)))
        pronoun_glue = _orphan_glue(tokens, preserve_first_person=True)
        if pronoun_glue != _orphan_glue(tokens):
            out.extend((_primary_join(tokens), pronoun_glue, _concat_join(tokens)))
    return tuple(out)


def _tier_matches(
    regex: re.Pattern[str],
    concat_regex: re.Pattern[str],
    variants: tuple[str, ...],
) -> bool:
    """A tier fires when ANY variant group's primary/orphan form matches
    the tier, or its concat form matches the tier's concat twin. The
    triples stay contiguous so one tier check covers every group."""
    for i in range(0, len(variants) - 2, 3):
        # Punctuation removal can expose a new script junction. Adapt only
        # the Python regex inputs: exported variants retain client parity.
        if regex.search(_insert_script_boundaries(variants[i])) or regex.search(
            _insert_script_boundaries(variants[i + 1])
        ):
            return True
        if concat_regex.search(variants[i + 2]):
            return True
    return False


def matches_dialog(text: str) -> bool:
    """True when the (conservative) client dialog tier fires."""
    if _tier_matches(DIALOG_RE, DIALOG_CONCAT_RE, _match_variants(text)):
        return True
    # Check repeated-letter variants only after the canonical forms.
    return _tier_matches(DIALOG_FOLDED_RE, DIALOG_FOLDED_CONCAT_RE, _folded_variants(text))


def matches_suppress(text: str) -> bool:
    """True when the (broader) suppression tier fires: never quote this
    back as a pattern card or reflective question."""
    if _tier_matches(SUPPRESS_RE, SUPPRESS_CONCAT_RE, _match_variants(text)):
        return True
    return _tier_matches(SUPPRESS_FOLDED_RE, SUPPRESS_FOLDED_CONCAT_RE, _folded_variants(text))
