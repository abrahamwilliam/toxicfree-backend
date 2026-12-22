import { Database } from "bun:sqlite";

export const PRODUCT_CATEGORIES = [
  "All",
  "Grocery",
  "Beverages",
  "Snacks",
  "Beauty",
  "Home",
  "Carcinogen",
  "Endocrine Disruptor",
  "Preservative",
] as const;

export type ProductCategory = typeof PRODUCT_CATEGORIES[number];

export type CategorizeInput = {
  name?: string;
  brand?: string;
  category?: string;
  compared_to_category?: string;
  usedIn?: string | string[];
  ingredients?: string[];
  riskCategories?: string[];
};

type IngredientRow = {
  ingredient_name: string;
  used_in: string;
  common_purpose: string;
  risk_category: string;
  typical_reaction: string;
  allergen_type: string;
  risk_percent: number | null;
  source?: string;
  openfoodfacts_product_count?: number | null;
};

export const normalize = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const categoryAliases: Record<string, ProductCategory> = {
  all: "All",
  grocery: "Grocery",
  groceries: "Grocery",
  food: "Grocery",
  foods: "Grocery",
  beverage: "Beverages",
  beverages: "Beverages",
  drink: "Beverages",
  drinks: "Beverages",
  snack: "Snacks",
  snacks: "Snacks",
  beauty: "Beauty",
  cosmetic: "Beauty",
  cosmetics: "Beauty",
  skincare: "Beauty",
  haircare: "Beauty",
  home: "Home",
  household: "Home",
  cleaning: "Home",
  carcinogen: "Carcinogen",
  carcinogenic: "Carcinogen",
  endocrine: "Endocrine Disruptor",
  "endocrine disruptor": "Endocrine Disruptor",
  preservative: "Preservative",
};

export function explicitCategory(value?: string): ProductCategory | null {
  if (!value) return null;
  const n = normalize(value);
  if (categoryAliases[n]) return categoryAliases[n];

  if (n.includes("beaut")) return "Beauty";
  if (n.includes("cosmetic") || n.includes("skin") || n.includes("hair")) return "Beauty";
  if (n.includes("beverage") || n.includes("drink")) return "Beverages";
  if (n.includes("snack")) return "Snacks";
  if (n.includes("grocery") || n.includes("food")) return "Grocery";
  if (n.includes("home") || n.includes("household") || n.includes("clean")) return "Home";

  return PRODUCT_CATEGORIES.find(c => normalize(c) === n) ?? null;
}

const categoryFromUsedIn = (usedIn: string): ProductCategory[] => {
  const n = normalize(usedIn);
  const out: ProductCategory[] = [];
  if (n.includes("cosmetic")) out.push("Beauty");
  if (n.includes("food")) out.push("Grocery");
  if (n.includes("beverage") || n.includes("drink")) out.push("Beverages");
  return out;
};

function ingredientAliases(name: string): string[] {
  const normalized = normalize(name);
  const aliases = new Set([normalized]);

  const match = name.match(/\(([^)]+)\)/);
  if (match) {
    for (const part of match[1].split(/,|\/|;/)) {
      const a = normalize(part);
      if (a) aliases.add(a);
    }
  }

  // E-numbers are common in packaged-food ingredient lists.
  for (const code of name.match(/\bE\d{3}[a-z]?\b/gi) ?? []) {
    aliases.add(normalize(code));
  }

  return [...aliases];
}

