// cardModel.ts —— 答题卡设计相关的纯函数与标签映射。
// 从 App.tsx 抽出，解编辑器与 App handler 的共享依赖环；App / DesignEditors / DesignPage 均从此处导入。
import type {
  AnswerCard,
  BlankItem,
  BodyBlock,
  ObjectiveBlock,
  ObjectiveMode,
  ObjectiveOptionLayout,
  SubjectiveBlock,
  SubjectiveBlockKind,
  SubjectiveKind,
  SubjectiveQuestion,
  SubjectiveStyle,
  BlankLabelStyle
} from "../../../shared/types";
import { createBlockId } from "../../../shared/defaultCard";
import { formatBlankLabel } from "../../../shared/blankLabels";
import { ESSAY_DEFAULT_LINE_COLOR } from "../../../shared/essayGrid";
import { objectiveQuestionDefinitions } from "../../../shared/grading";

const modeLabels: Record<ObjectiveMode, string> = {
  single: "单选",
  multiple: "多选",
  indefinite: "不定项"
};

const optionLayoutLabels: Record<ObjectiveOptionLayout, string> = {
  horizontal: "横向",
  vertical: "竖向（4题一组）",
  "vertical-options": "选项竖排（A/B/C/D 纵向）"
};

const styleLabels: Record<SubjectiveStyle, string> = {
  manual_score_grid: "带分数填涂区",
  plain_subjective: "纯主观题书写块"
};

const kindLabels: Record<SubjectiveKind, string> = {
  blank: "填空",
  lined_answer: "横线格",
  plain_box: "空白大框"
};

const blankLabelStyleLabels: Record<BlankLabelStyle, string> = {
  none: "不带序号",
  arabic_parentheses: "(1)(2)",
  roman_parentheses: "(i)(ii)"
};

function subjectiveBlockKind(block: SubjectiveBlock): SubjectiveBlockKind {
  if (block.blockKind) return block.blockKind;
  if (block.title.includes("解答")) return "answer";
  if (block.title.includes("作文")) return "essay";
  if (block.questions.length > 0 && block.questions.every((question) => question.kind === "blank")) return "fill_blank";
  return "answer";
}

function subjectiveBlockKindLabel(block: SubjectiveBlock): string {
  const kind = subjectiveBlockKind(block);
  if (kind === "fill_blank") return "填空题";
  if (kind === "essay") return "作文题";
  return "解答题";
}

function answerBlankItems(question: SubjectiveQuestion): BlankItem[] {
  const fallbackWidth = question.blanks?.widthMm ?? 32;
  const fallbackHeight = question.blanks?.heightMm ?? 6;
  if (question.blanks?.items?.length) {
    return question.blanks.items.map((item) => ({
      label: item.label ?? "",
      widthMm: item.widthMm || fallbackWidth,
      heightMm: item.heightMm || fallbackHeight,
      rightAnnotation: item.rightAnnotation
    }));
  }
  const count = Math.max(1, question.blanks?.count ?? 4);
  return Array.from({ length: count }, (_, index) => ({
    label: formatBlankLabel(question.blanks?.labelStyle ?? "arabic_parentheses", index),
    widthMm: fallbackWidth,
    heightMm: fallbackHeight
  }));
}

function cloneCard(card: AnswerCard): AnswerCard {
  return JSON.parse(JSON.stringify(card)) as AnswerCard;
}

function answerText(options: string[]): string {
  return options.length > 0 ? options.join("") : "-";
}

function defaultObjective(start: number): ObjectiveBlock {
  return {
    id: createBlockId("obj"),
    type: "objective",
    title: "客观题",
    questionStart: start,
    questionCount: 10,
    optionCount: 4,
    mode: "single",
    scorePerQuestion: 5,
    density: "compact",
    optionLayout: "horizontal",
    answerKey: {},
    multipleScoring: {
      partialScores: { 1: 2, 2: 4 },
      wrongOrExtraScore: 0
    }
  };
}

/**
 * 块级「每题分值」是客观题分值的录入口，改动必须同时落到已物化的逐题配置：
 * `objectiveQuestionDefinitions()` 里逐题 `score` 优先于块级值，只写块级会让卡面标题
 * 与导出弹窗/判分各算一套（issue #342）。与同面板「选项数」「题型」一致，块级值覆盖全部逐题。
 */
