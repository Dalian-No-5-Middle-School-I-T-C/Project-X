import type { HistogramBin, NormalityResult, QQPoint, ThresholdBand } from "./stats";
import type { RichTextRun } from "./richText";
import type { AnswerKeyMode } from "./answerKeyMode";

export type ObjectiveMode = "single" | "multiple" | "indefinite";
export type ObjectiveDensity = "loose" | "normal" | "compact" | "dense";
export type ObjectiveOptionLayout = "horizontal" | "vertical" | "vertical-options";
export type SubjectiveStyle = "manual_score_grid" | "plain_subjective";
export type SubjectiveKind = "blank" | "lined_answer" | "plain_box";
export type SubjectiveBlockKind = "fill_blank" | "answer" | "essay";
export type SubjectiveQuestionNumber = number | string;
export type BlankLabelStyle = "none" | "arabic_parentheses" | "roman_parentheses";
export type BlankItem = { label?: string; widthMm: number; heightMm: number; rightAnnotation?: string };

export type ObjectiveScoringRule =
  | {
      type: "per_selected_count";
      partialScores: Record<number, number>;
      wrongOrExtraScore?: number;
      allowWrongOptions?: boolean;
    }
  | {
      type: "by_correct_count";
      partialScoresByCorrectCount: Record<number, Record<number, number>>;
      wrongOrExtraScore?: number;
      allowWrongOptions?: boolean;
    }
  | {
      type: "fixed_partial";
      partialScore: number;
      wrongOrExtraScore?: number;
      allowWrongOptions?: boolean;
    };

export type ObjectiveQuestionConfig = {
  questionNumber: number;
  mode?: ObjectiveMode;
  optionCount?: number;
  score?: number;
  answerKey?: string[];
  scoringRule?: ObjectiveScoringRule;
  optionLayout?: ObjectiveOptionLayout;
};

export type PaperSettings = {
  size: "A4" | "A3";
  orientation: "portrait" | "landscape";
};

export type StudentInfoField = "姓名" | "班级" | "座位号" | "考号" | "学号";

export type StudentInfoSettings = {
  /** @deprecated 旧版字段列表，新版使用显式开关 */
  fields?: StudentInfoField[];
  studentNumberDigits: number;
  showName?: boolean;
  showClass?: boolean;
  showSeat?: boolean;
  showExamNumber?: boolean;
  showStudentNumber?: boolean;
  showNotes?: boolean;
  notesText?: string;
};

export type ObjectiveBlock = {
  id: string;
  type: "objective";
  title: string;
  /** 用户手动改过标题：置 true 后 autoNameBlocks 不再覆盖 */
  titleLocked?: boolean;
  questionStart: number;
  questionCount: number;
  optionCount: number;
  mode: ObjectiveMode;
  scorePerQuestion: number;
  density: ObjectiveDensity;
  optionLayout?: ObjectiveOptionLayout;
  answerKey?: Record<number, string[]>;
  multipleScoring?: {
    partialScores: Record<number, number>;
    wrongOrExtraScore: number;
  };
  questions?: ObjectiveQuestionConfig[];
};

export type QuestionImage = {
  assetId: string;
  originalName?: string;
  widthMm: number;
  heightMm: number;
  align: "left" | "center" | "right";
  /** 旧卡缺省时保留原有留白。新图默认紧凑排版，拖动后按题框左上角定位。 */
  placement?: { lockAspectRatio: boolean; legacyFlow?: boolean; offsetXmm?: number; offsetYmm?: number };
};

export type SubjectiveQuestion = {
  id: string;
  number: SubjectiveQuestionNumber;
  score: number;
  style: SubjectiveStyle;
  kind: SubjectiveKind;
  /** 填空题/主观题文字注释（题干说明），渲染在作答区上方。 */
  annotation?: string;
  blanks?: { count: number; widthMm: number; heightMm: number; labelStyle?: BlankLabelStyle; items?: BlankItem[] };
  lineGrid?: LineGridConfig;
  essayGrid?: EssayGridConfig;
  scoreGrid?: ScoreGridConfig;
  images?: QuestionImage[];
  minHeightMm: number;
};

export type ScoreGridConfig = {
  enabled: boolean;             // 是否显示得分格，默认 true
  strokeColor?: string;         // 格线色，默认 "#999"
  strokeWidthMm?: number;       // 格线宽 mm，默认 0.15
  fillColor?: string;           // 填充色，默认 "#fff"
  fontSize?: number;            // 数字大小 (SVG mm)，默认 2.8
  dividerColor?: string;        // 分隔线色，默认 "#ccc"
  dividerWidthMm?: number;      // 分隔线宽 mm，默认 0.1
  showLabel?: boolean;          // 是否显示"得分"标签，默认 true
};

export type LineGridConfig = {
  enabled: boolean;
  lineSpacingMm: number;     // 线间距 mm
  fixedLineCount?: number;   // 固定行数（设置后自动算高度）
  lineColor?: string;        // 线色，默认 "#222"
  lineWidthMm?: number;      // 线宽 mm，默认 0.15
  insetLeftMm?: number;      // 左边距 mm，默认 8
  insetRightMm?: number;     // 右边距 mm，默认 6
  lineStyle?: "solid" | "dashed" | "dotted"; // 线型，默认 "solid"
};

export type EssayGridConfig = {
  columns: number;          // 每栏格数（0=自动）
  rows: number;             // 目标行数（0=按高度自动）
  cellWidthMm: number;      // 格子宽度，默认 7
  cellHeightMm: number;     // 格子高度，默认 7
  targetChars: number;      // 目标字数，默认 600
  showTitle: boolean;       // 显示标题
  lineColor: string;        // 线色，默认 "#222"
  lineWidthMm: number;      // 线宽，默认 0.15
  showFrame?: boolean;      // 显示作文区粗边框（默认 true）
  showWordScale?: boolean;  // 显示字数刻度（每 100 字标注，默认 true）
};

export type SubjectiveBlock = {
  id: string;
  type: "subjective";
  blockKind?: SubjectiveBlockKind;
  title: string;
  /** 用户手动改过标题：置 true 后 autoNameBlocks 不再覆盖 */
  titleLocked?: boolean;
  questions: SubjectiveQuestion[];
};

export type BodyBlock = ObjectiveBlock | SubjectiveBlock;

export type AnswerCard = {
  id: string;
  title: string;
  subject?: string;
  subjectLabel?: string;
  examDate?: string;
  paper: PaperSettings;
  studentInfo: StudentInfoSettings;
  bodyBlocks: BodyBlock[];
  sided: "single" | "double";
  /** V2 introduced compact score cells. V3 paginates objective blocks by printed height. */
  layoutVersion: 1 | 2 | 3;
  updatedAt: string;
  /**
   * 服务端维护的保存计数器：每次 PUT 落库 +1，客户端只读。
   * 导出 PDF 时回传这个值，服务端据此确认「打印的这版」和「阅卷坐标布局这版」是同一次保存。
   * 不能改用 updatedAt——它只有秒级精度，同一秒内的两次保存分不开。
   */
  revision?: number;
};

export type CardSummary = {
  id: string;
  title: string;
  subject?: string;
  subjectLabel?: string;
  examDate?: string;
  updatedAt: string;
};

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type LayoutElement =
  | { id: string; type: "marker"; role: string; rect: Rect }
  | { id: string; type: "student_digit"; digitIndex: number; digit: number; rect: Rect }
  | { id: string; type: "objective_row_marker"; blockId: string; row: number; side: "left" | "right"; rect: Rect }
  | { id: string; type: "objective_option"; blockId: string; questionNumber: number; option: string; rect: Rect }
  | { id: string; type: "subjective_box"; blockId: string; questionId: string; questionNumber: SubjectiveQuestionNumber; rect: Rect }
  | { id: string; type: "score_cell"; blockId: string; questionId: string; questionNumber: SubjectiveQuestionNumber; score: number; rect: Rect }
  | { id: string; type: "image_area"; blockId: string; questionId: string; assetId: string; rect: Rect };

