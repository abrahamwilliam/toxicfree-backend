import { runStreamingImport } from "./duckdbStreamImport";

const jsonlPath =
  process.env.OPENFOODFACTS_JSONL_PATH ??
  new URL("../data/openfoodfacts-products.jsonl.gz", import.meta.url).pathname;

const dbPath =
  process.env.OPENFOODFACTS_DUCKDB_PATH ??
  new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;

console.log(`Open Food Facts streaming import: ${jsonlPath}`);
console.log(`Target database: ${dbPath}`);
console.log(`This run builds a fresh database and swaps it in only after success.`);

await runStreamingImport({
  kind: "food",
  sourcePath: jsonlPath,
  targetDbPath: dbPath,
});
