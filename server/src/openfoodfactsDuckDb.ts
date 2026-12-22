import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { classifyProduct } from "./category";

export type DuckProduct = {
  barcode: string;
  name: string | null;
  brand: string | null;
  image: string | null;
  ingredientsText: string;
  categories: string[];
  lang: string | null;
  comparedToCategory: string | null;
  productType?: "food" | "beauty";
  ingredientsTags?: string[];
  additivesTags?: string[];
  allergensTags?: string[];
  ingredientsAnalysis?: string[];
  nutriscoreGrade?: string | null;
  nutriscoreScore?: number | null;
};

let instance: DuckDBInstance | null = null;
let connection: DuckDBConnection | null = null;

function escapeSqlString(value: string) { return value.replaceAll("'", "''"); }
function productFolder(barcode: string) {
  const digits = String(barcode ?? "").replace(/\D/g, "");
  if (!digits) return "";
  const normalized = digits.length < 13 ? digits.padStart(13, "0") : digits;
  return normalized.replace(/(...)(...)(...)(.*)/, "$1/$2/$3/$4");
}
function normalizeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    return raw.replace(/^https?:\/\/static\.openfoodfacts\.org\//i, "https://images.openfoodfacts.org/");
  }
  if (raw.startsWith("//")) return `https:${raw}`;
  if (raw.startsWith("/")) return `https://images.openfoodfacts.org${raw}`;
  return null;
}
function fallbackImage(barcode: string) {
  // Do not fabricate a revision-less Open Food Facts URL.
  // The current OFF image service uses revisioned filenames.
  return null;
}

function extractOpenFoodFactsImage(product: any, barcode: string): string | null {
  const folder = productFolder(barcode);
  if (!folder) return normalizeImageUrl(product?.image_front_url) || normalizeImageUrl(product?.image_small_url) || normalizeImageUrl(product?.image_thumb_url) || normalizeImageUrl(product?.image_url);

  const selected = product?.selected_images?.front;
  if (selected && typeof selected === "object") {
    for (const size of ["display", "small", "thumb"]) {
      const urls = selected[size];
      if (urls && typeof urls === "object") {
        const candidate = urls.en ?? urls[String(product?.lang ?? "")] ?? Object.values(urls)[0];
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      }
    }
  }

  const selectedFront = product?.images?.selected?.front;
  if (selectedFront && typeof selectedFront === "object") {
    for (const lang of [String(product?.lang ?? "en"), "en", "fr"]) {
      const meta = selectedFront[lang];
      if (meta && typeof meta === "object" && meta.rev) {
        return `https://images.openfoodfacts.org/images/products/${folder}/front_${lang}.${meta.rev}.400.jpg`;
      }
    }
    for (const [lang, meta] of Object.entries(selectedFront)) {
      if (meta && typeof meta === "object" && (meta as any).rev) {
        return `https://images.openfoodfacts.org/images/products/${folder}/front_${lang}.${(meta as any).rev}.400.jpg`;
      }
    }
  }

  const images = product?.images;
  if (images && typeof images === "object") {
    for (const key of [`front_${product?.lang ?? "en"}`, "front_en", "front_fr"]) {
      const meta = images[key];
      if (meta && typeof meta === "object" && (meta as any).rev) {
        return `https://images.openfoodfacts.org/images/products/${folder}/${key}.${(meta as any).rev}.400.jpg`;
      }
    }
  }

  return normalizeImageUrl(product?.image_front_url) ||
    normalizeImageUrl(product?.image_small_url) ||
    normalizeImageUrl(product?.image_thumb_url) ||
    normalizeImageUrl(product?.image_url);
}

// SQL-side classification used during the one-time 5M+ product import.
// Runtime TypeScript classification remains the authoritative guard.
function sqlProductTypeExpression() {
  return `
    CASE
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(dish soap|dishwashing|dish wash|laundry soap|detergent|floor cleaner|glass cleaner|surface cleaner|toilet cleaner|bathroom cleaner|kitchen cleaner|bleach|disinfectant|household cleaner)')
        THEN 'home'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(soap|shampoo|conditioner|cleanser|body wash|face wash|moisturizer|moisturiser|lotion|sunscreen|sunblock|deodorant|antiperspirant|toothpaste|dentifrice|lipstick|mascara|foundation|concealer|makeup|cosmetic|skincare|haircare|serum|toner)')
        THEN 'beauty'
      ELSE 'food'
    END
  `;
}

