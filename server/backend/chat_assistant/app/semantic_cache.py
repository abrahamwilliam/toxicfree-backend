"""Small user-scoped semantic response cache backed by Ollama embeddings."""
import json
import math
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from .config import settings


def _connect():
    path = Path(settings.chat_database_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=15)
    conn.row_factory = sqlite3.Row
    return conn


def initialize_semantic_cache() -> None:
    with _connect() as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS semantic_chat_cache (
            id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
            question TEXT NOT NULL, embedding TEXT NOT NULL, answer TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        )""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_semantic_cache_user_expiry ON semantic_chat_cache(user_id, expires_at)")


async def _embedding(client: httpx.AsyncClient, text: str) -> list[float] | None:
    try:
        response = await client.post(
            f"{settings.ollama_base_url.rstrip('/')}/api/embeddings",
            json={"model": settings.ollama_embedding_model, "prompt": text[:4000]},
            timeout=httpx.Timeout(12.0, connect=3.0),
        )
        response.raise_for_status()
        vector = response.json().get("embedding")
        return [float(x) for x in vector] if isinstance(vector, list) and vector else None
    except (httpx.HTTPError, ValueError, TypeError):
        # Cache is an optimization, never a reason for chat to fail.
        return None


def _cosine(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


async def find_semantic_answer(client: httpx.AsyncClient, user_id: str, question: str) -> dict[str, Any] | None:
    if not settings.semantic_cache_enabled:
        return None
    vector = await _embedding(client, question)
    if vector is None:
        return None
    now = datetime.now(timezone.utc)
    with _connect() as conn:
        conn.execute("DELETE FROM semantic_chat_cache WHERE expires_at < ?", (now.isoformat(),))
        rows = conn.execute(
            "SELECT question, embedding, answer FROM semantic_chat_cache WHERE user_id=? AND expires_at>=? ORDER BY id DESC LIMIT 100",
            (user_id, now.isoformat()),
        ).fetchall()
    best = None
    best_score = 0.0
    for row in rows:
        try:
            candidate = json.loads(row["embedding"])
            score = _cosine(vector, candidate)
        except (ValueError, TypeError):
            continue
        if score > best_score:
            best, best_score = row, score
    if best is not None and best_score >= settings.semantic_cache_similarity:
        return {"answer": best["answer"], "matched_question": best["question"], "similarity": round(best_score, 4)}
    return None


async def save_semantic_answer(client: httpx.AsyncClient, user_id: str, question: str, answer: str) -> None:
    if not settings.semantic_cache_enabled:
        return
    vector = await _embedding(client, question)
    if vector is None:
        return
    now = datetime.now(timezone.utc)
    expires = now + timedelta(seconds=max(60, settings.semantic_cache_ttl_seconds))
    with _connect() as conn:
        conn.execute(
            "INSERT INTO semantic_chat_cache(user_id,question,embedding,answer,created_at,expires_at) VALUES(?,?,?,?,?,?)",
            (user_id, question[:1000], json.dumps(vector), answer[:12000], now.isoformat(), expires.isoformat()),
        )
        # Bound storage per user.
        conn.execute("DELETE FROM semantic_chat_cache WHERE user_id=? AND id NOT IN (SELECT id FROM semantic_chat_cache WHERE user_id=? ORDER BY id DESC LIMIT 200)", (user_id, user_id))
