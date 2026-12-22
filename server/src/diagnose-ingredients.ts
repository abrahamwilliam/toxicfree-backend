import { openOpenFoodFactsDb } from "./openfoodfactsDuckDb";

const dbPath = process.env.OPENFOODFACTS_DUCKDB_PATH ?? new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;
const db = await openOpenFoodFactsDb(dbPath);
try {
  for (const table of ["openfoodfacts_products", "openbeautyfacts_products"]) {
    const exists = await db.runAndReadAll(`SELECT count(*) AS n FROM information_schema.tables WHERE table_name = '${table}'`);
    if (Number((exists.getRowObjects() as any[])[0]?.n ?? 0) === 0) continue;
    const result = await db.runAndReadAll(`
      SELECT count(*) AS total_products,
             count(*) FILTER (WHERE ingredients_text IS NOT NULL AND trim(ingredients_text) <> '') AS products_with_ingredients,
             count(*) FILTER (WHERE ingredients_text IS NULL OR trim(ingredients_text) = '') AS products_without_ingredients
      FROM ${table}`);
    console.log(table);
    console.table(result.getRowObjects());
  }
} finally { db.closeSync(); }
