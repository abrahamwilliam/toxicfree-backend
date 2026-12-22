# ToxicFree LangGraph Chat Assistant

A separate FastAPI + LangGraph service for the existing ToxicFree Bun/TypeScript API. It uses the local Ollama model `qwen3.5:9b`; no hosted LLM API key is required. The default settings are tuned conservatively for an Apple M1 MacBook Air with 16 GB unified memory.

## Architecture

```text
React Native / Expo UI
       |
       | POST /api/chat (existing ToxicFree access token)
       v
FastAPI chat service :8001
       |
       +-- LiteLLM gateway :4000 --> Ollama model
       |
       +-- validates access token by calling Bun GET /me
       +-- LangGraph tool-calling workflow
       |      +-- Ollama qwen3.5:9b
       |      +-- search_products
       |      +-- lookup_product_by_barcode
       |      +-- search_ingredient
       |      +-- analyze_ingredients
       |      +-- recommend_products
       |
       +-- SQLite chat history and atomic daily question quota (user-scoped)
       |
       v
Existing Bun API :3000 --> DuckDB FoodFacts/BeautyFacts + SQLite ingredient knowledge
```

The chat product lookup endpoints are read-only and do **not** consume the user's daily barcode-scan quota.

## 1. Pull and run the model (Apple M1 Air, 16 GB)

Install Ollama, then pull the 9B model:

```bash
ollama pull qwen3.5:9b
ollama run qwen3.5:9b
```

The official Ollama library lists `qwen3.5:9b` at approximately 6.6–7.6 GB, depending on the published quantization variant. This is a much more practical starting point than the 27B model on a 16 GB MacBook Air. The model still shares unified memory with macOS and other applications, so close memory-heavy apps while running it.

The chat service defaults to a **4K context window** (`OLLAMA_NUM_CTX=4096`) as a conservative starting point for this machine. If memory pressure remains low in your own tests, you can try `8192`, but return to `4096` if macOS starts swapping or inference becomes unstable. The MacBook Air is fanless, so sustained generation may slow down as the machine warms up.

The model is configurable: change `OLLAMA_MODEL` and `OLLAMA_NUM_CTX` in `.env` if you later move the service to a machine with more memory.

Leave Ollama running. Check it with:

```bash
curl http://127.0.0.1:11434/api/tags
ollama ps
```

Official model page: https://ollama.com/library/qwen3.5:9b

## 2. Start the existing ToxicFree Bun API

Start the existing Bun API exactly as you do today, from the project root, with its normal environment variables and DuckDB/ingredient data files configured. It must listen at `http://127.0.0.1:3000` by default.

This chat backend calls the following existing/new endpoints:

- `GET /me` to validate the user's existing access token.
- `GET /chat/context/products?q=...` to search products.
- `GET /chat/context/products/{barcode}` to retrieve product ingredients and ToxicFree analysis without recording a scan.
- `GET /chat/context/ingredient?q=...` to search the ingredient knowledge base.
- `POST /products/analyze` to classify a user-supplied ingredient list.
- `GET /products/{barcode}/recommendations` to retrieve alternatives.

The two `/chat/context/...` routes and product-search helper have been added to the supplied Bun source.

## 3. Start the Python chat service

From this directory:

```bash
cd backend/chat_assistant
cp .env.example .env
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8001 --reload
```

If Ollama or Bun runs on another host, update `OLLAMA_BASE_URL` or `TOXICFREE_API_URL` in `.env`.

Health check:

```bash
curl http://127.0.0.1:8001/health
```

Interactive API documentation: http://127.0.0.1:8001/docs

## 4. Chat endpoint

`POST /api/chat`

Headers:

```http
Authorization: Bearer <accessToken from existing ToxicFree login>
Content-Type: application/json
```

First message:

```json
{
  "message": "Is sodium benzoate present in this product?",
  "conversation_id": null
}
```

Follow-up message: send the `conversation_id` returned by the previous response.

Example response:

```json
{
  "conversation_id": "<uuid>",
  "answer": "...",
  "sources": [{"name": "ToxicFree ingredient knowledge database"}],
  "model": "qwen3.5:9b",
  "created_at": "..."
}
```

The endpoint returns a `usage` object with `plan`, `dailyQuestionCount`, `dailyQuestionLimit`, `questionsRemaining`, and `resetsAt`.

Daily limits are enforced on the server using the subscription state returned by the existing Bun `GET /subscription/status` endpoint (which is backed by RevenueCat):

- Free users: **5 questions per UTC day**.
- Premium users: **100 questions per UTC day**.
- The quota resets at **00:00 UTC**.
- A question is counted when the model successfully returns an answer. Failed model/tool requests release their reservation and do not consume quota.
- Concurrent requests are protected by an atomic SQLite reservation. Stale reservations from a crashed inference request expire after 15 minutes.
- When the limit is reached, `POST /api/chat` returns HTTP `429` with `detail.code = CHAT_DAILY_LIMIT_REACHED` and the quota details.

Check quota when the chat screen opens and refresh it after each successful answer:

```http
GET /api/chat/quota
Authorization: Bearer <accessToken>
```

The example TypeScript client exports `getToxicFreeChatQuota(accessToken)`. Use `questionsRemaining` to display a counter such as `3 of 5 questions remaining` and disable the composer when it reaches zero. The backend still enforces the limit even if a modified client ignores the UI.

Other endpoints:

- `GET /health` — Ollama/model health.
- `GET /api/chat/conversations` — current user's conversations.
- `GET /api/chat/conversations/{conversation_id}/messages` — conversation history.

