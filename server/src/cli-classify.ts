import { Database } from "bun:sqlite";
import {
  ensureIngredientTables,
  importIngredientCsv,
} from "./category";
import {
  classifyIngredient,
  ensureClassifierTables,
  importGoodIngredientsCsv,
} from "./aiClassifier";

const ingredient = process.argv[2] ?? "";
const category = process.argv[3] ?? null;

if (!ingredient) {
  console.error('Usage: bun run classify "Sodium Benzoate" "Food"');
  process.exit(1);
}

const db = new Database(process.env.DB_PATH ?? "toxicfree.sqlite");
ensureIngredientTables(db);
ensureClassifierTables(db);

const final2Path = new URL("../data/final2_with_openfoodfacts.csv", import.meta.url).pathname;
const finalPath = new URL("../data/final.csv", import.meta.url).pathname;
const ingredientPath =
  process.env.INGREDIENT_DB_PATH ??
  (await Bun.file(final2Path).exists() ? final2Path : finalPath);

const goodPath =
  process.env.GOOD_INGREDIENTS_PATH ??
  new URL("../data/good_ingredients.csv", import.meta.url).pathname;

await importIngredientCsv(db, ingredientPath);
await importGoodIngredientsCsv(db, goodPath);

console.log(JSON.stringify(
  classifyIngredient(db, ingredient, category),
  null,
  2,
));