function ensureColumn(db: Database, table: string, column: string, definition: string) {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some(c => c.name === column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function ensureIngredientTables(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS ingredient_knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ingredient_name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,
    used_in TEXT,
    common_purpose TEXT,
    risk_percent REAL,
    risk_category TEXT,
    allergen_type TEXT,
    typical_reaction TEXT,
    source TEXT NOT NULL,
    openfoodfacts_product_count INTEGER,
    openfoodfacts_product_codes TEXT,
    openfoodfacts_product_names TEXT,
    updated_at TEXT NOT NULL
  )`);

  // Existing ToxicFree SQLite databases may have the old schema.
  ensureColumn(db, "ingredient_knowledge", "openfoodfacts_product_count", "INTEGER");
  ensureColumn(db, "ingredient_knowledge", "openfoodfacts_product_codes", "TEXT");
  ensureColumn(db, "ingredient_knowledge", "openfoodfacts_product_names", "TEXT");

  db.run(`CREATE INDEX IF NOT EXISTS idx_ingredient_normalized ON ingredient_knowledge(normalized_name)`);
}

export async function importIngredientCsv(db: Database, csvPath: string) {
  const file = Bun.file(csvPath);
  if (!(await file.exists())) return { imported: 0 };

  const text = await file.text();
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { imported: 0 };

  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let current = "";
    let quoted = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];

      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
        continue;
      }

      if (ch === '"') {
        quoted = !quoted;
        continue;
      }

      if (ch === "," && !quoted) {
        out.push(current.trim());
        current = "";
        continue;
      }

      current += ch;
    }

    out.push(current.trim());
    return out;
  };

  const header = parseLine(lines[0]);
  const idx = (name: string) => header.findIndex(h => normalize(h) === normalize(name));

  const chemical = idx("Chemical Name");
  const usedIn = idx("Used In");
  const purpose = idx("Common Purpose");
  const risk = idx("Risk (%)");
  const riskCategory = idx("Risk Category");
  const allergen = idx("Allergen Type");
  const reaction = idx("Typical Reaction");
  const offCount = idx("OpenFoodFacts Product Count");
  const offCodes = idx("OpenFoodFacts Product Codes");
  const offNames = idx("OpenFoodFacts Product Names");

  if (chemical < 0) return { imported: 0 };

  const insert = db.prepare(`INSERT INTO ingredient_knowledge
    (ingredient_name, normalized_name, used_in, common_purpose, risk_percent,
     risk_category, allergen_type, typical_reaction, source,
     openfoodfacts_product_count, openfoodfacts_product_codes,
     openfoodfacts_product_names, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(normalized_name) DO UPDATE SET
      ingredient_name=excluded.ingredient_name,
      used_in=excluded.used_in,
      common_purpose=excluded.common_purpose,
      risk_percent=excluded.risk_percent,
      risk_category=excluded.risk_category,
      allergen_type=excluded.allergen_type,
      typical_reaction=excluded.typical_reaction,
      source=excluded.source,
      openfoodfacts_product_count=excluded.openfoodfacts_product_count,
      openfoodfacts_product_codes=excluded.openfoodfacts_product_codes,
      openfoodfacts_product_names=excluded.openfoodfacts_product_names,
      updated_at=excluded.updated_at`);

  let imported = 0;
  const now = new Date().toISOString();

  for (const line of lines.slice(1)) {
    const row = parseLine(line);
    const name = row[chemical]?.trim();
    if (!name) continue;

    const used = row[usedIn] ?? "";
    const purposeValue = row[purpose] ?? "";
    const riskValue = Number.parseFloat((row[risk] ?? "").replace(/[^0-9.]/g, ""));
    const riskPct = Number.isFinite(riskValue) ? riskValue : null;

    const countValue = Number.parseInt(row[offCount] ?? "", 10);
    const productCount = Number.isFinite(countValue) ? countValue : null;

    insert.run(
      name,
      normalize(name),
      used,
      purposeValue,
      riskPct,
      row[riskCategory] ?? "",
      row[allergen] ?? "",
      row[reaction] ?? "",
      offCount >= 0 ? "user-supplied final2_with_openfoodfacts.csv" : "user-supplied final.csv",
      productCount,
      row[offCodes] ?? "",
      row[offNames] ?? "",
      now,
    );

    imported++;

    for (const alias of ingredientAliases(name)) {
      if (alias === normalize(name)) continue;

      db.prepare(`INSERT OR IGNORE INTO ingredient_knowledge
        (ingredient_name, normalized_name, used_in, common_purpose, risk_percent,
         risk_category, allergen_type, typical_reaction, source,
         openfoodfacts_product_count, openfoodfacts_product_codes,
         openfoodfacts_product_names, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          name,
          alias,
          used,
          purposeValue,
          riskPct,
          row[riskCategory] ?? "",
          row[allergen] ?? "",
          row[reaction] ?? "",
          "user-supplied ingredient alias",
          productCount,
          row[offCodes] ?? "",
          row[offNames] ?? "",
          now,
        );
    }
  }

  return { imported };
}

function lookupIngredient(db: Database, name: string): IngredientRow | null {
  const normalized = normalize(name);
  if (!normalized) return null;

  return db.query(`SELECT ingredient_name, used_in, common_purpose, risk_category,
      typical_reaction, allergen_type, risk_percent, source,
      openfoodfacts_product_count
    FROM ingredient_knowledge
    WHERE normalized_name = ?
    LIMIT 1`).get(normalized) as IngredientRow | null;
}