Chat history is stored in `CHAT_DATABASE_PATH` and scoped to the authenticated ToxicFree user. The service verifies the bearer token against the existing Bun `/me` endpoint; it does not accept a user ID supplied by the mobile client.

## 5. Connect the React Native UI

Copy `examples/toxicFreeChatClient.ts` into your app (or adapt it to your existing API client). Configure:

```env
EXPO_PUBLIC_CHAT_API_URL=http://YOUR_COMPUTER_LAN_IP:8001
```

Use the access token already returned by your `/auth/login` or `/auth/signup` endpoint. Keep the `conversation_id` in component state while the chat is open; persist it if you want the user to resume after app restart.

Important networking notes:

- Physical phone: use your development computer's LAN IP, not `localhost`.
- Android emulator: use `http://10.0.2.2:8001` to reach the host machine.
- iOS simulator: `http://127.0.0.1:8001` usually works.
- Ensure the phone and computer are on the same network and the firewall permits port 8001.

## 6. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `TOXICFREE_API_URL` | `http://127.0.0.1:3000` | Existing Bun API |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama server |
| `OLLAMA_MODEL` | `qwen3.5:9b` | Model tag |
| `OLLAMA_NUM_CTX` | `4096` | Context window used by chat service (conservative M1 16 GB default) |
| `OLLAMA_TEMPERATURE` | `0.2` | Lower-temperature responses |
| `CHAT_DATABASE_PATH` | `./data/toxicfree_chat.sqlite3` | Persistent conversation history |
| `CHAT_MAX_HISTORY_MESSAGES` | `16` | Prior messages sent to the model |
| `CHAT_FREE_DAILY_QUESTIONS` | `5` | Free-plan chat questions per UTC day |
| `CHAT_PREMIUM_DAILY_QUESTIONS` | `100` | Premium-plan chat questions per UTC day |
| `CHAT_CORS_ORIGINS` | local Expo origins | Browser CORS allowlist |

## Notes and limitations

- This implementation uses request/response chat, not token streaming. The API contract can be extended with SSE once the UI is ready.
- The model can make mistakes. The system prompt requires it to use ToxicFree tools for product/ingredient facts and to distinguish hazard from exposure risk. The score/classification is the current ToxicFree dataset's output, not a medical or regulatory verdict.
- Product name search currently searches the local DuckDB catalog by product name/brand. It may be slower on a large catalog without a dedicated search index.
- The uploaded ZIP contained the `src/` TypeScript files but no `package.json`, `.env`, or `data/` database/CSV assets. Keep the new `backend/chat_assistant/` folder in the full original project root alongside `src/`; the existing Bun API still needs its normal project dependencies and data files to run.
- Do not expose Ollama port 11434 publicly. Expose the authenticated FastAPI endpoint instead, and put it behind TLS/rate limiting when deployed.


## Reliability and latency improvements

- Barcode lookup checks the local OpenFoodFacts database first, then OpenBeautyFacts.
- A local OpenBeautyFacts hit is returned immediately. It is **not** sent to the OpenFoodFacts image-refresh endpoint (which commonly returns 404 for cosmetics).
- The OpenFoodFacts live fallback runs only after both local catalogues miss.
- OpenFoodFacts HTTP 404 is treated as a normal catalogue miss, not an application failure. The remote request has a 5-second timeout.
- Chat tool GET requests treat 404 as a structured `NOT_FOUND` result, so the agent can explain that a product or ingredient is not in the database instead of turning it into a generic chat failure.
- Transient upstream 429/502/503/504 and connection/timeouts receive at most two short retries. 404 and validation errors are never retried.
- Chat history is limited to the latest 8 messages by default to reduce prompt size and inference latency. Adjust `CHAT_MAX_HISTORY_MESSAGES` if needed.
- LangGraph recursion is bounded to 12 steps to prevent runaway tool loops.
- Local product image refresh is disabled by default to avoid an extra network call during a successful local lookup. Set `OPENFOODFACTS_LIVE_IMAGE_REFRESH=true` only if you explicitly want it.

### Troubleshooting expected 404s

- `GET /chat/context/products/{barcode}` returning `404 PRODUCT_NOT_FOUND` means neither local catalogue nor the enabled live fallback has that barcode. The chat tool converts this into a normal "not found" result.
- `GET https://world.openfoodfacts.org/api/v2/product/{barcode}.json` returning 404 is an expected miss for the OpenFoodFacts catalogue. It is not evidence that a product found in OpenBeautyFacts is invalid.
- If a barcode is found in OpenBeautyFacts, the lookup returns that product and does not call OpenFoodFacts again.


## LLM Gateway (LiteLLM)

Chat generation is routed through LiteLLM using its OpenAI-compatible API. The logical model is `toxicfree-chat`; LiteLLM currently maps it to Ollama `qwen3.5:9b`. FastAPI uses `LLM_GATEWAY_BASE_URL`, `LLM_GATEWAY_API_KEY`, and `LLM_GATEWAY_MODEL`. Do not expose the gateway master key or Ollama endpoint to the mobile app. See `../../deploy/README.md` for Docker Compose, Postgres-backed virtual keys/budgets, and deployment notes. Semantic-cache embeddings currently use the private Ollama embeddings endpoint directly.


## Ingredient vector RAG (native, no Docker)

See [INGREDIENT_RAG_SETUP.md](INGREDIENT_RAG_SETUP.md). The embedded ChromaDB index is built from the `ingredient_knowledge` and `good_ingredient_knowledge` tables in the exact SQLite database configured by Bun. Ollama `nomic-embed-text` creates local embeddings. Rebuild after importing new ingredient CSV data.