function sqlProductFamilyExpression() {
  return `
    CASE
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(soap)') THEN 'soap'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(shampoo|anti[- ]?dandruff)') THEN 'shampoo'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(conditioner)') THEN 'conditioner'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(face wash|facial wash|cleanser|cleansing gel|cleansing foam|micellar)') THEN 'face-cleanser'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(moisturizer|moisturiser|lotion|face cream)') THEN 'moisturizer'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(sunscreen|sunblock|spf)') THEN 'sunscreen'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(deodorant|antiperspirant)') THEN 'deodorant'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(toothpaste|dentifrice)') THEN 'toothpaste'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(lipstick|lip gloss|foundation|concealer|mascara|eyeliner|makeup|cosmetic)') THEN 'makeup'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(hair oil|hair serum|hair mask|hair gel|hair spray|haircare|hair care)') THEN 'haircare'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(skincare|skin care|serum|toner|exfoliant)') THEN 'skincare'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(beverage|drink|juice|soda|water|tea|coffee)') THEN 'beverage'
      WHEN regexp_matches(lower(coalesce(json_extract_string(payload, '$.product_name_en'), json_extract_string(payload, '$.product_name'), json_extract_string(payload, '$.product_name_fr'), '') || ' ' || coalesce(array_to_string(try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]), ' '), '')), '(snack|chips|cracker|biscuit|cookie|candy|chocolate)') THEN 'snack'
      ELSE 'grocery'
    END
  `;
}
function parseCategories(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (typeof value === "string") {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : []; }
    catch { return value.split(",").map(x => x.trim()).filter(Boolean); }
  }
  return [];
}
function toProduct(row: any): DuckProduct {
  const barcode = String(row.barcode);
  const name = row.name == null ? null : String(row.name);
  const brand = row.brand == null ? null : String(row.brand);
  const categories = parseCategories(row.categories);
  const declaredType = row.product_type === "beauty" ? "beauty" as const : "food" as const;

  const classification = classifyProduct({
    name,
    brand,
    categories,
    comparedToCategory: row.compared_to_category ?? null,
    productType: declaredType,
  });

  return {
    barcode,
    name,
    brand,
    image: normalizeImageUrl(row.image) ?? fallbackImage(barcode),
    ingredientsText: String(row.ingredients_text ?? ""),
    categories,
    lang: row.lang == null ? null : String(row.lang),
    comparedToCategory: classification.primaryCategory,
    productType: classification.productType,
  };
}

let beautyAttached = false;

export async function openOpenFoodFactsDb(dbPath: string) {
  if (connection) {
    console.log(`[DuckDB] Reusing existing connection: ${dbPath}`);
    return connection;
  }
  console.log(`[DuckDB] Opening database: ${dbPath}`);
  instance = await DuckDBInstance.create(dbPath, {
    threads: process.env.OFF_DUCKDB_THREADS ?? "2",
    max_memory: process.env.OFF_DUCKDB_MEMORY ?? "2GB",
  });
  connection = await instance.connect();

  const beautyPath =
    process.env.OPENBEAUTYFACTS_DUCKDB_PATH ??
    new URL("../data/openbeautyfacts.duckdb", import.meta.url).pathname;

  if (beautyPath !== dbPath && await Bun.file(beautyPath).exists()) {
    try {
      const escaped = escapeSqlString(beautyPath);
      await connection.run(`ATTACH '${escaped}' AS beauty (READ_ONLY)`);
      await connection.run(`CREATE OR REPLACE TEMP VIEW openbeautyfacts_products AS SELECT * FROM beauty.openbeautyfacts_products`);
      beautyAttached = true;
      console.log(`[BeautyDB] Attached ${beautyPath} as catalog 'beauty'`);
    } catch (error) {
      console.warn(`[BeautyDB] Could not attach ${beautyPath}:`, error);
    }
  }

  return connection;
}

export async function duckDbExists(dbPath: string) { return await Bun.file(dbPath).exists(); }

async function relationExists(db: DuckDBConnection, relationName: string): Promise<boolean> {
  // TEMP views (used for the attached Beauty database) live outside the
  // information_schema.main tables/views listing. Use DuckDB's catalog
  // functions so main, temp and attached relations are all discoverable.
  const result = await db.runAndReadAll(`
    SELECT COUNT(*) AS count
    FROM (
      SELECT table_name AS relation_name
      FROM duckdb_tables()
      UNION ALL
      SELECT view_name AS relation_name
      FROM duckdb_views()
    ) r
    WHERE relation_name = $relationName
  `, { relationName });
  const row = (result.getRowObjects() as any[])[0];
  return Number(row?.count ?? 0) > 0;
}

async function relationIsView(db: DuckDBConnection, relationName: string): Promise<boolean> {
  const result = await db.runAndReadAll(`
    SELECT COUNT(*) AS count
    FROM duckdb_views()
    WHERE view_name = $relationName
  `, { relationName });
  const row = (result.getRowObjects() as any[])[0];
  return Number(row?.count ?? 0) > 0;
}

