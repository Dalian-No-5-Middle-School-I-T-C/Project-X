import { PaperInputError } from "./paper-docx";
import type { KnowledgePointContext } from "./objective-context";
import { MAX_QUESTION_NUMBER } from "../../../server/repositories/KnowledgePointRepository";

export type QuestionNumber = number;
const MAX_SELECTED_QUESTIONS = 1000;

function checkCount(count: number): void {
  if (count > MAX_SELECTED_QUESTIONS) {
    throw new PaperInputError("QUESTION_RANGE_TOO_LARGE", "一次最多选择 1000 道题。", 422);
  }
}

function numeric(value: string): number | null {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const parsed = Number(value);
  return parsed > 0 && parsed <= MAX_QUESTION_NUMBER ? parsed : null;
}

/**
 * Accept only explicit question numbers and closed ranges. Broad descriptions such
 * as "multiple choice" must be clarified rather than silently expanded to the paper.
 */
export function parseQuestionRange(
  input: string | undefined,
  context: KnowledgePointContext,
): QuestionNumber[] {
  const raw = (input ?? "全部").trim();
  const all = [...context.objectiveQuestions, ...context.subjectiveQuestions]
    .map((item) => item.questionNumber);
  const candidates = Array.from(new Set(all)).sort((a, b) => a - b);
  if (!raw || raw === "全部" || raw.toLowerCase() === "all") {
    checkCount(candidates.length);
    if (candidates.some(number => !(number > 0 && number <= MAX_QUESTION_NUMBER))) {
      throw new PaperInputError("QUESTION_RANGE_UNCLEAR", "答题卡包含无效题号，请检查后重试。", 422);
    }
    const ambiguous = candidates.filter((number) =>
      context.objectiveQuestions.some((item) => item.questionNumber === number)
      && context.subjectiveQuestions.some((item) => item.questionNumber === number));
    if (ambiguous.length > 0) {
      throw new PaperInputError("QUESTION_RANGE_AMBIGUOUS", `题号 ${ambiguous.join("、")} 同时存在客观题和主观题，无法仅凭题号区分。`, 422);
    }
    return candidates;
  }

  if (raw.length > 32_000) throw new PaperInputError("QUESTION_RANGE_TOO_LARGE", "题目范围过长，请缩小范围。", 422);
  const normalized = raw
    .replace(/[第题]/g, "")
    .replace(/[，、；;]/g, ",")
    .replace(/[—–－~～到至]/g, "-")
    .replace(/\s+/g, "");
  const tokens = normalized.split(",").filter(Boolean);
  checkCount(tokens.length);
  if (tokens.length === 0) {
    throw new PaperInputError("QUESTION_RANGE_UNCLEAR", "请输入明确的题号，例如“1-5、7、13.1”。", 422);
  }

  const selected = new Set<number>();
  const select = (number: number) => {
    selected.add(number);
    checkCount(selected.size);
  };
  for (const token of tokens) {
    const range = token.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
    if (range) {
      const start = numeric(range[1]);
      const end = numeric(range[2]);
      if (start === null || end === null || end < start) {
        throw new PaperInputError("QUESTION_RANGE_UNCLEAR", `题目范围“${token}”不是有效的闭区间。`, 422);
      }
      if (candidates.length > 0) {
        for (const number of candidates) {
          if (number > end) break;
          if (number >= start) select(number);
        }
      } else {
        if (start % 1 !== 0 || end % 1 !== 0) {
          throw new PaperInputError("QUESTION_RANGE_UNCLEAR", `小数题号范围“${token}”必须对应答题卡中已有的明确题号。`, 422);
        }
        const count = end - start + 1;
        checkCount(count);
        for (let offset = 0; offset < count; offset++) select(start + offset);
      }
      continue;
    }
    const one = numeric(token);
    if (one === null) {
      const shown = candidates.length ? `可选题号：${candidates.join("、")}` : "请使用数字题号";
      throw new PaperInputError("QUESTION_RANGE_UNCLEAR", `无法识别题目范围“${raw}”。${shown}`, 422);
    }
    select(one);
  }

  const unique = Array.from(selected).sort((a, b) => a - b);
  if (candidates.length > 0) {
    const unknown = unique.filter((number) => !candidates.includes(number));
    if (unknown.length > 0) {
      throw new PaperInputError(
        "QUESTION_RANGE_UNKNOWN",
        `题号 ${unknown.join("、")} 不在答题卡题目中。可选题号：${candidates.join("、")}`,
        422,
      );
    }
    const duplicateKinds = unique.filter((number) =>
      context.objectiveQuestions.some((item) => item.questionNumber === number)
      && context.subjectiveQuestions.some((item) => item.questionNumber === number));
    if (duplicateKinds.length > 0) {
      throw new PaperInputError("QUESTION_RANGE_AMBIGUOUS", `题号 ${duplicateKinds.join("、")} 同时存在客观题和主观题，请分开确认。`, 422);
    }
  }
  return unique;
}