export type ObjectiveRenderItem = {
  questionNumber: number;
  options: Array<{ label: string; rect: Rect }>;
  labelX: number;
  labelY: number;
};

export type SubjectiveRenderItem = {
  blockId: string;
  questionId: string;
  questionNumber: SubjectiveQuestionNumber;
  score: number;
  style: SubjectiveStyle;
  kind: SubjectiveKind;
  rect: Rect;
  contentRect: Rect;
  scoreCells: Array<{ score: number | null; rect: Rect }>;
  lineYs: number[];
  lineGrid?: LineGridConfig;
  scoreGrid?: ScoreGridConfig;
  blanks: Rect[];
  blankLabels?: string[];
  blankRightAnnotations?: string[];
  /** 逐行排布后的文字注释，text 已按单元格宽度换行；runs 保留加粗/斜体片段。 */
  annotationLines?: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }>;
  blankLabelStyle?: BlankLabelStyle;
  blankLabelSlotWidth?: number;
  images: Array<{ assetId: string; originalName?: string; rect: Rect }>;
};

export type PageRenderBlock =
  | {
      type: "objective";
      blockId: string;
      title: string;
      rect: Rect;
      frameRect: Rect;
      rowMarkers: Array<{ row: number; left: Rect; right: Rect }>;
      items: ObjectiveRenderItem[];
      density: ObjectiveDensity;
    }
  | {
      type: "subjective";
      blockId: string;
      title: string;
      rect: Rect;
      frameRect?: Rect;
      questions: SubjectiveRenderItem[];
      panelIndex?: number;
      essayStartCell?: number;
    };

export type StudentAreaFieldRow = {
  label: string;
  labelX: number;
  /** 标签文本基线 y（mm，PDF 渲染语义；SVG 预览按 lineY 自行偏移） */
  labelY: number;
  lineX1: number;
  lineX2: number;
  lineY: number;
};

export type StudentAreaLayout = {
  infoRect: Rect;
  digitRect: Rect;
  digitCells: Array<{ digitIndex: number; digit: number; rect: Rect }>;
  /** 信息区手写字段行（姓名/班级/座位号/考号，按 studentInfo 开关过滤），渲染层据此画标签与下划线 */
  fieldRows: StudentAreaFieldRow[];
  /** 注意事项文本行（showNotes 开启时），渲染层逐行绘制 */
  notesLines?: string[];
  /** 注意事项首行文本基线 y（mm） */
  notesY?: number;
};

export type PageLayout = {
  pageNumber: number;
  width: number;
  height: number;
  markers: Array<{ role: string; rect: Rect }>;
  header: {
    id: string;
    title?: string;
    idTextX: number;
    idTextY: number;
    qrCode: import("./cardIdentity").CardQrCode;
    titleX?: number;
    titleY?: number;
  };
  studentArea?: StudentAreaLayout;
  panels: Array<{
    index: number;
    role: "single" | "left" | "middle" | "right";
    rect: Rect;
  }>;
  blocks: PageRenderBlock[];
  elements: LayoutElement[];
};

export type LayoutDocument = {
  cardId: string;
  width: number;
  height: number;
  pages: PageLayout[];
  elements: LayoutElement[];
  warnings: string[];
};

export type ObjectiveRecognitionQuestion = {
  questionNumber: number;
  selectedOptions: string[];
  confidence: number;
  optionScores?: Record<string, number>;
};

/** Row-major homographies: original pixels <-> layout millimetres. */
export type RecognitionGeometry = {
  imageWidth: number;
  imageHeight: number;
  imageToLayout: number[];
  layoutToImage: number[];
};

export type ObjectiveRecognitionResult = {
  geometry?: RecognitionGeometry;
  identity?: import("./cardIdentity").CardIdentity;
  status: "ok" | "partial" | "failed" | string;
  cardId?: string;
  imagePath?: string;
  layoutPath?: string;
  pageNumber?: number;
  message?: string;
  studentId?: {
    status: "ok" | "failed" | string;
    value: string | null;
    source?: "recognized" | "inherited" | "not_present";
    digits?: unknown[];
    failures?: unknown[];
  };
  quality?: Record<string, unknown>;
  questions: ObjectiveRecognitionQuestion[];
};

export type ObjectiveQuestionGradeStatus = "correct" | "wrong" | "partial" | "missing_key" | "review";

export type ObjectiveQuestionGrade = {
  questionNumber: number;
  selectedOptions: string[];
  correctOptions: string[];
  score: number;
  maxScore: number;
  confidence: number;
  status: ObjectiveQuestionGradeStatus;
  needsReview: boolean;
  message?: string;
};

export type ObjectiveGradingRow = {
  fileName: string;
  previewUrl?: string;
  studentId: string | null;
  recognitionStatus: string;
  score: number;
  maxScore: number;
  needsReviewCount: number;
  issueCount: number;
  message?: string;
  questions: ObjectiveQuestionGrade[];
  recognition: ObjectiveRecognitionResult;
};

export type ObjectiveGradingBatchResult = {
  batchId: string;
  cardId: string;
  rows: ObjectiveGradingRow[];
};

export type SubjectiveScoreCellRecognition = {
  blockId?: string;
  questionId?: string;
  questionNumber?: SubjectiveQuestionNumber;
  score: number;
  rect?: Rect;
  metrics?: Record<string, unknown>;
  reason?: string;
};

export type SubjectiveRecognitionQuestion = {
  blockId?: string;
  questionId: string;
  questionNumber: SubjectiveQuestionNumber;
  score: number;
  maxScore: number;
  status: "ok" | "invalid" | "review" | string;
  validCells: SubjectiveScoreCellRecognition[];
  invalidCells: SubjectiveScoreCellRecognition[];
  confidence: number;
  message?: string;
};

export type CombinedRecognitionResult = ObjectiveRecognitionResult & {
  subjectiveQuestions: SubjectiveRecognitionQuestion[];
  blockCrops?: RecognitionBlockCrop[];
};

export type RecognitionBlockCrop = {
  blockId: string;
  blockTitle: string;
  blockType: "objective" | "subjective" | string;
  pageNumber: number;
  segmentIndex: number;
  questionNumbers: Array<number | string>;
  rect: Rect;
  path: string;
  widthPx: number;
  heightPx: number;
  dpi: number;
};

export type AnswerBlockCropSourceType = "scan_record" | "twain_scan_record";

export type ReviewImage = { label?: string; id: string; imageUrl: string; pageNumber: number; segmentIndex: number; widthPx: number; heightPx: number };