async function ensureIngredientColumns(db: DuckDBConnection, tableName: string) {
  if (await relationIsView(db, tableName)) return;
  const columns = await db.runAndReadAll(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'main' AND table_name = $tableName
  `, { tableName });
  const names = new Set((columns.getRowObjects() as any[]).map(r => String(r.column_name)));
  const additions: Array<[string, string]> = [
    ["ingredients_tags", "JSON"],
    ["additives_tags", "JSON"],
    ["allergens_tags", "JSON"],
    ["ingredients_analysis", "JSON"],
    ["ingredients_without_ecobalyse_ids", "JSON"],
    ["additives_original_tags", "JSON"],
    ["nutrient_levels_tags", "JSON"],
    ["ingredients_debug", "VARCHAR"],
    ["nutrient_levels", "JSON"],
    ["nutriscore", "JSON"],
    ["nutriscore_grade", "VARCHAR"],
    ["nutriscore_score", "DOUBLE"],
  ];
  for (const [name, type] of additions) {
    if (!names.has(name)) await db.run(`ALTER TABLE ${tableName} ADD COLUMN ${name} ${type}`);
  }
}

async function ensureProductClassificationColumns(db: DuckDBConnection, tableName: string) {
  if (await relationIsView(db, tableName)) return;
  const columns = await db.runAndReadAll(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'main' AND table_name = $tableName
  `, { tableName });
  const names = new Set((columns.getRowObjects() as any[]).map(r => String(r.column_name)));

  if (!names.has("product_type")) {
    await db.run(`ALTER TABLE ${tableName} ADD COLUMN product_type VARCHAR`);
  }
  if (!names.has("product_family")) {
    await db.run(`ALTER TABLE ${tableName} ADD COLUMN product_family VARCHAR`);
  }
}

export async function getDuckProductByBarcode(dbPath: string, barcode: string) {
  console.log(`[DuckDB] lookup barcode=${JSON.stringify(barcode)} path=${dbPath}`);
  const db = await openOpenFoodFactsDb(dbPath);
  await ensureIngredientColumns(db, "openfoodfacts_products");
  if (await relationExists(db, "openbeautyfacts_products")) await ensureIngredientColumns(db, "openbeautyfacts_products");

  // IMPORTANT: food is the primary lookup. Beauty Facts is a fallback.
  // This prevents a cosmetic record from unexpectedly replacing a food
  // product when the same barcode exists in both datasets.
  const foodResult = await db.runAndReadAll(`
    SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang
    FROM openfoodfacts_products
    WHERE barcode = $barcode
    LIMIT 1
  `, { barcode });

  const foodRows = foodResult.getRowObjects() as any[];
  if (foodRows.length) {
    console.log(`[DuckDB] FOOD product found for barcode=${barcode}`);
    return {
      product: toProduct({ ...foodRows[0], product_type: "food" }),
      source: "duckdb" as const,
    };
  }

  console.log(`[DuckDB] No OpenFoodFacts product for barcode=${barcode}; checking OpenBeautyFacts...`);

  if (await relationExists(db, "openbeautyfacts_products")) {
    const beautyResult = await db.runAndReadAll(`
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang
      FROM openbeautyfacts_products
      WHERE barcode = $barcode
      LIMIT 1
    `, { barcode });

    const beautyRows = beautyResult.getRowObjects() as any[];
    if (beautyRows.length) {
      console.log(`[BeautyDB] BEAUTY product found for barcode=${barcode}`);
      return {
        product: toProduct({ ...beautyRows[0], product_type: "beauty" }),
        source: "openbeautyfacts-duckdb" as const,
      };
    }
  } else {
    console.warn(`[BeautyDB] openbeautyfacts_products table is not available`);
  }

  console.warn(`[DuckDB] NO PRODUCT FOUND in FoodFacts or BeautyDB for barcode=${barcode}`);
  return { product: null, source: "none" as const };
}

export async function getDuckProductsByBarcodes(dbPath: string, barcodes: string[]) {
  const unique = [...new Set(barcodes.filter(Boolean))];
  if (!unique.length) return [];

  const db = await openOpenFoodFactsDb(dbPath);
  await ensureIngredientColumns(db, "openfoodfacts_products");
  if (await relationExists(db, "openbeautyfacts_products")) await ensureIngredientColumns(db, "openbeautyfacts_products");
  const placeholders = unique.map((_, i) => `$b${i}`).join(", ");
  const params: Record<string, unknown> = {};
  unique.forEach((barcode, i) => params[`b${i}`] = barcode);

  const beautyExists = await relationExists(db, "openbeautyfacts_products");
  const beautyUnion = beautyExists
    ? `
      UNION ALL
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type, product_family
      FROM openbeautyfacts_products
      WHERE barcode IN (${placeholders})
    `
    : "";

  const result = await db.runAndReadAll(`
    SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type
    FROM (
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type, product_family
      FROM openfoodfacts_products
      WHERE barcode IN (${placeholders})
      ${beautyUnion}
    )
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY barcode
      ORDER BY
        CASE WHEN product_type = 'food' THEN 0 ELSE 1 END,
        CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END,
        CASE WHEN trim(coalesce(ingredients_text, '')) <> '' THEN 0 ELSE 1 END
    ) = 1
  `, params);

  return (result.getRowObjects() as any[]).map((row) => ({
    ...toProduct(row),
    productType: row.product_type === "beauty" ? "beauty" : "food",
  }));
}


