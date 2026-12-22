import sqlite3
from pathlib import Path
from typing import Any

from .config import settings


def _connect() -> sqlite3.Connection:
    path = Path(settings.chat_database_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def initialize_storage() -> None:
    with _connect() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS chat_conversations (
                conversation_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_chat_conversations_user_updated
                ON chat_conversations(user_id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(conversation_id) REFERENCES chat_conversations(conversation_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation
                ON chat_messages(conversation_id, id);

            CREATE TABLE IF NOT EXISTS chat_question_usage (
                usage_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                usage_date TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('reserved', 'completed')),
                reserved_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_chat_usage_user_day
                ON chat_question_usage(user_id, usage_date, status);
            """
        )


def ensure_conversation(conversation_id: str, user_id: str, title: str) -> None:
    with _connect() as conn:
        existing = conn.execute(
            "SELECT user_id FROM chat_conversations WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchone()
        if existing and existing["user_id"] != user_id:
            raise PermissionError("CONVERSATION_NOT_FOUND")
        if not existing:
            conn.execute(
                "INSERT INTO chat_conversations(conversation_id,user_id,title) VALUES(?,?,?)",
                (conversation_id, user_id, title[:100]),
            )


def add_message(conversation_id: str, user_id: str, role: str, content: str) -> None:
    with _connect() as conn:
        conn.execute(
            "INSERT INTO chat_messages(conversation_id,user_id,role,content) VALUES(?,?,?,?)",
            (conversation_id, user_id, role, content),
        )
        conn.execute(
            "UPDATE chat_conversations SET updated_at=CURRENT_TIMESTAMP WHERE conversation_id=? AND user_id=?",
            (conversation_id, user_id),
        )


def get_recent_messages(conversation_id: str, user_id: str, limit: int) -> list[dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute(
            """SELECT role,content,created_at FROM (
                   SELECT role,content,created_at,id FROM chat_messages
                   WHERE conversation_id=? AND user_id=? ORDER BY id DESC LIMIT ?
               ) ORDER BY id ASC""",
            (conversation_id, user_id, limit),
        ).fetchall()
        return [dict(row) for row in rows]


def list_conversations(user_id: str, limit: int = 30) -> list[dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute(
            """SELECT conversation_id,title,created_at,updated_at FROM chat_conversations
               WHERE user_id=? ORDER BY updated_at DESC LIMIT ?""",
            (user_id, limit),
        ).fetchall()
        return [dict(row) for row in rows]


def reserve_chat_question(user_id: str, usage_id: str, usage_date: str, limit: int) -> int | None:
    """Atomically reserve one daily question slot. Returns the new used count.

    Pending reservations older than 15 minutes are discarded so a crashed
    inference request cannot permanently consume a user's daily quota.
    """
    from datetime import datetime, timedelta, timezone

    now = datetime.now(timezone.utc)
    now_text = now.isoformat()
    stale_before = (now - timedelta(minutes=15)).isoformat()
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "DELETE FROM chat_question_usage WHERE user_id=? AND usage_date=? AND status='reserved' AND reserved_at < ?",
            (user_id, usage_date, stale_before),
        )
        row = conn.execute(
            "SELECT COUNT(*) AS count FROM chat_question_usage WHERE user_id=? AND usage_date=?",
            (user_id, usage_date),
        ).fetchone()
        used = int(row["count"] or 0)
        if used >= limit:
            conn.rollback()
            return None
        conn.execute(
            "INSERT INTO chat_question_usage(usage_id,user_id,usage_date,status,reserved_at) VALUES(?,?,?,'reserved',?)",
            (usage_id, user_id, usage_date, now_text),
        )
        conn.commit()
        return used + 1


def complete_chat_question(
    usage_id: str, conversation_id: str, user_id: str, message: str, answer: str
) -> None:
    """Save both chat messages and consume the reserved quota atomically."""
    from datetime import datetime, timezone

    now_text = datetime.now(timezone.utc).isoformat()
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        reservation = conn.execute(
            "SELECT usage_id FROM chat_question_usage WHERE usage_id=? AND user_id=? AND status='reserved'",
            (usage_id, user_id),
        ).fetchone()
        if not reservation:
            conn.rollback()
            raise RuntimeError("CHAT_QUOTA_RESERVATION_EXPIRED")
        conn.execute(
            "INSERT INTO chat_messages(conversation_id,user_id,role,content) VALUES(?,?, 'user', ?)",
            (conversation_id, user_id, message),
        )
        conn.execute(
            "INSERT INTO chat_messages(conversation_id,user_id,role,content) VALUES(?,?, 'assistant', ?)",
            (conversation_id, user_id, answer),
        )
        conn.execute(
            "UPDATE chat_conversations SET updated_at=? WHERE conversation_id=? AND user_id=?",
            (now_text, conversation_id, user_id),
        )
        conn.execute(
            "UPDATE chat_question_usage SET status='completed', completed_at=? WHERE usage_id=?",
            (now_text, usage_id),
        )
        conn.commit()


def release_chat_question(usage_id: str, user_id: str) -> None:
    """Release a reservation when inference fails; failed requests aren't billed."""
    with _connect() as conn:
        conn.execute(
            "DELETE FROM chat_question_usage WHERE usage_id=? AND user_id=? AND status='reserved'",
            (usage_id, user_id),
        )


def get_chat_question_usage(user_id: str, usage_date: str) -> int:
    from datetime import datetime, timedelta, timezone

    stale_before = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
    with _connect() as conn:
        conn.execute(
            "DELETE FROM chat_question_usage WHERE user_id=? AND usage_date=? AND status='reserved' AND reserved_at < ?",
            (user_id, usage_date, stale_before),
        )
        row = conn.execute(
            "SELECT COUNT(*) AS count FROM chat_question_usage WHERE user_id=? AND usage_date=?",
            (user_id, usage_date),
        ).fetchone()
        return int(row["count"] or 0)