export type AnswerBlockCrop = {
  reviewImages?: ReviewImage[];
  reviewIssue?: string;
  id: string;
  cardId: string;
  examId?: number | null;
  studentId?: number | null;
  studentNumber?: string | null;
  sourceType: AnswerBlockCropSourceType;
  sourceRecordId: string;
  blockId: string;
  blockTitle: string;
  blockType: "objective" | "subjective" | string;
  pageNumber: number;
  segmentIndex: number;
  questionNumbers: Array<number | string>;
  rect: Rect;
  imageUrl: string;
  widthPx: number;
  heightPx: number;
  dpi: number;
  status?: string;
  score?: number | null;
  maxScore?: number | null;
  /** 本题块是否允许 0.5 小数（来自 block_grading_config，用于打分面板） */
  hasHalfPoint?: number;
  /** Issue #174: 试卷池领取人（null=在池中待领） */
  claimedBy?: number | null;
  /** Issue #174: 领取时间 */
  claimedAt?: string | null;
  /** Issue #174: 累计领取次数（复核轮次参考） */
  claimCount?: number;
  /** 已完成的评分轮数（0=尚待首评）。双评/三评的复核轮次据此判定，见 #312 CR1 */
  reviewRound?: number;
  /** 服务端权威逐题满分契约；仅包含满分大于 0、可实际评分的小题 */
  questionMaxScores?: Record<string, number>;
  /** 当前已落库的逐题得分（尚未正式落库时缺省） */
  questionScores?: Record<string, number>;
  /** 追加式评分历史，保留同一评阅人的改票前版本 */
  scoreBreakdown?: ReviewScoreBreakdownEntry[];
  reviewedAt?: string | null;
  finalScore?: number | null;
  /** 仅当最后一票属于当前阅卷人且仍处于限时改票窗口时提供 */
  amendmentDeadline?: string | null;
};

/** 服务端生成的权威逐题满分契约 */
export type ReviewQuestionContract = {
  questionNumber: number;
  maxScore: number;
};

/** 网上阅卷题块汇总 */
export type ReviewBlockSummary = {
  blockId: string;
  blockTitle: string;
  blockType: string;
  totalCount: number;
  pendingCount: number;
  reviewedCount: number;
  /** 本题块是否含 0.5 小数（v1.9.4） */
  hasHalfPoint: number;
  /** 本题块满分（逐题 max_score 求和，v1.9.4 打分面板用） */
  maxScore: number;
  /** 权威逐题满分；前端逐题录入不得再根据图片或题号自行推断 */
  questions: ReviewQuestionContract[];
};

/** 网上阅卷队列项（含学生姓名） */
export type ReviewBlockCropItem = AnswerBlockCrop & {
  studentName?: string | null;
};

export type ReviewBlockCropsResponse = {
  examId: number;
  rows: ReviewBlockCropItem[];
};

/** Issue #174: 试卷池汇总（含各教师领取/完成情况） */
export type ReviewPoolSummary = {
  examId: number;
  blockId: string;
  totalCount: number;
  /** 池中可领（含待复核/争议待处理且未被领取） */
  inPoolCount: number;
  /** 已领取未提交 */
  claimedCount: number;
  reviewedCount: number;
  disputedCount: number;
  /** 待复核轮次（pending） */
  pendingCount: number;
  /** 当前用户已领取数 */
  myClaimedCount: number;
  /** 当前题块持有量上限（特权阅卷人由路由豁免） */
  claimLimit: number;
  /** 当前教师跨考试/题块的持有量 */
  heldTotalCount: number;
  /** 服务器综合池中数量、题块上限和全局上限给出的可否继续领取 */
  canClaimMore: boolean;
  assignments: Array<{
    teacherId: number;
    teacherName?: string;
    assignedCount: number;
    claimedCount: number;
    reviewedCount: number;
  }>;
};

/** Issue #174: 试卷池条目（含领取人信息） */
export type ReviewPoolEntry = ReviewBlockCropItem & {
  claimedByName?: string | null;
  claimCount: number;
};

export type ReviewScoreBreakdownEntry = {
  round: number;
  reviewerId: number;
  score: number;
  reviewedAt: string;
  questionScores?: Record<string, number>;
};

export type ReviewSubmitScoreInput = {
  questionNumber: number;
  scoreType: "objective" | "subjective" | string;
  score: number;
  maxScore?: number;
};

export type ReviewSubmitResult = {
  ok: true;
  cropId: string;
  status: string;
  totalScore: number;
  disputed?: boolean;
  disputeReason?: string;
  reviewRound?: number;
  finalScore?: number | null;
  /** 分数已提交但排名/赋分重算失败时为 false（前端应提示） */
  rankingsRecalculated?: boolean;
  rankingError?: string;
  /** 赋分是否成功重算（排名成功但赋分失败时区分上报） */
  assignedScoresRecalculated?: boolean;
  assignedScoreError?: string;
  /** 改票成功后新的限时截止时间（ISO） */
  amendmentDeadline?: string;
};

/** 最近已批记录（本人最后一票）——限时改票面板与回看共用 */
export type RecentReviewedCrop = ReviewBlockCropItem & {
  /** 本人最后一次提交的选票 */
  myLastVote: ReviewScoreBreakdownEntry;
  /** 提交时版本号，改票必须原样回传，防止覆盖他人更新 */
  expectedVersion: string;
  /** 限时改票截止时间（ISO）；已过期时为过去时间 */
  amendmentDeadline: string;
  /** 当前是否仍可改票（本人最后一票、未过窗口、卷仍在已批状态） */
  canAmend: boolean;
};

export type SubjectiveQuestionGradeStatus = "ok" | "invalid" | "missing_score_grid";

export type SubjectiveQuestionGrade = {
  questionId: string;
  questionNumber: SubjectiveQuestionNumber;
  score: number;
  maxScore: number;
  status: SubjectiveQuestionGradeStatus;
  needsReview: boolean;
  confidence: number;
  validCells: SubjectiveScoreCellRecognition[];
  invalidCells: SubjectiveScoreCellRecognition[];
  message?: string;
};

export type CombinedGradingRow = ObjectiveGradingRow & {
  inputIndex?: number;
  uploadPayloadUrl?: string;
  objectiveScore: number;
  objectiveMaxScore: number;
  subjectiveScore: number;
  subjectiveMaxScore: number;
  totalScore: number;
  totalMaxScore: number;
  subjectiveQuestions: SubjectiveQuestionGrade[];
  recognition: CombinedRecognitionResult;
};

export type CombinedGradingBatchResult = {
  batchId: string;
  cardVersion?: string;
  cardId: string;
  rows: CombinedGradingRow[];
  persistence?: GradingPersistenceResult;
};

export type GradingPersistenceFailure = {
  fileName: string;
  studentId?: string;
  code: "RECOGNITION_FAILED" | "STUDENT_ID_MISSING" | "STUDENT_NOT_FOUND" | "STUDENT_NOT_IN_EXAM" | "PERSISTENCE_FAILED";
  message: string;
};

export type GradingPersistenceResult = {
  batchId: number;
  status: "done" | "partial" | "error";
  persisted: number;
  failedCount: number;
  failed: GradingPersistenceFailure[];
};

// ── Analysis Types ────────────────────────────────────

export type ScoreSummary = {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  avg: number;
  count: number;
};

export type ScoreTrendPoint = {
  examId: number;
  examName: string;
  subject: string;
  examTime: string;
  gradeAvg: number;
  gradeCount: number;
  classAvg?: number | null;
  classCount?: number;
};

/** 学生个人趋势数据点（含班级/年级均分对比） */
export type StudentTrendPoint = {
  examId: number;
  examName: string;
  subject: string;
  examTime: string;
  totalScore: number;
  classAvg: number;
  gradeAvg: number;
  classSize: number;
  rank: number;
  percentile: number;
  /** 该场满分（建议 3 教师端端点补充，用于得分率）；无法解析时为 null，不虚构 */
  fullScore?: number | null;
  /** 得分率 0-100（totalScore / fullScore）；满分不可解析时为 null */
  scoreRate?: number | null;
};