/** Search local Food/Beauty product catalogs by name or brand for the chat assistant. */
export async function searchDuckProducts(dbPath: string, query: string, limit = 10) {
  const q = query.trim();
  if (q.length < 2) return [];
  const db = await openOpenFoodFactsDb(dbPath);
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const pattern = `%${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  const beautyExists = await relationExists(db, "openbeautyfacts_products");
  const beautyUnion = beautyExists ? `
    UNION ALL
    SELECT barcode, name, brand, image, ingredients_text, categories, lang, 'beauty' AS product_type
    FROM openbeautyfacts_products
    WHERE name ILIKE $pattern OR brand ILIKE $pattern
  ` : "";
  const result = await db.runAndReadAll(`
    SELECT barcode, name, brand, image, ingredients_text, categories, lang, product_type
    FROM (
      SELECT barcode, name, brand, image, ingredients_text, categories, lang, 'food' AS product_type
      FROM openfoodfacts_products
      WHERE name ILIKE $pattern OR brand ILIKE $pattern
      ${beautyUnion}
    ) products
    QUALIFY ROW_NUMBER() OVER (PARTITION BY barcode ORDER BY CASE WHEN trim(coalesce(ingredients_text, '')) <> '' THEN 0 ELSE 1 END) = 1
    ORDER BY CASE WHEN lower(coalesce(name, '')) = lower($exact) THEN 0 ELSE 1 END, name
    LIMIT ${safeLimit}
  `, { pattern, exact: q });
  return (result.getRowObjects() as any[]).map(row => toProduct(row));
}

function normalizeCategory(value: string) {
  return value.toLowerCase().replace(/^en:/, "").replace(/-/g, " ").trim();
}

export async function getDuckSourceAndCandidates(dbPath: string, barcode: string, limit: number) {
  const db = await openOpenFoodFactsDb(dbPath);
  await ensureIngredientColumns(db, "openfoodfacts_products");
  await ensureProductClassificationColumns(db, "openfoodfacts_products");
  const beautyExists = await relationExists(db, "openbeautyfacts_products");
  if (beautyExists) {
    await ensureIngredientColumns(db, "openbeautyfacts_products");
    await ensureProductClassificationColumns(db, "openbeautyfacts_products");
  }

  const sourceUnion = beautyExists
    ? `
      UNION ALL
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, 'beauty' AS product_type, product_family
      FROM openbeautyfacts_products
      WHERE barcode = $barcode
    `
    : "";

  const sourceResult = await db.runAndReadAll(`
    SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type
    FROM (
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type, product_family
      FROM openfoodfacts_products
      WHERE barcode = $barcode
      ${sourceUnion}
    )
    ORDER BY
      CASE WHEN product_type = 'food' THEN 0 ELSE 1 END,
      CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END,
      CASE WHEN trim(coalesce(ingredients_text, '')) <> '' THEN 0 ELSE 1 END
    LIMIT 1
  `, { barcode });

  const sourceRows = sourceResult.getRowObjects() as any[];
  if (!sourceRows.length) {
    return { source: null, candidates: [] as DuckProduct[] };
  }

  const rawSourceType = sourceRows[0].product_type === "beauty" ? "beauty" as const : "food" as const;
  const sourceClassification = classifyProduct({
    name: sourceRows[0].name,
    categories: toProduct(sourceRows[0]).categories,
    productType: rawSourceType,
  });

  // A product stored in OpenFoodFacts can still be a beauty product.
  // Example: "Acnestarsoap" is in OFF but is clearly SOAP.
  const source = {
    ...toProduct(sourceRows[0]),
    productType: sourceClassification.productType,
  };

  const categoryValues = source.categories
    .map(normalizeCategory)
    .filter(Boolean)
    .slice(0, 30);

  const sourceFamily = sourceClassification.family;

  // For beauty sources search both datasets. Beauty products are frequently
  // present in OpenBeautyFacts, while some cosmetics also exist in OFF.
  const includeBeautyTable = sourceClassification.productType === "beauty" && beautyExists;

  const sourceTables = includeBeautyTable
    ? `
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, 'beauty' AS product_type, product_family
      FROM openbeautyfacts_products
      WHERE barcode <> $barcode
        AND ingredients_text IS NOT NULL
        AND trim(ingredients_text) <> ''
    `
    : `
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, 'food' AS product_type, product_family
      FROM openfoodfacts_products
      WHERE barcode <> $barcode
        AND ingredients_text IS NOT NULL
        AND trim(ingredients_text) <> ''
    `;

  let sql = `
    SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type, product_family
    FROM (
      ${sourceTables}
    )
    WHERE 1 = 1
  `;

  const params: Record<string, unknown> = { barcode };

  // Push the commercial-family filter into DuckDB before fetching candidates.
  // This matters for millions of products: do not fetch 2,000 arbitrary
  // products and hope the TypeScript classifier finds five soaps.
  const familyPatterns: Record<string, string[]> = {
    soap: ["soap"],
    shampoo: ["shampoo", "anti dandruff", "antidandruff"],
    conditioner: ["conditioner"],
    "face-cleanser": ["face wash", "facial wash", "cleanser", "cleansing gel", "cleansing foam", "micellar"],
    moisturizer: ["moisturizer", "moisturiser", "lotion", "face cream"],
    sunscreen: ["sunscreen", "sunblock", "spf"],
    deodorant: ["deodorant", "antiperspirant"],
    toothpaste: ["toothpaste", "dentifrice"],
    makeup: ["lipstick", "lip gloss", "foundation", "concealer", "mascara", "eyeliner", "makeup", "cosmetic"],
    haircare: ["hair oil", "hair serum", "hair mask", "hair gel", "hair spray", "haircare"],
    skincare: ["skincare", "skin care", "serum", "toner", "exfoliant"],
    beverage: ["beverage", "drink", "juice", "soda", "water", "tea", "coffee"],
    snack: ["snack", "chips", "cracker", "biscuit", "cookie", "candy", "chocolate"],
    grocery: [],
    "beauty-other": [],
    "home-cleaning": ["detergent", "cleaner", "dish soap", "laundry"],
    "home-other": [],
  };

  const familyHints = familyPatterns[sourceFamily] ?? [];
  if (familyHints.length) {
    const familyConditions = familyHints.map((_, index) =>
      `(product_family = $sourceFamily OR (product_family IS NULL AND lower(coalesce(name, '') || ' ' || CAST(categories AS VARCHAR)) LIKE $family${index}))`
    ).join(" OR ");

    params["sourceFamily"] = sourceFamily;

    familyHints.forEach((hint, index) => {
      params[`family${index}`] = `%${hint.replaceAll("%", "\\%").replaceAll("_", "\\_").toLowerCase()}%`;
    });

    sql += ` AND (${familyConditions})`;
  }

  // Category filtering is only a secondary signal. Do not require it for
  // products such as "Acnestarsoap", where Open Beauty Facts often has no
  // categories even though the product family is obvious from its name.
  if (categoryValues.length && sourceFamily === "beauty-other") {
    const categoryConditions = categoryValues
      .map((_, index) => `lower(CAST(categories AS VARCHAR)) LIKE $cat${index}`)
      .join(" OR ");

    categoryValues.forEach((category, index) => {
      params[`cat${index}`] =
        `%${category.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    });

    sql += ` AND (${categoryConditions})`;
  }

  sql += `
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY barcode
      ORDER BY
        CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END,
        CASE WHEN trim(coalesce(ingredients_text, '')) <> '' THEN 0 ELSE 1 END,
        CASE WHEN product_type = 'beauty' THEN 0 ELSE 1 END
    ) = 1
    LIMIT ${Math.max(100, Math.min(limit, 2000))}
  `;

  let result;
  try {
    result = await db.runAndReadAll(sql, params);
  } catch (error) {
    console.warn(
      `[DuckDB] Candidate query failed for family=${sourceFamily}; using a broad query:`,
      error,
    );

    // Keep a bounded fallback for corrupted/unusual category metadata.
    result = await db.runAndReadAll(`
      SELECT barcode, name, brand, image, ingredients_text, ingredients_tags, additives_tags, allergens_tags, ingredients_analysis, ingredients_without_ecobalyse_ids, additives_original_tags, nutrient_levels_tags, ingredients_debug, nutrient_levels, nutriscore, nutriscore_grade, nutriscore_score, categories, lang, product_type, product_family
      FROM (
        ${sourceTables}
      )
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY barcode
        ORDER BY CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END
      ) = 1
      LIMIT ${Math.max(100, Math.min(limit, 2000))}
    `, { barcode });
  }

  return {
    source,
    candidates: (result.getRowObjects() as any[]).map((row) => ({
      ...toProduct(row),
      productType: row.product_type === "beauty" ? "beauty" as const : "food" as const,
    })),
  };
}