export function applyScorePerQuestion(block: ObjectiveBlock, score: number): void {
  block.scorePerQuestion = score;
  for (const question of block.questions ?? []) {
    question.score = score;
  }
}

function defaultSubjective(nextNumber: number): SubjectiveBlock {
  return {
    id: createBlockId("subj"),
    type: "subjective",
    blockKind: "answer",
    title: "解答题",
    questions: [defaultSubjectiveQuestion(nextNumber)]
  };
}

/** 单题构造器独立导出，新增解答题小题时继承线格、分数格与高度。 */
export function defaultSubjectiveQuestion(nextNumber: number, source?: SubjectiveQuestion): SubjectiveQuestion {
  if (source) {
    return {
      ...JSON.parse(JSON.stringify(source)) as SubjectiveQuestion,
      id: createBlockId("q"),
      number: nextNumber,
      images: [],
      annotation: undefined,
      blanks: source.blanks ? JSON.parse(JSON.stringify(source.blanks)) : undefined
    };
  }
  return {
    id: createBlockId("q"),
    number: nextNumber,
    score: 12,
    style: "manual_score_grid",
    kind: "lined_answer",
    lineGrid: { enabled: true, lineSpacingMm: 7, fixedLineCount: 5, lineColor: "#222", lineWidthMm: 0.15, insetLeftMm: 4, insetRightMm: 4 },
    scoreGrid: { enabled: true, strokeColor: "#999", strokeWidthMm: 0.15, fillColor: "#fff", fontSize: 2.8, dividerColor: "#ccc", dividerWidthMm: 0.1, showLabel: true },
    images: [],
    minHeightMm: 49   // 14 + 5×7
  };
}

function defaultBlankBlock(nextNumber: number): SubjectiveBlock {
  return {
    id: createBlockId("subj"),
    type: "subjective",
    blockKind: "fill_blank",
    title: "填空题",
    questions: Array.from({ length: 10 }, (_, index) =>
      defaultBlankQuestion(nextNumber + index, index === 0 ? 15 : 0, index === 0 ? "manual_score_grid" : "plain_subjective")
    )
  };
}

function defaultEssayBlock(nextNumber: number, score = 60): SubjectiveBlock {
  return {
    id: createBlockId("subj"),
    type: "subjective",
    blockKind: "essay",
    title: "作文",
    questions: [{
      id: createBlockId("q"),
      number: nextNumber,
      score,
      style: "manual_score_grid",
      kind: "plain_box",
      lineGrid: { enabled: false, lineSpacingMm: 7, lineColor: "#222", lineWidthMm: 0.15, insetLeftMm: 4, insetRightMm: 4 },
      images: [],
      minHeightMm: 280,
      essayGrid: {
        columns: 0,
        rows: 0,
        cellWidthMm: 7,
        cellHeightMm: 7,
        targetChars: 600,
        showTitle: true,
        lineColor: ESSAY_DEFAULT_LINE_COLOR,
        lineWidthMm: 0.15,
        showFrame: true,
        showWordScale: true,
      },
    }],
  };
}

function defaultAnswerBlankQuestion(nextNumber: number): SubjectiveQuestion {
  return {
    ...defaultBlankQuestion(nextNumber, 12, "manual_score_grid"),
    minHeightMm: 62,
    blanks: {
      count: 4,
      widthMm: 32,
      heightMm: 6,
      labelStyle: "arabic_parentheses",
      items: Array.from({ length: 4 }, (_, index) => ({
        label: `(${index + 1})`,
        widthMm: 32,
        heightMm: 6
      }))
    }
  };
}

const MAX_ANSWER_LINES = 30;

function answerLineCount(question: SubjectiveQuestion): number {
  const fixed = question.lineGrid?.enabled ? question.lineGrid.fixedLineCount : undefined;
  if (typeof fixed === "number" && Number.isFinite(fixed) && fixed > 0) {
    return Math.max(1, Math.min(MAX_ANSWER_LINES, Math.round(fixed)));
  }
  const spacing = Math.max(5, question.lineGrid?.lineSpacingMm ?? 8);
  return Math.max(1, Math.min(MAX_ANSWER_LINES, Math.ceil((question.minHeightMm - 14) / spacing)));
}

function heightForAnswerLines(lineCount: number, spacing: number): number {
  const safeCount = Number.isFinite(lineCount) ? Math.round(lineCount) : 1;
  const safeSpacing = Number.isFinite(spacing) ? spacing : 7;
  return 14 + Math.max(1, Math.min(MAX_ANSWER_LINES, safeCount)) * Math.max(5, safeSpacing);
}

