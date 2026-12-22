import { openOpenFoodFactsDb } from "./openfoodfactsDuckDb";

const barcode = process.argv[2] ?? "8904103310849";
const dbPath = process.env.OPENFOODFACTS_DUCKDB_PATH ??
  new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;

const db = await openOpenFoodFactsDb(dbPath);

const source = await db.runAndReadAll(`
  SELECT barcode, name, product_type, product_family, categories, ingredients_text
  FROM (
    SELECT barcode, name, product_type, product_family, categories, ingredients_text
    FROM openfoodfacts_products WHERE barcode = $barcode
    UNION ALL
    SELECT barcode, name, 'beauty' AS product_type, product_family, categories, ingredients_text
    FROM openbeautyfacts_products WHERE barcode = $barcode
  )
`, { barcode });

console.log("SOURCE");
console.table(source.getRowObjects());

const soapCandidates = await db.runAndReadAll(`
  SELECT barcode, name, product_family, categories, ingredients_text
  FROM (
    SELECT barcode, name, product_family, categories, ingredients_text
    FROM openfoodfacts_products
    WHERE lower(coalesce(name, '') || ' ' || CAST(categories AS VARCHAR)) LIKE '%soap%'
      AND trim(coalesce(ingredients_text, '')) <> ''
    UNION ALL
    SELECT barcode, name, product_family, categories, ingredients_text
    FROM openbeautyfacts_products
    WHERE lower(coalesce(name, '') || ' ' || CAST(categories AS VARCHAR)) LIKE '%soap%'
      AND trim(coalesce(ingredients_text, '')) <> ''
  )
  WHERE barcode <> $barcode
  LIMIT 20
`, { barcode });

console.log("SOAP CANDIDATES");
console.table(soapCandidates.getRowObjects());
