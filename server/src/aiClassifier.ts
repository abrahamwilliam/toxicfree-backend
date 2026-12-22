import { Database } from "bun:sqlite";

export type IngredientClassification = "good" | "bad" | "unknown";

export type IngredientResult = {
  ingredient: string;
  classification: IngredientClassification;
  goodOrBad: IngredientClassification;
  confidence: number;
  category: string | null;
  categories: string[];
  description: string;
  reason: string;
  evidence: {
    source: string | null;
    riskPercent: number | null;
    riskCategory: string | null;
    commonPurpose: string | null;
    allergenType: string | null;
    typicalReaction: string | null;
    openFoodFactsProductCount: number | null;
  };
};

const normalize = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/<[^>]*>/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const categoryAliases: Record<string, string> = {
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
};

export function normalizeCategory(value?: string | null): string | null {
  const n = normalize(value);
  if (!n) return null;

  const direct = categoryAliases[n];
  if (direct) return direct;

  if (n.includes("beaut")) return "Beauty";
  if (n.includes("cosmetic") || n.includes("skin") || n.includes("hair")) return "Beauty";
  if (n.includes("beverage") || n.includes("drink")) return "Beverages";
  if (n.includes("snack")) return "Snacks";
  if (n.includes("grocery") || n.includes("food")) return "Grocery";
  if (n.includes("home") || n.includes("household") || n.includes("clean")) return "Home";

  return value?.trim() || null;
}

function scoreFromKnownBad(row: any): number {
  const risk = typeof row.risk_percent === "number" ? row.risk_percent : 0;
  const riskCategory = normalize(row.risk_category);
  let score = Math.min(100, Math.max(0, risk));

  if (riskCategory === "high") score = Math.max(score, 80);
  else if (riskCategory === "moderate") score = Math.max(score, 50);
  else if (riskCategory === "low") score = Math.max(score, 20);

  return Math.round(score);
}

function categoryFromRow(row: any): string[] {
  const result = new Set<string>();
  const usedIn = normalize(row.used_in);
  const purpose = normalize(row.common_purpose);
  const reaction = normalize(row.typical_reaction);
  const combined = `${purpose} ${reaction}`;

  if (usedIn.includes("cosmetic")) result.add("Beauty");
  if (usedIn.includes("food")) result.add("Grocery");
  if (usedIn.includes("beverage") || usedIn.includes("drink")) result.add("Beverages");
  if (purpose.includes("preservative") || purpose.includes("preservation")) result.add("Preservative");
  if (combined.includes("carcinogen") || combined.includes("carcinogenic") || combined.includes("cancer risk")) {
    result.add("Carcinogen");
  }
  if (combined.includes("endocrine") || combined.includes("hormone disrupt") || combined.includes("hormonal")) {
    result.add("Endocrine Disruptor");
  }

  return [...result];
}

function goodRow(db: Database, normalized: string) {
  return db.query(`
    SELECT ingredient_name, category, description, source, confidence
    FROM good_ingredient_knowledge
    WHERE normalized_name = ?
    LIMIT 1
  `).get(normalized) as any;
}

function badRow(db: Database, normalized: string) {
  return db.query(`
    SELECT ingredient_name, used_in, common_purpose, risk_percent, risk_category,
           allergen_type, typical_reaction, source, openfoodfacts_product_count
    FROM ingredient_knowledge
    WHERE normalized_name = ?
    LIMIT 1
  `).get(normalized) as any;
}

