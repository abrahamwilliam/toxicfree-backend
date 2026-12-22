import { getDuckProductByBarcode, openOpenFoodFactsDb } from "./openfoodfactsDuckDb";

const barcode = process.argv[2]?.trim();

if (!barcode) {
  console.error("Usage: bun src/diagnose-barcode.ts <barcode>");
  process.exit(1);
}

const dbPath =
  process.env.OPENFOODFACTS_DUCKDB_PATH ??
  new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;

console.log(`[DIAG] DB: ${dbPath}`);
console.log(`[DIAG] Barcode: ${barcode}`);

const db = await openOpenFoodFactsDb(dbPath);

try {
  const tables = await db.runAndReadAll(`SHOW TABLES`);
  console.table(tables.getRowObjects());

  const count = await db.runAndReadAll(
    `SELECT COUNT(*) AS product_count FROM openfoodfacts_products`,
  );
  console.table(count.getRowObjects());

  const lookup = await getDuckProductByBarcode(dbPath, barcode);
  console.log(JSON.stringify(lookup, null, 2));
} finally {
  db.closeSync();
}
