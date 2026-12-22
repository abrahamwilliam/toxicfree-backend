import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { classifyProduct } from "./category";

export type ImportKind = "food" | "beauty";

export type StreamImportConfig = {
  kind: ImportKind;
  sourcePath: string;
  targetDbPath: string;
  batchLines?: number;
  memoryLimit?: string;
  threads?: number;
};

function stringOrNull(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function arrayOfStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function jsonOrNull(value: unknown): string | null {
  if (value == null) return null;
  try { return JSON.stringify(value); } catch { return null; }
}

function productFolder(barcode: string) {
  const digits = barcode.replace(/\D/g, "");
  if (!digits) return "";
  const normalized = digits.length < 13 ? digits.padStart(13, "0") : digits;
  return normalized.replace(/(...)(...)(...)(.*)/, "$1/$2/$3/$4");
}

function imageUrl(value: unknown, source: ImportKind, barcode: string, product?: any): string | null {
  const base = source === "beauty"
    ? "https://images.openbeautyfacts.org"
    : "https://images.openfoodfacts.org";

  const folder = productFolder(barcode);

  // Open Food Facts image URLs such as front_en.400.jpg can become stale.
  // Prefer selected_images/images revision metadata, which produces the
  // versioned URL (front_en.<rev>.400.jpg) that actually exists.
  if (source === "food" && folder && product) {
    const selected = product.selected_images?.front;
    if (selected && typeof selected === "object") {
      for (const size of ["display", "small", "thumb"]) {
        const urls = selected[size];
        if (urls && typeof urls === "object") {
          const candidate = urls.en ?? urls[String(product.lang ?? "")] ?? Object.values(urls)[0];
          if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
        }
      }
    }

    const selectedFront = product.images?.selected?.front;
    if (selectedFront && typeof selectedFront === "object") {
      const preferred = [String(product.lang ?? "en"), "en", "fr"];
      for (const lang of preferred) {
        const meta = selectedFront[lang];
        if (!meta || typeof meta !== "object") continue;
        const rev = meta.rev;
        if (!rev) continue;
        const imageName = `front_${lang}`;
        return `${base}/images/products/${folder}/${imageName}.${rev}.400.jpg`;
      }
      for (const [lang, meta] of Object.entries(selectedFront)) {
        if (!meta || typeof meta !== "object") continue;
        const rev = (meta as any).rev;
        if (rev) return `${base}/images/products/${folder}/front_${lang}.${rev}.400.jpg`;
      }
    }

    const images = product.images;
    if (images && typeof images === "object") {
      for (const key of [`front_${product.lang ?? "en"}`, "front_en", "front_fr"]) {
        const meta = images[key];
        if (meta && typeof meta === "object" && (meta as any).rev) {
          return `${base}/images/products/${folder}/${key}.${(meta as any).rev}.400.jpg`;
        }
      }
      for (const [key, meta] of Object.entries(images)) {
        if (!key.startsWith("front_") || !meta || typeof meta !== "object") continue;
        const rev = (meta as any).rev;
        if (rev) return `${base}/images/products/${folder}/${key}.${rev}.400.jpg`;
      }
    }
  }

  const raw = stringOrNull(value);
  if (raw) {
    if (/^https?:\/\//i.test(raw)) {
      return raw.replace(
        source === "beauty"
          ? /^https?:\/\/static\.openbeautyfacts\.org\//i
          : /^https?:\/\/static\.openfoodfacts\.org\//i,
        source === "beauty" ? "https://images.openbeautyfacts.org/" : "https://images.openfoodfacts.org/",
      );
    }
    if (raw.startsWith("//")) return `https:${raw}`;
    if (raw.startsWith("/")) return `${base}${raw}`;
  }

  // Do not fabricate front_en.400.jpg as the primary fallback for Open Food
  // Facts; it is often a 404 when no image revision exists.
  return null;
}

function pickName(product: any): string | null {
  return stringOrNull(product.product_name_en)
    ?? stringOrNull(product.product_name)
    ?? stringOrNull(product.product_name_fr);
}

function normalizeIngredientPart(value: string): string {
  return value
    .replace(/^\[|\]$/g, "")
    .replace(/^"|"$/g, "")
    .replace(/^([a-z]{2}):/i, "")
    .replace(/^en:/i, "")
    .trim()
    .toLowerCase();
}

function isIngredientMetadata(value: string): boolean {
  const normalized = normalizeIngredientPart(value);
  return new Set([
    "en", "fr", "de", "es", "it", "pt", "nl", "ro", "pl", "sv", "da", "fi",
    "no", "cs", "sk", "hu", "bg", "el", "tr", "ru", "uk", "ar", "he",
    "vegetarian", "non-vegetarian", "vegan", "non-vegan",
    "vegan-status-unknown", "vegetarian-status-unknown",
    "palm-oil-free", "palm-oil-content-unknown", "may-contain-palm-oil",
    "palm-oil", "gluten-free", "gluten-free-status-unknown",
    "halal", "kosher", "fair-trade", "organic"
  ]).has(normalized);
}

function cleanIngredientValues(values: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of values) {
    if (raw == null) continue;
    const text = String(raw).trim();
    if (!text) continue;

    // A structured ingredient can contain a language prefix such as en:sugar.
    // Remove the prefix before deciding whether it is meaningful.
    const normalized = normalizeIngredientPart(text);
    if (normalized.length <= 1 || isIngredientMetadata(normalized)) continue;

    // Don't accidentally treat a whole language/label blob as an ingredient.
    if (/^\(?[a-z]{2}\)?$/.test(normalized)) continue;

    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result;
}

function ingredientText(product: any): string {
  // 1. Prefer the authoritative human-readable ingredient text supplied by
  // Open Food Facts. This should be the primary source for ToxicFree analysis.
  const textFields = [
    "ingredients_text_with_allergens_en",
    "ingredients_text_en",
    "ingredients_text",
    "ingredients_text_with_allergens_es",
    "ingredients_text_fr",
  ];

  for (const key of textFields) {
    const value = stringOrNull(product[key]);
    if (value) {
      const cleaned = value
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      // Do not accept values that are only language/label metadata.
      const pieces = cleanIngredientValues(cleaned.split(/\s*[,;|]\s*/));
      if (pieces.length > 0) return pieces.join(", ");
    }
  }

  // 2. If there is no ingredient text, use structured ingredients[].text.
  if (Array.isArray(product.ingredients)) {
    const structured: string[] = [];
    for (const ingredient of product.ingredients) {
      if (!ingredient || typeof ingredient !== "object") continue;
      const text = (ingredient as any).text;
      if (typeof text === "string") structured.push(text);
    }

    const cleaned = cleanIngredientValues(structured);
    if (cleaned.length > 0) return cleaned.join(", ");
  }

  // 3. As a last-resort fallback, use ingredients_tags ONLY. Do not mix
  // additives, allergens, analysis, or dietary labels into ingredients_text.
  const tags = cleanIngredientValues(arrayOfStrings(product.ingredients_tags));
  if (tags.length > 0) return tags.join(", ");

  // 4. Some datasets contain ingredient-specific custom fields. Use only
  // fields whose names explicitly start with ingredient(s), never additives,
  // allergens, or analysis fields.
  const dynamic: unknown[] = [];
  for (const [key, value] of Object.entries(product)) {
    const lower = key.toLowerCase();
    if (!/^ingredients?(?:_|$)/.test(lower)) continue;
    if (
      lower === "ingredients" ||
      lower.startsWith("ingredients_text") ||
      lower === "ingredients_tags" ||
      lower === "ingredients_analysis" ||
      lower === "ingredients_without_ecobalyse_ids"
    ) continue;

    if (typeof value === "string" || Array.isArray(value)) {
      if (Array.isArray(value)) dynamic.push(...value);
      else dynamic.push(value);
    }
  }

  return cleanIngredientValues(dynamic).join(", ");
}

function transformProduct(product: any, kind: ImportKind) {
  const barcode = String(product.code ?? "").replace(/\D/g, "");
  if (!barcode) return null;

  const name = pickName(product);
  const brand = stringOrNull(product.brands);
  const categories = arrayOfStrings(product.categories_tags);
  const type = classifyProduct({
    name,
    brand,
    categories,
    productType: kind === "beauty" ? "beauty" : "food",
  });

  return {
    barcode,
    name,
    brand,
    image: imageUrl(product.image_front_url ?? product.image_small_url ?? product.image_thumb_url ?? product.image_url, kind, barcode, product),
    ingredients_text: ingredientText(product),
    ingredients_tags: jsonOrNull(arrayOfStrings(product.ingredients_tags)) ?? "[]",
    additives_tags: jsonOrNull(arrayOfStrings(product.additives_tags)) ?? "[]",
    allergens_tags: jsonOrNull(arrayOfStrings(product.allergens_tags)) ?? "[]",
    ingredients_analysis: jsonOrNull(arrayOfStrings(product.ingredients_analysis)) ?? "[]",
    ingredients_without_ecobalyse_ids: jsonOrNull(arrayOfStrings(product.ingredients_without_ecobalyse_ids)) ?? "[]",
    additives_original_tags: jsonOrNull(arrayOfStrings(product.additives_original_tags)) ?? "[]",
    nutrient_levels_tags: jsonOrNull(arrayOfStrings(product.nutrient_levels_tags)) ?? "[]",
    ingredients_debug: stringOrNull(product.ingredients_debug),
    nutrient_levels: jsonOrNull(product.nutrient_levels) ?? "{}",
    nutriscore: jsonOrNull(product.nutriscore) ?? "{}",
    nutriscore_grade: stringOrNull(product.nutriscore_grade ?? product.nutriscore?.grade),
    nutriscore_score: product.nutriscore_score == null ? null : Number(product.nutriscore_score),
    categories: jsonOrNull(categories) ?? "[]",
    lang: stringOrNull(product.lang) ?? "en",
    product_type: kind === "beauty" ? "beauty" : type.productType,
    product_family: type.family,
  };
}

function appendNullableVarchar(appender: any, value: unknown) {
  if (value == null || value === "") appender.appendNull();
  else appender.appendVarchar(String(value));
}

function appendNullableDouble(appender: any, value: unknown) {
  if (value == null || Number.isNaN(Number(value))) appender.appendNull();
  else appender.appendDouble(Number(value));
}

async function swapDatabase(stagingPath: string, targetPath: string) {
  const backupPath = `${targetPath}.backup-${Date.now()}`;
  let backedUp = false;
  try {
    if (await Bun.file(targetPath).exists()) {
      await rename(targetPath, backupPath);
      backedUp = true;
    }
    await rename(stagingPath, targetPath);
    if (backedUp) await rm(backupPath, { force: true });
  } catch (error) {
    if (backedUp && !(await Bun.file(targetPath).exists()) && await Bun.file(backupPath).exists()) {
      await rename(backupPath, targetPath).catch(() => {});
    }
    throw error;
  }
}

export async function runStreamingImport(config: StreamImportConfig) {
  const batchLines = config.batchLines ?? Number(process.env.DUCKDB_IMPORT_BATCH_LINES ?? "10000");
  const memoryLimit = config.memoryLimit ?? process.env.OFF_DUCKDB_MEMORY ?? "2GB";
  const threads = config.threads ?? Number(process.env.OFF_DUCKDB_THREADS ?? "1");

  if (!Number.isInteger(batchLines) || batchLines < 1000) throw new Error("DUCKDB_IMPORT_BATCH_LINES must be an integer >= 1000");
  if (!(await Bun.file(config.sourcePath).exists())) throw new Error(`Source JSONL not found: ${config.sourcePath}`);

  const stagingPath = `${config.targetDbPath}.importing`;
  await rm(stagingPath, { force: true });
  await mkdir(dirname(config.targetDbPath), { recursive: true });

  const instance = await DuckDBInstance.create(stagingPath, {
    threads: String(threads),
    max_memory: memoryLimit,
  });
  const db = await instance.connect();

  try {
    await db.run(`SET threads=${threads}`);
    await db.run(`SET preserve_insertion_order=false`);
    await db.run(`SET memory_limit='${memoryLimit.replaceAll("'", "''")}'`);
    const tempDir = join(dirname(config.targetDbPath), "duckdb_tmp");
    await mkdir(tempDir, { recursive: true });
    await db.run(`SET temp_directory='${tempDir.replaceAll("'", "''")}'`);

    await db.run(`
      CREATE TABLE products (
        barcode VARCHAR,
        name VARCHAR,
        brand VARCHAR,
        image VARCHAR,
        ingredients_text VARCHAR,
        ingredients_tags VARCHAR,
        additives_tags VARCHAR,
        allergens_tags VARCHAR,
        ingredients_analysis VARCHAR,
        ingredients_without_ecobalyse_ids VARCHAR,
        additives_original_tags VARCHAR,
        nutrient_levels_tags VARCHAR,
        ingredients_debug VARCHAR,
        nutrient_levels VARCHAR,
        nutriscore VARCHAR,
        nutriscore_grade VARCHAR,
        nutriscore_score DOUBLE,
        categories VARCHAR,
        lang VARCHAR,
        product_type VARCHAR,
        product_family VARCHAR
      )
    `);

    const appender = await db.createAppender("products");
    let sourceRows = 0;
    let importedRows = 0;
    let batchRows = 0;
    let lastProgress = Date.now();

    const flush = () => {
      appender.flushSync();
      batchRows = 0;
    };

    const input = createReadStream(config.sourcePath).pipe(createGunzip());
    const rl = createInterface({ input, crlfDelay: Infinity });

    try {
      for await (const line of rl) {
        const raw = String(line).trim();
        if (!raw) continue;
        sourceRows++;

        let product: any;
        try { product = JSON.parse(raw); } catch { continue; }
        const row = transformProduct(product, config.kind);
        if (!row) continue;

        appendNullableVarchar(appender, row.barcode);
        appendNullableVarchar(appender, row.name);
        appendNullableVarchar(appender, row.brand);
        appendNullableVarchar(appender, row.image);
        appendNullableVarchar(appender, row.ingredients_text);
        appendNullableVarchar(appender, row.ingredients_tags);
        appendNullableVarchar(appender, row.additives_tags);
        appendNullableVarchar(appender, row.allergens_tags);
        appendNullableVarchar(appender, row.ingredients_analysis);
        appendNullableVarchar(appender, row.ingredients_without_ecobalyse_ids);
        appendNullableVarchar(appender, row.additives_original_tags);
        appendNullableVarchar(appender, row.nutrient_levels_tags);
        appendNullableVarchar(appender, row.ingredients_debug);
        appendNullableVarchar(appender, row.nutrient_levels);
        appendNullableVarchar(appender, row.nutriscore);
        appendNullableVarchar(appender, row.nutriscore_grade);
        appendNullableDouble(appender, row.nutriscore_score);
        appendNullableVarchar(appender, row.categories);
        appendNullableVarchar(appender, row.lang);
        appendNullableVarchar(appender, row.product_type);
        appendNullableVarchar(appender, row.product_family);
        appender.endRow();

        importedRows++;
        batchRows++;
        if (batchRows >= batchLines) flush();

        if (Date.now() - lastProgress >= 5000) {
          console.log(`[${config.kind === "beauty" ? "Open Beauty Facts" : "Open Food Facts"}] source=${sourceRows.toLocaleString()} imported=${importedRows.toLocaleString()}`);
          lastProgress = Date.now();
        }
      }
      flush();
    } finally {
      appender.closeSync();
    }

    // Keep the public table name expected by the application.
    await db.run(`ALTER TABLE products RENAME TO ${config.kind === "beauty" ? "openbeautyfacts_products" : "openfoodfacts_products"}`);
    const tableName = config.kind === "beauty" ? "openbeautyfacts_products" : "openfoodfacts_products";
    const metaName = config.kind === "beauty" ? "openbeautyfacts_meta" : "openfoodfacts_meta";
    await db.run(`CREATE TABLE ${metaName} AS SELECT current_timestamp AS imported_at, '${config.sourcePath.replaceAll("'", "''")}' AS source_path, ${importedRows}::BIGINT AS product_count`);

    if ((process.env.DUCKDB_CREATE_INDEXES ?? "false").toLowerCase() === "true") {
      console.log(`[${config.kind}] Creating barcode index (optional)...`);
      await db.run(`CREATE INDEX idx_${config.kind}_barcode ON ${tableName}(barcode)`);
    } else {
      console.log(`[${config.kind}] Skipping ART indexes. Set DUCKDB_CREATE_INDEXES=true after a successful import if desired.`);
    }

    const count = await db.runAndReadAll(`SELECT count(*) AS product_count FROM ${tableName}`);
    console.table(count.getRowObjects());
    console.log(`[${config.kind}] import completed: ${importedRows.toLocaleString()} products`);
  } finally {
    db.closeSync();
  }

  await swapDatabase(stagingPath, config.targetDbPath);
  console.log(`Installed database: ${config.targetDbPath}`);
}
