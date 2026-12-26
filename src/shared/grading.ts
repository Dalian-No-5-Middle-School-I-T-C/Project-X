import type {
  AnswerCard,
  CombinedGradingRow,
  CombinedRecognitionResult,
  ObjectiveBlock,
  ObjectiveGradingRow,
  ObjectiveMode,
  ObjectiveOptionLayout,
  ObjectiveQuestionConfig,
  ObjectiveQuestionGrade,
  ObjectiveRecognitionQuestion,
  ObjectiveRecognitionResult,
  ObjectiveScoringRule,
  SubjectiveBlock,
  SubjectiveQuestion,
  SubjectiveQuestionGrade,
  SubjectiveQuestionGradeStatus,
  SubjectiveRecognitionQuestion
} from "./types";
import { isMultiSelectMode } from "./objectiveMode";

export const OBJECTIVE_REVIEW_CONFIDENCE_THRESHOLD = 0.12;

const OPTION_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

export type ObjectiveQuestionDefinition = {
  questionNumber: number;
  mode: ObjectiveMode;
  optionCount: number;
  score: number;
  answerKey?: string[];
  scoringRule?: ObjectiveScoringRule;
  optionLayout: ObjectiveOptionLayout;
};

function normalizeOptions(options: string[] | undefined, optionCount?: number): string[] {
  const allowed = new Set(OPTION_LABELS.slice(0, optionCount ?? OPTION_LABELS.length));
  return Array.from(new Set((options ?? []).map((item) => item.toUpperCase()).filter((item) => allowed.has(item)))).sort();
}

/** 识别结果里有没有被选项数过滤掉的标签（越界或畸形）。这类卷面不是考生空白，是识别异常。 */
function hasOutOfRangeOption(options: string[] | undefined, optionCount?: number): boolean {
  const allowed = new Set(OPTION_LABELS.slice(0, optionCount ?? OPTION_LABELS.length));
  return (options ?? []).some(item => {
    const label = item.toUpperCase();
    return label.length > 0 && !allowed.has(label);
  });
}

