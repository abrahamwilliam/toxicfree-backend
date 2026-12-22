# ToxicFree Bun Auth + Ingredient AI Classifier + Product Categorisation

This version keeps the existing ToxicFree authentication and product categorisation APIs and adds an explainable ingredient classification layer.

## What was added

- Uses `data/final2_with_openfoodfacts.csv` as the default bad-ingredient knowledge base.
- Keeps `data/final.csv` as a fallback.
- Adds `data/good_ingredients.csv` as an explicit good-ingredient dataset/template.
- Adds `src/aiClassifier.ts`.
- Adds `POST /ingredients/classify`.
- Adds `GET /ingredients/classify`.
- Adds `POST /products/analyze`.
- Adds `bun run classify ...` CLI.
- `compared_to_category` is treated as a strong product-category signal.
- OpenFoodFacts product-count evidence from `final2_with_openfoodfacts.csv` is returned with matching ingredients.

## Important classification behavior

Your supplied `final2` file is a **bad-ingredient dataset**. Therefore:

1. An exact/alias match in the bad dataset is classified as `bad`.
2. An exact match in `good_ingredients.csv` is classified as `good`.
3. An ingredient in neither dataset is classified as `unknown`.

The system deliberately does **not** call an unknown ingredient "good". Absence from a bad list is not enough evidence to make a safety claim.

This is an explainable rules/data model, not a medical or regulatory safety assessment. Review the source evidence before displaying consumer-facing claims such as "safe to consume."

## Start

```bash
cd server
bun install
cp .env.example .env
bun run dev
```

The server automatically loads:

```text
data/final2_with_openfoodfacts.csv
```

and falls back to:

```text
data/final.csv
```

You can override it:

```env
INGREDIENT_DB_PATH=/absolute/path/to/your/file.csv
GOOD_INGREDIENTS_PATH=/absolute/path/to/good_ingredients.csv
```

## 1. Classify one ingredient

### Request

```http
POST /ingredients/classify
Content-Type: application/json
```

```json
{
  "ingredient": "Sodium Benzoate",
  "category": "Food"
}
```

### Example response

```json
{
  "ingredient": "Sodium Benzoate",
  "classification": "bad",
  "goodOrBad": "bad",
  "confidence": 1,
  "category": "Grocery",
  "categories": [
    "Grocery",
    "Preservative"
  ],
  "description": "Hyperactivity concerns in children, allergic reactions, irritation.",
  "reason": "Matched the ToxicFree bad-ingredient dataset (risk score 35%).",
  "evidence": {
    "source": "user-supplied final2_with_openfoodfacts.csv",
    "riskPercent": 35,
    "riskCategory": "Moderate",
    "commonPurpose": "Preservative",
    "allergenType": "Neurological",
    "typicalReaction": "Hyperactivity concerns in children, allergic reactions, irritation",
    "openFoodFactsProductCount": 3
  }
}
```

## 2. CLI

```bash
cd server

bun run classify "Sodium Benzoate" "Food"
```

For an unknown ingredient:

```bash
bun run classify "Example Ingredient" "Beauty"
```

The result will be `unknown` until the ingredient is added to either the good or bad evidence set.

## 3. Add verified good ingredients

Edit:

```text
server/data/good_ingredients.csv
```

Format:

```csv
Ingredient Name,Category,Description,Source,Confidence
Example Ingredient,Food,Description based on your verified source,Your Source,0.95
```

Only add ingredients that you have a reliable basis for treating as a positive/acceptable ingredient. The API will then return:

```json
{
  "classification": "good",
  "goodOrBad": "good"
}
```

## 4. Analyze a whole product

### Request

```http
POST /products/analyze
Content-Type: application/json
```

```json
{
  "name": "Example Product",
  "brand": "Example Brand",
  "compared_to_category": "Food",
  "ingredients": [
    "Water",
    "Sodium Benzoate",
    "Citric Acid"
  ]
}
```

The response contains:

- product category
- `comparedToCategory`
- overall `classification`
- per-ingredient classification
- good/bad/unknown counts
- descriptions
- evidence
- OpenFoodFacts match count where available

Overall product logic:

```text
any bad ingredient      -> bad
no bad + any unknown    -> unknown
all known good          -> good
```

This conservative logic prevents an incomplete ingredient database from producing a false "good" product recommendation.

## 5. Product categorisation

`POST /products/categorize` continues to support:

```json
{
  "name": "Example",
  "compared_to_category": "Beauty",
  "ingredients": [
    "Sodium Benzoate"
  ]
}
```

`compared_to_category` is checked before ingredient-derived commercial categories.

Supported commercial categories include:

- Grocery
- Beverages
- Snacks
- Beauty
- Home

Risk/function categories include:

- Preservative
- Carcinogen
- Endocrine Disruptor

The category implementation uses the supplied ingredient metadata. It does not turn a generic `High` risk value into a carcinogen/endocrine claim.

## Existing authentication

