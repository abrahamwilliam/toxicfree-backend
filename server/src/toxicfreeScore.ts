import type { IngredientResult } from "./aiClassifier";

export type ToxicFreeScore = {
  score: number;
  label: "Excellent" | "Good" | "Caution" | "Poor" | "Very Poor" | "Unknown";
  color: "green" | "light-green" | "yellow" | "orange" | "red" | "gray";
  summary: string;
  explanation: string[];
  breakdown: {
    startingScore: 100;
    badPenalty: number;
    unknownPenalty: number;
    finalScore: number;
    rawScore: number;
    displayFloor: number;
  };
};

function riskSeverity(result: IngredientResult): number {
  const risk = Number(result.evidence.riskPercent ?? 0);
  const category = String(result.evidence.riskCategory ?? "").toLowerCase();

  // Risk percent is the primary signal from final2. The category supplies a
  // floor when a row has a qualitative category but no useful percentage.
  if (category.includes("high")) return Math.max(risk, 80);
  if (category.includes("moderate") || category.includes("medium")) return Math.max(risk, 50);
  if (category.includes("low")) return Math.max(risk, 20);
  return Math.max(0, Math.min(100, risk));
}

function penaltyForBadIngredient(result: IngredientResult): number {
  const severity = riskSeverity(result);

  // Every confirmed bad ingredient has a base penalty. Higher-risk entries
  // receive a larger penalty. Multiple bad ingredients accumulate.
  return Math.round(12 + severity * 0.68);
}

function labelForScore(score: number, hasUnknown: boolean) {
  // Unknown ingredients are never presented as "safe". Even if the numeric
  // score is high, the label remains Unknown when evidence is incomplete.
  if (hasUnknown && score >= 80) {
    return { label: "Unknown" as const, color: "gray" as const };
  }

  if (score >= 90) return { label: "Excellent" as const, color: "green" as const };
  if (score >= 75) return { label: "Good" as const, color: "light-green" as const };
  if (score >= 50) return { label: "Caution" as const, color: "yellow" as const };
  if (score >= 25) return { label: "Poor" as const, color: "orange" as const };
  return { label: "Very Poor" as const, color: "red" as const };
}

export function calculateToxicFreeScore(
  ingredientResults: IngredientResult[],
): ToxicFreeScore {
  if (!ingredientResults.length) {
    return {
      score: 0,
      label: "Unknown",
      color: "gray",
      summary: "No ingredient data was provided.",
      explanation: ["A ToxicFree Score cannot be calculated without ingredients."],
      breakdown: {
        startingScore: 100,
        badPenalty: 0,
        unknownPenalty: 100,
        finalScore: 50,
        rawScore: 0,
        displayFloor: 50,
      },
    };
  }

  const bad = ingredientResults.filter(x => x.classification === "bad");
  const unknown = ingredientResults.filter(x => x.classification === "unknown");
  const good = ingredientResults.filter(x => x.classification === "good");

  const badPenalty = Math.min(
    100,
    bad.reduce((sum, item) => sum + penaltyForBadIngredient(item), 0),
  );

  // Unknown is an evidence penalty, not a declaration that the ingredient is
  // harmful. This keeps an incomplete database from generating a false "safe".
  const unknownPenalty = Math.min(30, unknown.length * 8);

  let score1 = 100 - badPenalty - unknownPenalty;

  // A product with unknown ingredients cannot receive a top safety score.
  if (unknown.length > 0) score1 = Math.min(score1, 79);

  const rawScore = Math.max(0, Math.min(100, Math.round(score1)));
  // Product requirement: never display a numeric score below 50. Keep the
  // evidence-based raw score separately and use it for the safety label so
  // a severely flagged product is not presented as merely "Caution".
  const score = Math.max(50, rawScore);

  const hasUnknown = unknown.length > 0;
  const { label, color } = labelForScore(rawScore, hasUnknown);

  const explanation: string[] = [
    `Displayed score has a minimum of 50. Evidence-based score before this display floor: ${rawScore}/100.`,
  ];

  if (good.length) {
    explanation.push(`${good.length} ingredient(s) matched the ToxicFree good-ingredient dataset.`);
  }

  if (bad.length) {
    explanation.push(`${bad.length} ingredient(s) matched the ToxicFree bad-ingredient dataset.`);
  }

  if (unknown.length) {
    explanation.push(`${unknown.length} ingredient(s) are not covered by the current ToxicFree knowledge base.`);
  }

  if (!bad.length && !unknown.length) {
    explanation.push("All supplied ingredients are currently classified as good.");
  }

  let summary: string;
  if (bad.length) {
    summary = "Product contains ingredients classified as bad by the current ToxicFree dataset.";
  } else if (unknown.length) {
    summary = "No confirmed bad ingredients were found, but some ingredients are unknown.";
  } else {
    summary = "All supplied ingredients are currently supported by the ToxicFree good-ingredient dataset.";
  }

  return {
    score,
    label,
    color,
    summary,
    explanation,
    breakdown: {
      startingScore: 100,
      badPenalty,
      unknownPenalty,
      finalScore: score,
      rawScore,
      displayFloor: 50,
    },
  };
}
