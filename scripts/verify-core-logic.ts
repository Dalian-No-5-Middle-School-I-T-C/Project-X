import { parseScoreDraft } from "../src/apps/answer-card/client/lib/scoreDraft";
import "./verify-subjective-identity";
/**
 * 核心业务逻辑单元验证（纯函数 + 请求校验，不依赖数据库/服务器）。
 *
 * 覆盖此前零脚本覆盖的模块：
 *   1. validateCardScores —— 卡面总分 / 客观题异常分 / 填空低分 / 解答题低分
 *   2. formatBlankLabel —— 填空标签罗马数字 / 阿拉伯数字 / 无标签
 *   3. server/helpers —— 查询参数、布尔值、数字数组、考试日期解析
 *   4. server/validation —— Zod 请求校验与 validateBody 中间件
 *
 * 运行：npm run verify:core-logic
 */
import { validateCardScores } from "../src/shared/cardScoreValidation";
import { takeLadder } from "../src/shared/ranking";
import { LadderService } from "../src/server/services/LadderService";
import { formatBlankLabel } from "../src/shared/blankLabels";
import { csvCell } from "../src/shared/csv";
import {
  paramValue,
  fieldValue,
  boolField,
  requestFlag,
  numberArray,
  optionalPositiveNumber,
  parsePositiveNumber,
  parseRecognitionDpi,
  isValidExamDate
} from "../src/apps/answer-card/server/helpers";
import {
  isImageExtension, isValidImageBuffer, isValidImageFile, safeImageExtension
} from "../src/apps/answer-card/server/validate-upload";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gradeCombinedRecognition, gradeObjectiveQuestion, gradeObjectiveRecognition, gradeSessionStudentResults, gradeSubjectiveRecognition, isLegalObjectiveScore, normalizeObjectiveQuestions, objectiveBlockTotalScore, objectiveQuestionDefinitions, objectiveScoreCandidates, objectiveScoringStep } from "../src/shared/grading";
import { applyScorePerQuestion } from "../src/apps/answer-card/client/cardModel";
import { findQuestionNumberConflicts, newObjectiveQuestionConfig, nextFreeQuestionNumber, parseObjectiveAnswerBlock, shiftedObjectiveQuestions, shiftObjectiveQuestionStart } from "../src/shared/objectiveAnswerInput";
import { buildExamGroupExportOverview, rankExportClasses } from "../src/server/services/examGroupExport";
import { createDefaultCard } from "../src/shared/defaultCard";
import { gradingVersion, layoutFingerprint } from "../src/shared/cardVersion";
import { applySubjectTemplate } from "../src/shared/cardTemplates";
import {
  CreateCardSchema,
  UpdateUserSettingsSchema,
  AssignedFormulaSchema,
  validateBody
} from "../src/apps/answer-card/server/validation";
import type { AnswerCard, ObjectiveBlock, SubjectiveBlock } from "../src/shared/types";

let passed = 0;
let failed = 0;

