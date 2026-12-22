"""Build ToxicFree's embedded ChromaDB index from the Bun SQLite knowledge DB.

Usage:
  python -m app.build_ingredient_index --db /absolute/path/to/toxicfree.sqlite
"""
import argparse
import json

from .ingredient_rag import build_index


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True, help="Path to the SQLite DB used by Bun (DB_PATH)")
    parser.add_argument("--batch-size", type=int, default=64)
    args = parser.parse_args()
    result = build_index(args.db, batch_size=args.batch_size)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
