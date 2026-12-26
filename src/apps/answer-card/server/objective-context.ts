/**
 * 送入知识点提取模型的答题卡上下文。
 *
 * 这里只保留题号、题型和必要的选项数量。标准答案、分值和评分规则属于
 * 判分数据，不应因为知识点分析而泄漏给模型。
 */
import type { AnswerCard, ObjectiveBlock } from "../../../shared/types";
import { objectiveQuestionDefinitions } from "../../../shared/grading";

export type ObjectiveContextItem = {
  questionNumber: number;
  mode: string;
  optionCount: number;
};

export type SubjectiveContextItem = {
  questionNumber: number;
  mode: "subjective";
};

export type KnowledgePointContext = {
  objectiveQuestions: ObjectiveContextItem[];
  subjectiveQuestions: SubjectiveContextItem[];
};

function objectiveItemsFromBlock(block: ObjectiveBlock): ObjectiveContextItem[] {
  return objectiveQuestionDefinitions(block).map((question) => ({
    questionNumber: question.questionNumber,
    mode: question.mode ?? block.mode ?? "single",
    optionCount: question.optionCount ?? block.optionCount ?? 4,
  }));
}

/** 保留数组形式供旧调用者使用。 */
export function buildObjectiveContext(card: AnswerCard | null | undefined): ObjectiveContextItem[] {
  if (!card) return [];
  const items: ObjectiveContextItem[] = [];
  for (const block of card.bodyBlocks) {
    if (block.type === "objective") items.push(...objectiveItemsFromBlock(block));
  }
  return items;
}

export function buildKnowledgePointContext(card: AnswerCard | null | undefined): KnowledgePointContext {
  if (!card) return { objectiveQuestions: [], subjectiveQuestions: [] };

  const objectiveQuestions = buildObjectiveContext(card);
  const subjectiveQuestions: SubjectiveContextItem[] = [];
  for (const block of card.bodyBlocks) {
    if (block.type !== "subjective") continue;
    for (const question of block.questions ?? []) {
      const questionNumber = typeof question.number === "number"
        ? question.number
        : Number(question.number);
      if (Number.isFinite(questionNumber) && questionNumber > 0) {
        subjectiveQuestions.push({ questionNumber, mode: "subjective" });
      }
    }
  }

  return {
    objectiveQuestions,
    subjectiveQuestions: subjectiveQuestions
      .filter((item, index, all) => all.findIndex((candidate) => candidate.questionNumber === item.questionNumber) === index),
  };
}