function categoriesForIngredient(row: IngredientRow): ProductCategory[] {
  const result: ProductCategory[] = [];

  for (const c of categoryFromUsedIn(row.used_in)) {
    if (!result.includes(c)) result.push(c);
  }

  const purpose = normalize(row.common_purpose);
  const reaction = normalize(row.typical_reaction);
  const combined = `${purpose} ${reaction}`;

  if (purpose.includes("preservative") || purpose.includes("preservation")) {
    result.push("Preservative");
  }

  if (
    combined.includes("carcinogen") ||
    combined.includes("carcinogenic") ||
    combined.includes("cancer risk")
  ) {
    result.push("Carcinogen");
  }

  if (
    combined.includes("endocrine") ||
    combined.includes("hormone disrupt") ||
    combined.includes("hormonal")
  ) {
    result.push("Endocrine Disruptor");
  }

  return [...new Set(result)];
}


export type ProductDomain = "food" | "beauty";
export type ProductFamily =
  | "soap"
  | "shampoo"
  | "conditioner"
  | "face-cleanser"
  | "moisturizer"
  | "sunscreen"
  | "deodorant"
  | "toothpaste"
  | "makeup"
  | "haircare"
  | "skincare"
  | "beverage"
  | "snack"
  | "grocery"
  | "home-cleaning"
  | "beauty-other"
  | "home-other";

export type ProductClassification = {
  productType: ProductDomain;
  primaryCategory: "Beauty" | "Home" | "Beverages" | "Snacks" | "Grocery";
  family: ProductFamily;
  confidence: number;
  evidence: string[];
};

function hasAny(text: string, patterns: string[]) {
  return patterns.some((pattern) => text.includes(pattern));
}

/**
 * Fast deterministic product classifier.
 *
 * This is intentionally name/category based rather than ingredient based.
 * It is designed to run over millions of products without an LLM/API call.
 * Strong commercial product signals (e.g. "soap", "shampoo") override a
 * generic "food/grocery" dataset label when the product name is unambiguous.
 */