The existing auth behavior is preserved:

- signup
- login
- 15-minute access token
- 365-day rotating refresh token
- logout/revocation
- SQLite persistence

## Mobile API helper

Your mobile application can call:

```js
export async function classifyIngredient(apiUrl, ingredient, category) {
  const response = await fetch(`${apiUrl}/ingredients/classify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ingredient,
      category,
    }),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.message || data.error || "CLASSIFICATION_FAILED");
  }

  return data;
}
```

Example:

```js
const result = await classifyIngredient(
  API_URL,
  "Sodium Benzoate",
  "Food"
);

console.log(result.classification);
console.log(result.description);
```

## ToxicFree Score (0-100)

`POST /products/analyze` now returns a `toxicFreeScore` from 0 to 100, plus `toxicFreeRating` and `toxicFreeScoreDetails`.

Scoring rules:

- Start at 100.
- Each confirmed bad ingredient subtracts `12 + (riskPercent × 0.68)` points. Qualitative High/Moderate/Low risk supplies a floor of 80/50/20 when the percentage is missing or lower.
- Each unknown ingredient subtracts 8 points, up to a maximum unknown penalty of 30.
- If any ingredient is unknown, the score is capped at 79. This prevents incomplete knowledge from being displayed as a top safety score.
- Score bands: 90-100 Excellent, 75-89 Good, 50-74 Caution, 25-49 Poor, 0-24 Very Poor.
- If unknown ingredients exist, the rating is `Unknown` when the numeric score would otherwise be 80 or higher.

The score is an evidence-based ToxicFree database score, not a medical or regulatory safety certification. Unknown does not mean harmful, and a high score does not guarantee safety.

## Barcode scanning

The server now exposes:

`GET /scanning?barcode=<barcode>`

The endpoint reads the bundled OpenFoodFacts export at `data/openfoodfacts_products.ndjson`, looks up the barcode, extracts the product ingredients, runs every ingredient through the existing ToxicFree classifier, and returns product data, `ingredients`, `details`, category/classification, and the ToxicFree score.

You can override the dataset location with `OPENFOODFACTS_PATH`.

Example:

```bash
curl "http://localhost:3000/scanning?barcode=3242272981459"
```


## User scan history

Scan history is stored in a separate SQLite table:

```text
user_scans
-----------
id
user_id
barcode
scanned_at
```

The endpoints require the user's ToxicFree access token.

### Store a user's scanned barcode

```http
POST /scans
Authorization: Bearer <accessToken>
Content-Type: application/json
```

```json
{
  "barcode": "3242272981459"
}
```

Example response:

```json
{
  "id": 1,
  "userId": "USER_ID",
  "barcode": "3242272981459",
  "scannedAt": "2026-08-20T16:00:00.000Z",
  "product": {
    "name": "MÉGA Thon Oeuf",
    "brand": "Sodebo",
    "image": "https://..."
  }
}
```

### Get products scanned/viewed by the current user

```http
GET /products
Authorization: Bearer <accessToken>
```

Returns one entry per distinct barcode, ordered by most recent scan:

```json
[
  {
    "id": 19,
    "barcode": "8901234567807",
    "name": "Dish Wash Liquid",
    "brand": "Vim",
    "category": ["Home", "Preservative"],
    "rating": 0,
    "reviews": 0,
    "image": "https://..."
  }
]
```

Optional pagination:

```text
GET /products?limit=50&offset=0
```

`rating` and `reviews` currently return `0` because the supplied OpenFoodFacts export does not provide a ToxicFree user-rating/review model. They can be populated later from a separate ratings table.

### Mobile flow

```text
User logs in
    ↓
accessToken
    ↓
Scan barcode
    ↓
GET /scanning?barcode=...
    ↓
Display product + ToxicFree analysis
    ↓
POST /scans
Authorization: Bearer <accessToken>
    ↓
user_scans
    ↓
Product List → GET /products
    ↓
Only that user's scanned products
```

### Open Food Facts product images

The barcode import stores the Open Food Facts front-product image URL in `openfoodfacts_products.image`. It prefers Open Food Facts' `selected_images` URLs, then the current `images.selected.front.<language>` structure, then legacy image fields. Selected-image URLs are generated using the image revision when necessary. The `/scanning` and `/products` endpoints return this stored image URL.


## Barcode lookup order: OpenFoodFacts -> BeautyDB

`GET /scanning?barcode=<barcode>` now uses this explicit lookup order:

```text
1. OpenFoodFacts DuckDB
2. OpenBeautyFacts DuckDB (same DuckDB file)
3. OpenFoodFacts live API
4. PRODUCT_NOT_FOUND
```

This means a cosmetic barcode that is absent from OpenFoodFacts can still be resolved from `openbeautyfacts_products`.

The response exposes:

```json
{
  "dataSource": "openbeautyfacts-duckdb",
  "productType": "beauty",
  "comparedToCategory": "Beauty"
}
```

The server also logs:

```text
FoodFacts miss -> BeautyDB fallback HIT
```

If the BeautyDB table has not been imported, the server logs that the table is unavailable instead of crashing the barcode lookup.

## Product recommendations

`GET /products/:barcode/recommendations?limit=5` uses strict product-domain and product-family isolation.

### Hard recommendation rules

```text
SOAP       -> SOAP only
SHAMPOO    -> SHAMPOO only
CONDITIONER -> CONDITIONER only
FACE CLEANSER -> FACE CLEANSER only
MOISTURIZER -> MOISTURIZER only
SUNSCREEN  -> SUNSCREEN only
DEODORANT  -> DEODORANT only
TOOTHPASTE -> TOOTHPASTE only
MAKEUP     -> MAKEUP only

