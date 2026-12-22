import { Database } from "bun:sqlite";
import { classifyIngredient } from "./aiClassifier";
import { calculateToxicFreeScore } from "./toxicfreeScore";
import { parseIngredients } from "./barcodeScanner";
import { getDuckSourceAndCandidates } from "./openfoodfactsDuckDb";

export type Recommendation = {
  id: number;
  barcode: string;
  name: string | null;
  brand: string | null;
  category: string[];
  productType: "food" | "beauty";
  rating: number;
  reviews: number;
  image: string | null;
  toxicFreeScore: number;
  toxicFreeRating: string;
  classification: "good" | "bad" | "unknown";
  goodIngredients: number;
  badIngredients: number;
  unknownIngredients: number;
  similarityScore: number;
  recommendationScore: number;
  reason: string;
};

function norm(v: string) {
  return v.toLowerCase().replace(/^en:/, "").replace(/-/g, " ").trim();
}

function tokens(categories: string[]) {
  const s = new Set<string>();
  for (const c of categories) {
    const n = norm(c);
    if (n) s.add(n);
    for (const t of n.split(/\s+/)) {
      if (t.length >= 4) s.add(t);
    }
  }
  return s;
}

function similarity(a: string[], b: string[]) {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;

  let common = 0;
  for (const value of x) {
    if (y.has(value)) common++;
  }

  return Math.min(100, Math.round((common / Math.max(x.size, y.size)) * 100));
}

type ProductDomain = "food" | "beauty";
type ProductFamily =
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
  | "beauty-other"
  | "beverage"
  | "snack"
  | "grocery";

function productText(name: string | null, categories: string[]) {
  return [
    name ?? "",
    ...categories,
  ].map(norm).join(" ");
}

/**
 * Infer the commercial product family from both the product name and
 * categories. This is deliberately conservative: when a specific family
 * cannot be identified, we fall back to the broad domain.
 */
function productFamily(
  name: string | null,
  categories: string[],
  productType: ProductDomain,
): ProductFamily {
  const text = productText(name, categories);

  if (productType === "beauty") {
    if (/\b(bar soap|body soap|bath soap|hand soap|face soap|soap|soaps)\b/.test(text)) {
      return "soap";
    }
    if (/\b(shampoo|shampoos)\b/.test(text)) return "shampoo";
    if (/\b(conditioner|conditioners)\b/.test(text)) return "conditioner";
    if (/\b(face wash|facial wash|face cleanser|facial cleanser|cleanser|cleansing gel|cleansing foam)\b/.test(text)) {
      return "face-cleanser";
    }
    if (/\b(moisturizer|moisturiser|moisturizing cream|moisturising cream|face cream|body lotion|lotion|cream)\b/.test(text)) {
      return "moisturizer";
    }
    if (/\b(sunscreen|sun screen|sunblock|spf)\b/.test(text)) return "sunscreen";
    if (/\b(deodorant|antiperspirant)\b/.test(text)) return "deodorant";
    if (/\b(toothpaste|tooth paste|dentifrice)\b/.test(text)) return "toothpaste";
    if (/\b(lipstick|lip gloss|foundation|concealer|mascara|eyeliner|makeup|make up|cosmetic)\b/.test(text)) {
      return "makeup";
    }
    if (/\b(hair oil|hair serum|hair mask|hair gel|hair spray|haircare|hair care)\b/.test(text)) {
      return "haircare";
    }
    if (/\b(skincare|skin care|serum|toner|exfoliant|face mask)\b/.test(text)) {
      return "skincare";
    }

    return "beauty-other";
  }

  if (/\b(beverage|beverages|drink|drinks|juice|soda|water|soft drink|tea|coffee)\b/.test(text)) {
    return "beverage";
  }
  if (/\b(snack|snacks|chips|cracker|crackers|biscuit|biscuits|cookie|cookies|candy|chocolate)\b/.test(text)) {
    return "snack";
  }
  return "grocery";
}

/**
 * A second, independent domain classifier protects the recommendation engine
 * from a polluted/mis-imported BeautyDB. For example, "Bitter Raw Apricot
 * Seeds" must never be treated as a beauty product just because it happens to
 * be present in openbeautyfacts_products.
 */
