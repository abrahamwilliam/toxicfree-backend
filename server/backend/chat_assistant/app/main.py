from contextlib import asynccontextmanager
from datetime import datetime, time, timedelta, timezone
from uuid import uuid4
import re

import httpx
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .agent import ToxicFreeAgent
from .config import settings
from .semantic_cache import find_semantic_answer, initialize_semantic_cache, save_semantic_answer
from .storage import (
    complete_chat_question,
    ensure_conversation,
    get_chat_question_usage,
    get_recent_messages,
    initialize_storage,
    list_conversations,
    release_chat_question,
    reserve_chat_question,
)

agent = ToxicFreeAgent()


@asynccontextmanager
async def lifespan(_: FastAPI):
    initialize_storage()
    initialize_semantic_cache()
    yield


app = FastAPI(
    title="ToxicFree Chat API",
    version="1.0.0",
    description="LangGraph chat assistant backed by Ollama and ToxicFree product/ingredient APIs.",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=settings.chat_max_message_chars)
    conversation_id: str | None = None
    # ISO-3166-1 alpha-2 country from the mobile app/device locale or user-selected shopping region.
    country: str | None = Field(default=None, min_length=2, max_length=2)


async def authenticate(authorization: str | None) -> tuple[str, str]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="AUTH_REQUIRED")
    async with httpx.AsyncClient(timeout=12) as client:
        try:
            response = await client.get(
                f"{settings.toxicfree_api_url.rstrip('/')}/me",
                headers={"Authorization": authorization},
            )
        except httpx.RequestError as exc:
            raise HTTPException(status_code=503, detail="TOXICFREE_API_UNAVAILABLE") from exc
    if response.status_code == 401:
        raise HTTPException(status_code=401, detail="INVALID_ACCESS_TOKEN")
    if not response.is_success:
        raise HTTPException(status_code=503, detail="TOXICFREE_AUTH_CHECK_FAILED")
    user = response.json()
    return str(user["userId"]), authorization


async def get_subscription_plan(authorization: str) -> bool:
    """Read premium entitlement from the authoritative Bun/RevenueCat API."""
    async with httpx.AsyncClient(timeout=12) as client:
        try:
            response = await client.get(
                f"{settings.toxicfree_api_url.rstrip('/')}/subscription/status",
                headers={"Authorization": authorization},
            )
        except httpx.RequestError as exc:
            raise HTTPException(status_code=503, detail="SUBSCRIPTION_STATUS_UNAVAILABLE") from exc
    if response.status_code == 401:
        raise HTTPException(status_code=401, detail="INVALID_ACCESS_TOKEN")
    if not response.is_success:
        raise HTTPException(status_code=503, detail="SUBSCRIPTION_STATUS_CHECK_FAILED")
    return bool(response.json().get("isPremium", False))


def current_quota_window() -> tuple[str, str]:
    now = datetime.now(timezone.utc)
    usage_date = now.date().isoformat()
    reset_at = datetime.combine(now.date() + timedelta(days=1), time.min, tzinfo=timezone.utc)
    return usage_date, reset_at.isoformat()


def quota_payload(user_id: str, is_premium: bool) -> dict:
    usage_date, reset_at = current_quota_window()
    limit = settings.chat_premium_daily_questions if is_premium else settings.chat_free_daily_questions
    used = get_chat_question_usage(user_id, usage_date)
    return {
        "plan": "premium" if is_premium else "free",
        "isPremium": is_premium,
        "dailyQuestionCount": used,
        "dailyQuestionLimit": limit,
        "questionsRemaining": max(limit - used, 0),
        "resetsAt": reset_at,
    }


@app.get("/health")
async def health():
    openrouter_connected = False
    model_available = False
    if settings.openrouter_api_key:
        try:
            async with httpx.AsyncClient(timeout=8) as client:
                response = await client.get(
                    f"{settings.openrouter_base_url.rstrip('/')}/models",
                    headers={"Authorization": f"Bearer {settings.openrouter_api_key}"},
                )
                response.raise_for_status()
                models = response.json().get("data", [])
                openrouter_connected = True
                model_available = any(m.get("id") == settings.openrouter_model for m in models)
        except (httpx.HTTPError, ValueError):
            pass
    return {
        "status": "ok" if openrouter_connected and model_available else "degraded",
        "openrouter_connected": openrouter_connected,
        "model": settings.openrouter_model,
        "model_available": model_available,
        "toxicfree_api": settings.toxicfree_api_url,
    }


@app.get("/api/chat/quota")
async def chat_quota(authorization: str | None = Header(default=None)):
    user_id, bearer = await authenticate(authorization)
    is_premium = await get_subscription_plan(bearer)
    return quota_payload(user_id, is_premium)


