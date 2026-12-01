"""The versioned OpenAPI wire schemas are a cross-client contract."""

import json
from datetime import date, datetime, timezone
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from app import schemas
from app.models import Entry

WIRE_SCHEMAS = Path(__file__).with_name("fixtures") / "openapi-wire-schemas.json"
EXPORT_WIRE_SCHEMA = WIRE_SCHEMAS.with_name("export-wire-schema.json")
SCHEMA_ANNOTATIONS = {"description", "examples", "title"}
BIGINT_MAX = 2**63 - 1
EXPORT_TIME = "2026-11-14T12:00:00Z"
LEGACY_EXPORT = {
    "version": 1,
    "exported_at": EXPORT_TIME,
    "user_id": "export-user",
    "salt": "legacy-salt",
    "llm_consent": False,
    "entries": [],
    "insights": [],
}


def wire_schema(value):
    if isinstance(value, dict):
        return {
            key: (
                {name: wire_schema(schema) for name, schema in item.items()}
                if key in {"properties", "$defs"}
                else wire_schema(item)
            )
            for key, item in value.items()
            if key not in SCHEMA_ANNOTATIONS
        }
    if isinstance(value, list):
        return [wire_schema(item) for item in value]
    return value


async def test_versioned_openapi_preserves_documented_request_and_response_shapes(client):
    response = await client.get("/openapi.json")
    assert response.status_code == 200
    actual = response.json()["components"]["schemas"]
    expected = json.loads(WIRE_SCHEMAS.read_text())
    assert set(actual) == set(expected)
    for name, schema in expected.items():
        assert wire_schema(actual[name]) == schema, name


def test_streamed_export_preserves_documented_wire_shape():
    # The endpoint streams this document, so it has no OpenAPI component.
    actual = wire_schema(schemas.ExportBundle.model_json_schema(mode="serialization"))
    assert actual == json.loads(EXPORT_WIRE_SCHEMA.read_text())


@pytest.mark.parametrize(
    ("model", "field", "maximum"),
    [
        (schemas.EntryCreate, "content_version", BIGINT_MAX),
        (schemas.EntryReplace, "content_version", BIGINT_MAX),
        (schemas.TherapistCustodyRequest, "expected_custody_version", BIGINT_MAX - 1),
        (schemas.TherapistCustodyRequest, "custody_version", BIGINT_MAX),
        (schemas.WrapKeyRotateRequest, "expected_custody_version", BIGINT_MAX),
        (schemas.NoteCreateRequest, "custody_version", BIGINT_MAX),
        (schemas.NoteRekeyItem, "base_version", BIGINT_MAX),
        (schemas.NoteRekeyRequest, "custody_version", BIGINT_MAX),
        (schemas.NoteUpdateRequest, "base_version", BIGINT_MAX),
        (schemas.NoteUpdateRequest, "custody_version", BIGINT_MAX),
    ],
)
def test_version_fields_validate_the_exact_bigint_boundary(model, field, maximum):
    # The OpenAPI numeric representation rounds near the signed BIGINT maximum.
    version = TypeAdapter(model.model_fields[field].rebuild_annotation())
    assert version.validate_python(maximum) == maximum
    with pytest.raises(ValidationError, match="less_than_equal"):
        version.validate_python(maximum + 1)


def test_legacy_export_defaults_preserve_missing_additive_metadata():
    document = schemas.ExportBundle.model_validate(LEGACY_EXPORT)
    assert document.model_dump(mode="json", exclude=set(LEGACY_EXPORT)) == {
        "username": None,
        "age_attestation_version": None,
        "age_attested_at": None,
        "recovery_enabled": False,
        "recovery_set_at": None,
        "recovery_scheme": None,
        "llm_consent_at": None,
        "llm_consent_disclosure": None,
        "llm_consent_policy": None,
        "voice_consent": False,
        "voice_consent_at": None,
        "voice_consent_disclosure": None,
        "voice_consent_policy": None,
        "shares": [],
        "consent_events": [],
        "access_log": [],
        "audio": [],
        "measures": [],
        "key_scheme": "v1",
        "wrapped_data_key": None,
        "kdf_params": None,
    }


@pytest.mark.parametrize("scheme", ["v1", "v2"])
def test_export_accepts_both_recovery_schemes(scheme):
    document = schemas.ExportBundle.model_validate({**LEGACY_EXPORT, "recovery_scheme": scheme})
    assert document.model_dump(mode="json")["recovery_scheme"] == scheme


@pytest.mark.parametrize(
    ("schema", "historical", "defaults"),
    [
        (
            schemas.InsightOut,
            {"kind": "brain", "for_date": None, "blob": "YQ==", "created_at": EXPORT_TIME},
            {"state_seq": 0},
        ),
        (
            schemas.AudioExportRow,
            {
                "id": "audio-id",
                "client_entry_id": "entry-id",
                "mime_type": "audio/ogg",
                "duration_seconds": 10,
                "size_bytes": 1,
                "expires_at": EXPORT_TIME,
                "blob": "YQ==",
            },
            {"content_version": 1, "created_at": None},
        ),
        (
            schemas.ConsentEventOut,
            {"id": "event-id", "kind": "voice", "action": "grant", "occurred_at": EXPORT_TIME},
            {
                "disclosure": None,
                "policy": None,
                "consent_id": None,
                "share_voice": None,
                "event_version": 1,
            },
        ),
        (
            schemas.ShareRecord,
            {
                "id": "share-id",
                "therapist_id": "therapist-id",
                "therapist_username": "therapist",
                "therapist_display_name": "Therapist",
                "status": "active",
                "granted_at": EXPORT_TIME,
                "scope": "all",
            },
            {"revoked_at": None, "disclosure": None, "share_voice": False},
        ),
    ],
)
def test_export_rows_preserve_defaults_for_older_documents(schema, historical, defaults):
    row = schema.model_validate(historical)
    assert row.model_dump(mode="json", exclude=set(historical)) == defaults


def test_export_entry_without_persisted_version_uses_first_generation():
    row = Entry(
        id="entry-id",
        client_entry_id="client-id",
        blob=b"example",
        entry_date=date(2026, 11, 14),
        received_at=datetime(2026, 11, 14, 12, tzinfo=timezone.utc),
    )
    exported = schemas.entry_out(row)
    assert exported.content_version == 1
    assert exported.blob == "ZXhhbXBsZQ=="
