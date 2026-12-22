import { runStreamingImport } from "./duckdbStreamImport";

const jsonlPath =
  process.env.OPENBEAUTYFACTS_JSONL_PATH ??
  new URL("../data/openbeautyfacts-products.jsonl.gz", import.meta.url).pathname;

const dbPath =
  process.env.OPENBEAUTYFACTS_DUCKDB_PATH ??
  new URL("../data/openbeautyfacts.duckdb", import.meta.url).pathname;

console.log(`Open Beauty Facts streaming import: ${jsonlPath}`);
console.log(`Target database: ${dbPath}`);
console.log(`Beauty Facts is stored in its own DuckDB and attached by the API at startup.`);

await runStreamingImport({
  kind: "beauty",
  sourcePath: jsonlPath,
  targetDbPath: dbPath,
});