@app.post("/api/chat")
async def chat(
    request: ChatRequest,
    authorization: str | None = Header(default=None),
    x_country_code: str | None = Header(default=None),
    cf_ipcountry: str | None = Header(default=None),
    accept_language: str | None = Header(default=None),
):
    user_id, bearer = await authenticate(authorization)
    message = request.message.strip()
    if not message:
        raise HTTPException(status_code=422, detail="MESSAGE_REQUIRED")

    # Priority: explicit user-selected country in JSON, app country header,
    # trusted Cloudflare country header, then locale region. Never default to India.
    raw_country = request.country or x_country_code or cf_ipcountry
    if not raw_country and accept_language:
        locale_match = re.search(r"(?:^|[,;\\s])([a-zA-Z]{2})-[a-zA-Z]{2}(?:[-,;\\s]|$)", accept_language)
        if locale_match:
            raw_country = locale_match.group(1)
    country = raw_country.strip().upper() if raw_country else None
    if country == "UK":
        country = "GB"
    if country and not re.fullmatch(r"[A-Z]{2}", country):
        country = None

    is_premium = await get_subscription_plan(bearer)
    quota = quota_payload(user_id, is_premium)
    if quota["questionsRemaining"] <= 0:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "CHAT_DAILY_LIMIT_REACHED",
                "message": "You have reached your daily ToxicFree chat question limit.",
                **quota,
            },
        )

    conversation_id = request.conversation_id or str(uuid4())
    try:
        ensure_conversation(conversation_id, user_id, message)
    except PermissionError as exc:
        raise HTTPException(status_code=404, detail="CONVERSATION_NOT_FOUND") from exc

    history = get_recent_messages(
        conversation_id,
        user_id,
        settings.chat_max_history_messages,
    )

    usage_date, _ = current_quota_window()
    usage_id = str(uuid4())
    limit = settings.chat_premium_daily_questions if is_premium else settings.chat_free_daily_questions
    used_after_reservation = reserve_chat_question(user_id, usage_id, usage_date, limit)
    if used_after_reservation is None:
        latest_quota = quota_payload(user_id, is_premium)
        raise HTTPException(
            status_code=429,
            detail={
                "code": "CHAT_DAILY_LIMIT_REACHED",
                "message": "You have reached your daily ToxicFree chat question limit.",
                **latest_quota,
            },
        )

    try:
        async with httpx.AsyncClient(timeout=settings.openrouter_request_timeout + 30) as client:
            # Semantic cache is deliberately limited to prior answers with no
            # retrieved product/ingredient sources. Product-specific answers
            # always re-run retrieval to avoid serving stale catalogue facts.
            cached = await find_semantic_answer(client, user_id, message)
            if cached:
                answer = cached["answer"]
                sources = []
                cache_status = {"hit": True, "similarity": cached["similarity"]}
            else:
                answer, sources = await agent.answer(
                    client, bearer,
                    [{"role": item["role"], "content": item["content"]} for item in history],
                    message,
                    country=country,
                )
                cache_status = {"hit": False}
                # Never cache answers grounded in live product/ingredient tools.
                if not sources:
                    await save_semantic_answer(client, user_id, message, answer)
        complete_chat_question(usage_id, conversation_id, user_id, message, answer)
    except httpx.HTTPStatusError as exc:
        release_chat_question(usage_id, user_id)
        status = exc.response.status_code
        if status == 401:
            raise HTTPException(status_code=401, detail="INVALID_ACCESS_TOKEN") from exc
        raise HTTPException(status_code=502, detail="TOXICFREE_TOOL_REQUEST_FAILED") from exc
    except httpx.RequestError as exc:
        release_chat_question(usage_id, user_id)
        raise HTTPException(status_code=503, detail="TOXICFREE_TOOL_UNAVAILABLE") from exc
    except HTTPException:
        release_chat_question(usage_id, user_id)
        raise
    except Exception as exc:
        release_chat_question(usage_id, user_id)
        raise HTTPException(status_code=502, detail=f"CHAT_MODEL_ERROR: {type(exc).__name__}") from exc

    latest_quota = quota_payload(user_id, is_premium)
    return {
        "conversation_id": conversation_id,
        "answer": answer,
        "sources": sources,
        "model": settings.openrouter_model,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "usage": latest_quota,
        "semantic_cache": cache_status,
    }


@app.get("/api/chat/conversations")
async def conversations(authorization: str | None = Header(default=None)):
    user_id, _ = await authenticate(authorization)
    return {"conversations": list_conversations(user_id)}


@app.get("/api/chat/conversations/{conversation_id}/messages")
async def conversation_messages(conversation_id: str, authorization: str | None = Header(default=None)):
    user_id, _ = await authenticate(authorization)
    try:
        ensure_conversation(conversation_id, user_id, "")
    except PermissionError as exc:
        raise HTTPException(status_code=404, detail="CONVERSATION_NOT_FOUND") from exc
    return {"conversation_id": conversation_id, "messages": get_recent_messages(conversation_id, user_id, 100)}