function sameOptions(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

function legacyScoringRule(block: ObjectiveBlock): ObjectiveScoringRule | undefined {
  if (!block.multipleScoring) return undefined;
  // Repository reads include an empty legacy default. Materializing it as a
  // per-question rule changes a synchronized card on its first local save.
  if (Object.keys(block.multipleScoring.partialScores ?? {}).length === 0
    && (block.multipleScoring.wrongOrExtraScore ?? 0) === 0) return undefined;
  return {
    type: "per_selected_count",
    partialScores: block.multipleScoring.partialScores ?? {},
    wrongOrExtraScore: block.multipleScoring.wrongOrExtraScore ?? 0
  };
}

function normalizeQuestionConfig(block: ObjectiveBlock, config: ObjectiveQuestionConfig): ObjectiveQuestionDefinition {
  return {
    questionNumber: config.questionNumber,
    mode: config.mode ?? block.mode,
    optionCount: config.optionCount ?? block.optionCount,
    score: config.score ?? block.scorePerQuestion,
    answerKey: config.answerKey ?? block.answerKey?.[config.questionNumber],
    scoringRule: config.scoringRule ?? legacyScoringRule(block),
    optionLayout: config.optionLayout ?? block.optionLayout ?? "horizontal"
  };
}

export function objectiveQuestionDefinitions(block: ObjectiveBlock): ObjectiveQuestionDefinition[] {
  if (block.questions && block.questions.length > 0) {
    return block.questions.map((question) => normalizeQuestionConfig(block, question));
  }
  return Array.from({ length: block.questionCount }, (_, index) => {
    const questionNumber = block.questionStart + index;
    return normalizeQuestionConfig(block, { questionNumber });
  });
}

/**
 * 客观题题块总分：逐题分值求和，与判分、导出弹窗同源。
 * 卡面标题不要用 `questionCount × scorePerQuestion` 反推——逐题覆盖是正式功能，两套算法必然分叉。
 */
export function objectiveBlockTotalScore(block: ObjectiveBlock): number {
  const sum = objectiveQuestionDefinitions(block).reduce(
    (total, question) => total + (Number.isFinite(question.score) ? question.score : 0), 0
  );
  return Math.round(sum * 100) / 100;
}

// 分值精确到千分位。保留 1/3 等步长的原始精度，逐个结果取整，避免累积误差。
function objectiveScoreRange(maxScore: number, step: number) {
  const max = Number.isFinite(maxScore) ? Math.max(0, maxScore) : 0;
  const interval = Number.isFinite(step) && step > 0 ? Math.max(step, 0.001) : max;
  return { max, interval };
}

function roundCandidate(value: number): number {
  return value > Number.MAX_SAFE_INTEGER / 1000 ? value : Math.round(value * 1000) / 1000;
}

/** 候选过多时返回空数组，界面改用直接输入，校验不依赖枚举。 */
export function objectiveScoreCandidates(
  maxScore: number,
  step: number,
  mode: ObjectiveMode = "multiple"
): number[] {
  const { max, interval } = objectiveScoreRange(maxScore, step);
  if (max === 0) return [0];
  if (mode === "single") return [0, max];
  if (max / interval > 512) return [];
  const values = new Set<number>([0]);
  for (let index = 1; index * interval < max; index += 1) {
    values.add(Math.min(max, roundCandidate(index * interval)));
  }
  values.add(max);
  return [...values];
}

export function objectiveScoreHint(maxScore: number, step: number, mode: ObjectiveMode): string {
  const options = objectiveScoreCandidates(maxScore, step, mode);
  if (options.length && options.length <= 32) return options.join("、");
  const { max, interval } = objectiveScoreRange(maxScore, step);
  return `0 至 ${max} 分，按 ${interval} 分递增（四舍五入到千分位），也可给满分`;
}

export function isLegalObjectiveScore(
  score: number,
  maxScore: number,
  step: number,
  mode: ObjectiveMode = "multiple"
): boolean {
  if (!Number.isFinite(score)) return false;
  const { max, interval } = objectiveScoreRange(maxScore, step);
  const matches = (value: number) => Math.abs(value - score) < 1e-9;
  if (matches(0) || matches(max)) return true;
  if (mode === "single" || score < 0 || score > max) return false;
  // 四舍五入可能使候选落在原始倍数两侧，检查相邻两个倍数即可。
  const lower = Math.floor(score / interval);
  return [lower, lower + 1].some(index => {
    const value = index * interval;
    return value < max && matches(roundCandidate(value));
  });
}

function scaledGcd(left: number, right: number): number {
  let a = left;
  let b = right;
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

/**
 * 人工改分步进：按计分规则实际能产生的分值求最大公约数。
 * 多选规则常给出 2/4 这类分档，用「满分 ÷ 选项数」当步进会把合法分值判成非法。
 */
/** 机改存量分的合法下限：计分规则含任何负向得分项时允许 [-maxScore, 0]，其余从 0 起。 */
export function objectiveMinimumScore(maxScore: number, scoringRule: ObjectiveScoringRule | undefined | null): number {
  const maximum = Number(maxScore);
  const bound = Number.isFinite(maximum) ? Math.abs(maximum) : 0;
  if (!scoringRule) return 0;
  if (Number(scoringRule.wrongOrExtraScore ?? 0) < 0) return -bound;
  const partialValues = scoringRule.type === "fixed_partial"
    ? [scoringRule.partialScore]
    : scoringRule.type === "per_selected_count"
      ? Object.values(scoringRule.partialScores ?? {})
      : Object.values(scoringRule.partialScoresByCorrectCount ?? {}).flatMap((row) => Object.values(row ?? {}));
  return partialValues.some((value) => Number(value) < 0) ? -bound : 0;
}

export function objectiveScoringStep(
  definition: Pick<ObjectiveQuestionDefinition, "score" | "optionCount" | "scoringRule">
): number {
  const fallback = definition.score / (definition.optionCount || 1);
  const rule = definition.scoringRule;
  if (!rule) return fallback;
  const wrongOrExtra = Number(rule.wrongOrExtraScore ?? 0);
  const hasWrongOutcome = Number.isFinite(wrongOrExtra) && Math.abs(wrongOrExtra) > 0;
  // 没有错选计分时保持原语义（含部分分为 0 的退化规则）。
  if (rule.type === "fixed_partial" && !hasWrongOutcome) return rule.partialScore;
  const values = rule.type === "fixed_partial"
    ? [rule.partialScore]
    : rule.type === "per_selected_count"
      ? Object.values(rule.partialScores)
      : Object.values(rule.partialScoresByCorrectCount).flatMap((row) => Object.values(row ?? {}));
  // 错选/多选扣分同样是判分规则实际会产出的分值（例如固定部分分 2 分、错选记 1 分）。
  // 只按部分分求步进会把机改已经落库的合法分数判成非法，老师一改就被 400。
  if (hasWrongOutcome) values.push(Math.abs(wrongOrExtra));
  let step = 0;
  for (const value of values) {
    const scaled = Math.round(Math.abs(Number(value)) * 1000);
    if (!Number.isFinite(scaled) || scaled <= 0) continue;
    step = step === 0 ? scaled : scaledGcd(step, scaled);
  }
  return step > 0 ? step / 1000 : fallback;
}

export function findObjectiveQuestion(
  card: AnswerCard,
  questionNumber: number
): { block: ObjectiveBlock; definition: ObjectiveQuestionDefinition } | null {
  for (const block of card.bodyBlocks) {
    if (block.type !== "objective") continue;
    const definition = objectiveQuestionDefinitions(block).find((item) => item.questionNumber === questionNumber);
    if (definition) {
      return { block, definition };
    }
  }
  return null;
}

export function objectiveQuestionNumbers(block: ObjectiveBlock): number[] {
  return objectiveQuestionDefinitions(block).map((question) => question.questionNumber);
}

export function optionLabelsFor(block: ObjectiveBlock): string[] {
  return OPTION_LABELS.slice(0, block.optionCount);
}

export function optionLabelsForQuestion(block: ObjectiveBlock, questionNumber: number): string[] {
  const definition = objectiveQuestionDefinitions(block).find((item) => item.questionNumber === questionNumber);
  return OPTION_LABELS.slice(0, definition?.optionCount ?? block.optionCount);
}

export function normalizeObjectiveAnswerKey(block: ObjectiveBlock): Record<number, string[]> {
  const normalized: Record<number, string[]> = {};
  for (const question of objectiveQuestionDefinitions(block)) {
    const options = normalizeOptions(question.answerKey, question.optionCount);
    if (question.mode === "single" && options.length > 1) {
      normalized[question.questionNumber] = [options[0]];
    } else if (options.length > 0) {
      normalized[question.questionNumber] = options;
    }
  }
  return normalized;
}

export function normalizeObjectiveQuestions(block: ObjectiveBlock): ObjectiveQuestionConfig[] {
  const answerKey = normalizeObjectiveAnswerKey(block);
  return objectiveQuestionDefinitions(block).map((question) => {
    const options = normalizeOptions(answerKey[question.questionNumber], question.optionCount);
    return {
      questionNumber: question.questionNumber,
      mode: question.mode,
      optionCount: question.optionCount,
      score: question.score,
      answerKey: question.mode === "single" && options.length > 1 ? [options[0]] : options,
      scoringRule: question.scoringRule,
      // 数据保真（R44）：`objectiveQuestionDefinitions()` 已经算出「逐题布局」
      // （config.optionLayout ?? block.optionLayout ?? "horizontal"），但归一化返回对象以前
      // **漏掉了这个字段**——于是 `normalizeCard` 与 `CardRepository` 每次写库都把逐题
      // vertical 抹成 undefined，题块级 horizontal 覆盖上去，前端 PUT→GET 之后布局就变了。
      // 判分用的坐标系与 PDF 排版的坐标系必须同源，这里显式带上。
      optionLayout: question.optionLayout
    };
  });
}

function partialScoreFor(
  rule: ObjectiveScoringRule | undefined,
  selectedCorrectCount: number,
  correctCount: number
): number | undefined {
  if (!rule) return undefined;
  if (rule.type === "fixed_partial") return rule.partialScore;
  if (rule.type === "by_correct_count") return rule.partialScoresByCorrectCount[correctCount]?.[selectedCorrectCount] ?? 0;
  return rule.partialScores[selectedCorrectCount] ?? 0;
}

function wrongOrExtraScoreFor(rule: ObjectiveScoringRule | undefined): number {
  return rule?.wrongOrExtraScore ?? 0;
}

/**
 * @param reportedOnThisPage 该题是否出现在这一页的识别结果里。多页/双面卡里没上报的题是由
 *   `gradeObjectiveRecognition` 合成的，不是本页的作答，不能当成考生空白。
 */
export function gradeObjectiveQuestion(
  card: AnswerCard,
  question: ObjectiveRecognitionQuestion,
  confidenceThreshold = OBJECTIVE_REVIEW_CONFIDENCE_THRESHOLD,
  reportedOnThisPage = true
): ObjectiveQuestionGrade {
  const target = findObjectiveQuestion(card, question.questionNumber);
  const definition = target?.definition;
  const confidence = Number.isFinite(question.confidence) ? question.confidence : 0;
  const selectedOptions = normalizeOptions(question.selectedOptions, definition?.optionCount);
  // 没涂就是没涂：直接 0 分，不再用低置信度把它推进复核队列（issue #352）。
  // 被选项数过滤掉的越界标签属于识别异常：`normalizeOptions` 已经把它丢掉，
  // 只看置信度的话高置信度卷会带着空答案静默入库，所以过滤一发生就挂复核（评审 P2）。
  const outOfRange = hasOutOfRangeOption(question.selectedOptions, definition?.optionCount);
  const blank = reportedOnThisPage && (question.selectedOptions?.length ?? 0) === 0;
  const needsReview = !blank && (confidence < confidenceThreshold || outOfRange);
  const reviewMessage = outOfRange ? "识别到超出选项范围的标签，已忽略该标签并需要复核" : "识别置信度偏低";

  if (!definition) {
    return {
      questionNumber: question.questionNumber,
      selectedOptions,
      correctOptions: [],
      score: 0,
      maxScore: 0,
      confidence,
      status: "review",
      needsReview: true,
      message: "题号不在当前答题卡的客观题范围内"
    };
  }

  const maxScore = Number.isFinite(definition.score) ? Math.max(0, definition.score) : 0;
  const correctOptions = normalizeOptions(definition.answerKey, definition.optionCount);
  if (correctOptions.length === 0) {
    return {
      questionNumber: question.questionNumber,
      selectedOptions,
      correctOptions,
      score: 0,
      maxScore,
      confidence,
      status: "missing_key",
      needsReview: true,
      message: "未配置标准答案"
    };
  }

  // 空题不是识别失败：没有填涂就直接 0 分，不再用低置信度把它推进复核队列。
  if (blank) {
    return {
      questionNumber: question.questionNumber,
      selectedOptions,
      correctOptions,
      score: 0,
      maxScore,
      confidence,
      status: "wrong",
      needsReview: false,
      message: "未作答，按 0 分"
    };
  }

  if (sameOptions(selectedOptions, correctOptions)) {
    return {
      questionNumber: question.questionNumber,
      selectedOptions,
      correctOptions,
      score: maxScore,
      maxScore,
      confidence,
      status: needsReview ? "review" : "correct",
      needsReview,
      message: needsReview ? reviewMessage : undefined
    };
  }

  const correctSet = new Set(correctOptions);
  const selectedCorrectCount = selectedOptions.filter((option) => correctSet.has(option)).length;
  const hasWrong = selectedCorrectCount < selectedOptions.length;
  const hasTooMany = selectedOptions.length > correctOptions.length;
  const allowsWrongOptions = definition.scoringRule?.allowWrongOptions === true;
  const canPartial =
    isMultiSelectMode(definition.mode) &&
    selectedOptions.length > 0 &&
    selectedCorrectCount > 0 &&
    !hasTooMany &&
    (!hasWrong || allowsWrongOptions);
  const partialScore = canPartial
    ? partialScoreFor(definition.scoringRule, selectedCorrectCount, correctOptions.length)
    : undefined;
  // 导入卡/历史卡里的计分规则是外部数据：非有限值按 0，且单题不能超过满分或低于负满分。
  const rawScore = partialScore ?? wrongOrExtraScoreFor(definition.scoringRule);
  const score = Number.isFinite(rawScore) ? Math.max(-maxScore, Math.min(rawScore, maxScore)) : 0;

  return {
    questionNumber: question.questionNumber,
    selectedOptions,
    correctOptions,
    score,
    maxScore,
    confidence,
    status: score > 0 ? "partial" : needsReview ? "review" : "wrong",
    needsReview,
    message: needsReview ? reviewMessage : undefined
  };
}

export function gradeObjectiveRecognition(
  card: AnswerCard,
  fileName: string,
  recognition: ObjectiveRecognitionResult,
  confidenceThreshold = OBJECTIVE_REVIEW_CONFIDENCE_THRESHOLD
): ObjectiveGradingRow {
  const questionMap = new Map(recognition.questions.map((question) => [question.questionNumber, question]));
  const grades: ObjectiveQuestionGrade[] = [];

  for (const block of card.bodyBlocks) {
    if (block.type !== "objective") continue;
    for (const questionNumber of objectiveQuestionNumbers(block)) {
      const recognized = questionMap.get(questionNumber);
      grades.push(gradeObjectiveQuestion(
        card,
        recognized ?? { questionNumber, selectedOptions: [], confidence: 0 },
        confidenceThreshold,
        recognized !== undefined
      ));
    }
  }

  const score = roundScore(grades.reduce((sum, item) => sum + item.score, 0));
  const maxScore = roundScore(grades.reduce((sum, item) => sum + item.maxScore, 0));
  const needsReviewCount = grades.filter((item) => item.needsReview).length;
  const issueCount =
    grades.filter((item) => item.status === "missing_key").length + (recognition.status === "ok" ? 0 : 1);
  const studentId = recognition.studentId?.status === "ok" ? recognition.studentId.value : null;

  return {
    fileName,
    studentId,
    recognitionStatus: recognition.status,
    score,
    maxScore,
    needsReviewCount,
    issueCount,
    message: recognition.message,
    questions: grades,
    recognition
  };
}

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function findSubjectiveBlock(card: AnswerCard, questionId: string): SubjectiveBlock | null {
  for (const block of card.bodyBlocks) {
    if (block.type !== "subjective") continue;
    if (block.questions.some((q) => q.id === questionId)) return block;
  }
  return null;
}

function findSubjectiveQuestion(card: AnswerCard, questionId: string, blockId?: string): SubjectiveQuestion | undefined {
  for (const block of card.bodyBlocks) {
    if (block.type !== "subjective") continue;
    if (blockId && block.id !== blockId) continue;
    const q = block.questions.find((q) => q.id === questionId);
    if (q) return q;
  }
  return undefined;
}

/** 识别器确认「这一题没画给分斜线」的空白分数格：直接 0 分，不进复核（issue #352）。 */
export function isBlankSubjectiveRecognition(recognition: SubjectiveRecognitionQuestion): boolean {
  return recognition.status === "invalid"
    && recognition.message === "no_valid_subjective_score"
    && (recognition.invalidCells?.length ?? 0) === 0;
}

export function gradeSubjectiveRecognition(
  card: AnswerCard,
  recognition: SubjectiveRecognitionQuestion
): SubjectiveQuestionGrade | null {
  // 同一 questionId 可以出现在多个题块。带了 blockId 就必须对上那一块，
  // 否则后块的 25 分会被前块的满分夹成前块的分数。没带 blockId 的旧结果仍取第一块。
  const question = findSubjectiveQuestion(card, recognition.questionId, recognition.blockId);
  // 安全：题目必须存在于答题卡定义中。识别结果可由扫描端/上传方构造，
  // 未知 questionId 的自报分数与满分一律丢弃，不得计入成绩。
  if (!question) return null;
  const maxScore = Number.isFinite(question.score) ? Math.max(0, question.score) : 0;
  if (isBlankSubjectiveRecognition(recognition)) {
    return {
      questionId: recognition.questionId,
      questionNumber: question.number,
      score: 0,
      maxScore,
      status: "ok",
      needsReview: false,
      confidence: recognition.confidence,
      validCells: [],
      invalidCells: [],
      message: "未作答，按 0 分"
    };
  }
  const needsReview = recognition.status !== "ok";

  let status: SubjectiveQuestionGradeStatus = "ok";
  if (recognition.status === "invalid") status = "invalid";
  else if (needsReview) status = "missing_score_grid";
  const reportedScore = Number.isFinite(recognition.score) ? recognition.score : 0;

  return {
    questionId: recognition.questionId,
    // 题号同样以卡面定义为准：question_scores 以题号作为冲突键，
    // 采用上报题号会让伪造值覆盖/串写其它小题的逐题成绩。
    questionNumber: question.number,
    score: Math.max(0, Math.min(reportedScore, maxScore)),
    maxScore,
    status,
    needsReview,
    confidence: recognition.confidence,
    validCells: recognition.validCells,
    invalidCells: recognition.invalidCells,
    message: recognition.message
  };
}

export function gradeCombinedRecognition(
  card: AnswerCard,
  fileName: string,
  recognition: CombinedRecognitionResult,
  confidenceThreshold = OBJECTIVE_REVIEW_CONFIDENCE_THRESHOLD
): CombinedGradingRow {
  const objectiveRow = gradeObjectiveRecognition(card, fileName, recognition, confidenceThreshold);

  const subjectiveQuestions: SubjectiveQuestionGrade[] = (recognition.subjectiveQuestions ?? [])
    .map((sq) => gradeSubjectiveRecognition(card, sq))
    .filter((grade): grade is SubjectiveQuestionGrade => grade !== null);

  const objectiveScore = objectiveRow.score;
  const objectiveMaxScore = objectiveRow.maxScore;
  const subjectiveScore = roundScore(subjectiveQuestions.reduce((sum, q) => sum + q.score, 0));
  const subjectiveMaxScore = roundScore(subjectiveQuestions.reduce((sum, q) => sum + q.maxScore, 0));

  return {
    ...objectiveRow,
    objectiveScore,
    objectiveMaxScore,
    subjectiveScore,
    subjectiveMaxScore,
    totalScore: roundScore(objectiveScore + subjectiveScore),
    totalMaxScore: roundScore(objectiveMaxScore + subjectiveMaxScore),
    subjectiveQuestions,
    recognition
  };
}

// ── Multi-page / Duplex Combined Grading ────────────────

export interface PageGradingResult {
  recordId: string;
  pageNum: number;
  side: string;
  imagePath: string;
  objectiveScore: number;
  objectiveMaxScore: number;
  subjectiveScore: number;
  subjectiveMaxScore: number;
  totalScore: number;
  totalMaxScore: number;
  ocrStatus: string;
  needsReviewCount: number;
}

export interface CombinedStudentResult {
  studentId: string;
  pages: PageGradingResult[];
  totalScore: number;
  totalMaxScore: number;
  objectiveScore: number;
  objectiveMaxScore: number;
  subjectiveScore: number;
  subjectiveMaxScore: number;
  needsReviewCount: number;
  pageCount: number;
  objectiveQuestions: ObjectiveQuestionGrade[];
  subjectiveQuestions: SubjectiveQuestionGrade[];
}

/** 客观题跨页择优：missing_key 最差，其次比分数，同分比置信度（非复核优先）。 */
function isBetterObjective(
  candidate: ObjectiveQuestionGrade,
  existing: ObjectiveQuestionGrade,
  candidateReported = true,
  existingReported = true
): boolean {
  const candMissing = candidate.status === "missing_key";
  const existMissing = existing.status === "missing_key";
  // 真实上报的结果先胜出：另一页的合成条目只是「本页没上报」，既不是空白也不该参与比分。
  // 放在比分之前，否则漏选倒扣分的真实结果会被合成 0 分整条换掉（评审 P1）。
  if (candidateReported !== existingReported) return candidateReported;
  if (existMissing !== candMissing) return existMissing; // 用有答案的替换 missing_key
  if (candMissing) return false;
  if (candidate.score !== existing.score) return candidate.score > existing.score;
  // 同分：优先保留不需要复核（置信度更高）的结果
  if (existing.needsReview !== candidate.needsReview) return existing.needsReview;
  return false;
}

/** 主观题跨页择优：missing_score_grid 最差，其次比分数，同分比是否需复核。 */
function isBetterSubjective(candidate: SubjectiveQuestionGrade, existing: SubjectiveQuestionGrade): boolean {
  const candMissing = candidate.status === "missing_score_grid";
  const existMissing = existing.status === "missing_score_grid";
  if (existMissing !== candMissing) return existMissing;
  if (candMissing) return false;
  if (candidate.score !== existing.score) return candidate.score > existing.score;
  if (existing.needsReview !== candidate.needsReview) return existing.needsReview;
  return false;
}

/** 跨页择优选取学号：优先取 status === "ok" 的识别结果。 */
function pickStudentId(
  pages: Array<{ recognition: CombinedRecognitionResult }>
): string {
  for (const page of pages) {
    const sid = page.recognition.studentId;
    if (sid?.status === "ok" && sid.value) return sid.value;
  }
  for (const page of pages) {
    const value = page.recognition.studentId?.value;
    if (value) return value;
  }
  return "未识别";
}

/**
 * Combine grading results from multiple pages/sides for the same student.
 * Deduplicates questions across pages (prefers non-missing_key results, then higher score).
 */
export function gradeSessionStudentResults(
  card: AnswerCard,
  pages: Array<{
    recordId: string;
    pageNum: number;
    side: string;
    imagePath: string;
    recognition: CombinedRecognitionResult;
    ocrStatus: string;
  }>,
  confidenceThreshold = OBJECTIVE_REVIEW_CONFIDENCE_THRESHOLD
): CombinedStudentResult {
  const objQMap = new Map<number, ObjectiveQuestionGrade>();
  const objReported = new Map<number, boolean>();
  const subjQMap = new Map<string, SubjectiveQuestionGrade>();

  const pageResults: PageGradingResult[] = pages.map((page) => {
    const row = gradeCombinedRecognition(card, page.imagePath, page.recognition, confidenceThreshold);
    const reportedNumbers = new Set((page.recognition.questions ?? []).map(item => Number(item.questionNumber)));

    // Deduplicate across pages — prefer better results:
    // 1) 有标准答案的优先于 missing_key
    // 2) 高分优先
    // 3) 同分时高置信度（非 needsReview）优先，避免低置信度首页"锁死"复核标记
    // 4) 还同分时，本页真的上报过的结果优先，合成条目不占位
    for (const q of row.questions) {
      const existing = objQMap.get(q.questionNumber);
      const candidateReported = reportedNumbers.has(Number(q.questionNumber));
      if (!existing || isBetterObjective(q, existing, candidateReported, objReported.get(q.questionNumber) === true)) {
        objQMap.set(q.questionNumber, q);
        objReported.set(q.questionNumber, candidateReported);
      }
    }
    for (const sq of row.subjectiveQuestions) {
      const key = String(sq.questionId) || String(sq.questionNumber);
      const existing = subjQMap.get(key);
      if (!existing || isBetterSubjective(sq, existing)) {
        subjQMap.set(key, sq);
      }
    }

    const scoped = pageGradingRow(row, reportedNumbers);
    return {
      recordId: page.recordId,
      pageNum: page.pageNum,
      side: page.side,
      imagePath: page.imagePath,
      objectiveScore: scoped.objectiveScore,
      objectiveMaxScore: scoped.objectiveMaxScore,
      subjectiveScore: scoped.subjectiveScore,
      subjectiveMaxScore: scoped.subjectiveMaxScore,
      totalScore: scoped.totalScore,
      totalMaxScore: scoped.totalMaxScore,
      ocrStatus: page.ocrStatus,
      needsReviewCount: scoped.needsReviewCount
    };
  });

  const allObjectiveQuestions = Array.from(objQMap.values());
  const allSubjectiveQuestions = Array.from(subjQMap.values());

  // Compute totals from deduplicated questions, not from page sums
  const objectiveScore = roundScore(allObjectiveQuestions.reduce((sum, q) => sum + q.score, 0));
  const objectiveMaxScore = roundScore(allObjectiveQuestions.reduce((sum, q) => sum + q.maxScore, 0));
  const subjectiveScore = roundScore(allSubjectiveQuestions.reduce((sum, q) => sum + q.score, 0));
  const subjectiveMaxScore = roundScore(allSubjectiveQuestions.reduce((sum, q) => sum + q.maxScore, 0));
  const totalScore = roundScore(objectiveScore + subjectiveScore);
  const totalMaxScore = roundScore(objectiveMaxScore + subjectiveMaxScore);
  const needsReviewCount = allObjectiveQuestions.filter((q) => q.needsReview).length +
                            allSubjectiveQuestions.filter((q) => q.needsReview).length;

  return {
    studentId: pickStudentId(pages),
    pages: pageResults,
    totalScore,
    totalMaxScore,
    objectiveScore,
    objectiveMaxScore,
    subjectiveScore,
    subjectiveMaxScore,
    needsReviewCount,
    pageCount: pageResults.length,
    objectiveQuestions: allObjectiveQuestions,
    subjectiveQuestions: allSubjectiveQuestions
  };
}

/** 整卡合并需要未识别题的占位项，单页明细和单页满分只统计本页实际上报的题。 */
export function pageGradingRow(graded: CombinedGradingRow, reported = new Set(
  graded.recognition.questions.map(item => Number(item.questionNumber))
)): CombinedGradingRow {
  const questions = graded.questions.filter(q => reported.has(Number(q.questionNumber)));
  const score = roundScore(questions.reduce((sum, q) => sum + q.score, 0));
  const maxScore = roundScore(questions.reduce((sum, q) => sum + q.maxScore, 0));
  return {
    ...graded, questions, score, maxScore, objectiveScore: score, objectiveMaxScore: maxScore,
    totalScore: roundScore(score + graded.subjectiveScore),
    totalMaxScore: roundScore(maxScore + graded.subjectiveMaxScore),
    issueCount: questions.filter(q => q.status === "missing_key").length + (graded.recognition.status === "ok" ? 0 : 1),
    needsReviewCount: questions.filter(q => q.needsReview).length + graded.subjectiveQuestions.filter(q => q.needsReview).length,
  };
}

/** 流式首次识别、重识别、重判与整卡订正共用单页口径。 */
export function computePageScopedGrade(card: AnswerCard, fileName: string, recognition: CombinedRecognitionResult) {
  const { objectiveScore, objectiveMaxScore, subjectiveScore, subjectiveMaxScore, totalScore, totalMaxScore, needsReviewCount }
    = pageGradingRow(gradeCombinedRecognition(card, fileName, recognition));
  return { objectiveScore, objectiveMaxScore, subjectiveScore, subjectiveMaxScore, totalScore, maxScore: totalMaxScore, needsReviewCount };
}
