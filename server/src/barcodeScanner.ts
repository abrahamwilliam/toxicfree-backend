import { Database } from "bun:sqlite";

export type OpenFoodFactsProduct = {
  barcode: string;
  name: string | null;
  brand: string | null;
  image: string | null;
  ingredientsText: string;
  categories: string[];
  comparedToCategory: string | null;
};

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function productFolder(barcode: string): string {
  const normalized = barcode.replace(/\D/g, "");
  if (!normalized) return "";
  const folder = normalized.length > 8
    ? normalized.replace(/(...)(...)(...)(.*)/, "$1/$2/$3/$4")
    : normalized;
  return folder;
}

function imageUrlForSelectedImage(
  barcode: string,
  imageName: string,
  image: any,
  resolution = "400",
): string | null {
  const folder = productFolder(barcode);
  const rev = image?.rev;
  if (!folder || !rev) return null;

  return `https://images.openfoodfacts.org/images/products/${folder}/${imageName}.${rev}.${resolution}.jpg`;
}

function extractImage(product: any, barcode: string): string | null {
  // Open Food Facts recommends selected_images for displaying product images.
  const selectedImages = product.selected_images;
  const frontSelected = selectedImages?.front;

  if (frontSelected && typeof frontSelected === "object") {
    for (const size of ["display", "small", "thumb"]) {
      const urls = frontSelected[size];
      if (urls && typeof urls === "object") {
        const candidate =
          urls.en ??
          urls[String(product.lang ?? "")] ??
          Object.values(urls)[0];
        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    }
  }

  // Current Product Opener image structure: images.selected.front.<lang>.
  const selected = product.images?.selected?.front;
  if (selected && typeof selected === "object") {
    const languages = Object.entries(selected);
    for (const [languageCode, languageValue] of languages) {
      const language = languageValue as any;
      const imageName = `front_${languageCode}`;
      const generated = imageUrlForSelectedImage(
        barcode,
        imageName,
        language,
        "400",
      );
      if (generated) return generated;

      const sizes = language?.sizes;
      const candidate =
        sizes?.[400]?.url ??
        sizes?.[200]?.url ??
        sizes?.[100]?.url;
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  // Older Open Food Facts exports use images.front_en / front_fr directly.
  const oldSelected = product.images;
  if (oldSelected && typeof oldSelected === "object") {
    const preferredKeys = [
      `front_${product.lang ?? "en"}`,
      "front_en",
      "front_fr",
    ];

    for (const key of preferredKeys) {
      const image = oldSelected[key];
      const generated = imageUrlForSelectedImage(
        barcode,
        key,
        image,
        "400",
      );
      if (generated) return generated;
    }

    // If there is no language-specific selected image, use the first one.
    for (const [key, image] of Object.entries(oldSelected)) {
      if (!key.startsWith("front_")) continue;
      const generated = imageUrlForSelectedImage(
        barcode,
        key,
        image,
        "400",
      );
      if (generated) return generated;
    }

    // Raw image IDs are also supported by Open Food Facts.
    for (const [imageId, image] of Object.entries(oldSelected)) {
      if (!/^\d+$/.test(imageId)) continue;
      const value = image as any;
      const folder = productFolder(barcode);
      if (!folder) continue;
      return `https://images.openfoodfacts.org/images/products/${folder}/${imageId}.400.jpg`;
    }
  }

  // Legacy explicit URL fields.
  for (const key of [
    "image_front_url",
    "image_small_url",
    "image_thumb_url",
    "image_url",
  ]) {
    const value = product[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  return null;
}

function extractIngredientsText(product: any): string {
  return cleanText(
    product.ingredients_text_en ||
    product.ingredients_text ||
    product.ingredients_text_with_allergens_en ||
    product.ingredients_text_fr ||
    "",
  );
}

/**
 * Split the OpenFoodFacts ingredient text into usable ingredient phrases.
 * This intentionally keeps the implementation conservative: it does not
 * invent ingredients when OpenFoodFacts has no ingredient text.
 */
export function parseIngredients(text: string): string[] {
  if (!text) return [];

  const normalized = cleanText(text)
    .replace(/\b\d+(?:[.,]\d+)?\s*%/g, "")
    .replace(/\s*[:;]\s*/g, ",")
    .replace(/[()]/g, ",");

  const parts = normalized
    .split(",")
    .map((part) => part.trim())
    .map((part) => part.replace(/^[-–—]+\s*/, ""))
    .map((part) => part.replace(/\s+/g, " "))
    .filter(Boolean);

  return [...new Set(parts)];
}

export function ensureBarcodeTable(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS openfoodfacts_products (
      barcode TEXT PRIMARY KEY,
      name TEXT,
      brand TEXT,
      image TEXT,
      ingredients_text TEXT,
      categories TEXT,
      compared_to_category TEXT,
      updated_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_openfoodfacts_products_barcode
    ON openfoodfacts_products(barcode)
  `);
}

function parseCategories(product: any): string[] {
  if (Array.isArray(product.categories_tags)) {
    return product.categories_tags
      .map((x: unknown) => cleanText(x))
      .filter(Boolean);
  }

  if (Array.isArray(product.categories)) {
    return product.categories
      .map((x: unknown) => cleanText(x))
      .filter(Boolean);
  }

  if (typeof product.categories === "string") {
    return product.categories
      .split(",")
      .map((x: string) => cleanText(x))
      .filter(Boolean);
  }

  return [];
}

/**
 * Import the supplied OpenFoodFacts NDJSON export into SQLite.
 * The supplied file is line-delimited JSON, with one product per line.
 */
export async function importOpenFoodFacts(db: Database, filePath: string) {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return { imported: 0, skipped: 0, filePath };
  }

  const text = await file.text();
  const lines = text.split(/\r?\n/).filter((line) => line.trim());

  const statement = db.prepare(`
    INSERT INTO openfoodfacts_products (
      barcode,
      name,
      brand,
      image,
      ingredients_text,
      categories,
      compared_to_category,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(barcode) DO UPDATE SET
      name = excluded.name,
      brand = excluded.brand,
      image = excluded.image,
      ingredients_text = excluded.ingredients_text,
      categories = excluded.categories,
      compared_to_category = excluded.compared_to_category,
      updated_at = excluded.updated_at
  `);

  let imported = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  for (const line of lines) {
    try {
      const product = JSON.parse(line);
      const barcode = cleanText(product.code || product.id || product._id);

      if (!barcode) {
        skipped++;
        continue;
      }

      const name = cleanText(
        product.product_name_en ||
        product.product_name ||
        product.product_name_fr ||
        "",
      ) || null;

      const brand = cleanText(product.brands || "") || null;
      const ingredientsText = extractIngredientsText(product);
      const categories = parseCategories(product);
      const image = extractImage(product, barcode);

      statement.run(
        barcode,
        name,
        brand,
        image,
        ingredientsText,
        JSON.stringify(categories),
        null,
        now,
      );

      imported++;
    } catch {
      skipped++;
    }
  }

  return { imported, skipped, filePath };
}

export function findProductByBarcode(db: Database, barcode: string): OpenFoodFactsProduct | null {
  const row = db.query(`
    SELECT barcode, name, brand, image, ingredients_text,
           categories, compared_to_category
    FROM openfoodfacts_products
    WHERE barcode = ?
    LIMIT 1
  `).get(barcode) as any;

  if (!row) return null;

  let categories: string[] = [];
  try {
    categories = JSON.parse(row.categories || "[]");
  } catch {
    categories = [];
  }

  return {
    barcode: row.barcode,
    name: row.name,
    brand: row.brand,
    image: row.image,
    ingredientsText: row.ingredients_text || "",
    categories,
    comparedToCategory: row.compared_to_category || null,
  };
}
