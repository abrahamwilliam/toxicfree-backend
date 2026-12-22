import { DuckDBInstance } from "@duckdb/node-api";

const foodDbPath =
  process.env.OPENFOODFACTS_DUCKDB_PATH ??
  new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;
const beautyDbPath =
  process.env.OPENBEAUTYFACTS_DUCKDB_PATH ??
  new URL("../data/openbeautyfacts.duckdb", import.meta.url).pathname;

const memory = process.env.OFF_DUCKDB_MEMORY ?? "2GB";

async function optimize(path: string, table: string, prefix: string) {
  if (!(await Bun.file(path).exists())) {
    console.log(`[${prefix}] database not found: ${path}`);
    return;
  }

  const instance = await DuckDBInstance.create(path, { threads: "1", max_memory: memory });
  const db = await instance.connect();
  try {
    await db.run(`SET threads=1`);
    await db.run(`SET memory_limit='${memory.replaceAll("'", "''")}'`);
    await db.run(`SET preserve_insertion_order=false`);
    const temp = new URL("../data/duckdb_tmp", import.meta.url).pathname;
    await db.run(`SET temp_directory='${temp.replaceAll("'", "''")}'`);
    console.log(`[${prefix}] creating barcode index...`);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_${prefix.toLowerCase()}_barcode ON ${table}(barcode)`);
    console.log(`[${prefix}] barcode index created.`);
  } finally {
    db.closeSync();
  }
}

await optimize(foodDbPath, "openfoodfacts_products", "OPENFOODFACTS");
await optimize(beautyDbPath, "openbeautyfacts_products", "OPENBEAUTYFACTS");