function numericQuestionValue(value: string | number): number {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function findNextQuestionNumber(card: AnswerCard): number {
  let max = 0;
  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      // 已物化的逐题题号可能不连续，块级起止值不能代表实际最大题号。
      for (const question of objectiveQuestionDefinitions(block)) max = Math.max(max, question.questionNumber);
    }
    if (block.type === "subjective") {
      for (const question of block.questions) max = Math.max(max, numericQuestionValue(question.number));
    }
  }
  return max + 1;
}

export {
  modeLabels,
  optionLayoutLabels,
  styleLabels,
  kindLabels,
  blankLabelStyleLabels,
  subjectiveBlockKind,
  subjectiveBlockKindLabel,
  answerBlankItems,
  cloneCard,
  answerText,
  defaultObjective,
  defaultSubjective,
  defaultBlankBlock,
  defaultEssayBlock,
  defaultAnswerBlankQuestion,
  answerLineCount,
  heightForAnswerLines,
  numericQuestionValue,
  findNextQuestionNumber,
  defaultBlankQuestion
};

function defaultBlankQuestion(
  questionNumber: string | number,
  score = 0,
  style: SubjectiveStyle = "plain_subjective"
): SubjectiveQuestion {
  return {
    id: createBlockId("q"),
    number: questionNumber,
    score,
    style,
    kind: "blank",
    blanks: { count: 1, widthMm: 22, heightMm: 6, labelStyle: "none" },
    lineGrid: { enabled: false, lineSpacingMm: 7, lineColor: "#222", lineWidthMm: 0.15, insetLeftMm: 4, insetRightMm: 4 },
    images: [],
    minHeightMm: 14
  };
}

// 预览缩放模式与持久化设置（B1 从 App.tsx 迁入，供 DesignEditors 的 CardPreview 使用）
export type PreviewMode = "fit-width" | "fit-page" | "fit-panel" | "custom";

export const PREVIEW_SETTINGS_KEY = "projectx-card-preview-settings-v1";
export const PREVIEW_MIN_PERCENT = 50;
export const PREVIEW_MAX_PERCENT = 400;

/** 新建题块的默认名（未人工命名时由自动命名接管）。 */
const FACTORY_BLOCK_TITLES = new Set(["客观题", "解答题", "填空题", "作文", "未命名块"]);

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const CN_TENS = ["", "十", "二十", "三十", "四十", "五十", "六十", "七十", "八十", "九十"];

/**
 * 题块序号转中文（1–99）；超过 99 回退阿拉伯数字。
 * 回退前缀（阿拉伯数字）必须落在 AUTO_TITLE_PATTERN 的前缀字符集内，
 * 否则下一轮自动命名会把「100、…」误判为人工命名而停止刷新。
 */
export function toChineseBlockIndex(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 99) return String(n);
  if (n < 10) return CN_DIGITS[n];
  if (n < 20) return `十${n === 10 ? "" : CN_DIGITS[n % 10]}`;
  return `${CN_TENS[Math.floor(n / 10)]}${n % 10 === 0 ? "" : CN_DIGITS[n % 10]}`;
}

/**
 * 自动题块标题的统一格式：`N、类型（共x题，共y分）`。
 * 生成（buildAutoBlockTitle / toChineseBlockIndex）与识别（isAutoBlockTitle）
 * 都以本文件为唯一事实源，改动格式时两侧必须同步。
 */
export function buildAutoBlockTitle(prefix: string, typeName: string, count: number, total: number): string {
  return `${prefix}、${typeName}（共${count}题，共${total}分）`;
}

const AUTO_TITLE_PATTERN = /^[一二三四五六七八九十\d]+、.*（共\d+题，共\d+(?:\.\d+)?分）$/;

/**
 * 题块标题是否仍处于「自动命名」状态：默认名、空标题，或上一轮自动生成的
 * `N、类型（共x题，共y分）`。其余标题视为人工命名，自动命名不再覆盖。
 */
export function isAutoBlockTitle(title: string): boolean {
  const trimmed = title.trim();
  return !trimmed || FACTORY_BLOCK_TITLES.has(trimmed) || AUTO_TITLE_PATTERN.test(trimmed);
}