/** 学科薄弱分析结果 */
export type SubjectWeaknessItem = {
  subject: string;
  examCount: number;
  avgScore: number;
  avgClassAvg: number;
  gapToClass: number;
  bestScore: number;
  worstScore: number;
  /**
   * 最近两场考试的得分率变化方向（issue #345：不再用绝对分判定）。
   * `unknown` = 这两场中有一场解析不出满分，无法比较，界面应显示「—」而不是「稳定」。
   */
  trend: "up" | "down" | "stable" | "unknown";
};

/** 学生个人 AI 分析请求 */
export type StudentAiAnalysisRequest = {
  examId?: number;     // 不传则表示整体分析
  model: string;
  providerId?: number;
};

export type ClassScoreSummary = {
  classId: number;
  className: string;
  gradeName?: string;
  summary: ScoreSummary;
};

export type ExamOverview = {
  /** 考试满分，与参考学生最高得分无关；0 表示缺少满分依据。 */
  fullScore: number;
  /** 已阅人数（当前版本等同 gradedCount，因无独立“注册学生”表；后续迭代可对接学籍名册） */
  totalStudents: number;
  gradedCount: number;
  avgScore: number;
  maxScore: number;
  minScore: number;
  stdDev: number;
  passRate: number;
  excellentRate: number;
  /** 及格线（绝对分），由全局阈值配置 × 满分计算 */
  passScore: number;
  /** 优秀线（绝对分），由全局阈值配置 × 满分计算 */
  excellentScore: number;
  distribution: Array<{ range: string; min: number; max: number; count: number }>;
  scoreSummary: ScoreSummary | null;
  overallScoreSummary: ScoreSummary | null;
  classSummaries: ClassScoreSummary[];
  highErrorQuestionCount: number;
  errorRateBuckets: { low: number; medium: number; high: number };
};

export type ErrorRateLevel = "none" | "low" | "medium" | "high";

export type StudentRankingItem = {
  rank: number;
  studentNumber: string;
  studentName: string;
  totalScore: number;
  objectiveScore: number;
  subjectiveScore: number;
  lowScoreCount: number;
  questionCount: number;
  errorRate: number;
  errorRateLevel: ErrorRateLevel;
};

export type QuestionAnalysisItem = {
  questionNumber: string;
  questionType: string;
  scoreRate: number;
  correctRate: number | null;
  avgScore: number;
  maxScore: number;
  errorCount: number;
  errorRate: number;
  errorRateLevel: ErrorRateLevel;
  totalCount: number;
  /** 难度系数 P（0-1）= 平均得分 / 满分 */
  difficulty: number;
  /** 区分度 D（极端组法，-1~1）= 高分组得分率 - 低分组得分率 */
  discrimination: number;
  /** 关联知识点文本（若已标注） */
  knowledgePoint?: string | null;
};

// ── 逐题选项分析（v29）──────────────────────────────
export type OptionStat = {
  /** 选项标签，如 "A" */
  option: string;
  /** 选择该选项的人次（多选题按人次计） */
  count: number;
  /** 选择率（百分比 0-100，基数为作答人数） */
  rate: number;
  /** 是否属于标准答案 */
  isCorrect: boolean;
};

export type OptionAnalysisQuestion = {
  questionNumber: number;
  /** single / multiple / indefinite（历史数据里出现过 indeterminate 拼写，判定时见 shared/objectiveMode.ts） */
  mode: string;
  optionCount: number;
  maxScore: number;
  answerKey: string[];
  /** 满分率（百分比）；无法判定时为 null */
  correctRate: number | null;
  answeredCount: number;
  unansweredCount: number;
  options: OptionStat[];
};

export type OptionAnalysisResponse = {
  /** false = 该考试阅卷时未记录选项数据（历史考试） */
  hasOptionData: boolean;
  questions: OptionAnalysisQuestion[];
};

// ── 跨班对比（v29）─────────────────────────────────
export type ClassComparisonClassSummary = {
  classId: number;
  className: string;
  gradeName?: string;
  count: number;
  avgScore: number;
  maxScore: number;
  minScore: number;
  median: number;
  stdDev: number;
  passRate: number;
  excellentRate: number;
  /** 难度系数 P（平均分/满分，0-1） */
  difficulty: number;
  /** 区分度 D（极端组法，-1~1） */
  discrimination: number;
  distribution: Array<{ range: string; min: number; max: number; count: number }>;
};

export type ClassComparisonQuestionStat = {
  questionNumber: number;
  /** objective / subjective */
  scoreType: string;
  maxScore: number;
  byClass: Array<{ classId: number; scoreRate: number; correctRate: number | null }>;
};

export type ClassComparisonOptionStat = {
  questionNumber: number;
  answerKey: string[];
  byClass: Array<{ classId: number; options: OptionStat[] }>;
};

export type ClassComparisonResponse = {
  /** 试卷满分（用于雷达图等归一化） */
  fullScore: number;
  classes: ClassComparisonClassSummary[];
  questionStats: ClassComparisonQuestionStat[];
  /** 仅当 includeOptions=1 且有选项数据时返回 */
  optionStats?: ClassComparisonOptionStat[];
};

// ── 知识点弱点 + 阈值配置（v29）────────────────────
export type KnowledgeSeverity = "common_weak" | "weak" | "ok";

export type KnowledgeWeaknessItem = {
  point_text: string;
  question_numbers: string;
  avg_rate: number;
  /** 知识点难度系数 P（0-1）= 得分率 / 100（#176） */
  difficulty?: number;
  /** 知识点区分度 D（极端组法，逐题 D 均值，#176） */
  discrimination?: number;
  student_count: number;
  total_questions: number;
  severity: KnowledgeSeverity;
  coverage_rate: number;
};

export type AnalysisThresholds = {
  passRate: number;
  excellentRate: number;
  segmentSize: number;
  errorTiers: [number, number, number];
  /** 主观题低分判定比例（0-1）：得分 < 该题满分 × 此比例 记为低分，默认 0.5 */
  subjectiveLowScoreRatio: number;
};

/** 考试模式（#178 双权限模式）：quiz=晨测（全量权限），formal=大考（精细权限，默认） */
export type ExamMode = "quiz" | "formal";

export const EXAM_MODES: ReadonlyArray<ExamMode> = ["quiz", "formal"];

export const EXAM_MODE_LABELS: Record<ExamMode, string> = {
  quiz: "晨测",
  formal: "大考"
};

export type ExamRecord = {
  id: number;
  name: string;
  card_id: string | null;
  grade_id: number | null;
  class_id: number | null;
  subject: string | null;
  start_time: string | null;
  end_time: string | null;
  status: string;
  assigned_formula: string | null;
  /** 考试日期：答题卡 exam_date，缺省回退到创建日期（YYYY-MM-DD，日历视图/考试选择用） */
  exam_date?: string | null;
  /** 考试模式（#178），缺省视为 formal */
  exam_mode?: ExamMode;
  /** 成绩公布状态（v41/v42）：0=未公布 1=已公布 2=已撤回；缺省视为 0 */
  score_published?: number;
  /** 原卷/答案解析可见性（v54）：0=不向学生展示 1=成绩公布后可查看；缺省视为 0 */
  show_original_paper?: number;
  /** 正确答案展示模式（v66）：text=逐题文字答案 file=答案原文件直发；缺省视为 text */
  answer_key_mode?: AnswerKeyMode;
  created_at: string;
};

export type AiModelOption = {
  id: string;
  provider: string;
  label: string;
  available: boolean;
  thinking?: boolean;
};

export type AiProviderConfig = {
  id: number;
  name: string;
  providerType: string;       // openai / deepseek / haqimi / gemini
  baseUrl: string;
  apiKey: string;
  models: string[] | null;    // null=自动获取
  isActive: boolean;
};

