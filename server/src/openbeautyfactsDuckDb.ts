import { DuckDBInstance } from "@duckdb/node-api";

function parseBeautyArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (typeof value === "string") { try { const x = JSON.parse(value); return Array.isArray(x) ? x.filter(Boolean).map(String) : []; } catch { return []; } }
  return [];
}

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
    return raw.replace(/^https?:\/\/static\.openbeautyfacts\.org\//i, "https://images.openbeautyfacts.org/");
  }
  if (raw.startsWith("//")) return `https:${raw}`;
  if (raw.startsWith("/")) return `https://images.openbeautyfacts.org${raw}`;
  return null;
}
function fallbackImage(barcode: string) {
  const folder = productFolder(barcode);
  return folder ? `https://images.openbeautyfacts.org/images/products/${folder}/front_en.400.jpg` : null;
}

export function buildOpenBeautyFactsImportSql(jsonlPath: string) {
  const path = escapeSqlString(jsonlPath);
  return `
    CREATE OR REPLACE TABLE openbeautyfacts_products AS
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
            AND lower(key) <> 'ingredients'
        ) AS dynamic_ingredient_fields
      FROM parsed
    )
    SELECT
      barcode,
      name,
      brand,
      coalesce(
        nullif(trim(regexp_replace(coalesce(image_front_url, ''), '^https?://static\\.openbeautyfacts\\.org/', 'https://images.openbeautyfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_small_url, ''), '^https?://static\\.openbeautyfacts\\.org/', 'https://images.openbeautyfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_thumb_url, ''), '^https?://static\\.openbeautyfacts\\.org/', 'https://images.openbeautyfacts.org/')), ''),
        nullif(trim(regexp_replace(coalesce(image_url, ''), '^https?://static\\.openbeautyfacts\\.org/', 'https://images.openbeautyfacts.org/')), ''),
        CASE WHEN barcode <> '' THEN
          'https://images.openbeautyfacts.org/images/products/' ||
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
      nullif(trim(coalesce(lang, '')), '') AS lang
    FROM enriched
    WHERE barcode <> ''
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY barcode
      ORDER BY
        CASE WHEN lower(coalesce(lang, '')) = 'en' THEN 0 ELSE 1 END,
        CASE WHEN trim(coalesce(ingredients_text_en, ingredients_text, ingredients_text_with_allergens_en, ingredients_text_fr, dynamic_ingredient_fields, '')) <> '' THEN 0 ELSE 1 END,
        CASE WHEN nullif(trim(coalesce(image_front_url, image_small_url, image_thumb_url, image_url, '')), '') IS NOT NULL THEN 0 ELSE 1 END
    ) = 1;
    CREATE INDEX IF NOT EXISTS idx_openbeautyfacts_barcode ON openbeautyfacts_products(barcode);
    CREATE INDEX IF NOT EXISTS idx_openbeautyfacts_name ON openbeautyfacts_products(name);
    CREATE OR REPLACE TABLE openbeautyfacts_meta AS
      SELECT current_timestamp AS imported_at, '${path}' AS source_path, count(*) AS product_count
      FROM openbeautyfacts_products;
  `;
}

export function toBeautyProduct(row: any) {
  const barcode = String(row.barcode);
  return {
    barcode,
    name: row.name == null ? null : String(row.name),
    brand: row.brand == null ? null : String(row.brand),
    image: normalizeImageUrl(row.image) ?? fallbackImage(barcode),
    ingredientsText: String(row.ingredients_text ?? ""),
    ingredientsTags: parseBeautyArray(row.ingredients_tags),
    additivesTags: parseBeautyArray(row.additives_tags),
    allergensTags: parseBeautyArray(row.allergens_tags),
    ingredientsAnalysis: parseBeautyArray(row.ingredients_analysis),
    nutriscoreGrade: row.nutriscore_grade == null ? null : String(row.nutriscore_grade),
    nutriscoreScore: row.nutriscore_score == null ? null : Number(row.nutriscore_score),
    categories: Array.isArray(row.categories)
      ? row.categories.filter(Boolean).map(String)
      : typeof row.categories === "string" ? (() => { try { const x=JSON.parse(row.categories); return Array.isArray(x) ? x.filter(Boolean).map(String) : []; } catch { return []; } })() : [],
    lang: row.lang == null ? null : String(row.lang),
    comparedToCategory: "Beauty",
    productType: "beauty" as const,
  };
}