export function ensureClassifierTables(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS good_ingredient_knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ingredient_name TEXT NOT NULL,
    normalized_name TEXT NOT NULL UNIQUE,
    category TEXT,
    description TEXT,
    source TEXT NOT NULL,
    confidence REAL,
    updated_at TEXT NOT NULL
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_good_ingredient_normalized
    ON good_ingredient_knowledge(normalized_name)`);
}

function conservativeUnknownDescription(category: string | null) {
  return category
    ? `No ToxicFree safety label is supported by the current ingredient evidence for this ingredient in the ${category} category.`
    : "No ToxicFree safety label is supported by the current ingredient evidence for this ingredient.";
}

export function classifyIngredient(
  db: Database,
  ingredient: string,
  category?: string | null,
): IngredientResult {
  const input = String(ingredient ?? "").trim();
  const normalized = normalize(input);
  const normalizedCategory = normalizeCategory(category);

  if (!normalized) {
    return {
      ingredient: input,
      classification: "unknown",
      goodOrBad: "unknown",
      confidence: 0,
      category: normalizedCategory,
      categories: [],
      description: "Ingredient name is required.",
      reason: "No ingredient was supplied.",
      evidence: {
        source: null, riskPercent: null, riskCategory: null,
        commonPurpose: null, allergenType: null, typicalReaction: null,
        openFoodFactsProductCount: null,
      },
    };
  }

  // Exact/alias match in the explicit GOOD dataset wins.
  const good = goodRow(db, normalized);
  if (good) {
    return {
      ingredient: input,
      classification: "good",
      goodOrBad: "good",
      confidence: Number(good.confidence ?? 0.95),
      category: normalizeCategory(good.category) ?? normalizedCategory,
      categories: normalizeCategory(good.category)
        ? [normalizeCategory(good.category)!]
        : [],
      description: good.description || "Listed in the ToxicFree good-ingredient dataset.",
      reason: `Supported by ${good.source}.`,
      evidence: {
        source: good.source ?? null,
        riskPercent: null,
        riskCategory: null,
        commonPurpose: null,
        allergenType: null,
        typicalReaction: null,
        openFoodFactsProductCount: null,
      },
    };
  }

  // The supplied final2 database is explicitly a bad-ingredient database.
  const bad = badRow(db, normalized);
  if (bad) {
    const categories = categoryFromRow(bad);
    if (normalizedCategory) categories.unshift(normalizedCategory);

    const uniqueCategories = [...new Set(categories)];
    const score = scoreFromKnownBad(bad);

    const description = bad.typical_reaction
      ? `${bad.typical_reaction}.`
      : bad.risk_category
        ? `ToxicFree source marks this ingredient as ${bad.risk_category} risk.`
        : "This ingredient is present in the ToxicFree bad-ingredient database.";

    return {
      ingredient: input,
      classification: "bad",
      goodOrBad: "bad",
      confidence: 1,
      category: normalizedCategory ?? uniqueCategories[0] ?? null,
      categories: uniqueCategories,
      description,
      reason: `Matched the ToxicFree bad-ingredient dataset (risk score ${score}%).`,
      evidence: {
        source: bad.source ?? "ToxicFree bad-ingredient dataset",
        riskPercent: bad.risk_percent ?? null,
        riskCategory: bad.risk_category ?? null,
        commonPurpose: bad.common_purpose ?? null,
        allergenType: bad.allergen_type ?? null,
        typicalReaction: bad.typical_reaction ?? null,
        openFoodFactsProductCount: bad.openfoodfacts_product_count ?? null,
      },
    };
  }

  // Unknown is deliberately NOT treated as good. There is no supplied good
  // dataset large enough to justify a positive safety claim.
  return {
    ingredient: input,
    classification: "unknown",
    goodOrBad: "unknown",
    confidence: 0,
    category: normalizedCategory,
    categories: normalizedCategory ? [normalizedCategory] : [],
    description: conservativeUnknownDescription(normalizedCategory),
    reason: "The ingredient was not found in the current ToxicFree good or bad datasets.",
    evidence: {
      source: null, riskPercent: null, riskCategory: null,
      commonPurpose: null, allergenType: null, typicalReaction: null,
      openFoodFactsProductCount: null,
    },
  };
}

export async function importGoodIngredientsCsv(db: Database, csvPath: string) {
  const file = Bun.file(csvPath);
  if (!file.size) return { imported: 0 };

  const text = await file.text();
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { imported: 0 };

  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let current = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; continue; }
      if (ch === '"') { quoted = !quoted; continue; }
      if (ch === "," && !quoted) { out.push(current.trim()); current = ""; continue; }
      current += ch;
    }
    out.push(current.trim());
    return out;
  };

  const header = parseLine(lines[0]);
  const idx = (name: string) =>
    header.findIndex(h => normalize(h) === normalize(name));

  const nameIdx = idx("Ingredient Name");
  const categoryIdx = idx("Category");
  const descriptionIdx = idx("Description");
  const sourceIdx = idx("Source");
  const confidenceIdx = idx("Confidence");

  if (nameIdx < 0) return { imported: 0 };

  const stmt = db.prepare(`
    INSERT INTO good_ingredient_knowledge
      (ingredient_name, normalized_name, category, description, source, confidence, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(normalized_name) DO UPDATE SET
      ingredient_name=excluded.ingredient_name,
      category=excluded.category,
      description=excluded.description,
      source=excluded.source,
      confidence=excluded.confidence,
      updated_at=excluded.updated_at
  `);

  let imported = 0;
  const now = new Date().toISOString();

  for (const line of lines.slice(1)) {
    const row = parseLine(line);
    const name = row[nameIdx]?.trim();
    if (!name) continue;

    const confidence = Number.parseFloat(row[confidenceIdx] ?? "0.95");
    stmt.run(
      name,
      normalize(name),
      row[categoryIdx] ?? "",
      row[descriptionIdx] ?? "",
      row[sourceIdx] || "user-supplied good-ingredient dataset",
      Number.isFinite(confidence) ? confidence : 0.95,
      now,
    );
    imported++;
  }

  return { imported };
}