function inferDomain(name: string | null, categories: string[], declaredType: ProductDomain): ProductDomain {
  const text = productText(name, categories);

  const foodSignals =
    /\b(food|foods|grocery|groceries|beverage|beverages|drink|drinks|juice|soda|water|snack|snacks|chips|cracker|crackers|biscuit|biscuits|cookie|cookies|cereal|seeds|nuts|nut|flour|rice|pasta|sauce|spice|chocolate|candy|coffee|tea|milk|yogurt|cheese)\b/.test(text);

  const beautySignals =
    /\b(beauty|cosmetic|cosmetics|skincare|skin care|haircare|hair care|soap|shampoo|conditioner|moisturizer|moisturiser|lotion|sunscreen|sunblock|deodorant|antiperspirant|toothpaste|makeup|make up|lipstick|mascara|foundation|cleanser|face wash|facial wash|serum|toner)\b/.test(text);

  if (foodSignals && !beautySignals) return "food";
  if (beautySignals && !foodSignals) return "beauty";
  return declaredType;
}

function isCandidateCompatible(
  sourceName: string | null,
  sourceCategories: string[],
  sourceType: ProductDomain,
  candidateName: string | null,
  candidateCategories: string[],
  declaredCandidateType: ProductDomain,
) {
  const sourceDomain = inferDomain(sourceName, sourceCategories, sourceType);
  const candidateDomain = inferDomain(candidateName, candidateCategories, declaredCandidateType);

  // HARD RULE #1: food and beauty can never cross-recommend.
  if (sourceDomain !== candidateDomain) return false;

  const sourceFamily = productFamily(sourceName, sourceCategories, sourceDomain);
  const candidateFamily = productFamily(candidateName, candidateCategories, candidateDomain);

  // HARD RULE #2: once a beauty product has a recognisable family, only that
  // same family is eligible. This gives soap -> soap, shampoo -> shampoo, etc.
  if (sourceDomain === "beauty" && sourceFamily !== "beauty-other") {
    return candidateFamily === sourceFamily;
  }

  // Food keeps its existing useful beverage/snack/grocery isolation.
  if (sourceDomain === "food") {
    return candidateFamily === sourceFamily;
  }

  // Unknown beauty family: stay within Beauty, but category overlap still
  // needs to be meaningful.
  if (sourceCategories.length) {
    return similarity(sourceCategories, candidateCategories) >= 20;
  }

  return true;
}

function classificationFor(results: ReturnType<typeof classifyIngredient>[]) {
  const bad = results.filter(x => x.classification === "bad").length;
  const unknown = results.filter(x => x.classification === "unknown").length;
  const good = results.filter(x => x.classification === "good").length;
  return {
    bad,
    unknown,
    good,
    classification: bad > 0 ? "bad" as const : unknown > 0 ? "unknown" as const : "good" as const,
  };
}

function hasMeaningfulIngredients(ingredients: string[]): boolean {
  const ignored = new Set(["en","fr","de","es","it","pt","nl","pl","ro","ru","tr","ar","hi","zh","ja","ko","vegetarian","vegan","non-vegan","vegetarian-status-unknown","vegan-status-unknown"]);
  return ingredients.some((value) => {
    const normalized = value.toLowerCase().replace(/^\([^)]*\)$/, "").replace(/^en:\s*/i, "").trim();
    return normalized.length >= 3 && !ignored.has(normalized);
  });
}