export type AiAnalysisStatus = {
  available: boolean;
  reason?: string;
  defaultModel: string | null;
  models: AiModelOption[];
  providers: AiProviderConfig[];  // v1.4.0 多服务商
};

export type AiAnalysisQuestionAction = {
  questionNumber: string;
  reason: string;
  action: string;
};

export type AiAnalysisReport = {
  overallJudgement: string;
  distributionInsight: string;
  weakPoints: string[];
  reviewRisks: string[];
  teachingSuggestions: string[];
  nextActions: string[];
  questionActions: AiAnalysisQuestionAction[];
  caveats: string[];
};

export type AiAnalysisToolCall = {
  name: string;
  arguments: Record<string, unknown>;
  summary: string;
};

export type AiAnalysisResponse = {
  generatedAt: string;
  model: string;
  report: AiAnalysisReport;
  toolCalls: AiAnalysisToolCall[];
};

// ============================================================
// 成绩分析优化清单 第 2-4 批新增类型
// ============================================================

// ── 建议 4：临界生（踩线生）名单 ──────────────────────
export type BorderlineLineKind = "pass" | "excellent" | "custom" | "percent";

export interface BorderlineStudentItem {
  rank: number;
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  classId: number | null;
  totalScore: number;
  /** 阈值线绝对值 */
  line: number;
  /** |totalScore - line| */
  distance: number;
  /** totalScore - line（负 = 线下） */
  distanceAbove: number;
  /** "below" | "above" */
  side: "below" | "above";
}

export interface BorderlineResponse {
  examId: number;
  lineKind: BorderlineLineKind;
  lineLabel: string;
  line: number;
  margin: number;
  fullScore: number;
  items: BorderlineStudentItem[];
}

// ── 建议 7：偏科预警 ─────────────────────────────────
export interface SubjectZScore {
  examId: number;
  subject: string;
  score: number;
  gradeAvg: number;
  gradeStd: number;
  z: number;
  /** 相对个人整体水平的落差：本场 Z − 本人跨科平均 Z（Issue #264） */
  relativeZ: number;
}

export interface SubjectDeviationItem {
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  subjects: SubjectZScore[];
  /** 本人跨科平均 Z（个人整体水平基线） */
  ownMeanZ: number;
  /** 最弱科目相对个人的落差（相对 Z，越负越偏科；Issue #264 前为裸年级 Z） */
  lowestZ: number;
  /** 最低相对 Z 对应科目名 */
  lowestSubject: string;
  /** 是否触发预警（最弱科相对个人基线 < -threshold） */
  flagged: boolean;
}

export interface SubjectDeviationResponse {
  examIds: number[];
  threshold: number;
  items: SubjectDeviationItem[];
}

// ── 建议 10：班级知识点掌握对比 ──────────────────────
export interface ClassKnowledgeStat {
  classId: number;
  className: string;
}

export interface ClassKnowledgePointStat {
  knowledgePoint: string;
  byClass: Array<{ classId: number; scoreRate: number | null; questionCount: number }>;
}

export interface ClassKnowledgeResponse {
  examId: number;
  knowledgePoints: string[];
  classes: ClassKnowledgeStat[];
  matrix: ClassKnowledgePointStat[];
  /** 已标注知识点题目覆盖率 0-100 */
  coverageRate: number;
  /** 无知识点标注时为空列表 */
  empty: boolean;
}

// ── 建议 11：错题本导出行 ────────────────────────────
export interface WrongQuestionRow {
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  totalScore: number;
  wrongCount: number;
  questionNumber: number;
  maxScore: number;
  score: number;
  scoreRate: number;
}

// ── 建议 14：年级间同类考试对比 ──────────────────────
export interface ComparableExamItem {
  examId: number;
  examName: string;
  gradeName: string | null;
  examDate: string | null;
  gradedCount: number;
  avgScore: number;
  stdDev: number;
  difficulty: number;
  discrimination: number;
  fullScore: number;
}

export interface ComparableResponse {
  cardId: string | null;
  cardTitle: string;
  currentExamId: number;
  exams: ComparableExamItem[];
}

// ── 建议 15：学科命题质量趋势 ────────────────────────
export interface SubjectQualityPoint {
  examId: number;
  examName: string;
  examDate: string | null;
  difficulty: number;
  discrimination: number;
  avgScore: number;
  fullScore: number;
  gradedCount: number;
}

export interface SubjectQualityResponse {
  subject: string;
  points: SubjectQualityPoint[];
}

// ── 建议 5：AI 学情分析异步任务化 ────────────────────
export type AiJobState = "queued" | "running" | "done" | "error";

export interface AiJobCreateResponse {
  jobId: number;
  status: AiJobState;
}

