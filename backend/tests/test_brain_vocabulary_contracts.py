"""Public theme and word-form behavior for ordinary journal vocabulary."""

from datetime import date, timedelta

import pytest

from app.services import brain
from app.services.patterns import JournalEntry


@pytest.mark.parametrize(
    ("theme", "tokens"),
    [
        (
            "work",
            "ascenso cliente colega correo curro despido empleo entrevista gerente jefe jefa "
            "jornada nomina oficina presentacion proyecto reunion sobrecarga trabajo turno",
        ),
        (
            "sleep",
            "agotada agotado cama cansada cansado cansancio descansar descanso despertar "
            "desperte desvelado desvelo dormi dormir duermo fatiga insomnio pesadilla siesta sueno",
        ),
        (
            "social",
            "aislado aislamiento amiga amigo companero compania conocer conocidos fiesta social soledad",
        ),
        (
            "family",
            "abuela abuelo bebe boda casa divorcio esposa esposo familia hermana hermano hija hijo "
            "madre mama marido nina nino padre papa pareja prima primo tia tio",
        ),
        (
            "health",
            "caminar correr dentista doctor doctora dolor ejercicio enfermedad enferma enfermo "
            "entrenar entrenamiento gimnasio gripe lesion medicamento medicina medico migrana "
            "paseo resfriado salud terapia terapeuta yoga",
        ),
        (
            "money",
            "ahorro alquiler arruinado banco bancarrota carisima carisimo caro deuda dinero factura gasto hipoteca "
            "impuesto prestamo presupuesto salario sueldo",
        ),
        (
            "study",
            "aprender apuntes biblioteca clase colegio deberes doctorado escuela estudiante "
            "estudiar estudio examen instituto lectura leer master profesora profesor repasar "
            "repaso tarea tesis universidad",
        ),
        (
            "food",
            "alcohol almuerzo antojo apetito azucar cafe carne cena cenar cerveza chocolate "
            "cocinar comida comer comi desayuno dieta dulce fruta hambre merienda pan pescado "
            "pizza postre receta restaurante verduras vino",
        ),
        (
            "weather",
            "calor fria frio humedad humedo invierno llovizna lluvia llueve llovio nevando "
            "nevar niebla nieve nube nublado otono primavera sol soleado tormenta verano ventoso viento",
        ),
    ],
)
def test_each_ordinary_spanish_theme_word_identifies_the_topic(theme, tokens):
    for token in tokens.split():
        assert brain.extract_themes([token], "es") == {theme}, token


@pytest.mark.parametrize(
    ("theme", "words"),
    [
        ("work", "work"),
        ("sleep", "sleep"),
        ("social", "friend"),
        ("family", "family"),
        ("health", "exercise"),
        ("money", "debt"),
        ("study", "study"),
        ("food", "breakfast"),
        ("weather", "rain"),
    ],
)
def test_common_english_theme_words_keep_their_meaning(theme, words):
    assert brain.extract_themes(words.split(), "en") == {theme}


@pytest.mark.parametrize(
    ("word", "included", "excluded"),
    [
        ("flies", {"fly"}, set()),
        ("ties", {"tie"}, {"ty"}),
        ("axes", {"ax", "axe"}, set()),
        ("yes", {"yes"}, {"y"}),
        ("dogs", {"dog"}, set()),
        ("bus", {"bus"}, {"bu"}),
        ("glass", {"glass"}, {"glas"}),
        ("baking", {"bake"}, set()),
        ("dying", {"die"}, {"dy", "dye"}),
        ("hopping", {"hop"}, set()),
        ("stopping", {"stop"}, set()),
        ("helping", {"help"}, {"hel"}),
        ("egging", {"egg"}, {"eg"}),
        ("shooing", {"shoo"}, {"sho"}),
        ("baked", {"bake"}, set()),
        ("hopped", {"hop"}, set()),
        ("helped", {"help"}, {"hel"}),
        ("egged", {"egg"}, {"eg"}),
        ("shooed", {"shoo"}, {"sho"}),
        ("tied", {"tied"}, {"ti", "tie"}),
    ],
)
def test_word_forms_keep_roots_and_avoid_overstripping(word, included, excluded):
    forms = brain.word_forms(word)
    assert forms[0] == word
    assert included.issubset(forms)
    assert excluded.isdisjoint(forms)


def test_contrast_preserves_the_magnitude_cap_for_each_feeling():
    tokens = "absolutely miserable but hopeful".split()

    assert brain.sentiment_components(tokens) == pytest.approx((0.8625, 0.5))


