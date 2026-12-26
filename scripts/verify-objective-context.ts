/**
 * Knowledge point context and scope regression tests.
 * Run: npx tsx scripts/verify-objective-context.ts
 */
import assert from "node:assert/strict";
import type { AnswerCard, ObjectiveBlock } from "../src/shared/types";
import {
  buildKnowledgePointContext,
  buildObjectiveContext,
} from "../src/apps/answer-card/server/objective-context";
import {
  extractQuestionTextCandidates,
  parseQuestionRange,
  splitQuestionText,
} from "../src/apps/answer-card/server/knowledge-point-scope";
import { PaperInputError } from "../src/apps/answer-card/server/paper-docx";

function makeCard(bodyBlocks: AnswerCard["bodyBlocks"]): AnswerCard {
  return {
    id: "c1",
    title: "测试卡",
    paper: { size: "A4", orientation: "portrait" },
    studentInfo: { studentNumberDigits: 8 },
    bodyBlocks,
    sided: "single",
    layoutVersion: 1,
    updatedAt: "2026-08-30T00:00:00Z",
  };
}

function testOnlyMinimalContextIsBuilt() {
  const block: ObjectiveBlock = {
    id: "b1",
    type: "objective",
    title: "选择题",
    questionStart: 1,
    questionCount: 2,
    optionCount: 4,
    mode: "single",
    scorePerQuestion: 3,
    density: "normal",
    questions: [
      { questionNumber: 1, mode: "single", optionCount: 4, score: 3, answerKey: ["A"] },
      {
        questionNumber: 2,
        mode: "multiple",
        optionCount: 5,
        score: 5,
        answerKey: ["A", "C"],
        scoringRule: { type: "per_selected_count", partialScores: { 1: 1 }, wrongOrExtraScore: 0 },
      },
    ],
  };
  const context = buildKnowledgePointContext(makeCard([block, {
    id: "s1",
    type: "subjective",
    title: "解答题",
    questions: [{ id: "q3", number: 13.1, score: 8, style: "plain_subjective", kind: "essay", minHeightMm: 20 }],
  }]));
  assert.deepEqual(context, {
    objectiveQuestions: [
      { questionNumber: 1, mode: "single", optionCount: 4 },
      { questionNumber: 2, mode: "multiple", optionCount: 5 },
    ],
    subjectiveQuestions: [{ questionNumber: 13.1, mode: "subjective" }],
  });
  assert.equal(JSON.stringify(context).includes("answerKey"), false);
  assert.equal(JSON.stringify(context).includes("score"), false);
  assert.equal(JSON.stringify(context).includes("scoringRule"), false);
  assert.deepEqual(buildObjectiveContext(null), []);
}

function testRangeAndQuestionBoundaries() {
  const context = buildKnowledgePointContext(makeCard([{
    id: "b2",
    type: "objective",
    title: "选择题",
    questionStart: 1,
    questionCount: 2,
    optionCount: 4,
    mode: "single",
    scorePerQuestion: 2,
    density: "normal",
    questions: [
      { questionNumber: 1, mode: "single", optionCount: 4, score: 2, answerKey: [] },
      { questionNumber: 2, mode: "multiple", optionCount: 4, score: 2, answerKey: [] },
    ],
  }, {
    id: "s1",
    type: "subjective",
    title: "解答题",
    questions: [{ id: "q13", number: 13.1, score: 8, style: "plain_subjective", kind: "essay", minHeightMm: 20 }],
  }]));
  assert.deepEqual(parseQuestionRange("第1至2题、13.1", context), [1, 2, 13.1]);
  const decimalContext = {
    objectiveQuestions: [{ questionNumber: 13.1, mode: "single", optionCount: 4 }, { questionNumber: 13.2, mode: "multiple", optionCount: 4 }],
    subjectiveQuestions: [{ questionNumber: 13.3, mode: "subjective" as const }],
  };
  assert.deepEqual(parseQuestionRange("13.1至13.3", decimalContext), [13.1, 13.2, 13.3]);
  assert.throws(() => parseQuestionRange("选择题", context), (error) =>
    error instanceof PaperInputError && error.code === "QUESTION_RANGE_UNCLEAR");
  assert.throws(() => parseQuestionRange("3", context), (error) =>
    error instanceof PaperInputError && error.code === "QUESTION_RANGE_UNKNOWN");

  const text = "说明文字\n\n1. 第一题文字\n一行续文\n\n2、第二题文字\n\n13.1题 小数题干";
  const result = extractQuestionTextCandidates(text, [1, 2, 13.1, 4]);
  assert.deepEqual([...result.candidates.keys()], [1, 2, 13.1]);
  assert.deepEqual(result.missing, [4]);
  assert.equal(result.candidates.get(1), "1. 第一题文字\n一行续文");
  assert.deepEqual(splitQuestionText("1. " + "甲".repeat(10) + "\n2. " + "乙".repeat(10), 15), [
    "1. 甲甲甲甲甲甲甲甲甲甲",
    "2. 乙乙乙乙乙乙乙乙乙乙",
  ]);
}

testOnlyMinimalContextIsBuilt();
testRangeAndQuestionBoundaries();
console.log("verify:objective-context OK");