export function classifyProduct(
  input: {
    name?: string | null;
    brand?: string | null;
    categories?: string[];
    comparedToCategory?: string | null;
    productType?: ProductDomain | null;
  },
): ProductClassification {
  const name = normalize(input.name ?? "");
  const categoryText = (input.categories ?? []).map(normalize).join(" ");
  const combined = `${name} ${categoryText}`;

  const beautyStrong = [
    "body soap", "bath soap", "hand soap", "face soap", "bar soap", "shower gel",
    "shower cream", "body wash", "face wash", "facial wash", "face cleanser",
    "facial cleanser", "cleansing gel", "cleansing foam", "micellar water",
    "shampoo", "conditioner", "hair conditioner", "hair mask", "hair oil",
    "hair serum", "hair gel", "hair spray", "anti dandruff", "antidandruff",
    "dandruff shampoo", "moisturizer", "moisturiser", "sunscreen", "sunblock",
    "deodorant", "antiperspirant", "toothpaste", "dentifrice", "lipstick",
    "lip gloss", "mascara", "eyeliner", "foundation", "concealer", "makeup",
    "make up", "cosmetic", "cosmetics", "skincare", "skin care", "beauty",
    "serum", "toner", "exfoliant",
  ];
  const beautyFamilyHints = [
    "soap", "shampoo", "conditioner", "cleanser", "body wash", "face wash",
    "moisturizer", "moisturiser", "lotion", "sunscreen", "sunblock", "deodorant",
    "antiperspirant", "toothpaste", "dentifrice", "lipstick", "mascara",
    "foundation", "concealer", "makeup", "cosmetic", "skincare", "haircare",
    "hair care", "serum", "toner",
  ];

  // Household products that contain "soap"/"cleaner" must not be classified
  // as cosmetic beauty products.
  const homeStrong = [
    "dish soap", "dishwashing", "dish wash", "dishwasher", "laundry soap",
    "washing powder", "laundry detergent", "detergent", "fabric softener",
    "floor cleaner", "glass cleaner", "surface cleaner", "toilet cleaner",
    "bathroom cleaner", "kitchen cleaner", "bleach", "disinfectant",
    "household cleaner", "cleaning product",
  ];

  const foodStrong = [
    "food", "grocery", "groceries", "beverage", "beverages", "drink", "drinks",
    "juice", "soda", "soft drink", "water", "snack", "snacks", "chips",
    "cracker", "crackers", "biscuit", "biscuits", "cookie", "cookies",
    "cereal", "seeds", "nuts", "nut", "flour", "rice", "pasta", "sauce",
    "spice", "chocolate", "candy", "coffee", "tea", "milk", "yogurt", "cheese",
  ];

  const hasHome = hasAny(combined, homeStrong);
  const hasBeautyStrong = hasAny(combined, beautyStrong);
  const hasBeautyFamily = hasAny(combined, beautyFamilyHints);
  const hasFood = hasAny(combined, foodStrong);

  // Unambiguous household product beats generic "soap" or "cleaner".
  if (hasHome) {
    return {
      productType: "food",
      primaryCategory: "Home",
      family: "home-cleaning",
      confidence: 0.98,
      evidence: ["Matched a household/cleaning product signal."],
    };
  }

  // Strong beauty/product-family signals beat a generic OFF "food" label.
  if (hasBeautyStrong || hasBeautyFamily) {
    let family: ProductFamily = "beauty-other";
    if (hasAny(combined, ["bar soap", "body soap", "bath soap", "hand soap", "face soap", "soap"])) family = "soap";
    else if (hasAny(combined, ["shampoo", "anti dandruff", "antidandruff"])) family = "shampoo";
    else if (hasAny(combined, ["conditioner"])) family = "conditioner";
    else if (hasAny(combined, ["face wash", "facial wash", "face cleanser", "facial cleanser", "cleanser", "cleansing gel", "cleansing foam", "micellar water"])) family = "face-cleanser";
    else if (hasAny(combined, ["moisturizer", "moisturiser", "body lotion", "lotion", "face cream"])) family = "moisturizer";
    else if (hasAny(combined, ["sunscreen", "sunblock", "spf"])) family = "sunscreen";
    else if (hasAny(combined, ["deodorant", "antiperspirant"])) family = "deodorant";
    else if (hasAny(combined, ["toothpaste", "dentifrice"])) family = "toothpaste";
    else if (hasAny(combined, ["lipstick", "lip gloss", "foundation", "concealer", "mascara", "eyeliner", "makeup", "make up", "cosmetic"])) family = "makeup";
    else if (hasAny(combined, ["hair oil", "hair serum", "hair mask", "hair gel", "hair spray", "haircare", "hair care"])) family = "haircare";
    else if (hasAny(combined, ["skincare", "skin care", "serum", "toner", "exfoliant"])) family = "skincare";

    return {
      productType: "beauty",
      primaryCategory: "Beauty",
      family,
      confidence: hasBeautyStrong ? 0.99 : 0.94,
      evidence: [`Matched beauty/product-family signal${family !== "beauty-other" ? `: ${family}` : ""}.`],
    };
  }

  if (hasFood) {
    let family: ProductFamily = "grocery";
    if (hasAny(combined, ["beverage", "beverages", "drink", "drinks", "juice", "soda", "soft drink", "water", "tea", "coffee"])) family = "beverage";
    else if (hasAny(combined, ["snack", "snacks", "chips", "cracker", "crackers", "biscuit", "biscuits", "cookie", "cookies", "candy", "chocolate"])) family = "snack";

    return {
      productType: "food",
      primaryCategory: family === "beverage" ? "Beverages" : family === "snack" ? "Snacks" : "Grocery",
      family,
      confidence: 0.97,
      evidence: [`Matched food/product-family signal: ${family}.`],
    };
  }

  const explicit = explicitCategory(input.comparedToCategory ?? undefined);
  if (explicit === "Beauty") {
    return { productType: "beauty", primaryCategory: "Beauty", family: "beauty-other", confidence: 0.90, evidence: ["Explicit Beauty category supplied."] };
  }
  if (explicit === "Home") {
    return { productType: "food", primaryCategory: "Home", family: "home-other", confidence: 0.90, evidence: ["Explicit Home category supplied."] };
  }
  if (explicit === "Beverages") {
    return { productType: "food", primaryCategory: "Beverages", family: "beverage", confidence: 0.90, evidence: ["Explicit Beverage category supplied."] };
  }
  if (explicit === "Snacks") {
    return { productType: "food", primaryCategory: "Snacks", family: "snack", confidence: 0.90, evidence: ["Explicit Snack category supplied."] };
  }

  return {
    productType: input.productType === "beauty" ? "beauty" : "food",
    primaryCategory: input.productType === "beauty" ? "Beauty" : "Grocery",
    family: input.productType === "beauty" ? "beauty-other" : "grocery",
    confidence: 0.55,
    evidence: ["No strong commercial product signal; retained the source-domain fallback."],
  };
}

