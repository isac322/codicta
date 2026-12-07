import { defineOwn, isPlainObject, ownValue } from "../../operand/json";
import type { JevAnswer, JevJudgment, JevQuestion, JevUsage } from "../../spec/types";

/**
 * Strict validation of a TypeSafe `/v1/systemone` 200 body (RFC §7.3). Returns the validated judgment with
 * answer values unnormalized, or a reason. Reasons never embed response
 * ids, free text, or credentials; only criteria option labels (request-defined) and
 * their probabilities may appear so the stored error stays diagnosable.
 *
 * `transient: true` marks failures worth retrying: a non-argmax choice is a flaky
 * model sample that a re-request can fix (RFC §9.3); every other malformed 200 is
 * a persistent protocol violation.
 */
export type JudgmentValidation =
  | { ok: true; judgment: JevJudgment }
  | { ok: false; reason: string; transient?: boolean };

function sameKeySet(a: object, b: object): boolean {
  const left = Object.keys(a);
  return left.length === Object.keys(b).length && left.every((key) => Object.hasOwn(b, key));
}

function isUnitInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Absorbs ties reported with float rounding across many options (up to ~23 labels). */
const MAX_PROBABILITY_TOLERANCE = 1e-6;

/** Shared prefix so `validateJudgment` can flag this reason retryable without parsing it. */
const NON_ARGMAX_REASON = "answer choice is not the max-probability option";

function validateAnswer(raw: unknown, question: JevQuestion): JevAnswer | string {
  if (!isPlainObject(raw)) return "answer is not an object";
  if (raw.type !== "choice") return "answer type is not 'choice'";
  const choice = raw.choice;
  if (typeof choice !== "string") return "answer choice is not a string";
  if (!Object.hasOwn(question.criteria, choice)) return "answer choice is not a criteria option";
  const probabilities = raw.probabilities;
  if (!isPlainObject(probabilities)) return "answer probabilities is not an object";
  if (!sameKeySet(probabilities, question.criteria)) return "answer probabilities keys do not match criteria options";
  const validated: Record<string, number> = {};
  let sum = 0;
  let max = -Infinity;
  let maxOption = "";
  for (const option of Object.keys(probabilities)) {
    const p = ownValue(probabilities, option);
    if (!p.found || !isUnitInterval(p.value)) return "answer probability is not a number in [0, 1]";
    defineOwn(validated, option, p.value);
    sum += p.value;
    if (p.value > max) {
      max = p.value;
      maxOption = option;
    }
  }
  if (sum < 0.9 || sum > 1.1) return "answer probabilities do not sum to 1 within tolerance";
  const chosen = ownValue(validated, choice);
  const chosenP = chosen.found && typeof chosen.value === "number" ? chosen.value : undefined;
  if (chosenP === undefined || chosenP < max - MAX_PROBABILITY_TOLERANCE) {
    return `${NON_ARGMAX_REASON} (choice ${JSON.stringify(choice)}=${chosenP}, max ${JSON.stringify(maxOption)}=${max})`;
  }
  const confidence = raw.confidence;
  if (!isUnitInterval(confidence)) return "answer confidence is not a number in [0, 1]";
  return { type: "choice", choice, probabilities: validated, confidence };
}

/** `undefined` = invalid; absent or null counts are reported as `null`. */
function validateTokenCount(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return undefined;
}

function validateUsage(raw: unknown): JevUsage | null | string {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return "usage is not an object";
  const input = validateTokenCount(raw.input_tokens);
  const output = validateTokenCount(raw.output_tokens);
  if (input === undefined || output === undefined) return "usage token counts are not non-negative integers";
  return { input_tokens: input, output_tokens: output };
}

export function validateJudgment(body: unknown, questions: Record<string, JevQuestion>): JudgmentValidation {
  if (!isPlainObject(body)) return { ok: false, reason: "response body is not a JSON object" };
  const model = body.model;
  if (typeof model !== "string" || model.length === 0) return { ok: false, reason: "response model is missing or empty" };
  const rawAnswers = body.answers;
  if (!isPlainObject(rawAnswers)) return { ok: false, reason: "response answers is not an object" };
  if (!sameKeySet(rawAnswers, questions)) return { ok: false, reason: "response answer ids do not match question ids" };
  const answers: Record<string, JevAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const raw = ownValue(rawAnswers, id);
    if (!raw.found) return { ok: false, reason: "response answer ids do not match question ids" };
    const answer = validateAnswer(raw.value, question);
    if (typeof answer === "string") return { ok: false, reason: answer, transient: answer.startsWith(NON_ARGMAX_REASON) };
    defineOwn(answers, id, answer);
  }

  const usage = validateUsage(body.usage);
  if (typeof usage === "string") return { ok: false, reason: usage };
  const judgment: JevJudgment = usage === null ? { model, answers } : { model, answers, usage };
  return { ok: true, judgment };
}
