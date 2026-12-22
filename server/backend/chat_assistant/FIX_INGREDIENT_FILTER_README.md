# ToxicFree ingredient-filter workflow patch

## What changed
- Adds `search_products_by_ingredients(category, excluded_ingredients, limit)`.
- Performs one category-only product catalogue query.
- Does not invoke barcode lookup for general category/ingredient-filter requests.
- Only calls a product a confirmed match when the response contains an ingredient list
  and an explicit completeness flag set to true.
- Products without ingredient data or completeness evidence are returned under
  `not_verifiable`, never labelled free-from.
- LangGraph recursion limit reduced from 12 to 8.

## Important API contract
Your `/chat/context/products` endpoint must return product objects containing:
- a product name (`product_name`, `productName`, or `name`)
- an ingredient list (`ingredients_text`, `ingredientsText`, `ingredients`,
  `ingredient_list`, `ingredientList`, or `ingredients_text_en`)
- an explicit completeness flag (`ingredients_complete`, `ingredientsComplete`,
  `ingredients_text_complete`, or `ingredientsTextComplete`) set to `true`
  only when the ingredient list is known to be complete.

If the current Bun endpoint does not return an explicit completeness flag, the
new tool intentionally places products in `not_verifiable`. This prevents a
false claim that an ingredient is absent. It does not fabricate completeness.

## Install
Back up `app/agent.py`, then extract this archive into
`backend/chat_assistant/` and overwrite `app/agent.py`.

Activate your existing environment:
```bash
cd ~/Downloads/TfBakend/server/backend/chat_assistant
source .venv-rag/bin/activate
python -m py_compile app/agent.py
python -m uvicorn app.main:app --host 0.0.0.0 --port 8001 --reload
```

No database, cache, `.env`, Chroma index, or LiteLLM configuration is replaced.