export function categorizeProduct(input: CategorizeInput, db: Database) {
  const categories: ProductCategory[] = [];
  const productClassification = classifyProduct({
    name: input.name,
    brand: input.brand,
    categories: input.category ? [input.category] : [],
    comparedToCategory: input.compared_to_category,
  });

  // Commercial product signals are stronger than an inherited dataset label.
  // Example: "Acnestarsoap" must classify as Beauty/soap even when it was
  // stored in the OpenFoodFacts table and therefore arrived as "food".
  if (
    productClassification.primaryCategory !== "Grocery" ||
    productClassification.confidence >= 0.90
  ) {
    categories.push(productClassification.primaryCategory);
  }

  const matchedIngredients: Array<IngredientRow & {
    inputName: string;
    categories: ProductCategory[];
  }> = [];
  const unmatchedIngredients: string[] = [];

  // compared_to_category is intentionally treated as a strong product-category signal.
  for (const value of [input.compared_to_category, input.category]) {
    const category = explicitCategory(value);
    if (category && category !== "All" && !categories.includes(category)) {
      categories.push(category);
    }
  }

  for (const ingredient of input.ingredients ?? []) {
    const row = lookupIngredient(db, ingredient);

    if (!row) {
      unmatchedIngredients.push(ingredient);
      continue;
    }

    const ingredientCategories = categoriesForIngredient(row);

    matchedIngredients.push({
      ...row,
      inputName: ingredient,
      categories: ingredientCategories,
    });

    for (const category of ingredientCategories) {
      if (!categories.includes(category)) categories.push(category);
    }
  }

  for (const risk of input.riskCategories ?? []) {
    const category = explicitCategory(risk);
    if (
      category &&
      category !== "All" &&
      !categories.includes(category)
    ) {
      categories.push(category);
    }
  }

  if (
    !categories.includes("Beauty") &&
    !categories.includes("Grocery") &&
    !categories.includes("Beverages")
  ) {
    const usedInValues = input.usedIn
      ? Array.isArray(input.usedIn)
        ? input.usedIn
        : [input.usedIn]
      : [];

    for (const value of usedInValues) {
      for (const category of categoryFromUsedIn(value)) {
        if (!categories.includes(category)) categories.push(category);
      }
    }
  }

  const explicitCompared = explicitCategory(input.compared_to_category);
  const explicitInputCategory = explicitCategory(input.category);

  const primary =
    productClassification.confidence >= 0.90
      ? productClassification.primaryCategory
      : explicitCompared ??
        explicitInputCategory ??
        (categories.includes("Beauty")
      ? "Beauty"
      : categories.includes("Beverages")
        ? "Beverages"
        : categories.includes("Snacks")
          ? "Snacks"
          : categories.includes("Home")
            ? "Home"
            : categories.includes("Grocery")
              ? "Grocery"
              : null);

  return {
    primaryCategory: primary,
    categories,
    allCategory: "All" as const,
    confidence: primary
      ? input.compared_to_category || input.category
        ? 1
        : matchedIngredients.length
          ? 0.9
          : 0.7
      : 0,
    comparedToCategory: input.compared_to_category ?? productClassification.primaryCategory ?? null,
    productType: productClassification.productType,
    productFamily: productClassification.family,
    productConfidence: productClassification.confidence,
    productEvidence: productClassification.evidence,
    matchedIngredients: matchedIngredients.map(x => ({
      inputName: x.inputName,
      databaseName: x.ingredient_name,
      usedIn: x.used_in,
      commonPurpose: x.common_purpose,
      riskPercent: x.risk_percent,
      riskCategory: x.risk_category,
      allergenType: x.allergen_type,
      typicalReaction: x.typical_reaction,
      openFoodFactsProductCount: x.openfoodfacts_product_count ?? null,
      categories: x.categories,
    })),
    unmatchedIngredients,
    explanation: categories.length
      ? `Product category was derived from compared_to_category/product metadata and ingredient evidence: ${categories.join(", ")}`
      : "No supported category signal was found. Product remains unclassified.",
  };
}