export function contextForQuestions(context: KnowledgePointContext, questions: number[]): KnowledgePointContext {
  const allowed = new Set(questions);
  return {
    objectiveQuestions: context.objectiveQuestions.filter((item) => allowed.has(item.questionNumber)),
    subjectiveQuestions: context.subjectiveQuestions.filter((item) => allowed.has(item.questionNumber)),
  };
}

export function splitQuestionText(text: string, maxChars = 28_000): string[] {
  if (text.length <= maxChars) return [text];
  const header = /^(?:(?:第\s*)|(?:Q(?:uestion)?\s*))?(\d+(?:\.\d+)?)\s*(?:题|[、.．):：])/gim;
  const sections: Array<{ number: number; text: string }> = [];
  const matches = Array.from(text.matchAll(header));
  if (matches.length === 0) {
    throw new PaperInputError("QUESTION_TEXT_UNAVAILABLE", "原卷文字没有明确的题号边界，无法安全拆分。请让教师逐题确认题干。", 422);
  }
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    sections.push({ number: Number(matches[i][1]), text: text.slice(start, end).trim() });
  }
  const batches: string[] = [];
  let current = "";
  for (const section of sections) {
    if (section.text.length > maxChars) {
      throw new PaperInputError("QUESTION_TEXT_UNAVAILABLE", `第 ${section.number} 题超过单次分析长度，无法安全拆分。`, 422);
    }
    if (current && current.length + section.text.length + 2 > maxChars) {
      batches.push(current);
      current = "";
    }
    current += (current ? "\n\n" : "") + section.text;
  }
  if (current) batches.push(current);
  return batches;
}

/** Select complete, explicitly numbered question sections from extracted paper text. */
export function selectQuestionText(text: string, selected: number[]): string {
  const { candidates, missing } = extractQuestionTextCandidates(text, selected);
  if (missing.length > 0) {
    throw new PaperInputError(
      "QUESTION_TEXT_UNAVAILABLE",
      `原卷文字中无法准确定位第 ${missing.join("、")} 题。请检查原卷文字识别，或补充教师确认的逐题题干。`,
      422,
    );
  }
  return selected.map((number) => candidates.get(number)!).join("\n\n");
}

export function extractQuestionTextCandidates(
  text: string,
  selected: number[],
): { candidates: Map<number, string>; missing: number[] } {
  const header = /^(?:(?:第\s*)|(?:Q(?:uestion)?\s*))?(\d+(?:\.\d+)?)\s*(?:题|[、.．):：])/gim;
  const matches = Array.from(text.matchAll(header));
  const sections = new Map<number, string>();
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    const number = Number(matches[i][1]);
    const section = text.slice(start, end).trim();
    sections.set(number, (sections.get(number) ? `${sections.get(number)}\n\n` : "") + section);
  }
  const candidates = new Map<number, string>();
  for (const number of selected) {
    const candidate = sections.get(number);
    if (candidate) candidates.set(number, candidate);
  }
  return { candidates, missing: selected.filter((number) => !candidates.has(number)) };
}