function check(label: string, condition: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  \u2713 ${label}`);
  } else {
    failed += 1;
    console.error(`  \u2717 ${label}`);
  }
}

function section(label: string): void {
  console.log(`\n== ${label} ==`);
}

function card(subject: string | undefined, blocks: Array<ObjectiveBlock | SubjectiveBlock>): AnswerCard {
  return {
    id: "test-card",
    title: "测试卡",
    subject,
    paper: { size: "A4", orientation: "portrait" },
    studentInfo: { fields: [], studentNumberDigits: 5 },
    bodyBlocks: blocks,
    sided: "single",
    layoutVersion: 1,
    updatedAt: new Date(0).toISOString()
  };
}

function objectiveBlock(count: number, scorePerQuestion: number, scores?: number[]): ObjectiveBlock {
  return {
    id: "obj",
    type: "objective",
    title: "客观题",
    questionStart: 1,
    questionCount: count,
    optionCount: 4,
    mode: "single",
    scorePerQuestion,
    density: "compact",
    questions: scores
      ? scores.map((score, i) => ({
          questionNumber: i + 1,
          mode: "single" as const,
          optionCount: 4,
          score,
          answerKey: ["A"]
        }))
      : undefined
  };
}

function fillBlankBlock(score: number): SubjectiveBlock {
  return {
    id: "fb",
    type: "subjective",
    blockKind: "fill_blank",
    title: "填空题",
    questions: [
      {
        id: "fb1",
        number: 26,
        score,
        style: "manual_score_grid",
        kind: "blank",
        blanks: { count: 2, widthMm: 10, heightMm: 8 },
        minHeightMm: 20
      }
    ]
  };
}

function answerBlock(score: number): SubjectiveBlock {
  return {
    id: "ans",
    type: "subjective",
    title: "解答题",
    questions: [
      {
        id: "ans1",
        number: 27,
        score,
        style: "plain_subjective",
        kind: "lined_answer",
        minHeightMm: 30
      }
    ]
  };
}

/** 含一道 10 分主观题（id=s1）的答题卡：用于主观题身份校验断言。 */
function subjectiveCard(): AnswerCard {
  return card("shuxue", [{
    id: "subj",
    type: "subjective",
    title: "解答题",
    questions: [{
      id: "s1",
      number: 28,
      score: 10,
      style: "manual_score_grid",
      kind: "plain_box",
      minHeightMm: 30
    }]
  }]);
}

section("1. validateCardScores —— 总分与科目");
{
  const r = validateCardScores(card("shuxue", [objectiveBlock(25, 4)]));
  check("理科 25×4=100 分，无任何告警", r.totalScore === 100 && r.issues.length === 0);
  check("非灵活总分科目标记为 false", r.flexibleTotalSubject === false);

  const rFlex = validateCardScores(card("yuwen", [objectiveBlock(25, 4)]));
  check("语文按拼音 yuwen 识别为灵活总分", rFlex.flexibleTotalSubject === true && rFlex.issues.length === 0);

  const rFlexBad = validateCardScores(card("yuwen", [objectiveBlock(10, 4)]));
  check(
    "语文 40 分豁免总分 100/150 告警",
    rFlexBad.flexibleTotalSubject === true && !rFlexBad.issues.some((i) => i.kind === "total")
  );

  const rBadTotal = validateCardScores(card("shuxue", [objectiveBlock(10, 4)]));
  check(
    "总分 40 非 100/150 时产生 total 告警",
    rBadTotal.totalScore === 40 && rBadTotal.issues.some((i) => i.kind === "total")
  );
}

section("1b. 内置模板填空块总分");
{
  const english = applySubjectTemplate(createDefaultCard("tpl-english", "yingyu"), { englishListening: false });
  const englishFill = english.bodyBlocks.find((block): block is SubjectiveBlock => block.type === "subjective" && block.blockKind === "fill_blank")!;
  check("英语语法填空把 15 分记在首个空", englishFill.questions[0]?.score === 15 && englishFill.questions.slice(1).every((q) => q.score === 0));
  check("英语模板填空不再只算 1.5 分", validateCardScores(english).subjectiveScore === 15);

  const math = applySubjectTemplate(createDefaultCard("tpl-math", "shuxue"), {});
  const mathFill = math.bodyBlocks.find((block): block is SubjectiveBlock => block.type === "subjective" && block.blockKind === "fill_blank")!;
  check("数学填空把 15 分记在首个空", mathFill.questions[0]?.score === 15 && mathFill.questions.slice(1).every((q) => q.score === 0));
}

section("1c. 客观题模式与计分规则边界");
{
  const indeterminate: ObjectiveBlock = {
    id: "obj-indeterminate",
    type: "objective",
    title: "不定项",
    questionStart: 1,
    questionCount: 1,
    optionCount: 4,
    mode: "indeterminate" as unknown as ObjectiveBlock["mode"],
    scorePerQuestion: 5,
    density: "compact",
    answerKey: {},
    multipleScoring: { partialScores: {}, wrongOrExtraScore: 0 },
    questions: [{
      questionNumber: 1,
      mode: "indeterminate" as unknown as ObjectiveBlock["mode"],
      optionCount: 4,
      score: 5,
      answerKey: ["A", "B"],
      scoringRule: { type: "per_selected_count", partialScores: { 1: 2 }, wrongOrExtraScore: 0 }
    }]
  };
  const legacy = gradeObjectiveQuestion(card("shuxue", [indeterminate]), { questionNumber: 1, selectedOptions: ["A"], confidence: 1 });
  check("历史 indeterminate 模式仍按多选给部分分", legacy.score === 2 && legacy.status === "partial");

  const overflow = gradeObjectiveQuestion(card("shuxue", [{
    ...indeterminate,
    id: "obj-overflow",
    questions: [{ ...indeterminate.questions![0], scoringRule: { type: "fixed_partial", partialScore: 99, wrongOrExtraScore: 0 } }]
  }]), { questionNumber: 1, selectedOptions: ["A"], confidence: 1 });
  check("计分规则超过满分时按满分封顶", overflow.score === 5);

  const negative = gradeObjectiveQuestion(card("shuxue", [{
    ...indeterminate,
    id: "obj-negative",
    questions: [{ ...indeterminate.questions![0], scoringRule: { type: "per_selected_count", partialScores: { 1: 2 }, wrongOrExtraScore: -99 } }]
  }]), { questionNumber: 1, selectedOptions: ["C"], confidence: 1 });
  check("错选负分不会超过该题负满分", negative.score === -5);
}

section("1d. 空题直接零分，不进入复核");
{
  const objective: ObjectiveBlock = {
    id: "obj-blank",
    type: "objective",
    title: "客观题",
    questionStart: 1,
    questionCount: 1,
    optionCount: 4,
    mode: "single",
    scorePerQuestion: 5,
    density: "compact",
    answerKey: { 1: ["A"] },
    questions: [{ questionNumber: 1, mode: "single", optionCount: 4, score: 5, answerKey: ["A"] }]
  };
  const blankObjective = gradeObjectiveQuestion(card("shuxue", [objective]), { questionNumber: 1, selectedOptions: [], confidence: 0 });
  check("空客观题直接 0 分且不复核", blankObjective.score === 0 && blankObjective.needsReview === false && blankObjective.status === "wrong");
  const invalidObjective = gradeObjectiveQuestion(card("shuxue", [objective]), { questionNumber: 1, selectedOptions: ["Z"], confidence: 0.05 });
  check("越界选项不能当成空白零分", invalidObjective.needsReview === true && invalidObjective.selectedOptions.length === 0);
  // 高置信度也要拦住：normalizeOptions 已经把越界标签丢掉，只看置信度会让这种卷静默按空白入库（评审 P2）。
  const invalidHighConfidence = gradeObjectiveQuestion(card("shuxue", [objective]), { questionNumber: 1, selectedOptions: ["Z"], confidence: 1 });
  check("高置信度的越界标签同样要复核", invalidHighConfidence.needsReview === true
    && invalidHighConfidence.status === "review" && invalidHighConfidence.score === 0
    && String(invalidHighConfidence.message).includes("超出选项范围"));
  const mixedInvalid = gradeObjectiveQuestion(card("shuxue", [objective]), { questionNumber: 1, selectedOptions: ["A", "Z"], confidence: 1 });
  check("正确项与越界项混涂时留复核并说明原因", mixedInvalid.needsReview === true
    && mixedInvalid.message?.includes("超出选项范围") && mixedInvalid.selectedOptions.join() === "A");
  const duplicated = gradeObjectiveQuestion(card("shuxue", [objective]), { questionNumber: 1, selectedOptions: ["A", "A"], confidence: 1 });
  check("重复的同一个合法选项只是去重，不算越界异常", duplicated.needsReview === false && duplicated.status === "correct");

  // 双面/多页：第二页没上报的题是合成的，不能把第一页真实存在的存疑答案顶掉。
  const pageWithDoubt = { status: "ok", pageNumber: 1, studentId: { status: "ok", value: "91001" },
    questions: [{ questionNumber: 1, selectedOptions: ["C"], confidence: 0.05 }], subjectiveQuestions: [] };
  const pageWithoutQuestion = { status: "ok", pageNumber: 2, studentId: { status: "ok", value: "91001" },
    questions: [], subjectiveQuestions: [] };
  const synthesized = gradeObjectiveRecognition(card("shuxue", [objective]), "page2.png", pageWithoutQuestion as never);
  check("本页未上报的题按「未上报」留复核，不当成考生空白", synthesized.needsReviewCount === 1);
  const combined = gradeSessionStudentResults(card("shuxue", [objective]), [
    { recordId: "r1", pageNum: 1, side: "front", imagePath: "a.png", recognition: pageWithDoubt as never, ocrStatus: "done" },
    { recordId: "r2", pageNum: 2, side: "back", imagePath: "b.png", recognition: pageWithoutQuestion as never, ocrStatus: "done" },
  ]);
  check("跨页择优后存疑计数不被合成空白清零", combined.needsReviewCount === 1 && combined.totalScore === 0);
  // 反过来的页序：没上报的那一页排在前面，它合成的空条目不能顶掉后一页真实涂的答案（评审 P1）。
  const reportedLater = gradeSessionStudentResults(card("shuxue", [objective]), [
    { recordId: "r2", pageNum: 2, side: "back", imagePath: "b.png", recognition: pageWithoutQuestion as never, ocrStatus: "done" },
    { recordId: "r1", pageNum: 1, side: "front", imagePath: "a.png", recognition: pageWithDoubt as never, ocrStatus: "done" },
  ]);
  const keptAnswer = reportedLater.objectiveQuestions.find(item => item.questionNumber === 1);
  check("后一页真实上报的答案不被前一页的合成空白顶掉", keptAnswer?.selectedOptions.join() === "C"
    && keptAnswer?.needsReview === true && reportedLater.needsReviewCount === 1);
  const neverReported = gradeSessionStudentResults(card("shuxue", [objective]), [
    { recordId: "r2", pageNum: 2, side: "back", imagePath: "b.png", recognition: pageWithoutQuestion as never, ocrStatus: "done" },
  ]);
  check("没有任何一页上报的题仍按「未上报」挂复核", neverReported.needsReviewCount === 1
    && neverReported.objectiveQuestions[0]?.selectedOptions.length === 0);
  // 真实结果带负分时，「比分」那一级会把「本页没上报」的合成 0 分抬上去，把实际涂选的结果整条换掉
  // （评审 P1）。所以「谁真的上报过」必须排在比分之前，且与页序无关。
  const penaltyBlock = { ...objective, mode: "multiple",
    questions: [{ questionNumber: 1, mode: "multiple", optionCount: 4, score: 5, answerKey: ["A", "B"],
      scoringRule: { type: "per_selected_count", partialScores: { 1: -2 }, wrongOrExtraScore: 0, allowWrongOptions: true } }] };
  const partialWrong = { status: "ok", pageNumber: 1, studentId: { status: "ok", value: "91001" },
    questions: [{ questionNumber: 1, selectedOptions: ["A", "C"], confidence: 1 }], subjectiveQuestions: [] };
  const wrongReported = { recordId: "r1", pageNum: 1, side: "front" as const, imagePath: "a.png", recognition: partialWrong as never, ocrStatus: "done" };
  const wrongUnreported = { recordId: "r2", pageNum: 2, side: "back" as const, imagePath: "b.png", recognition: pageWithoutQuestion as never, ocrStatus: "done" };
  for (const pages of [[wrongReported, wrongUnreported], [wrongUnreported, wrongReported]]) {
    const penalizedResult = gradeSessionStudentResults(card("shuxue", [penaltyBlock]), pages);
    check("漏选倒扣分的真实结果不被本页未上报的合成 0 分顶掉（页序无关）",
      penalizedResult.objectiveQuestions[0]?.score === -2
      && penalizedResult.objectiveQuestions[0]?.selectedOptions.join() === "A,C"
      && penalizedResult.totalScore === -2);
  }

  const blankSubjective = gradeSubjectiveRecognition(subjectiveCard(), {
    questionId: "s1", questionNumber: 28, score: 0, maxScore: 10,
    status: "invalid", confidence: 0, validCells: [], invalidCells: [],
    message: "no_valid_subjective_score"
  });
  check("空白分数格直接 0 分且不复核", blankSubjective?.score === 0 && blankSubjective?.needsReview === false && blankSubjective?.status === "ok");

  const rejected = gradeSubjectiveRecognition(subjectiveCard(), {
    questionId: "s1", questionNumber: 28, score: 0, maxScore: 10,
    status: "invalid", confidence: 0.1,
    validCells: [],
    invalidCells: [{ score: 5, rect: { x: 0, y: 0, width: 1, height: 1 } }] as never,
    message: "ambiguous_subjective_score"
  });
  check("读到红笔但未采纳仍保留复核", rejected?.needsReview === true);

  // 整张卡都没画斜线也按 0 分确认（issue #352 的现场口径）；红笔整批丢失另有 #331 ③ 的按页告警兜住。
  const allNoRed = gradeCombinedRecognition(card("shuxue", [{
    id: "subj2", type: "subjective", title: "解答题",
    questions: [
      { id: "s1", number: 28, score: 10, style: "manual_score_grid", kind: "plain_box", minHeightMm: 30 },
      { id: "s2", number: 29, score: 10, style: "manual_score_grid", kind: "plain_box", minHeightMm: 30 }
    ]
  } as never]), "blank.png", {
    status: "ok", questions: [], subjectiveQuestions: [
      { questionId: "s1", questionNumber: 28, score: 0, maxScore: 10, status: "invalid", confidence: 0, validCells: [], invalidCells: [], message: "no_valid_subjective_score" },
      { questionId: "s2", questionNumber: 29, score: 0, maxScore: 10, status: "invalid", confidence: 0, validCells: [], invalidCells: [], message: "no_valid_subjective_score" }
    ]
  } as never);
  check("全部大题没画斜线时按 0 分且不存疑", allNoRed.subjectiveQuestions.every(q => q.needsReview === false && q.score === 0) && allNoRed.needsReviewCount === 0);
}

section("2. validateCardScores —— 客观题异常分");{
  const r = validateCardScores(card("shuxue", [objectiveBlock(5, 4, [4, 4, 3, 4, 4])]));
  check(
    "多数题 4 分中的 3 分题被标记为 objective 异常",
    r.issues.some((i) => i.kind === "objective" && i.questionRefs?.includes("3"))
  );
}

section("3. validateCardScores —— 主观题低分");
{
  const rFill = validateCardScores(card("shuxue", [objectiveBlock(25, 4), fillBlankBlock(0)]));
  check("2 个空却只 0 分产生 fill_blank 告警", rFill.issues.some((i) => i.kind === "fill_blank"));

  const rAnswer = validateCardScores(card("shuxue", [objectiveBlock(25, 4), answerBlock(0)]));
  check("解答题 0 分产生 answer 告警", rAnswer.issues.some((i) => i.kind === "answer"));
}

section("4. formatBlankLabel");
{
  check("无样式返回空串", formatBlankLabel(undefined, 0) === "");
  check("none 返回空串", formatBlankLabel("none", 2) === "");
  check("阿拉伯数字 (1)", formatBlankLabel("arabic_parentheses", 0) === "(1)");
  check("罗马数字 (i)", formatBlankLabel("roman_parentheses", 0) === "(i)");
  check("罗马数字 (ii)", formatBlankLabel("roman_parentheses", 1) === "(ii)");
  check("罗马数字 (iv)", formatBlankLabel("roman_parentheses", 3) === "(iv)");
  check("罗马数字 (v)", formatBlankLabel("roman_parentheses", 4) === "(v)");
  check("罗马数字 (ix)", formatBlankLabel("roman_parentheses", 8) === "(ix)");
  check("罗马数字 (x)", formatBlankLabel("roman_parentheses", 9) === "(x)");
  check("罗马数字 (xl)", formatBlankLabel("roman_parentheses", 39) === "(xl)");
  check("罗马数字 (l)", formatBlankLabel("roman_parentheses", 49) === "(l)");
}

section("5. server/helpers —— 参数解析");
{
  check("paramValue 字符串原样", paramValue("a") === "a");
  check("paramValue 数组取首项", paramValue(["x", "y"]) === "x");
  check("paramValue undefined 为空串", paramValue(undefined) === "");
  check("fieldValue 数组取首项", fieldValue(["7"]) === "7");
  check("fieldValue 数字转字符串", fieldValue(7) === "7");
  check("fieldValue null 为空串", fieldValue(null) === "");
  check("boolField 1/true/yes 均为真", boolField("1") && boolField("true") && boolField("yes") && boolField(" TRUE "));
  check("boolField 0/no 均为假", !boolField("0") && !boolField("no"));
  check("requestFlag 布尔与字符串均识别", requestFlag(true) && requestFlag("true") && !requestFlag(false) && !requestFlag("0"));
  check("numberArray 去重过滤非法值", JSON.stringify(numberArray(["1", "2", -1, 0, 2.5, "2", "3"])) === "[1,2,3]");
  check("optionalPositiveNumber 空为 undefined", optionalPositiveNumber("") === undefined);
  check("optionalPositiveNumber 负数无效", optionalPositiveNumber("-1") === undefined);
  check("optionalPositiveNumber 0 保留", optionalPositiveNumber(0) === 0);
  check("parsePositiveNumber 非法回退", parsePositiveNumber("abc", 10) === 10 && parsePositiveNumber("0", 10) === 10);
  check("parsePositiveNumber 合法解析", parsePositiveNumber("8", 10) === 8);
  check("isValidExamDate 闰年 2024-02-29", isValidExamDate("2024-02-29"));
  check("isValidExamDate 非闰年 2023-02-29 拒绝", !isValidExamDate("2023-02-29"));
  check("isValidExamDate 月份/日期越界拒绝", !isValidExamDate("2024-13-01") && !isValidExamDate("2024-02-30") && !isValidExamDate("2024-00-10"));
  check("isValidExamDate 格式不严格拒绝", !isValidExamDate("2024-1-1") && !isValidExamDate("2024/01/01") && !isValidExamDate(""));
  check("isValidExamDate 年份边界", isValidExamDate("1900-01-01") && isValidExamDate("2100-12-31") && !isValidExamDate("2101-01-01"));
}

section("6. server/validation —— Zod 请求校验");
{
  const ok = CreateCardSchema.safeParse({ subject: "数学", title: "期中考试", examDate: "2026-08-12" });
  check("CreateCardSchema 合法输入带默认值", ok.success && ok.data.englishListening === true && ok.data.paperSize === "A4");
  check("CreateCardSchema 空 subject 拒绝", !CreateCardSchema.safeParse({ subject: "", title: "考试", examDate: "2026-08-12" }).success);
  check("CreateCardSchema 非法日期格式拒绝", !CreateCardSchema.safeParse({ subject: "数学", title: "考试", examDate: "2026/08/12" }).success);

  const boolParsed = UpdateUserSettingsSchema.safeParse({ showTabBar: "false" });
  check("showTabBar=\"false\" 不会被误转 true", boolParsed.success && boolParsed.data.showTabBar === false);
  const boolZero = UpdateUserSettingsSchema.safeParse({ showTabBar: "0" });
  check("showTabBar=0 解析为 false", boolZero.success && boolZero.data.showTabBar === false);
  const boolOne = UpdateUserSettingsSchema.safeParse({ showTabBar: "1" });
  check("showTabBar=1 解析为 true", boolOne.success && boolOne.data.showTabBar === true);
  const boolBad = UpdateUserSettingsSchema.safeParse({ showTabBar: "maybe" });
  check("showTabBar 非法值拒绝", !boolBad.success);

  const formula = AssignedFormulaSchema.safeParse({ type: "linear", enabled: true, params: { a: 1, b: 2 } });
  check("AssignedFormulaSchema 合法线性公式通过", formula.success);
  const formulaBad = AssignedFormulaSchema.safeParse({ type: "linear", enabled: true, params: { a: Infinity } });
  check("AssignedFormulaSchema 拒绝 Infinity", !formulaBad.success);
}

section("7. server/validation —— validateBody 中间件");
{
  const bad = await runValidate(CreateCardSchema, { subject: "", title: "考试", examDate: "2026-08-12" });
  check("非法请求返回 400 + INVALID_VALUE", bad.status === 400 && bad.payload?.code === "INVALID_VALUE" && !bad.next);
  const good = await runValidate(CreateCardSchema, { subject: "数学", title: "考试", examDate: "2026-08-12" });
  check("合法请求放行并应用默认值", good.next && good.body?.englishListening === true);
}

section("8. shared/csv —— 名册/成绩导出统一转义");
{
  check("普通值加引号", csvCell("张三") === '"张三"');
  check("内嵌双引号转义", csvCell('a"b') === '"a""b"');
  check("公式注入加单引号前缀", csvCell("=1+1") === `"'=1+1"`);
  check("日期型加制表符防 Excel 转日期", csvCell("8/10").includes("\t8/10"));
  check("空值输出空单元格", csvCell(null) === '""');
}

section("9. 云端安全检查 —— 上传扩展名白名单（#33）");
{
  check("图片扩展名原样保留", safeImageExtension("scan.PNG") === ".png" && safeImageExtension("a.jpeg") === ".jpeg");
  check("HTML/SVG 扩展名回落 .png", safeImageExtension("payload.html") === ".png"
    && safeImageExtension("payload.svg") === ".png" && safeImageExtension("payload") === ".png");
  check("预览扩展名白名单判定", isImageExtension(".PNG") && !isImageExtension(".html")
    && !isImageExtension(".svg") && !isImageExtension(""));
}

section("10. 云端安全检查 —— 识别 DPI 夹紧（#24）");
{
  check("默认 300", parseRecognitionDpi(undefined) === 300 && parseRecognitionDpi("") === 300);
  check("正常值保留", parseRecognitionDpi(600) === 600 && parseRecognitionDpi("150") === 150);
  check("超大 DPI 夹紧到 1200", parseRecognitionDpi(1e9) === 1200 && parseRecognitionDpi("99999999") === 1200);
  check("过小/非法值回落", parseRecognitionDpi(1) === 50 && parseRecognitionDpi("abc") === 300);
}

section("11. 云端安全检查 —— 主观题身份以卡面为准（#03）");
{
  const card = subjectiveCard();
  const forged = gradeSubjectiveRecognition(card, {
    questionId: "s-forged",
    questionNumber: 999999,
    score: 1_000_000,
    maxScore: 1_000_000,
    status: "ok",
    confidence: 1,
    validCells: [],
    invalidCells: []
  });
  check("卡面外主观题返回 null（不采用自报满分）", forged === null);

  const real = gradeSubjectiveRecognition(card, {
    questionId: "s1",
    questionNumber: 999999,
    score: 99,
    maxScore: 1_000_000,
    status: "ok",
    confidence: 1,
    validCells: [],
    invalidCells: []
  });
  check("卡面内主观题按卡面满分裁剪", real?.maxScore === 10 && real?.score === 10);
  check("题号以卡面定义为准（伪造 questionNumber 被忽略）", real?.questionNumber === 28);

  const combined = gradeCombinedRecognition(card, "forged.png", {
    status: "ok",
    studentId: { status: "ok", value: "20231" },
    questions: [],
    subjectiveQuestions: [{
      questionId: "s-forged",
      questionNumber: 999999,
      score: 1_000_000,
      maxScore: 1_000_000,
      status: "ok",
      confidence: 1,
      validCells: [],
      invalidCells: []
    }]
  });
  check("伪造主观题不进入总分/满分", combined.subjectiveQuestions.length === 0
    && combined.subjectiveScore === 0 && combined.subjectiveMaxScore === 0);
}

section("12. 云端安全检查 —— 磁盘文件魔数校验（RIFF 需带 WEBP，PR280 评审 P2）");
{
  const uploadTmpDir = mkdtempSync(path.join(tmpdir(), "projectx-upload-check-"));
  const riffHeader = (tag: string): Buffer =>
    Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from(tag, "ascii"), Buffer.from([0, 0, 0, 0])]);
  const writeSample = (name: string, bytes: Buffer): string => {
    const target = path.join(uploadTmpDir, name);
    writeFileSync(target, bytes);
    return target;
  };
  check("内存态：RIFF/WEBP 通过", isValidImageBuffer(riffHeader("WEBP")));
  check("内存态：RIFF/AVI 拒绝", !isValidImageBuffer(riffHeader("AVI ")));
  check("磁盘态：PNG 通过", await isValidImageFile(writeSample("ok.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))));
  check("磁盘态：RIFF/WEBP 通过", await isValidImageFile(writeSample("ok.webp", riffHeader("WEBP"))));
  check("磁盘态：AVI 改名 .webp 拒绝", !await isValidImageFile(writeSample("fake.webp", riffHeader("AVI "))));
  check("磁盘态：HTML 改名 .png 拒绝", !await isValidImageFile(writeSample("fake.png", Buffer.from("<html><script>1</script>"))));
  check("磁盘态：过短文件拒绝", !await isValidImageFile(writeSample("short.png", Buffer.from([0x89, 0x50]))));
  rmSync(uploadTmpDir, { recursive: true, force: true });
}

section("13. shared/ranking —— 天梯截断不切开同分并列");
{
  const picked = (ranks: number[]) =>
    takeLadder(ranks.map((rank) => ({ rank })), (r) => r.rank).map((r) => r.rank);
  const tiedFirst = (n: number, tail: number[]) =>
    Array.from({ length: n }, () => 1).concat(tail);

  check("空榜返回空", picked([]).length === 0);
  check("不足 10 人时全量返回", picked([1, 2, 3]).length === 3);
  check("无并列时仍只取前十", picked([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]).length === 10);
  check("恰好 10 人并列第 1 时不扩表", picked(tiedFirst(10, [11, 12])).length === 10);
  check("12 人并列第 1 全部保留", picked(tiedFirst(12, [13, 14])).length === 12);
  check("23 人并列第 1 全部保留且都是第 1 名",
    picked(tiedFirst(23, [24, 25])).length === 23 && picked(tiedFirst(23, [24, 25])).every((r) => r === 1));
  check("第 9 名并列 5 人跨截断线时顺延到 13 条", picked([1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9, 9]).length === 13);
  check("第 10 名并列 2 人时顺延到 11 条", picked([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10]).length === 11);
  check("并列组完全落在前十之内时不扩表", picked([1, 2, 2, 2, 4, 5, 6, 7, 8, 9, 10, 11]).length === 10);
  check("顺延只覆盖跨线的那一组，不吞掉后续不同名次",
    picked([1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13]).length === 11);

  // LadderService.fromScoreTableRows 的入参形态：analysis 的 score-table 只产出 gradeRank
  const scoreTableRows = (ranks: number[]) =>
    ranks.map((gradeRank, i) => ({
      gradeRank,
      classRank: i + 1,
      totalScore: 150 - gradeRank,
      assignedScore: null,
      rankChange: null,
      prevRank: null,
      studentId: i + 1,
      studentNumber: String(i + 1).padStart(4, "0"),
      studentName: `学生${i + 1}`,
      className: "高一(1)班",
      classId: 1,
      gradeName: "高一",
    })) as any[];
  const plainRanks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

  const plainBoard = LadderService.fromScoreTableRows(scoreTableRows(plainRanks), 13, 5);
  check("单场天梯无并列时仍只取前十", plainBoard.board.length === 10 && plainBoard.board[0].rank === 1);
  check("单场天梯名次与百分位来自 gradeRank（不再丢失 rank 字段）",
    plainBoard.board.every((r) => Number.isFinite(r.rank) && Number.isFinite(r.percentile)));
  check("单场天梯 myRank 取年排、不再为空", plainBoard.myRank === 5 && plainBoard.myScore === 145);
  check("单场天梯只给本人那一条打标记",
    plainBoard.board.filter((r) => r.isCurrentUser).length === 1 &&
    plainBoard.board.some((r) => r.isCurrentUser && r.studentId === 5));

  const outsideBoard = LadderService.fromScoreTableRows(scoreTableRows(plainRanks), 13, 13);
  check("本人在榜外时不打标记、但 myRank 仍是全量年排",
    outsideBoard.board.every((r) => !r.isCurrentUser) && outsideBoard.myRank === 13);

  const firstTie = LadderService.fromScoreTableRows(
    scoreTableRows([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 13, 14, 15]), 15, 1);
  check("单场天梯 12 人并列第 1 全部返回",
    firstTie.board.length === 12 && firstTie.board.every((r) => r.rank === 1));

  const midTie = LadderService.fromScoreTableRows(
    scoreTableRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9, 9]), 13, 9);
  check("单场天梯第 9 名并列跨线时顺延到 13 条",
    midTie.board.length === 13 && midTie.board[12].rank === 9);
  check("跨榜本人的年排与榜单名次一致",
    midTie.board.filter((r) => r.isCurrentUser).length === 1 &&
    midTie.board.every((r) => !r.isCurrentUser || r.rank === 9) && midTie.myRank === 9);

  const crossTie = LadderService.fromCrossExamRows(
    scoreTableRows([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 13, 14, 15]).map((r: any) => ({
      studentId: r.studentId, studentNumber: r.studentNumber, studentName: r.studentName,
      className: r.className, classId: r.classId, gradeName: r.gradeName,
      totalScore: r.totalScore, totalFullScore: 150, scoreRate: 1,
      attendedCount: 1, absentCount: 0, gradeRank: r.gradeRank, classRank: r.classRank, scores: [],
    })), 15, 3);
  check("跨考天梯同样不切开并列第 1",
    crossTie.board.length === 12 && crossTie.board.every((r) => r.rank === 1));
  check("跨考天梯 myRank 与本人标记一致",
    crossTie.myRank === 1 && crossTie.board.filter((r) => r.isCurrentUser).length === 1);
}

section("14. 客观题总分单一事实源 —— 卡面标题与导出弹窗不得分叉（#342）");
{
  // 线上复现路径：新建块默认每题 5 分 → 点标准答案物化逐题配置 → 再把「每题分值」改成 1.5
  const block = objectiveBlock(10, 5, Array.from({ length: 10 }, () => 5));
  block.questions = normalizeObjectiveQuestions(block);
  applyScorePerQuestion(block, 1.5);

  const r = validateCardScores(card("shuxue", [block]));
  check("改「每题分值」后已物化的逐题配置全部同步",
    objectiveQuestionDefinitions(block).every((q) => q.score === 1.5));
  check("导出弹窗总分与卡面标题同为 15 分（曾为 50 分）",
    r.totalScore === 15 && r.objectiveScore === 15 && objectiveBlockTotalScore(block) === 15);

  const legacy = objectiveBlock(10, 1.5);
  check("旧卡无逐题配置时仍按 题数 × 每题分值 求和",
    objectiveBlockTotalScore(legacy) === 15 && validateCardScores(card("shuxue", [legacy])).totalScore === 15);

  const mixed = objectiveBlock(3, 5, [5, 5, 8]);
  check("逐题覆盖时标题总分取逐题求和 18，而非 3×5=15",
    objectiveBlockTotalScore(mixed) === 18 && validateCardScores(card("shuxue", [mixed])).totalScore === 18);

  check("0.3 × 10 求和不产生浮点尾差",
    objectiveBlockTotalScore(objectiveBlock(10, 0.3, Array.from({ length: 10 }, () => 0.3))) === 3);
}

section("15. objectiveAnswerInput —— 单行空白分题与整卡题号冲突");
{
  const multi = objectiveBlock(2, 2, [2, 2]);
  multi.mode = "multi";
  for (const question of multi.questions!) question.mode = "multi";
  const spaced = parseObjectiveAnswerBlock(multi, "AC BD");
  check("多选块单行「AC BD」按空白拆成两题，而不是粘成 ACBD",
    spaced.errors.length === 0 && spaced.rows.length === 2 &&
    spaced.rows[0].options.join("") === "AC" && spaced.rows[1].options.join("") === "BD");
  const commaed = parseObjectiveAnswerBlock(multi, "AC,BD");
  check("多选块单行「AC,BD」同样拆成两题",
    commaed.errors.length === 0 &&
    commaed.rows[0].options.join("") === "AC" && commaed.rows[1].options.join("") === "BD");
  const singleLetters = objectiveBlock(2, 2, [2, 2]);
  singleLetters.mode = "multi";
  const letters = parseObjectiveAnswerBlock(singleLetters, "A B");
  check("多选块里写「A B」仍按两题解析",
    letters.errors.length === 0 && letters.rows[0].options.join("") === "A" && letters.rows[1].options.join("") === "B");

  const subjectiveQ2: SubjectiveBlock = {
    id: "sub2",
    type: "subjective",
    title: "主观题",
    questions: [{ id: "s2", number: 2, score: 5, style: "plain_subjective", kind: "lined_answer", minHeightMm: 30 }]
  };
  const conflictCard = card("yuwen", [objectiveBlock(2, 2, [2, 2]), subjectiveQ2]);
  check("整卡题号冲突能跨块发现（客观 2 与主观 2 撞号）",
    JSON.stringify(findQuestionNumberConflicts(conflictCard, "obj", [2])) === "[2]" &&
    findQuestionNumberConflicts(conflictCard, "obj", [3]).length === 0);

  const gap = objectiveBlock(2, 2, [2, 2]);
  gap.questions![1].questionNumber = 3;
  const neighbor = { ...objectiveBlock(1, 2), id: "neighbor", questionStart: 4 };
  const gapCard = card("yuwen", [gap, neighbor]);
  const preview = shiftedObjectiveQuestions(gap, 2).map(q => q.questionNumber);
  check("平移预览保留空号，发现跨块第 4 题冲突且未修改原题",
    JSON.stringify(findQuestionNumberConflicts(gapCard, gap.id, preview)) === "[4]" &&
    gap.questions![1].questionNumber === 3);
  neighbor.questionStart = 3;
  check("空号不误报冲突", findQuestionNumberConflicts(gapCard, gap.id, preview).length === 0);
  shiftObjectiveQuestionStart(gap, 2);
  check("预览和实际平移均为 2、4", JSON.stringify(preview) === "[2,4]" &&
    JSON.stringify(gap.questions!.map(q => q.questionNumber)) === JSON.stringify(preview));

  // 新增题号要同时避开本块已占用的空洞题号和其他题块的占用。
  const holed = objectiveBlock(3, 2, [2, 2, 2]);
  holed.questions![2].questionNumber = 4; // 本块题号：1、2、4
  const holeCard = card("yuwen", [holed, { ...subjectiveQ2, questions: [{ ...subjectiveQ2.questions[0], number: 5 }] }]);
  check("本块题号有空洞时新增题号补洞而不是跳过", nextFreeQuestionNumber(holeCard, "obj", 3, [1, 2, 4]) === 3);
  check("补洞时若与其他题块撞号继续顺延", nextFreeQuestionNumber(holeCard, "obj", 4, [1, 2, 4]) === 6);
  check("普通连续题号直接取末尾 +1", nextFreeQuestionNumber(conflictCard, "obj", 3) === 3);
}

section("16. 大考导出总览 —— 同科目多场考试各自成列");
{
  const members = [
    { exam_id: 1, exam_name: "期中", subject: "数学", sort_order: 1, assigned_formula: null },
    { exam_id: 2, exam_name: "期末", subject: "数学", sort_order: 2, assigned_formula: null },
    { exam_id: 3, exam_name: "期中", subject: "语文", sort_order: 3, assigned_formula: null },
  ];
  const scores = [
    { student_id: 1, exam_id: 1, total_score: 80, assigned_score: null, student_number: "001", name: "甲", class_id: 1, class_name: "一班" },
    { student_id: 1, exam_id: 2, total_score: 90, assigned_score: null, student_number: "001", name: "甲", class_id: 1, class_name: "一班" },
    { student_id: 1, exam_id: 3, total_score: 70, assigned_score: null, student_number: "001", name: "甲", class_id: 1, class_name: "一班" },
  ];
  const { headers, rows } = buildExamGroupExportOverview(members, scores, "raw");
  const row = rows[0];
  check("同科目多场考试导出表头不重名", new Set(headers).size === headers.length);
  check("同科目两场考试的原始分分别保留", row["数学（期中）原始分"] === 80 && row["数学（期末）原始分"] === 90);
  check("无重名的科目仍用裸科目名作列键", headers.includes("语文原始分") && row["语文原始分"] === 70);
  check("总分为参与考试分数之和", row["原始总分"] === 240);
}

section("16.1 大考导出按科目快照算班排，多班学生计入每个班");
{
  const members = [
    { exam_id: 1, exam_name: "甲卷", subject: "数学", sort_order: 1 },
    { exam_id: 2, exam_name: "乙卷", subject: "语文", sort_order: 2 },
  ];
  const score = (student: number, exam: number, cls: number, total: number) => ({
    student_id: student, student_number: String(student), name: String(student), exam_id: exam,
    class_id: cls, class_name: "同名班", total_score: total, assigned_score: null,
  });
  const math = [score(2, 1, 1, 100), score(1, 1, 1, 90), score(1, 1, 2, 90), score(3, 1, 2, 80)];
  const chinese = [score(3, 2, 2, 90), score(1, 2, 2, 80), score(2, 2, 1, 70)];
  const subjectRanks = rankExportClasses(math);
  check("单科表展示一班第 2 名，二班其他学生也计入这名多班同学", subjectRanks.get(1) === 2 && subjectRanks.get(3) === 2);
  const { rows } = buildExamGroupExportOverview(members, [...math, ...chinese], "raw");
  const first = rows.find(row => row["考号"] === "1")!;
  const third = rows.find(row => row["考号"] === "3")!;
  check("数学只计一次分，多班学生不挤占年排", rows.length === 3 && first["原始总分"] === 170 && third["数学年排"] === 3);
  check("数学总览与单科表班排一致，语文用本场班级快照", first["数学班排"] === 2 && third["数学班排"] === 2 && first["语文班排"] === 2);
  const partial = buildExamGroupExportOverview(members, [...math, chinese[1]], "raw").rows;
  check("缺考者科目留空，首场第二个班也按全体成员计算总分班排",
    partial.find(row => row["考号"] === "3")?.["总分班排"] === 2 && partial.find(row => row["考号"] === "3")?.["语文班排"] === "");
}

section("17. 客观题人工改分步进 —— 按计分规则的实际分值取公约数");
{
  const inheritedRule = { type: "fixed_partial", partialScore: 1, wrongOrExtraScore: 0 } as const;
  const ruleBlock: ObjectiveBlock = {
    id: "inherit-rule", type: "objective", title: "继承规则", questionStart: 1, questionCount: 1,
    mode: "multiple", optionCount: 4, scorePerQuestion: 4, density: "normal",
    answerKey: { 1: ["A", "B"], 2: ["A", "B"] },
    questions: [{
      questionNumber: 1, mode: "multiple", optionCount: 4, score: 4,
      answerKey: ["A", "B"], scoringRule: inheritedRule,
    }],
  };
  ruleBlock.questions!.push(newObjectiveQuestionConfig(ruleBlock, 2, inheritedRule));
  ruleBlock.questionCount = ruleBlock.questions!.length;
  const inheritedGrades = gradeObjectiveRecognition({ bodyBlocks: [ruleBlock] } as AnswerCard, "inherit-rule.png", {
    status: "ok", questions: [
      { questionNumber: 1, selectedOptions: ["A"], confidence: 1 },
      { questionNumber: 2, selectedOptions: ["A"], confidence: 1 },
    ],
  });
  check("新增多选题继承块级固定部分分规则，新旧题按同一规则得分",
    inheritedGrades.questions.length === 2 && inheritedGrades.questions.every((question) => question.score === 1 &&
      JSON.stringify(objectiveQuestionDefinitions(ruleBlock).find((definition) => definition.questionNumber === question.questionNumber)?.scoringRule) === JSON.stringify(inheritedRule)));
  const perSelectedStep = objectiveScoringStep({
    score: 6, optionCount: 4, scoringRule: { type: "per_selected_count", partialScores: { 1: 2, 2: 4 } },
  });
  check("分组给分规则取 2/4 的公约数 2，而不是 6÷4", perSelectedStep === 2);
  const preciseMax = 2.0001;
  const selectedMax = objectiveScoreCandidates(preciseMax, preciseMax / 4).at(-1);
  const parsedMax = parseScoreDraft(String(selectedMax), true, preciseMax);
  check("旧卡高精度满分可选择并提交，普通改分仍限三位小数",
    parsedMax === preciseMax && isLegalObjectiveScore(parsedMax, preciseMax, preciseMax / 4) &&
    parseScoreDraft("1.0001", true, preciseMax) === null && parseScoreDraft("2.0001", true) === null);
  const tiny = objectiveScoringStep({ score: 4, optionCount: 4, scoringRule: { type: "fixed_partial", partialScore: 1e-12 } });
  check("极小部分分按千分位校验，超长候选切换到手输",
    isLegalObjectiveScore(0, 4, tiny) && isLegalObjectiveScore(4, 4, tiny) &&
    isLegalObjectiveScore(0.001, 4, tiny) && !isLegalObjectiveScore(0.0005, 4, tiny) &&
    objectiveScoreCandidates(4, tiny).length === 0 && objectiveScoreCandidates(1e12, 1).length === 0);
  check("三等分按每个结果取整，候选与改分校验一致",
    JSON.stringify(objectiveScoreCandidates(1, 1 / 3)) === "[0,0.333,0.667,1]" &&
    isLegalObjectiveScore(0.667, 1, 1 / 3) && !isLegalObjectiveScore(0.666, 1, 1 / 3));
  check("规则给出的 2 分与 4 分都是合法分值", isLegalObjectiveScore(2, 6, perSelectedStep) && isLegalObjectiveScore(4, 6, perSelectedStep));
  check("候选仍包含 0 与满分 6", JSON.stringify(objectiveScoreCandidates(6, perSelectedStep)) === JSON.stringify([0, 2, 4, 6]));
  check("按选对项数给分同样按规则分值计算", objectiveScoringStep({
    score: 6, optionCount: 4, scoringRule: { type: "by_correct_count", partialScoresByCorrectCount: { 3: { 1: 2, 2: 4 } } },
  }) === 2);
  check("固定部分分规则保持原分值", objectiveScoringStep({
    score: 5, optionCount: 4, scoringRule: { type: "fixed_partial", partialScore: 3 },
  }) === 3);
  // 判分规则还能产出 wrongOrExtraScore（错选/多选扣分）。固定部分分 2 + 错选 1 时
  // 机改可落 1 分，人工改分步进必须是 1，不能把合法的 1 分判成非法。
  const wrongOutcomeStep = objectiveScoringStep({
    score: 6, optionCount: 4, scoringRule: { type: "fixed_partial", partialScore: 2, wrongOrExtraScore: 1 },
  });
  check("错选计分参与步进计算（2 与 1 的公约数为 1）", wrongOutcomeStep === 1);
  check("机改可产生的 1 分可通过人工改分校验", isLegalObjectiveScore(1, 6, wrongOutcomeStep));
  const negativeWrongStep = objectiveScoringStep({
    score: 6, optionCount: 4, scoringRule: { type: "per_selected_count", partialScores: { 2: 4 }, wrongOrExtraScore: -2 },
  });
  check("负向扣分按绝对值参与步进（4 与 |-2| 的公约数为 2）", negativeWrongStep === 2);
}

section("18. 版面指纹 —— 普通主观题只改满分不换指纹，分数格增删仍拦截");
{
  const plainCard = (score: number) => {
    const card = createDefaultCard("layout-version-plain");
    card.bodyBlocks = [{
      id: "plain-block", type: "subjective", blockKind: "answer", title: "解答",
      questions: [{ id: "plain-q", number: 1, score, style: "plain_subjective", kind: "plain_box", minHeightMm: 30 }],
    }];
    return card;
  };
  const plain10 = plainCard(10), plain12 = plainCard(12);
  check("普通主观题只改满分，版面指纹保持不变", layoutFingerprint(plain10) === layoutFingerprint(plain12));
  check("普通主观题改满分仍会改变判分版本", gradingVersion(plain10) !== gradingVersion(plain12));
  const gridCard = (score: number, enabled: boolean) => {
    const card = createDefaultCard("layout-version-grid");
    card.bodyBlocks = [{
      id: "grid-block", type: "subjective", blockKind: "answer", title: "解答",
      questions: [{ id: "grid-q", number: 1, score, style: "manual_score_grid", kind: "plain_box",
        scoreGrid: { enabled }, minHeightMm: 30 }],
    }];
    return card;
  };
  check("真实分数格改变（满分 10 → 12）会触发版式变化",
    layoutFingerprint(gridCard(10, true)) !== layoutFingerprint(gridCard(12, true)));
  check("增删分数格会触发版式变化",
    layoutFingerprint(gridCard(10, true)) !== layoutFingerprint(gridCard(10, false)));
  const optionCard = (optionCount: number) => {
    const card = createDefaultCard("layout-version-options");
    card.bodyBlocks = [{
      id: "option-block", type: "objective", title: "选择题", questionStart: 1, questionCount: 1,
      mode: "multiple", optionCount, scorePerQuestion: 5, answerKey: { 1: ["A"] }, density: "normal",
    }];
    return card;
  };
  check("客观题选项数发生变化会同时触发版式与判分版本变化",
    layoutFingerprint(optionCard(4)) !== layoutFingerprint(optionCard(6))
      && gradingVersion(optionCard(4)) !== gradingVersion(optionCard(6)));
}

async function runValidate(
  schema: Parameters<typeof validateBody>[0],
  body: unknown
): Promise<{ status: number; payload: any; next: boolean; body: any }> {
  return new Promise((resolve) => {
    const req: any = { body };
    let status = 0;
    const res: any = {
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: any) {
        resolve({ status, payload, next: false, body: req.body });
      }
    };
    validateBody(schema)(req, res, () => {
      resolve({ status, payload: null, next: true, body: req.body });
    });
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log("verify-core-logic: ALL PASS");