export interface AiJobPollResponse {
  id: number;
  examId?: number | null;
  groupId?: number | null;
  classId?: number | null;
  status: AiJobState;
  result?: AiAnalysisResponse | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── 建议 8：知识点半自动标注 ──────────────────────────
export interface KnowledgeSuggestionItem {
  questionNumber: number;
  /** 可用的题干/注释文本（用于展示） */
  source: string;
  /** 匹配到的候选知识点 */
  matched: string[];
}

export interface KnowledgeSuggestResponse {
  cardId: string | null;
  subject: string | null;
  suggestions: KnowledgeSuggestionItem[];
}

// ============================================================
// v1.4.0 新增类型：成绩查看改造
// ============================================================

/** 赋分公式类型 */
export type AssignedFormulaType = "proportional" | "linear" | "custom";

/** 赋分公式参数 */
export interface AssignedFormulaParams {
  minIn?: number;
  maxIn?: number;
  minOut?: number;
  maxOut?: number;
  a?: number;          // linear: 系数
  b?: number;          // linear: 常数
  expression?: string; // custom: 表达式
}

/** 赋分公式配置 */
export interface AssignedFormula {
  type: AssignedFormulaType;
  params: AssignedFormulaParams;
  enabled: boolean;
}

/** 成绩显示模式 */
export type ScoreDisplayMode = "deviation" | "zscore" | "percentile";

/** 成绩表格行 */
export interface ScoreTableRow {
  rank: number;
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  classId: number | null;
  gradeName?: string | null;
  totalScore: number;
  assignedScore: number | null;
  gradeRank: number;
  classRank: number;
  rankChange: number | null;       // null=无上次考试
  prevRank: number | null;
  prevExamName: string | null;
  displayValue: number | null;     // 偏差值/Z值/百分位
  objectiveScore: number;
  subjectiveScore: number;
  needsReview: boolean;            // 需要复核
}

/** 成绩表响应 */
export interface ScoreTableResponse {
  examId: number;
  examName: string;
  subject: string;
  examDate: string | null;
  classId: number | undefined;
  displayMode: ScoreDisplayMode;
  hasAssignedScore: boolean;
  rows: ScoreTableRow[];
  totalCount: number;
}

/** 上次考试对比 */
export interface PreviousExamComparison {
  prevExamId: number | null;
  prevExamName: string | null;
  prevAvgScore: number | null;
  /** 上届无成绩或满分未知时不可用。 */
  prevPassRate: number | null;
  /** 绝对均分差（分）。仅作参考展示，不用于进退步判定（issue #345）。 */
  avgScoreChange: number | null;
  /** 均分得分率变化（百分点）。任一届满分不可解析时为 null。 */
  avgScoreRateChange: number | null;
  /** 任一届无成绩或满分未知时不可用。 */
  passRateChange: number | null;
}

/** 学期内学科汇总 */
export interface SemesterSubjectSummary {
  subject: string;
  examCount: number;
  avgScore: number;
  /** 该学科各场考试得分率的均值；任一场满分不可解析时为 null。 */
  avgScoreRate: number | null;
  bestScore: number;
  avgClassGap: number;
}

/** 单个学期成绩汇总 */
export interface SemesterSummary {
  label: string;
  startDate: string;
  endDate: string;
  examCount: number;
  avgScore: number;
  /** 本学期各场考试得分率的均值；任一场满分不可解析时为 null。 */
  avgScoreRate: number | null;
  subjects: SemesterSubjectSummary[];
}

/** 同一学科在本学期与上学期的得分率对比（进退步判定的唯一依据） */
export interface SemesterSubjectComparison {
  subject: string;
  /** 两侧任一缺满分即为 null */
  currentScoreRate: number | null;
  previousScoreRate: number | null;
  /** 得分率变化（百分点）；不可判定时为 null */
  scoreRateChange: number | null;
  direction: "up" | "down" | "stable" | "unknown";
}

/** 学生本学期 vs 上学期对比 */
export interface StudentSemesterComparison {
  current: SemesterSummary | null;
  previous: SemesterSummary | null;
  /** 绝对均分差（分）：展示用，判定不用（issue #345）。 */
  avgScoreChange: number | null;
  /** 学期均分得分率变化（百分点）；任一学期缺满分时为 null。 */
  avgScoreRateChange: number | null;
  improvedSubjects: string[];
  declinedSubjects: string[];
  subjectComparisons: SemesterSubjectComparison[];
}

/** 考试筛选列表项（考试选择页用） */
export interface ExamFilterItem {
  id: number;
  name: string;
  subject: string | null;
  grade_id: number | null;
  grade_name: string | null;
  exam_date: string | null;
  status: string;
  /** 0=未公布 1=已公布 2=已撤回；分析页据此优先显示「已公布」，避免与考试管理页状态不一致 */
  score_published: number;
  graded_count: number;
  avg_score: number;
  has_assigned_score: number;
}

export type CrossExamTotalMode = "week" | "selected" | "group";
export type CrossExamAttendanceMode = "all" | "full";

export interface CrossExamGroup {
  id: number;
  name: string;
  source: "cross-manual" | "week";
  startDate: string | null;
  endDate: string | null;
  /** 关联年级（周晨测包按年级分组时写入） */
  gradeId: number | null;
  examIds: number[];
  exams: ExamFilterItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CrossExamTotalRequest {
  mode: CrossExamTotalMode;
  examIds?: number[];
  groupId?: number;
  startDate?: string;
  endDate?: string;
  gradeId?: number;
  classId?: number;
  subject?: string;
  attendanceMode?: CrossExamAttendanceMode;
}

export interface CrossExamTotalExam {
  id: number;
  name: string;
  subject: string | null;
  gradeName: string | null;
  examDate: string | null;
  fullScore: number;
  gradedCount: number;
  avgScore: number | null;
}

export interface CrossExamScoreCell {
  examId: number;
  score: number | null;
  absent: boolean;
}

export interface CrossExamTotalRow {
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  classId: number | null;
  gradeName: string | null;
  totalScore: number;
  totalFullScore: number;
  scoreRate: number | null;
  attendedCount: number;
  absentCount: number;
  gradeRank: number;
  classRank: number;
  scores: CrossExamScoreCell[];
}

export interface CrossExamClassSummary {
  classId: number | null;
  className: string;
  gradeName: string | null;
  count: number;
  avgScore: number;
  maxScore: number;
  minScore: number;
}

export interface CrossExamTotalResponse {
  mode: CrossExamTotalMode;
  group: CrossExamGroup | null;
  exams: CrossExamTotalExam[];
  rows: CrossExamTotalRow[];
  classSummaries: CrossExamClassSummary[];
  summary: {
    examCount: number;
    studentCount: number;
    totalFullScore: number;
    avgTotalScore: number;
    maxTotalScore: number;
    minTotalScore: number;
    fullAttendanceCount: number;
  };
}

// ============================================================
// 每周考试审计（首页板块）
// ============================================================

/** 每周考试审计 —— 周切换选项 */
export interface WeeklyAuditWeekOption {
  /** 周一日期 YYYY-MM-DD */
  weekStart: string;
  /** 周日日期 YYYY-MM-DD */
  weekEnd: string;
  /** 如「2026年第34周」 */
  label: string;
  /** 如「08-17 ~ 08-23」 */
  rangeLabel: string;
  /** 报告是否已发布（已过发布时刻且本周考试全部完成） */
  published: boolean;
  /** 发布时刻（该周周六 08:00，本地时间 ISO 字符串） */
  publishAt: string;
  /** 发布时刻文案，如「2026-08-22 08:00」 */
  publishAtLabel: string;
  /** 到点但尚未完成的考试名（发布顺延原因） */
  pendingExamNames: string[];
}

/** 每周考试审计 —— 某周某年级的周晨测包 */
export interface WeeklyAuditGradeInfo {
  gradeId: number;
  gradeName: string;
  /** 自动创建的考试组 id（source='week'） */
  groupId: number;
  /** 组内晨测场次（有出分） */
  examCount: number;
}

/** 每周考试审计 —— 薄弱题目/知识点 */
export interface WeeklyAuditWeakPoint {
  examId: number;
  examName: string;
  subject: string;
  questionNumber: string;
  /** 得分率（0-100） */
  scoreRate: number;
  knowledgePoint: string | null;
}

/** 每周考试审计 —— 班级摘要行 */
export interface WeeklyAuditClassSummary {
  classId: number | null;
  className: string;
  /** 参评人数 */
  count: number;
  /** 平均得分率（0-100） */
  avgScoreRate: number;
  /** 缺考人次 */
  absentCount: number;
}

/** 每周考试审计 —— 单周单年级汇总 */
export interface WeeklyAuditSummary {
  weekStart: string;
  weekEnd: string;
  weekLabel: string;
  gradeId: number | null;
  gradeName: string | null;
  groupId: number | null;
  /** 晨测场次 */
  examCount: number;
  /** 参评人数（至少一场有成绩的学生数） */
  participantCount: number;
  /** 平均得分率（0-100） */
  avgScoreRate: number;
  /** 出勤人次 */
  attendedCount: number;
  /** 全勤人数 */
  fullAttendanceCount: number;
  /** 覆盖工作日数 */
  coverageDays: number;
  /** 统计基准工作日数（周一~周五 = 5） */
  coverageTargetDays: number;
  classSummaries: WeeklyAuditClassSummary[];
  /** 得分率最低 Top 5 薄弱题 */
  weakPoints: WeeklyAuditWeakPoint[];
  /** 较上周变化（无上周数据时为 null） */
  vsLastWeek: {
    avgScoreRateChange: number | null;
    participantChange: number | null;
    examCountChange: number | null;
  } | null;
}

/** GET /api/weekly-audit/summary 响应 */
export interface WeeklyAuditResponse {
  /** 近 5 周选项（本周 + 最近 4 周） */
  weeks: WeeklyAuditWeekOption[];
  /** 当前周的年级列表（按年级排序） */
  grades: WeeklyAuditGradeInfo[];
  /** 当前选中周 + 年级的汇总（空周为 null） */
  active: WeeklyAuditSummary | null;
}

/** 导出列定义 */
export interface ExportColumnMeta {
  id: string;
  label: string;
  category: "basic" | "ranking" | "score" | "questions" | "other";
}

/** 导出模板（存入数据库） */
export interface ExportTemplate {
  id: number;
  slot: number;
  name: string;
  columns: string[];
  sideTableN: number;
  gapCols: number;
}

/** 导出配置请求（传给后端） */
export interface ExportConfigRequest {
  examId: number;
  classId?: number;
  columns: string[];
  sideTableN: number;
  gapCols: number;
}

// ============================================================
// v1.4.8 新增类型：大考组
// ============================================================

/** 大考组 */
export interface ExamGroup {
  id: number;
  name: string;
  description: string | null;
  grade_id: number | null;
  grade_name?: string | null;
  tag: string | null;
  status: "active" | "archived";
  is_official: number;
  total_score_mode: "raw" | "assigned";
  only_full_participants: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

/** 大考组成员（含汇总信息） */
export interface ExamGroupMember {
  id: number;
  examId: number;
  examName: string;
  subject: string | null;
  sortOrder: number;
  /** 文理分科科目归属：common 共同 / arts 文科 / science 理科（Issue #177） */
  trackType: string;
  examDate: string | null;
  status: string;
  gradedCount: number;
  avgScore: number;
  hasAssignedScore: number;
}

/** 大考组详情 */
export interface ExamGroupDetail extends ExamGroup {
  members: ExamGroupMember[];
  /** examId -> trackType 映射（Issue #177） */
  memberTracks?: Record<string, string>;
}

/** 大考创建/更新请求 */
export interface ExamGroupRequest {
  name: string;
  description?: string;
  grade_id?: number | null;
  memberTracks?: Record<string, string>;
  tag?: string;
  is_official?: number;
  total_score_mode?: "raw" | "assigned";
  only_full_participants?: number;
  examIds?: number[];
}

/** 大考概览 - 各科参数 */
export interface GroupSubjectSummary {
  examId: number;
  examName: string;
  subject: string;
  /** 文理分科科目归属：common 共同 / arts 文科 / science 理科（Issue #177） */
  trackType?: string;
  gradedCount: number;
  avgScore: number;
  maxScore: number;
  minScore: number;
  stdDev: number;
  passRate: number;
  excellentRate: number;
  fullScore: number;
  hasAssignedScore: boolean;
  /** 难度系数 P（0-1） */
  difficulty?: number;
  /** 区分度 D（极端组法） */
  discrimination?: number;
}

/** 大考概览 */
export interface GroupOverview {
  groupId: number;
  groupName: string;
  /** 当前文理筛选：all / arts / science（Issue #177） */
  track?: string;
  totalParticipants: number;
  fullParticipants: number;
  subjects: GroupSubjectSummary[];
  /** 大考整体难度系数 P */
  difficulty?: number;
  /** 大考整体区分度 D */
  discrimination?: number;
}

/** 大考排名行 - 每科成绩 */
export interface GroupSubjectScore {
  examId: number;
  subject: string;
  totalScore: number;
  assignedScore: number | null;
  gradeRank: number;
  classRank: number;
  objectiveScore: number;
  subjectiveScore: number;
}

/** 大考排名行 */
export interface GroupRankingRow {
  studentId: number;
  studentNumber: string;
  studentName: string;
  className: string;
  classId: number | null;
  gradeName: string | null;
  totalRawScore: number;       // 原始分总分
  totalAssignedScore: number;  // 赋分总分
  totalGradeRank: number;
  totalClassRank: number;
  subjectCount: number;        // 参加了多少科
  isFullParticipant: boolean;  // 是否全科参加
  subjects: GroupSubjectScore[];
}

/** 大考排名响应 */
export interface GroupRankingResponse {
  totalScoreMode: "raw" | "assigned";
  groupId: number;
  groupName: string;
  totalStudents: number;
  displayColumns: string[];    // 科目顺序
  rows: GroupRankingRow[];
}

/** 大考筛选列表项 */
export interface ExamGroupFilterItem {
  id: number;
  name: string;
  description: string | null;
  tag: string | null;
  grade_id: number | null;
  grade_name: string | null;
  status: string;
  member_count: number;
  has_results: number;
  created_at: string;
}

/** 单科导出增强字段 */
export interface ExamSubScoreExport {
  objectiveSubScores: Array<{ questionNumber: number; score: number; maxScore: number }>;
  subjectiveSubScores: Array<{ questionNumber: number; score: number; maxScore: number }>;
}

/** 用户设置 */
export interface UserSettings {
  scoreDisplayMode: ScoreDisplayMode;
  reviewConfidenceThreshold: number;
}

// ── 成绩天梯系统 ──

/** 排名趋势方向 */
export type RankTrend = "up" | "down" | "same" | "new";

/** 天梯单行（默认前十条目；截断线不切开同分并列，故可能多于十条） */
export interface LadderRow {
  rank: number;
  studentId: number;
  /** 本人标记：客户端只拿到榜单子集，无法自行判断哪一条是自己 */
  isCurrentUser?: boolean;
  studentNumber: string;
  studentName: string;
  className: string;
  classId: number | null;
  gradeName: string | null;
  totalScore: number;
  assignedScore?: number | null;
  classRank: number;
  rankTrend: RankTrend;
  rankChange: number | null;        // 正=进步，负=退步，null=无对比
  prevRank: number | null;
  percentile: number;
  /** 大考组/跨考场景的科目明细 */
  subjectScores?: Array<{
    examId?: number;
    examName: string;
    subject: string;
    score: number;
    rank: number;
  }>;
}

/** 天梯 API 响应 */
export interface LadderResponse {
  scope: "single" | "group" | "cross";
  scopeName: string;
  studentCount: number;
  myRank: number | null;            // 当前学生在全量中的排名
  myScore: number | null;           // 当前学生的总分
  rows: LadderRow[];                // 默认前十；截断处同分并列者一并返回
}

// ============================================================
// v1.9.0 新增类型：网上阅卷系统重构
// ============================================================

/** 阅卷模式 */
export type ReviewMode = 1 | 2 | 3;

/** 分数取整方式 */
export type RoundingMode = "none" | "ceil" | "floor" | "round" | "half";

/** 题块级阅卷设置 */
export interface BlockGradingConfig {
  id: number;
  examId: number;
  blockId: string;
  disputeThreshold: number;
  rounding: RoundingMode;
  arbitratorId: number | null;
  reviewMode: ReviewMode;
  /** 本题块是否允许 0.5 小数打分（按 block 粒度） */
  hasHalfPoint: number;
  /** 未设仲裁人时是否自动按工作量均衡再分配（1=开，0=关） */
  autoReassignNoArb: number;
  /** 工作量均衡阈值：已分配本题块教师「最多-最少份数差」上限 */
  workloadBalanceThreshold: number;
  /** 题块评分模式：block_total=题块合计分（#187 默认），per_question=逐题输入（#186） */
  scoringMode: string;
  /** 题块总分拆分策略：proportional=按小题满分比例，equal=均分 */
  scoreDistribution: string;
  /** 仲裁人姓名（服务端联表返回，仅用于展示；未指定仲裁人时为空） */
  arbitratorName?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 阅卷任务分配 */
export interface ReviewAssignment {
  id: number;
  examId: number;
  blockId: string;
  teacherId: number;
  teacherName?: string;
  studentCount: number;
  assignedStudentIds: number[];
  /** 1=自动再分配追加的份数（工作量均衡），0=初始分配 */
  autoAssigned: number;
  createdAt: string;
}

/** 阅卷会话（断点续批） */
export interface ReviewSession {
  id: number;
  teacherId: number;
  examId: number;
  blockId: string;
  currentIndex: number;
  positionJson: Record<string, unknown> | null;
  /** 题块总分草稿为数字；逐题模式以 cropId -> questionNumber -> 原始输入字符串保存 */
  draftScores: Record<string, number | string | Record<string, string>> | null;
  updatedAt: string;
}

/** 阅卷批注 */
export interface ReviewAnnotation {
  id: string;
  cropId: string;
  reviewerId: number;
  reviewerName?: string;
  type: "text" | "drawing";
  dataJson: Record<string, unknown>;
  createdAt: string;
}

/** 阅卷溯源 - 单轮评分 */
export interface ReviewRoundDetail {
  round: number;
  reviewerId: number;
  reviewerName: string;
  score: number;
  reviewedAt: string;
}

/** 阅卷溯源 - 学生一条记录 */
export interface ReviewTraceItem {
  cropId: string;
  studentId: number;
  studentName: string;
  studentNumber: string;
  blockId: string;
  blockTitle: string;
  rounds: ReviewRoundDetail[];
  finalScore: number | null;
  resolvedBy: string | null;
  status: string;
}

// ============================================================
// 难度系数 / 区分度 / 总体分析（成绩分析增强）
// ============================================================

/** 难度与区分度档位（复用 stats.ThresholdBand 形状） */
export type DifficultyBand = ThresholdBand;
export type DiscriminationBand = ThresholdBand;

/** 大考概览各科补充 P/D */
export interface GroupSubjectMetric extends GroupSubjectSummary {
  difficulty?: number;
  discrimination?: number;
  /** 该科内部一致性信度（KR-20/α，样本不足为 null） */
  reliability?: number | null;
  /** 该科变异系数（std/mean，均值≤0 为 null） */
  cv?: number | null;
}

/** 普通考试整体难度/区分度指标 */
export interface ExamMetrics {
  difficulty: number;
  discrimination: number;
  fullScore: number;
  avgScore: number;
  gradedCount: number;
  /** 内部一致性信度（KR-20/α，样本不足为 null） */
  reliability: number | null;
  /** 变异系数（std/mean，均值≤0 为 null） */
  cv: number | null;
}

/** 大考整体 + 逐科难度/区分度指标 */
export interface GroupMetrics {
  difficulty: number;
  discrimination: number;
  totalFullScore: number;
  totalAvg: number;
  memberCount: number;
  /** 大考参与人数（小样本判断用） */
  participantCount: number;
  /** 大考总体信度：以各科总分为题目的 Cronbach α（科目<2 或样本不足为 null） */
  reliability: number | null;
  /** 大考总体变异系数（std/mean，均值≤0 为 null） */
  cv: number | null;
  subjects: GroupSubjectMetric[];
}

/** 总体分析分布结果（单科/总分/各班） */
export interface DistributionResult {
  /** 维度：subject=单科分布，total=大考总分分布，class=某班分布 */
  scope: "subject" | "total" | "class";
  /** 维度标识（如 classId 或 "total"） */
  scopeId: string;
  label: string;
  fullScore: number;
  /** 实际分桶段长；为限制桶数，可能大于配置的段长。 */
  segmentSize: number;
  bins: HistogramBin[];
  mean: number;
  stdDev: number;
  normality: NormalityResult;
  difficulty: number;
  discrimination: number;
  sampleSize: number;
  /** 赋分是否可用（只读已落库 assigned_score） */
  assignedAvailable: boolean;
  /** 赋分分布（若可用） */
  assignedBins?: HistogramBin[];
  /** Q-Q 图数据点（样本值 vs 理论正态分位），用于正态性可视化 */
  qq?: QQPoint[];
}

/** 逐题下钻 - 单个学生得分 */
export interface QuestionStudentScore {
  studentId: number;
  studentNumber: string;
  name: string;
  className: string | null;
  score: number;
  maxScore: number;
  scoreRate: number;
  /** 是否满分 */
  isFull: boolean;
  /** 关联知识点文本（若已标注） */
  knowledgePoint?: string | null;
}

/** 大考逐题分析响应（含整体与逐科） */
export interface GroupQuestionAnalysisResponse {
  overall: { difficulty: number; discrimination: number; sampleSize: number };
  subjects: Array<{
    examId: number;
    subject: string;
    examName: string;
    fullScore: number;
    avgScore: number;
    difficulty: number;
    discrimination: number;
    /** 该科参与人数（小样本判断用） */
    sampleSize: number;
    questions: QuestionAnalysisItem[];
  }>;
}

/** 大考班级对比响应 */
export interface GroupClassComparisonResponse {
  /** 0 means at least one included exam has no known full score. */
  fullScore: number;
  classes: Array<{
    classId: number;
    className: string;
    gradeName?: string;
    count: number;
    avgScore: number;
    maxScore: number;
    minScore: number;
    median: number;
    stdDev: number;
    passRate: number;
    excellentRate: number;
    distribution: HistogramBin[];
  }>;
  /** 逐科 × 班级的均分/得分率对比 */
  subjectClassSummaries: Array<{
    examId: number;
    fullScore: number;
    subject: string;
    byClass: Array<{ classId: number; avgScore: number; scoreRate: number }>;
  }>;
}


/** 争议卷条目 */
export interface DisputeItem {
  reviewImages?: ReviewImage[];
  reviewIssue?: string;
  questionNumbers: number[];
  cropId: string;
  studentId: number;
  studentName: string;
  studentNumber: string;
  blockId: string;
  blockTitle: string;
  scores: Array<{ reviewerName: string; score: number }>;
  scoreDiff: number;
  threshold: number;
  status: "pending" | "arbitrated" | "shelved";
  arbitratorName: string | null;
}

/** 考试阅卷设置 */
export interface ExamReviewSettings {
  reviewMode: ReviewMode;
  enabled: boolean;
}

/** 教师可选题块 */
export interface TeacherBlockAssignment {
  blockId: string;
  blockTitle: string;
  blockType: string;
  totalCount: number;
  assignedToMe: number;
  remainingForMe: number;
  isSelected: boolean;
  questions: Array<{ number: number; score: number }>;
  /** assigned=按逐生分配统计进度；pool=无逐生分配，按试卷池剩余可领份数统计 */
  assignMode?: "assigned" | "pool";
  /** 是否允许进入阅卷（特权阅卷人始终可处理任意题块） */
  canEnter?: boolean;
  /** 试卷池中当前可领取份数（自由领卷模式） */
  claimableCount?: number;
  /** 本人当前已领取未提交份数 */
  heldCount?: number;
  /** 当前身份是否不受题块范围与配额限制（管理员 / 学年主任） */
  privileged?: boolean;
}

/** 首页仪表盘数据 */
export interface DashboardData {
  hasUnfinishedGrading: boolean;
  unfinishedTask: {
    examId: number;
    examName: string;
    blockTitle: string;
    progress: { done: number; total: number };
  } | null;
  latestScanExam: {
    examId: number;
    examName: string;
    subject: string;
    scannedAt: string;
  } | null;
  latestReleasedExam: {
    examId: number;
    examName: string;
    subject: string;
    releasedAt: string;
  } | null;
  stats: {
    totalExams: number;
    activeGradingExams: number;
    completedExams: number;
  };
}

/** 仲裁人候选项 */
export interface ArbitratorCandidate {
  id: number;
  name: string;
  subject: string | null;
  isAssignedTeacher: boolean;
}

/** 批量配置更新请求 */
export interface BatchGradingConfigUpdate {
  examId: number;
  blockIds: string[];
  disputeThreshold?: number;
  rounding?: RoundingMode;
  arbitratorId?: number | null;
}

/** 阅卷进度统计 */
export interface ReviewProgress {
  blockId: string;
  blockTitle: string;
  total: number;
  done: number;
  percentage: number;
}
