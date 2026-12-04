"""Unauthenticated, non-personal server facts (client UI needs them to be
honest): the first writing day for analysis and whether the optional LLM
path exists at all. Contains no user data; same posture as /healthz."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request

from .. import __version__
from ..api.consents import SHARING_DISCLOSURE_VERSION
from ..cache import make_rate_limiter
from ..schemas import MetaResponse
from ..services import llm, stt
from ..services.threshold import FIRST_WRITING_DAY

router = APIRouter(prefix="/meta", tags=["meta"])

# The API major version the canonical mount serves under ("/api/v1").
API_VERSION = "v1"


@router.get(
    "",
    response_model=MetaResponse,
    # Share the operational rate limit across unauthenticated service metadata requests.
    dependencies=[Depends(make_rate_limiter("ops-health", "ops_rate_limit", "ops_rate_window"))],
)
async def get_meta(request: Request) -> MetaResponse:
    settings = request.app.state.settings
    # Expose provider and retention details only when external processing is configured.
    llm_available = bool(settings.llm_url.strip())
    return MetaResponse(
        version=__version__,
        api_version=API_VERSION,
        unlock_days=FIRST_WRITING_DAY,
        llm_available=llm_available,
        llm_provider_name=(settings.llm_provider_name.strip() or None) if llm_available else None,
        llm_data_retention=(settings.llm_data_retention.strip() or None) if llm_available else None,
        llm_disclosure_version=llm.LLM_DISCLOSURE_VERSION if llm_available else None,
        llm_policy_fingerprint=llm.processing_policy_fingerprint(settings),
        sharing_available=bool(settings.therapist_sharing_enabled),
        sharing_disclosure_version=(
            SHARING_DISCLOSURE_VERSION if settings.therapist_sharing_enabled else None
        ),
        sharing_access_log_retention_days=(
            settings.access_log_retention_days if settings.therapist_sharing_enabled else None
        ),
        # Advertise voice recording and its processing policy only when the feature and
        # transcription provider are available.
        audio_available=bool(settings.audio_enabled and settings.stt_url.strip()),
        stt_provider_name=(
            (settings.stt_provider_name.strip() or None)
            if settings.audio_enabled and settings.stt_url.strip()
            else None
        ),
        stt_data_retention=(
            (settings.stt_data_retention.strip() or None)
            if settings.audio_enabled and settings.stt_url.strip()
            else None
        ),
        stt_disclosure_version=(
            stt.STT_DISCLOSURE_VERSION
            if settings.audio_enabled and settings.stt_url.strip()
            else None
        ),
        stt_policy_fingerprint=(
            stt.processing_policy_fingerprint(settings)
            if settings.audio_enabled and settings.stt_url.strip()
            else None
        ),
    )