FOOD       -> FOOD only
BEVERAGE   -> BEVERAGE only
SNACK      -> SNACK only
```

The engine uses both product names and category metadata. It also runs a second domain classifier before accepting a candidate. This is intentional defense-in-depth: if a bad/mixed import places a food such as `Bitter Raw Apricot Seeds` inside `openbeautyfacts_products`, it is still rejected for a soap/shampoo recommendation.

For beauty products, a recognised family is mandatory. For example:

```text
Acne starsoap
    -> Beauty
    -> Soap
    -> candidates must also be Soap

Anti-dandruff shampoo
    -> Beauty
    -> Shampoo
    -> candidates must also be Shampoo
```

Food remains isolated from Beauty, and beverages/snacks remain isolated from general grocery recommendations.

The engine then ranks compatible candidates using:

- ToxicFree score
- ToxicFree score improvement
- Category similarity
- Ingredient evidence
- Unknown ingredient count
- Confirmed bad ingredient count

A candidate normally must improve the source ToxicFree score by at least 5 points.

## Full Open Food Facts + DuckDB

The full Open Food Facts JSONL export is **not bundled** in this ZIP because it is several GB compressed and much larger when expanded. Open Food Facts explicitly provides the full JSONL export and recommends downloading the dataset when an application needs more than a few hundred products. See the official documentation: https://openfoodfacts.github.io/openfoodfacts-server/api/ .

Download the current full JSONL export from the Open Food Facts data exports page and set:

```env
OPENFOODFACTS_JSONL_PATH=/absolute/path/to/openfoodfacts-products.jsonl.gz
OPENFOODFACTS_DUCKDB_PATH=./data/openfoodfacts.duckdb
```

Then build the local DuckDB database once:

```bash
bun install
bun run import:openfoodfacts
```

The importer reads the JSONL directly (including `.gz`) with DuckDB and stores only the fields ToxicFree needs for barcode lookup and recommendations. It does not load the entire file into JavaScript memory.

After the import:

```bash
bun run dev
```

The existing APIs now use DuckDB for Open Food Facts data:

- `GET /scanning?barcode=...`
- `POST /scans`
- `GET /products`
- `GET /products/:barcode/recommendations?limit=5`

SQLite continues to hold users, refresh sessions, user scans, and ToxicFree ingredient knowledge. DuckDB holds the large Open Food Facts product dataset.

You can also download the full JSONL from the project directory with:

```bash
bun run download:openfoodfacts
bun run import:openfoodfacts
```

For a production deployment, keep the large JSONL archive outside the Git repository and keep only the generated DuckDB file (or generate it during a data-build job).

## Barcode / DuckDB diagnostics

The Open Food Facts DuckDB table is `openfoodfacts_products`, not `products`.

Check a barcode:

```bash
bun run diagnose:barcode 8904132975446
```

Or with the CLI installed:

```bash
duckdb -readonly data/openfoodfacts.duckdb
```

```sql
SHOW TABLES;

SELECT COUNT(*) FROM openfoodfacts_products;

SELECT barcode, name, brand, image, ingredients_text, categories, lang
FROM openfoodfacts_products
WHERE barcode = '8904132975446';
```

### Scanning lookup

`GET /scanning?barcode=8904132975446`

The server:
1. Validates the barcode.
2. Looks in `openfoodfacts_products`.
3. Prefers the English product row.
4. Falls back to the Open Food Facts live API when enabled and the local DB has no product.
5. Caches a live API result in DuckDB.
6. Parses ingredients.
7. Derives a ToxicFree product category from Open Food Facts categories.
8. Classifies every ingredient.
9. Calculates the ToxicFree score.
10. If an access token is supplied, automatically records the scan in `user_scans`.

Enable/disable the live fallback with:

```env
OPENFOODFACTS_LIVE_FALLBACK=true
```

The endpoint will never return a successful response with `barcode: "undefined"`; missing/invalid barcodes return an explicit 400/404 response.

### Re-importing the full JSONL

Stop the API before rebuilding `openfoodfacts.duckdb`, because DuckDB locks the database file:

```bash
# Ctrl+C in the API terminal
bun run import:openfoodfacts
bun run dev
```

Do not run the import while the API is holding the database open.