export async function getRecommendations(
  db: Database,
  duckDbPath: string,
  barcode: string,
  limit = 5,
): Promise<Recommendation[] | null> {
  const { source, candidates } = await getDuckSourceAndCandidates(
    duckDbPath,
    barcode,
    Math.max(200, Math.min(limit * 150, 2000)),
  );

  if (!source) return null;

  const sourceDomain = inferDomain(
    source.name,
    source.categories,
    source.productType,
  );

  const sourceFamily = productFamily(
    source.name,
    source.categories,
    sourceDomain,
  );

  const sourceCategory =
    sourceDomain === "beauty"
      ? "Beauty"
      : sourceFamily === "beverage"
        ? "Beverages"
        : sourceFamily === "snack"
          ? "Snacks"
          : "Grocery";

  const sourceIngredients = parseIngredients(source.ingredientsText);
  const sourceHasIngredients = hasMeaningfulIngredients(sourceIngredients);
  const sourceResults = sourceHasIngredients
    ? sourceIngredients.map(i => classifyIngredient(db, i, sourceCategory))
    : [];
  const sourceScoreDetails = calculateToxicFreeScore(sourceResults);
  const sourceScore = sourceScoreDetails.score;
  const sourceCounts = classificationFor(sourceResults);

  const out: Recommendation[] = [];

  for (const row of candidates) {
    if (
      !isCandidateCompatible(
        source.name,
        source.categories,
        sourceDomain,
        row.name,
        row.categories,
        row.productType ?? "food",
      )
    ) {
      continue;
    }

    const ingredients = parseIngredients(row.ingredientsText);
    if (!hasMeaningfulIngredients(ingredients)) continue;

    const candidateDomain = inferDomain(
      row.name,
      row.categories,
      row.productType ?? "food",
    );

    const candidateCategory =
      candidateDomain === "beauty"
        ? "Beauty"
        : candidateDomain === "food"
          ? sourceCategory
          : sourceCategory;

    const results = ingredients.map(i =>
      classifyIngredient(db, i, candidateCategory)
    );

    const scoreDetails = calculateToxicFreeScore(results);
    const score = scoreDetails.score;
    const counts = classificationFor(results);

    // If the source has no real ingredient list, do not compare against a fake
    // score. Rank candidates by their own ToxicFree score instead.
    const scoreImprovement = score - sourceScore;
    const sim = similarity(source.categories, row.categories);

    if (sourceHasIngredients) {
      if (counts.unknown > sourceCounts.unknown && scoreImprovement < 10) continue;
      if (scoreImprovement < 5 && score < 90) continue;
      if (counts.bad > sourceCounts.bad && score < 95) continue;
    }

    // Weighted toward safety improvement while still preserving product/category
    // similarity. Same-family matching is already enforced above.
    const recommendationScore = sourceHasIngredients
      ? Math.round(sim * 0.35 + score * 0.50 + Math.max(0, Math.min(25, scoreImprovement)) * 0.15)
      : Math.round(score * 0.80 + sim * 0.20);

    let reason = "Higher ToxicFree score in the same product family.";
    if (sourceDomain === "beauty") {
      const familyLabel = sourceFamily === "beauty-other"
        ? "cosmetic"
        : sourceFamily.replace(/-/g, " ");
      reason = sim >= 40
        ? `Similar ${familyLabel} with a higher ToxicFree score.`
        : `Cleaner ${familyLabel} alternative with a higher ToxicFree score.`;
    } else if (sourceFamily === "beverage") {
      reason = "Similar beverage with a higher ToxicFree score.";
    } else if (sourceFamily === "snack") {
      reason = "Similar snack with a higher ToxicFree score.";
    } else if (sim >= 40) {
      reason = "Similar food category with a higher ToxicFree score.";
    } else {
      reason = "Higher ToxicFree score within the same food category.";
    }

    if (counts.bad === 0 && counts.unknown === 0) {
      reason += " All listed ingredients are currently classified as good.";
    }

    out.push({
      id: 0,
      barcode: row.barcode,
      name: row.name,
      brand: row.brand,
      category: row.categories,
      productType: candidateDomain,
      rating: 0,
      reviews: 0,
      image: row.image,
      toxicFreeScore: score,
      toxicFreeRating: scoreDetails.label,
      classification: counts.classification,
      goodIngredients: counts.good,
      badIngredients: counts.bad,
      unknownIngredients: counts.unknown,
      similarityScore: sim,
      recommendationScore,
      reason,
    });
  }

  out.sort(
    (a, b) =>
      b.recommendationScore - a.recommendationScore ||
      b.toxicFreeScore - a.toxicFreeScore ||
      b.similarityScore - a.similarityScore,
  );

  return out
    .slice(0, Math.max(1, Math.min(limit, 20)))
    .map((item, index) => ({ ...item, id: index + 1 }));
}