export function buildOpenFoodFactsImportSql(jsonlPath: string) {
  const path = escapeSqlString(jsonlPath);
  // Read each NDJSON object as raw JSON so we can discover ALL top-level keys
  // containing ingredient/additive/allergen keywords instead of relying on a
  // fixed list. This is important because OFF adds localized and derived
  // ingredient fields over time.
  return `
    CREATE OR REPLACE TABLE openfoodfacts_products AS
    WITH raw AS (
      SELECT json AS payload
      FROM read_ndjson_objects(
        '${path}',
        ignore_errors=true,
        maximum_object_size=67108864
      )
    ), parsed AS (
      SELECT
        regexp_replace(coalesce(json_extract_string(payload, '$.code'), ''), '[^0-9]', '', 'g') AS barcode,
        nullif(trim(coalesce(
          json_extract_string(payload, '$.product_name_en'),
          json_extract_string(payload, '$.product_name'),
          json_extract_string(payload, '$.product_name_fr'), ''
        )), '') AS name,
        nullif(trim(coalesce(json_extract_string(payload, '$.brands'), '')), '') AS brand,
        json_extract_string(payload, '$.image_front_url') AS image_front_url,
        json_extract_string(payload, '$.image_small_url') AS image_small_url,
        json_extract_string(payload, '$.image_thumb_url') AS image_thumb_url,
        json_extract_string(payload, '$.image_url') AS image_url,
        json_extract_string(payload, '$.ingredients_text_en') AS ingredients_text_en,
        json_extract_string(payload, '$.ingredients_text') AS ingredients_text,
        json_extract_string(payload, '$.ingredients_text_with_allergens_en') AS ingredients_text_with_allergens_en,
        json_extract_string(payload, '$.ingredients_text_with_allergens_es') AS ingredients_text_with_allergens_es,
        json_extract_string(payload, '$.ingredients_text_fr') AS ingredients_text_fr,
        json_extract(payload, '$.ingredients') AS ingredients,
        try_cast(json_extract(payload, '$.ingredients_tags') AS VARCHAR[]) AS ingredients_tags,
        try_cast(json_extract(payload, '$.additives_tags') AS VARCHAR[]) AS additives_tags,
        try_cast(json_extract(payload, '$.allergens_tags') AS VARCHAR[]) AS allergens_tags,
        try_cast(json_extract(payload, '$.ingredients_analysis') AS VARCHAR[]) AS ingredients_analysis,
        try_cast(json_extract(payload, '$.ingredients_without_ecobalyse_ids') AS VARCHAR[]) AS ingredients_without_ecobalyse_ids,
        try_cast(json_extract(payload, '$.additives_original_tags') AS VARCHAR[]) AS additives_original_tags,
        try_cast(json_extract(payload, '$.nutrient_levels_tags') AS VARCHAR[]) AS nutrient_levels_tags,
        json_extract_string(payload, '$.ingredients_debug') AS ingredients_debug,
        json_extract(payload, '$.nutrient_levels') AS nutrient_levels,
        json_extract(payload, '$.nutriscore') AS nutriscore,
        json_extract_string(payload, '$.nutriscore_grade') AS nutriscore_grade,
        try_cast(json_extract_string(payload, '$.nutriscore_score') AS DOUBLE) AS nutriscore_score,
        try_cast(json_extract(payload, '$.categories_tags') AS VARCHAR[]) AS categories_tags,
        json_extract_string(payload, '$.lang') AS lang,
        payload
      FROM raw
    ), enriched AS (
      SELECT
        *,
        (
          SELECT string_agg(CAST(value AS VARCHAR), ', ')
          FROM json_each(payload)
          WHERE regexp_matches(lower(key), '(ingredient|additive|allergen)')
        ) AS dynamic_ingredient_fields
      FROM parsed
    )
    SELECT
      barcode,
      name,
      brand,
      coalesce(
        nullif(trim(regexp_replace(coalesce(image_front_url, ''), '^https?://static\\.openfoodfacts\\.org/', 'https://images.openfoodfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_small_url, ''), '^https?://static\\.openfoodfacts\\.org/', 'https://images.openfoodfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_thumb_url, ''), '^https?://static\\.openfoodfacts\\.org/', 'https://images.openfoodfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_url, ''), '^https?://static\\.openfoodfacts\\.org/', 'https://images.openfoodfacts.org/')), ''),
        CASE WHEN barcode <> '' THEN
          'https://images.openfoodfacts.org/images/products/' ||
          regexp_replace(lpad(barcode, 13, '0'), '(...)(...)(...)(.*)', '\\1/\\2/\\3/\\4') ||
          '/front_en.400.jpg'
        ELSE NULL END
      ) AS image,
      nullif(
        array_to_string(
          list_distinct(
            list_filter(
              list_transform(
                regexp_split_to_array(
                  concat_ws(',',
                    coalesce(ingredients_text_with_allergens_en, ''),
                    coalesce(ingredients_text_en, ''),
                    coalesce(ingredients_text, ''),
                    coalesce(ingredients_text_with_allergens_es, ''),
                    coalesce(ingredients_text_fr, ''),
                    coalesce(ingredients_debug, ''),
                    coalesce(array_to_string(ingredients_tags, ','), ''),
                    coalesce(array_to_string(additives_original_tags, ','), ''),
                    coalesce(array_to_string(additives_tags, ','), ''),
                    coalesce(array_to_string(ingredients_analysis, ','), ''),
                    coalesce(array_to_string(ingredients_without_ecobalyse_ids, ','), ''),
                    coalesce(array_to_string(json_extract_string(ingredients, '$[*].text'), ','), ''),
                    coalesce(array_to_string(allergens_tags, ','), ''),
                    coalesce(dynamic_ingredient_fields, '')
                  ),
                  '\\s*[,;|]\\s*'
                ),
                x -> lower(trim(regexp_replace(
                  regexp_replace(
                    regexp_replace(
                      regexp_replace(x, '^\\[|\\]$', '', 'g'),
                      '^"|"$', '', 'g'
                    ),
                    '^([a-z]{2}):', '', 'i'
                  ),
                  '^en:', '', 'i'
                )))
              ),
              x -> x IS NOT NULL AND trim(x) <> '' AND length(trim(x)) > 1
            )
          ),
          ', '
        ),
        ''
      ) AS ingredients_text,
      coalesce(ingredients_tags, []::VARCHAR[])::JSON AS ingredients_tags,
      coalesce(additives_tags, []::VARCHAR[])::JSON AS additives_tags,
      coalesce(allergens_tags, []::VARCHAR[])::JSON AS allergens_tags,
      coalesce(ingredients_analysis, []::VARCHAR[])::JSON AS ingredients_analysis,
      coalesce(ingredients_without_ecobalyse_ids, []::VARCHAR[])::JSON AS ingredients_without_ecobalyse_ids,
      coalesce(additives_original_tags, []::VARCHAR[])::JSON AS additives_original_tags,
      coalesce(nutrient_levels_tags, []::VARCHAR[])::JSON AS nutrient_levels_tags,
      nullif(trim(coalesce(ingredients_debug, '')), '') AS ingredients_debug,
      coalesce(nutrient_levels, '{}'::JSON) AS nutrient_levels,
      coalesce(nutriscore, '{}'::JSON) AS nutriscore,
      nullif(trim(coalesce(nutriscore_grade, '')), '') AS nutriscore_grade,
      nutriscore_score,
      coalesce(categories_tags, []::VARCHAR[])::JSON AS categories,
      nullif(trim(coalesce(lang, '')), '') AS lang,
      ${sqlProductTypeExpression()} AS product_type,
      ${sqlProductFamilyExpression()} AS product_family
    FROM enriched
    WHERE barcode <> ''
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY barcode
      ORDER BY
        CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END,
        CASE WHEN trim(coalesce(ingredients_text_with_allergens_en, ingredients_text_en, ingredients_text, ingredients_text_fr, dynamic_ingredient_fields, '')) <> '' THEN 0 ELSE 1 END,
        CASE WHEN nullif(trim(coalesce(image_front_url, image_small_url, image_thumb_url, image_url, '')), '') IS NOT NULL THEN 0 ELSE 1 END
    ) = 1;
    CREATE INDEX IF NOT EXISTS idx_openfoodfacts_barcode ON openfoodfacts_products(barcode);
    CREATE INDEX IF NOT EXISTS idx_openfoodfacts_name ON openfoodfacts_products(name);
    CREATE OR REPLACE TABLE openfoodfacts_meta AS
      SELECT current_timestamp AS imported_at, '${path}' AS source_path, count(*) AS product_count
      FROM openfoodfacts_products;
  `;
}

function arrayValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return [];
}

function buildIngredientCorpus(product: any): string {
  const base = product.ingredients_text_with_allergens_en || product.ingredients_text_en || product.ingredients_text || product.ingredients_text_fr || "";
  const parts = [base];
  const tags = (label: string, value: unknown) => {
    const values = arrayValues(value);
    if (values.length) parts.push(`${label}: ${values.join(", ")}`);
  };
  tags("ingredients_tags", product.ingredients_tags);
  tags("additives", product.additives_tags || product.additives_original_tags);
  tags("allergens", product.allergens_tags);
  return parts.filter(Boolean).join(" ").trim();
}

export async function fetchOpenFoodFactsProduct(barcode: string): Promise<DuckProduct | null> {
  const clean = String(barcode ?? "").replace(/\D/g, "");
  if (!/^\d{8,14}$/.test(clean)) return null;

  const fields = [
    "code",
    "product_name",
    "product_name_en",
    "brands",
    "ingredients_text",
    "ingredients_text_en",
    "ingredients_text_with_allergens_en",
    "ingredients_tags",
    "additives_tags",
    "allergens_tags",
    "ingredients_analysis",
    "ingredients_without_ecobalyse_ids",
    "additives_original_tags",
    "nutrient_levels_tags",
    "ingredients_debug",
    "nutrient_levels",
    "ingredients_without_ecobalyse_ids",
    "additives_original_tags",
    "nutrient_levels_tags",
    "nutriscore",
    "nutriscore_grade",
    "nutriscore_score",
    "categories_tags",
    "lang",
    "image_front_url",
    "image_small_url",
    "image_thumb_url",
    "image_url",
    "selected_images",
    "images",
  ].join(",");

  const endpoint =
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(clean)}.json?fields=${fields}`;

  console.log(`[OpenFoodFacts API] fallback lookup barcode=${clean}`);

  try {
    // A remote fallback must never hold up the barcode/chat request indefinitely.
    // A 404 is an expected "not present in this catalogue" result, not an exception.
    const response = await fetch(endpoint, {
      headers: {
        "User-Agent": "ToxicFree/1.0 (barcode lookup)",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(5000),
    });

    if (response.status === 404) {
      console.info(`[OpenFoodFacts API] barcode=${clean} is not present (404)`);
      return null;
    }
    if (response.status === 429 || response.status >= 500) {
      console.warn(`[OpenFoodFacts API] temporary HTTP ${response.status} for barcode=${clean}`);
      return null;
    }
    if (!response.ok) {
      console.warn(`[OpenFoodFacts API] HTTP ${response.status} for barcode=${clean}`);
      return null;
    }

    const payload = await response.json() as any;
    if (payload?.status !== 1 || !payload?.product) {
      console.warn(`[OpenFoodFacts API] product not found barcode=${clean}`);
      return null;
    }

    const product = payload.product;

    return {
      barcode: clean,
      name: product.product_name_en || product.product_name || null,
      brand: product.brands || null,
      image: extractOpenFoodFactsImage(product, clean),
      ingredientsText: buildIngredientCorpus(product),
      ingredientsTags: arrayValues(product.ingredients_tags),
      additivesTags: arrayValues(product.additives_tags || product.additives_original_tags),
      allergensTags: arrayValues(product.allergens_tags),
      ingredientsAnalysis: arrayValues(product.ingredients_analysis),
      nutriscoreGrade: product.nutriscore_grade || product.nutriscore?.grade || null,
      nutriscoreScore: product.nutriscore_score ?? product.nutriscore?.score ?? null,
      categories: Array.isArray(product.categories_tags)
        ? product.categories_tags.map(String)
        : [],
      lang: product.lang || "en",
      comparedToCategory: null,
    };
  } catch (error) {
    console.warn(`[OpenFoodFacts API] fallback failed for barcode=${clean}:`, error);
    return null;
  }
}

async function refreshLocalImageFromOpenFoodFacts(dbPath: string, barcode: string, currentImage: string | null): Promise<string | null> {
  const looksRevisionless = !currentImage || /images\.openfoodfacts\.org\/images\/products\/[^/]+\/front_[^.]+\.400\.jpg$/i.test(currentImage);
  if (!looksRevisionless) return currentImage;

  const remote = await fetchOpenFoodFactsProduct(barcode);
  if (!remote?.image) return currentImage;

  const db = await openOpenFoodFactsDb(dbPath);
  await db.run(
    `UPDATE openfoodfacts_products SET image = $image WHERE barcode = $barcode`,
    { barcode, image: remote.image },
  );
  console.log(`[DuckDB] refreshed Open Food Facts image barcode=${barcode}: ${remote.image}`);
  return remote.image;
}

export async function getDuckProductWithLiveFallback(
  dbPath: string,
  barcode: string,
): Promise<{
  product: DuckProduct | null;
  source: "duckdb" | "openbeautyfacts-duckdb" | "openfoodfacts-api" | "none";
}> {
  // 1) Open Food Facts local DB
  // 2) Open Beauty Facts local DB
  // 3) Open Food Facts live API
  //
  // The explicit order is intentional: a missed food lookup should fall
  // through to BeautyDB before we declare PRODUCT_NOT_FOUND.
  const local = await getDuckProductByBarcode(dbPath, barcode);
  if (local.product) {
    // OpenBeautyFacts products must not be refreshed through the OpenFoodFacts
    // endpoint. That endpoint commonly returns 404 for cosmetics even though
    // the local BeautyDB record is valid.
    if (
      local.source === "duckdb" &&
      (process.env.OPENFOODFACTS_LIVE_IMAGE_REFRESH ?? "false").toLowerCase() === "true"
    ) {
      try {
        const refreshedImage = await refreshLocalImageFromOpenFoodFacts(dbPath, barcode, local.product.image);
        if (refreshedImage && refreshedImage !== local.product.image) {
          local.product.image = refreshedImage;
        }
      } catch (error) {
        console.warn(`[OpenFoodFacts image refresh] failed for barcode=${barcode}:`, error);
      }
    }
    return local;
  }

  if ((process.env.OPENFOODFACTS_LIVE_FALLBACK ?? "true").toLowerCase() !== "true") {
    return { product: null, source: "none" };
  }

  const remote = await fetchOpenFoodFactsProduct(barcode);
  if (remote) return { product: remote, source: "openfoodfacts-api" };

  return { product: null, source: "none" };
}


export async function upsertDuckProduct(dbPath: string, product: DuckProduct): Promise<void> {
  const db = await openOpenFoodFactsDb(dbPath);
  await db.run(
    `DELETE FROM openfoodfacts_products WHERE barcode = $barcode`,
    { barcode: product.barcode },
  );

  await db.run(`
    INSERT INTO openfoodfacts_products
      (barcode, name, brand, image, ingredients_text, categories, lang)
    VALUES ($barcode, $name, $brand, $image, $ingredients_text, $categories, $lang)
  `, {
    barcode: product.barcode,
    name: product.name,
    brand: product.brand,
    image: product.image,
    ingredients_text: product.ingredientsText,
    categories: JSON.stringify(product.categories),
    lang: product.lang ?? "en",
  });
  console.log(`[DuckDB] cached OpenFoodFacts API product barcode=${product.barcode}`);
}
