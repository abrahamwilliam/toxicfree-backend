"""Embedded ChromaDB ingredient RAG backed by ToxicFree's own SQLite knowledge tables.

Embeddings are generated locally by Ollama. No Docker or hosted embedding API is required.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any

import chromadb
import httpx

from .config import settings

COLLECTION_NAME = "toxicfree_ingredient_knowledge"


def _embed(texts: list[str]) -> list[list[float]]:
    url = settings.ollama_base_url.rstrip("/") + "/api/embed"
    with httpx.Client(timeout=90.0) as client:
        response = client.post(
            url,
            json={"model": settings.ollama_embedding_model, "input": texts},
        )
        response.raise_for_status()
        data = response.json()
    embeddings = data.get("embeddings")
    if not isinstance(embeddings, list) or len(embeddings) != len(texts):
        raise RuntimeError("Ollama returned an unexpected embedding response")
    return embeddings


def _client():
    path = Path(settings.ingredient_vector_path).expanduser()
    path.mkdir(parents=True, exist_ok=True)
    return chromadb.PersistentClient(path=str(path))


def _safe(value: Any) -> str:
    return "" if value is None else str(value)


def _make_document(row: dict[str, Any], kind: str) -> str:
    if kind == "bad":
        fields = [
            f"Ingredient: {_safe(row.get('ingredient_name'))}",
            f"Used in: {_safe(row.get('used_in'))}",
            f"Common purpose: {_safe(row.get('common_purpose'))}",
            f"Risk category: {_safe(row.get('risk_category'))}",
            f"Risk percent in ToxicFree dataset: {_safe(row.get('risk_percent'))}",
            f"Allergen type: {_safe(row.get('allergen_type'))}",
            f"Typical reaction: {_safe(row.get('typical_reaction'))}",
            f"Source: {_safe(row.get('source'))}",
        ]
    else:
        fields = [
            f"Ingredient: {_safe(row.get('ingredient_name'))}",
            f"Classification: good dataset entry",
            f"Category: {_safe(row.get('category'))}",
            f"Description: {_safe(row.get('description'))}",
            f"Source: {_safe(row.get('source'))}",
            f"Confidence: {_safe(row.get('confidence'))}",
        ]
    return "\n".join(line for line in fields if not line.endswith(": "))


def build_index(database_path: str, batch_size: int = 64) -> dict[str, int]:
    """Rebuild the vector collection from the real ToxicFree SQLite tables."""
    db_path = Path(database_path).expanduser().resolve()
    if not db_path.exists():
        raise FileNotFoundError(f"ToxicFree SQLite DB not found: {db_path}")

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    records: list[tuple[str, str, dict[str, Any]]] = []

    try:
        tables = {r["name"] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        if "ingredient_knowledge" not in tables:
            raise RuntimeError(
                "ingredient_knowledge table is missing. Start the Bun API once so it imports "
                "the configured ingredient CSV into DB_PATH, then run the index builder."
            )

        bad_rows = conn.execute("""
            SELECT ingredient_name, normalized_name, used_in, common_purpose,
                   risk_percent, risk_category, allergen_type, typical_reaction,
                   source, openfoodfacts_product_count
            FROM ingredient_knowledge
            WHERE ingredient_name IS NOT NULL AND TRIM(ingredient_name) <> ''
        """).fetchall()

        for row in bad_rows:
            data = dict(row)
            norm = _safe(data.get("normalized_name")) or _safe(data.get("ingredient_name")).lower()
            metadata = {
                "kind": "bad",
                "ingredient_name": _safe(data.get("ingredient_name")),
                "normalized_name": norm,
                "used_in": _safe(data.get("used_in")),
                "common_purpose": _safe(data.get("common_purpose")),
                "risk_percent": _safe(data.get("risk_percent")),
                "risk_category": _safe(data.get("risk_category")),
                "allergen_type": _safe(data.get("allergen_type")),
                "typical_reaction": _safe(data.get("typical_reaction")),
                "source": _safe(data.get("source")) or "ToxicFree ingredient_knowledge",
                "openfoodfacts_product_count": _safe(data.get("openfoodfacts_product_count")),
            }
            records.append((f"bad:{norm}", _make_document(data, "bad"), metadata))

        if "good_ingredient_knowledge" in tables:
            good_rows = conn.execute("""
                SELECT ingredient_name, normalized_name, category, description, source, confidence
                FROM good_ingredient_knowledge
                WHERE ingredient_name IS NOT NULL AND TRIM(ingredient_name) <> ''
            """).fetchall()
            for row in good_rows:
                data = dict(row)
                norm = _safe(data.get("normalized_name")) or _safe(data.get("ingredient_name")).lower()
                metadata = {
                    "kind": "good",
                    "ingredient_name": _safe(data.get("ingredient_name")),
                    "normalized_name": norm,
                    "category": _safe(data.get("category")),
                    "description": _safe(data.get("description")),
                    "source": _safe(data.get("source")) or "ToxicFree good_ingredient_knowledge",
                    "confidence": _safe(data.get("confidence")),
                }
                records.append((f"good:{norm}", _make_document(data, "good"), metadata))
    finally:
        conn.close()

    if not records:
        raise RuntimeError("No ingredient knowledge rows found; refusing to create an empty RAG index.")

    collection = _client().get_or_create_collection(
        name=COLLECTION_NAME,
        metadata={"hnsw:space": "cosine", "description": "ToxicFree ingredient knowledge RAG"},
    )
    # Rebuild deterministically so changed CSV imports are reflected exactly.
    existing = collection.count()
    if existing:
        collection.delete(ids=collection.get(include=[])["ids"])

    for start in range(0, len(records), batch_size):
        batch = records[start:start + batch_size]
        docs = [item[1] for item in batch]
        vectors = _embed(docs)
        collection.add(
            ids=[item[0] for item in batch],
            documents=docs,
            metadatas=[item[2] for item in batch],
            embeddings=vectors,
        )

    return {"indexed": len(records), "bad": sum(1 for r in records if r[2]["kind"] == "bad"),
            "good": sum(1 for r in records if r[2]["kind"] == "good")}


def retrieve_ingredients(query: str, top_k: int = 5, max_distance: float = 0.38) -> dict[str, Any]:
    query = query.strip()
    if not query:
        return {"matches": [], "source": "ToxicFree ingredient vector index"}
    collection = _client().get_or_create_collection(
        name=COLLECTION_NAME,
        metadata={"hnsw:space": "cosine"},
    )
    if collection.count() == 0:
        return {"matches": [], "error": "INGREDIENT_INDEX_EMPTY",
                "message": "Ingredient vector index is empty. Run the index build command."}

    vector = _embed([query])[0]
    result = collection.query(
        query_embeddings=[vector],
        n_results=min(max(top_k, 1), 10),
        include=["documents", "metadatas", "distances"],
    )
    matches = []
    ids = (result.get("ids") or [[]])[0]
    docs = (result.get("documents") or [[]])[0]
    metas = (result.get("metadatas") or [[]])[0]
    distances = (result.get("distances") or [[]])[0]
    for doc_id, doc, meta, distance in zip(ids, docs, metas, distances):
        if distance is None or float(distance) > max_distance:
            continue
        matches.append({
            "id": doc_id,
            "document": doc,
            "metadata": meta or {},
            "similarity": round(1.0 - float(distance), 4),
        })
    return {
        "matches": matches,
        "source": "ToxicFree ingredient vector index",
        "retrieval": "Ollama embeddings + ChromaDB cosine similarity",
    }