def test_sense_making_reports_the_count_of_causal_and_reflective_words():
    measured_notes = [
        ("I considered and recognised what caused the change because I understood the reason", 6),
        ("I realised why I noticed the change and learned to reflect on its meaning", 6),
        ("I tried to understand and explain the result so I could learn from the experience", 4),
        ("I recognise the effect now and therefore I can consider another perspective", 5),
        ("I saw several causes and effects since the delay led to more changes", 4),
        ("I noticed the schedule resulted in waiting and thus I reflected on its results", 5),
        ("I recognise why that leads to a problem and I figure the reason is time", 5),
        ("I learned to notice the cause and figured the reasons were worth discussing", 5),
        ("I realize and recognize the delay and hence I realise its consequence", 4),
        ("I recognised the shift and explained my insight and consequently I learnt a new way", 5),
        ("I realized the delayed start mattered and I recognized the new pattern", 2),
    ]
    date_last = date(2026, 12, 8)
    records = [
        JournalEntry(text, date_last - timedelta(days=offset))
        for offset, (text, _) in enumerate(measured_notes)
    ]
    earlier_reflection = "I notice we went to the market and came home in the rain"
    records.extend(
        JournalEntry(
            "We went to the market and then came home in the rain", date_last - timedelta(days=day)
        )
        for day in range(29, 40)
    )
    records.append(JournalEntry(earlier_reflection, date_last - timedelta(days=40)))

    result = brain.update(brain.fresh_state(), records, date_last)
    measurement = next(
        item for item in result.new_state["patterns"].values() if item.kind == "sense_making"
    )
    earlier_density = 100 / len(earlier_reflection.split()) / 12
    observed_density = sum(100 * count / len(text.split()) for text, count in measured_notes)

    assert measurement.detail["density_earlier"] == round(earlier_density, 2)
    assert measurement.detail["density_recent"] == round(observed_density / len(measured_notes), 2)


def _phrase_journal(notes):
    today = date(2026, 12, 8)
    entries = [JournalEntry(note, today - timedelta(days=age)) for age, note in enumerate(notes)]
    return brain.update(brain.fresh_state(), entries, today)


@pytest.mark.parametrize(
    ("note", "expected_kind"),
    [
        ("I never wrote it but I cannot say it", "rumination"),
        ("I do not know and cannot wait to see my joyful family", "recurring_phrase"),
    ],
)
def test_phrase_classification_uses_both_negation_and_the_measured_mood(note, expected_kind):
    result = _phrase_journal([note] * 11)

    (card,) = [item for item in result.surfaced if item.label == note.lower()]
    assert card.kind == expected_kind


def test_phrase_details_report_measurements_from_all_observed_variants():
    frequent = "I feel furious when that delayed train stops outside our station always"
    occasional = "I feel furious when that delayed train stops outside our station never"
    result = _phrase_journal([occasional] + [frequent] * 10)

    (card,) = [item for item in result.surfaced if item.kind == "rumination"]
    assert card.occurrences == 11
    assert card.detail["phrase_anchor"] == frequent.lower()
    assert card.detail["mean_negators"] == round(1 / 11, 2)
    assert card.detail["absolutist_per_100"] == round(
        200 / len(f"{frequent} {occasional}".split()), 2
    )


def test_phrase_details_keep_a_bounded_anchor_for_long_repeated_notes():
    note = (
        "the bus passes the bakery and stops beside the library before it turns toward the "
        "market where i usually stop to buy bread and then continue along the narrow street "
        "past the park and up the hill to my apartment"
    )
    result = _phrase_journal([note] * 11)

    (card,) = [item for item in result.surfaced if item.kind == "recurring_phrase"]
    assert len(note) > 200
    assert card.detail["phrase_anchor"] == note[:200]


@pytest.mark.parametrize("budget_fills_inside_entry", [True, False])
def test_phrase_window_keeps_older_evidence_beyond_its_sentence_budget_out(
    budget_fills_inside_entry,
):
    filler = "I put it away. "
    target = "The blue notebook waits beside my window. "
    notes = [filler * 40 for _ in range(100)]
    notes[0] = target + filler * (38 if budget_fills_inside_entry else 39)
    notes[7] = target + filler * 39
    notes.append(filler + target if budget_fills_inside_entry else target)

    result = _phrase_journal(notes)

    assert all(
        record.label != target.strip().rstrip(".").lower()
        for record in result.new_state["patterns"].values()
        if record.kind == "recurring_phrase"
    )
