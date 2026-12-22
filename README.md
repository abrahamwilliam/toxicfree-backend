# ToxicFree — DuckDB Streaming Import Fix v3

This version changes the product-data architecture to avoid importing Open Food Facts and Open Beauty Facts into the same large DuckDB file.

## Databases

- `data/openfoodfacts.duckdb` — Open Food Facts only
- `data/openbeautyfacts.duckdb` — Open Beauty Facts only

The API automatically attaches `openbeautyfacts.duckdb` as the `beauty` catalog and exposes a temporary `openbeautyfacts_products` view, so the rest of the application can keep using the same table name.

## Import

Stop the API before rebuilding the databases.

```bash
mkdir -p data/duckdb_tmp
bun run import:openfoodfacts
bun run import:openbeautyfacts
```

Each importer:

- creates a fresh `.importing` database instead of writing into an existing multi-GB database;
- reads gzip JSONL one line at a time;
- parses JSON in Bun rather than making DuckDB repeatedly parse large JSON objects;
- appends rows with DuckDB's native Appender;
- flushes periodically;
- swaps the finished database into place only after a successful import;
- does not create ART indexes by default.

## Optional barcode index

After both imports succeed:

```bash
DUCKDB_CREATE_INDEXES=true bun run import:openfoodfacts
```

or use the separate optimizer:

```bash
bun run optimize:duckdb
```

Indexes can consume substantial memory during creation, so they are deliberately separate from the bulk import.
