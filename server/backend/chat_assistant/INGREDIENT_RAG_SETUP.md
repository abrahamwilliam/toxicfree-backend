# ToxicFree ingredient Vector RAG — native install (no Docker)

This uses the **actual SQLite knowledge tables** populated by the Bun API:
- `ingredient_knowledge` (bad-ingredient records)
- `good_ingredient_knowledge` (good-ingredient records, when present)

It does not index OpenFoodFacts product rows. Product search remains in the existing Bun/DuckDB tools.

## 1. Start the existing Bun API once

From the full ToxicFree project root, configure the same `DB_PATH` and ingredient CSV paths that you normally use, then start Bun:

```bash
bun install
bun run src/index.ts
```

The API startup imports your configured ingredient CSV into `DB_PATH` and creates/updates the two knowledge tables. Stop Bun after the startup import has completed. Do not use a different SQLite file when building the vector index.

Check the exact DB path:
```bash
echo "$DB_PATH"
```
If `DB_PATH` is unset, the source defaults to `toxicfree.sqlite` in the Bun working directory.

## 2. Install local services (no containers)

Install Ollama natively from https://ollama.com/download and start it:
```bash
ollama serve
```

Pull the chat and embedding models:
```bash
ollama pull qwen3.5:9b
ollama pull nomic-embed-text
```

The embedding model is separate from the chat model. It converts ingredient evidence into vectors.

## 3. Install the Python chat service

```bash
cd backend/chat_assistant
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
cp .env.example .env
```

Edit `.env`:
- `TOXICFREE_API_URL` should point to your Bun API.
- Keep your existing LiteLLM gateway settings if using the gateway.
- `OLLAMA_BASE_URL=http://127.0.0.1:11434`.
- `INGREDIENT_VECTOR_PATH=./data/ingredient_chroma`.

## 4. Build the vector index from the real DB

Use the exact SQLite DB file configured by Bun. Example from `backend/chat_assistant`:

```bash
python -m app.build_ingredient_index --db ../../toxicfree.sqlite
```

If you set a custom `DB_PATH`, pass that absolute path instead:
```bash
python -m app.build_ingredient_index --db /absolute/path/to/your/toxicfree.sqlite
```

The script:
- Reads all available records from both knowledge tables.
- Builds text documents from the stored evidence fields.
- Calls local Ollama `nomic-embed-text` to create embeddings.
- Stores vectors and metadata in persistent embedded ChromaDB.
- Rebuilds the collection deterministically when rerun.

It refuses to silently create an empty index if the database/table is missing or contains no rows.

## 5. Start the chat API

In `backend/chat_assistant`:
```bash
source .venv/bin/activate
python -m uvicorn app.main:app --host 0.0.0.0 --port 8001
```

The `search_ingredient` LangGraph tool now retrieves semantically relevant records from ChromaDB. If the index has not yet been built, it falls back to the existing Bun keyword endpoint. Similarity is only retrieval relevance; it must never be interpreted as a toxicity or safety score.

## 6. Rebuild after knowledge changes

Whenever you import/update `final.csv`, `final2_with_openfoodfacts.csv`, or `good_ingredients.csv`, restart Bun so it imports the rows, then rebuild:

```bash
python -m app.build_ingredient_index --db /absolute/path/to/toxicfree.sqlite
```

Keep the SQLite database and `data/ingredient_chroma` directory backed up.

## 7. Tuning and evaluation

Start with:
- `INGREDIENT_RAG_TOP_K=5`
- `INGREDIENT_RAG_MAX_DISTANCE=0.38`

These are initial retrieval thresholds, not validated safety cutoffs. Build a small evaluation set of known ingredient queries and expected source records before changing the threshold. For high-stakes labels, retain exact normalized-name lookup and the deterministic ToxicFree classifier as the authority; RAG retrieves explanatory evidence and does not override classifications.

## 8. Important source limitation

The supplied ZIP contains the schema/import/classifier code but **does not contain your generated `toxicfree.sqlite` file or the ingredient CSV source files**. Therefore the index is ready to build against your real local database, but it cannot be populated or quality-tested from this ZIP alone. The index build command must be run on the machine/VPS where the real DB and Ollama are available.
