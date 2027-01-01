import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Route, Routes, Navigate, useBlocker, useLocation, useNavigate } from "react-router-dom";
import { MODE_PATH, pathToMode } from "./modeRoutes";
import { WorkspaceProvider, type WorkspaceValue, type PdfWarningState } from "./WorkspaceContext";
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronLeft,
  ClipboardCheck,
  ClipboardList,
  Download,
  ExternalLink,
  FileDown,
  FolderOpen,
  ImagePlus,
  Layers,
  ListPlus,
  Menu,
  Moon,
  Plus,
  Redo2,
  Save,
  Search,
  Settings,
  Undo2,
  UserCog,
  BookOpen,
  Home,
  SquarePen,
  Sun,
  Users,
  AlertTriangle,
  X,
  ArrowLeft,
} from "lucide-react";
import { useAuth } from "./auth/AuthContext";
import { apiUrl, authFetch, fetchJson, mediaUrl, ticketedMediaUrl, urlWithToken } from "./auth/api";
import { cn } from "./lib/utils";
import { useSkinPreferenceWriter } from "./lib/skinSync";
import { skinPatchDecision } from "./lib/skinPatchGuard";
import { PROMO_SITE_URL } from "./lib/external-links";
import { PERMISSIONS } from "./auth/types";
import { LoginPage } from "./components/LoginPage";
import { AccountMenu } from "./components/AccountMenu";
import { DEFAULT_SKIN, SKIN_CHOSEN_KEY } from "./components/SkinSwitcher";
import { BeianFooter } from "./components/BeianFooter";
import { NotFound } from "./components/NotFound";
import { NewCardModal, type NewCardFormData } from "./components/NewCardModal";
import { PdfExportDialog } from "./components/PdfExportDialog";
import { AssignedFormulaModal } from "./components/AssignedFormulaModal";
import { CreateExamGroupModal } from "./components/CreateExamGroupModal";
import { GroupExportModal } from "./components/GroupExportModal";
import { HomeRoutePage } from "./pages/HomeRoutePage";
import {
  AppShell,
  AppMain,
  AppContentRow,
  AppContent,
  AppRail,
  AppRailBrand,
  AppRailNav,
  AppRailGroupLabel,
  AppRailItem,
  AppRailFooter,
  PageHeader,
  StatusBar,
  StatusItem,
  StatusSpacer,
  SaveStatus,
  Button,
  Badge,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBody,
  Spinner,
  TooltipProvider,
  Toaster,
  Card,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  EmptyState,
  Checkbox,
  type SaveState,
} from "./components/ui/v2";

// 路由级懒加载（dev 首屏性能）：登录后首屏只需 HomeRoutePage，
// 其余模式页面按需加载，将 chart.js / react-markdown 等重依赖隔离出首屏模块图。
const DesignPage = lazy(() => import("./pages/DesignPage").then((m) => ({ default: m.DesignPage })));
const ExamManagePage = lazy(() => import("./pages/ExamManagePage").then((m) => ({ default: m.ExamManagePage })));
const AnalysisRoutePage = lazy(() => import("./pages/AnalysisRoutePage").then((m) => ({ default: m.AnalysisRoutePage })));
const ScoresRoutePage = lazy(() => import("./pages/ScoresRoutePage").then((m) => ({ default: m.ScoresRoutePage })));
const AccountRoutePage = lazy(() => import("./pages/AccountRoutePage").then((m) => ({ default: m.AccountRoutePage })));
const AccountSettingsPage = lazy(() => import("./pages/AccountSettingsPage").then((m) => ({ default: m.AccountSettingsPage })));
const SponsorRoutePage = lazy(() => import("./pages/InfoRoutePages").then((m) => ({ default: m.SponsorRoutePage })));
const PermissionsRoutePage = lazy(() => import("./pages/InfoRoutePages").then((m) => ({ default: m.PermissionsRoutePage })));
const GuideRoutePage = lazy(() => import("./pages/InfoRoutePages").then((m) => ({ default: m.GuideRoutePage })));
const GlobalSettingsRoutePage = lazy(() => import("./pages/GlobalSettingsRoutePage").then((m) => ({ default: m.GlobalSettingsRoutePage })));
const AdminConsoleRoutePage = lazy(() => import("./pages/AdminConsoleRoutePage").then((m) => ({ default: m.AdminConsoleRoutePage })));
const GradePanel = lazy(() => import("./components/GradePanel").then((m) => ({ default: m.GradePanel })));
const PaperUploadPanel = lazy(() => import("./components/PaperUploadPanel").then((m) => ({ default: m.PaperUploadPanel })));

// 懒加载路由切换时的居中加载指示（与 loading 态文案一致）
const routeFallback = (
  <div className="flex min-h-[40vh] items-center justify-center gap-2 text-muted-foreground">
    <Spinner size={18} />
    <span className="text-sm">正在加载...</span>
  </div>
);
import type {
  AnswerCard,
  BlankLabelStyle,
  BodyBlock,
  CardSummary,
  CombinedGradingBatchResult,
  LayoutDocument,
  ObjectiveBlock,
  ObjectiveMode,
  ObjectiveOptionLayout,
  PageRenderBlock,
  BlankItem,
  SubjectiveBlock,
  SubjectiveBlockKind,
  SubjectiveKind,
  SubjectiveQuestion,
  SubjectiveStyle
} from "../../../shared/types";
import {
  normalizeObjectiveAnswerKey,
  normalizeObjectiveQuestions,
  objectiveBlockTotalScore,
  objectiveQuestionDefinitions,
  objectiveQuestionNumbers,
  optionLabelsForQuestion
} from "../../../shared/grading";
import {
  subjectiveBlockTotalScore,
  validateCardScores
} from "../../../shared/cardScoreValidation";
import { buildLayout } from "../../../shared/layout";
import { gradingVersion } from "../../../shared/cardVersion";
import { createBlockId } from "../../../shared/defaultCard";
import { formatBlankLabel } from "../../../shared/blankLabels";
import {
  getProjectXVariantConfig,
  type ProjectXAppMode,
  type ProjectXVariantConfig
} from "../../../shared/appVariant";
import { ScanPreviewModal, type ScanPage } from "./components/ScanPreviewModal";
import { ImportCardModal, type ImportCardFormData } from "./components/ImportCardModal";
import type {
  ExamRecord,
} from "../../../shared/types";
import {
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
  isAutoBlockTitle,
  buildAutoBlockTitle,
  toChineseBlockIndex,
  defaultBlankQuestion
} from "./cardModel";



type CardDeleteConflict = {
  cardId: string;
  cardTitle: string;
  referencedExamCount: number;
  referencedExamNames: string[];
  deleteReferencedExams: boolean;
};

type ExamDeleteTarget = {
  exams: ExamRecord[];
  deleteLinkedCards: boolean;
};

type GroupDeleteTarget = {
  groupId: number;
  groupName: string;
  memberCount: number;
  deleteExams: boolean;
};

type AutoSaveState = "idle" | "dirty" | "saving" | "saved" | "error";

// 导出 PDF 前把待存改动收敛掉的最多轮数（安全 R45）。正常一轮就够；只有在「保存期间用户又改了」
// 时才需要第二轮。有界是为了避免用户持续敲键时无限重试。
const EXPORT_SETTLE_ATTEMPTS = 3;









type AppMode = ProjectXAppMode;

type GradingProgress = {
  active: boolean;
  finished: number;
  total: number;
};

type GradingProgressEvent = {
  type: "start" | "progress" | "done" | "error";
  batchId: string;
  finished: number;
  total: number;
};

function defaultModeForUser(
  hasPermission: (perm: string) => boolean,
  variantConfig: ProjectXVariantConfig
): AppMode {
  const canOpenMode = (mode: AppMode): boolean => {
    if (!variantConfig.allowedModes.includes(mode)) return false;
    if (mode === "home") return true;
    if (mode === "scores") return hasPermission(PERMISSIONS.SCORE_READ);
    if (mode === "design") return hasPermission(PERMISSIONS.CARD_READ);
    if (mode === "exam-manage") return hasPermission(PERMISSIONS.EXAM_WRITE);
    if (mode === "analysis") return hasPermission(PERMISSIONS.EXAM_READ);
    if (mode === "account") return hasPermission(PERMISSIONS.USER_MANAGE);
    return false;
  };

  if (canOpenMode(variantConfig.defaultMode)) return variantConfig.defaultMode;
  return variantConfig.allowedModes.find(canOpenMode) ?? variantConfig.defaultMode;
}

const directoryInputProps = {
  webkitdirectory: "",
  directory: ""
} as Record<string, string>;

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|bmp|webp|tiff?)$/i.test(file.name);
}


function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value : [];
}











const DESIGN_HISTORY_LIMIT = 80;

function App() {
  const { user, loading, hasPermission, persona, teacherRoleOverride, patchUserLocal, refreshUser, isStudent } = useAuth();
  // 皮肤偏好回写（R49）：成功要更新本地权威快照，失败要以服务端为准。
  const writeSkinPreference = useSkinPreferenceWriter();
  // v1.6.0: 运行时 persona 替换 compile-time VITE_PROJECTX_VARIANT
  const appVariant = useMemo(
    () => getProjectXVariantConfig(persona),
    [persona]
  );
  const [cards, setCards] = useState<CardSummary[]>([]);
  const [card, setCard] = useState<AnswerCard | null>(null);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [designScreen, setDesignScreen] = useState<"select" | "editor">("select");
  const [mode, setMode] = useState<AppMode>(pathToMode(window.location.pathname) ?? "home");
  const navigate = useNavigate();
  const location = useLocation();
  const modeInitialized = useRef(false);
  // URL ↔ mode 同步（Phase 2 网页化）：深链/刷新/浏览器前进后退均保持当前页
  // 权限校验在 canOpenMode 声明后统一执行，避免学生端通过教师深链进入页面。

  // 阶段 2.5：离开「设计」页且存在未保存更改时，拦截导航并弹确认（需数据路由支持）
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      mode === "design" &&
      autoSaveState === "dirty" &&
      currentLocation.pathname !== nextLocation.pathname
  );
  const showTabBar = (user as any)?.show_tab_bar === 1;
  const [selectedExamId, setSelectedExamId] = useState<number | null>(null);
  const [gradingPanel, setGradingPanel] = useState<{ examId: number; blockId: string } | null>(null);
  const previousModeRef = useRef<AppMode>("home");
  const latestCardRef = useRef<AnswerCard | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const editRevisionRef = useRef(0);
  const savedRevisionRef = useRef(0);
  type GradingBaseline = {
    version: string;
    objectiveSignatures: Map<number, string>;
    subjectiveSignature: string;
  };
  // 上一次落库的判分基线（按卡隔离）：答题卡答案/分值变化落库时识别受影响题号并提示重算（见 persistCardSnapshot）
  const savedGradingBaselineRef = useRef<Map<string, GradingBaseline>>(new Map());
  // 待确认状态由基线不推进表达即可（变化在后续手动保存时仍可测出），无需另设标记集合。
  const [saveImpact, setSaveImpact] = useState<{
    cardId: string;
    revision: number;
    exams: ExamRecord[];
    allLinkedExamIds: number[];
    changedObjectiveQuestions: number[];
    removedObjectiveQuestions: number[];
    subjectiveChanged: boolean;
    nextBaseline: GradingBaseline;
  } | null>(null);
  const saveImpactOpenRef = useRef(false);
  saveImpactOpenRef.current = saveImpact !== null;
  const [regradingImpact, setRegradingImpact] = useState(false);
  const [saveImpactResult, setSaveImpactResult] = useState<{ tone: "success" | "warning" | "error"; message: string } | null>(null);

  function buildGradingBaseline(source: AnswerCard) {
    const objectiveSignatures = new Map<number, string>();
    const subjectiveEntries: Array<{ id: string; number: unknown; score: number }> = [];
    for (const block of source.bodyBlocks) {
      if (block.type === "objective") {
        for (const def of objectiveQuestionDefinitions(block)) {
          objectiveSignatures.set(def.questionNumber, JSON.stringify({
            mode: def.mode,
            optionCount: def.optionCount,
            score: def.score,
            answerKey: def.answerKey ?? [],
            scoringRule: def.scoringRule ?? null,
          }));
        }
      } else if (block.type === "subjective") {
        for (const q of block.questions) {
          subjectiveEntries.push({ id: q.id, number: q.number, score: q.score });
        }
      }
    }
    return {
      version: gradingVersion(source),
      objectiveSignatures,
      subjectiveSignature: JSON.stringify(subjectiveEntries),
    };
  }
  const designHistoryRef = useRef<AnswerCard[]>([]);
  const designFutureRef = useRef<AnswerCard[]>([]);
  const [designHistoryVersion, setDesignHistoryVersion] = useState(0);
  const [gradingFiles, setGradingFiles] = useState<File[]>([]);
  const [gradingExamId, setGradingExamId] = useState<string>("");
  const [cardOverride, setCardOverride] = useState(false);  // 阅卷时是否手动覆盖答题卡
  const [gradingResult, setGradingResult] = useState<CombinedGradingBatchResult | null>(null);
  const [gradingProgress, setGradingProgress] = useState<GradingProgress>({ active: false, finished: 0, total: 0 });
  const [status, setStatus] = useState("准备就绪");
  const [isBusy, setIsBusy] = useState(false);
  // v1.9.4: 原卷两开关提升为纯全局，由管理员在「全局设置」统一控制；全平台遵从。
  const [globalPaper, setGlobalPaper] = useState<{ requireOriginalPaper: number; highlightMissingPaper: number }>({
    requireOriginalPaper: 1,
    highlightMissingPaper: 1,
  });
  const [autoSaveState, setAutoSaveState] = useState<AutoSaveState>("idle");
  const gradingProgressSourceRef = useRef<EventSource | null>(null);
  // Note: Scanner has been split into a separate build (ScannerApp.tsx).
  // Web mode never renders ScannerPanel; the "扫描仪录入" button is removed.
  const [analysisExamId, setAnalysisExamId] = useState<number | null>(null);
  const [analysisClassId, setAnalysisClassId] = useState<string>("");
  const [analysisClasses, setAnalysisClasses] = useState<Array<{ classId: number; className: string }>>([]);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [exams, setExams] = useState<ExamRecord[]>([]);
  const [examListRefreshKey, setExamListRefreshKey] = useState(0);
  // Exam groups
  const [examGroups, setExamGroups] = useState<Array<{ id: number; name: string; tag: string | null; grade_name: string | null; member_count: number; has_results: number; created_at: string }>>([]);
  const [showCreateExam, setShowCreateExam] = useState(false);
  const [showImportCardModal, setShowImportCardModal] = useState(false);
  const [importCardData, setImportCardData] = useState<{ card?: { title?: string; subject?: string; subjectLabel?: string; examDate?: string } } | null>(null);
  const [newExamName, setNewExamName] = useState("");
  const [newExamSubject, setNewExamSubject] = useState("");
  const [newExamCardId, setNewExamCardId] = useState("");
  const [selectedExamIds, setSelectedExamIds] = useState<Set<number>>(new Set());
  // Exam groups
  const [examManageMode, setExamManageMode] = useState<"single" | "group">("single");
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [analysisGroupId, setAnalysisGroupId] = useState<number | null>(null);
  const [showGroupExport, setShowGroupExport] = useState(false);
  const [analysisTab, setAnalysisTab] = useState<"select" | "view" | "trend" | "detail">("select");
  const [selectedAnalysisExamId, setSelectedAnalysisExamId] = useState<number | null>(null);
  const [showNewCardModal, setShowNewCardModal] = useState(false);
  const [showPaperPanel, setShowPaperPanel] = useState(false);
  const [paperPanelCardId, setPaperPanelCardId] = useState<string | null>(null);
  const [cardDeleteConflict, setCardDeleteConflict] = useState<CardDeleteConflict | null>(null);
  const [examDeleteTarget, setExamDeleteTarget] = useState<ExamDeleteTarget | null>(null);
  const [groupDeleteTarget, setGroupDeleteTarget] = useState<GroupDeleteTarget | null>(null);
  const [assignedFormulaExamId, setAssignedFormulaExamId] = useState<number | null>(null);
  const [showBg, setShowBg] = useState(0); // opacity 0~1, 0=关闭
  const [paperPreviewOpen, setPaperPreviewOpen] = useState<string | null>(null);
  const [paperZoom, setPaperZoom] = useState(1);
  const [exportCheck, setExportCheck] = useState<PdfWarningState | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      return (localStorage.getItem("projectx-theme") as "light" | "dark") || "light";
    } catch {
      return "light";
    }
  });
  // v37: 服务端账号级明暗方案（users.color_scheme）。读取后存此状态，
  // 供「明暗变更 → PATCH 回写」effect 做差异判断，避免挂载期无谓写入。
  const [serverColorScheme, setServerColorScheme] = useState<string | null>(null);
  // v2.1.0: 皮肤 = 风格维度（与明暗正交）。'flat'=明澈 Flat 2.0（默认），
  // 未来新增皮肤在 tokens.css 加 [data-skin="xxx"] 覆盖块 + SkinSwitcher 注册表登记。
  const [skin, setSkin] = useState<string>(() => {
    try {
      return localStorage.getItem("projectx-skin") || DEFAULT_SKIN;
    } catch {
      return DEFAULT_SKIN;
    }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try { return localStorage.getItem("projectx-rail-collapsed") === "true"; } catch { return false; }
  });
  const [railExpandedOnHover, setRailExpandedOnHover] = useState(false);
  const [railAutoExpand, setRailAutoExpand] = useState(() => {
    // v2.1.0: 自动展开默认关闭（仅显式开启过才为 true），避免鼠标扫过侧栏边缘即展开的干扰
    try { return localStorage.getItem("projectx-rail-auto-expand") === "true"; } catch { return false; }
  });
  const railCollapseTimerRef = useRef<number | null>(null);
  const railExpandTimerRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("projectx-rail-collapsed");
      if (saved !== null) setRailCollapsed(saved === "true");
    } catch { /* ignore storage failures */ }
  }, []);

  useEffect(() => {
    try { localStorage.setItem("projectx-rail-collapsed", String(railCollapsed)); } catch { /* ignore storage failures */ }
  }, [railCollapsed]);

  useEffect(() => {
    const syncRailSetting = (event: Event) => {
      const value = (event as CustomEvent<boolean>).detail;
      if (typeof value === "boolean") setRailAutoExpand(value);
    };
    window.addEventListener("projectx:rail-auto-expand", syncRailSetting);
    return () => window.removeEventListener("projectx:rail-auto-expand", syncRailSetting);
  }, []);
  const effectiveRailCollapsed = railCollapsed && !railExpandedOnHover;

  useEffect(() => () => {
    if (railCollapseTimerRef.current !== null) window.clearTimeout(railCollapseTimerRef.current);
    if (railExpandTimerRef.current !== null) window.clearTimeout(railExpandTimerRef.current);
  }, []);

  const layout = useMemo<LayoutDocument | null>(() => (card ? buildLayout(card) : null), [card]);
  const autoSaveLabel =
    autoSaveState === "dirty"
      ? "有未保存更改"
      : autoSaveState === "saving"
        ? "正在自动保存"
        : autoSaveState === "saved"
          ? "已自动保存"
          : autoSaveState === "error"
            ? "自动保存失败"
            : "";

  const variantAllows = useCallback(
    (modeName: AppMode) => appVariant.allowedModes.includes(modeName),
    [appVariant]
  );

  // 扫描 TAB：需要 variant 允许扫描 + grading 权限 + 本地有扫描硬件
  const canDesign = variantAllows("design") && hasPermission(PERMISSIONS.CARD_READ);
  const canManageExams = variantAllows("exam-manage") && hasPermission(PERMISSIONS.EXAM_WRITE);
  const canGrade = hasPermission(PERMISSIONS.GRADE_READ);
  const canAnalyze = variantAllows("analysis") && hasPermission(PERMISSIONS.EXAM_READ);
  const canWriteExam = hasPermission(PERMISSIONS.EXAM_WRITE);
  const canViewScores = variantAllows("scores") && hasPermission(PERMISSIONS.SCORE_READ);
  const canManageAccounts = variantAllows("account") && hasPermission(PERMISSIONS.USER_MANAGE);
  const canManageGlobal = variantAllows("global-settings") && hasPermission(PERMISSIONS.SYSTEM_MANAGE);
  const canOpenMode = useCallback(
    (candidate: AppMode) => {
      // 信息页不在 allowedModes 主导航内，按路由守卫同样的规则放行：
      // guide/sponsor 与 home 同门槛（非学生端），permissions 与 account 同门槛（账号管理权限）。
      if (candidate === "guide" || candidate === "sponsor") return appVariant.id !== "student";
      if (candidate === "permissions") return canManageAccounts;
      if (!appVariant.allowedModes.includes(candidate)) return false;
      if (candidate === "home") return appVariant.id !== "student";
      if (candidate === "scores") return appVariant.id === "student" || hasPermission(PERMISSIONS.SCORE_READ);
      if (candidate === "design") return canDesign;
      if (candidate === "exam-manage") return canManageExams;
      if (candidate === "analysis") return canAnalyze;
      if (candidate === "account") return canManageAccounts;
      if (candidate === "account-settings") return true;
      if (candidate === "global-settings") return canManageGlobal;
      if (candidate === "admin-console") return canManageGlobal;
      return false;
    },
    [appVariant.allowedModes, appVariant.id, hasPermission, canDesign, canManageExams, canAnalyze, canManageAccounts, canManageGlobal],
  );
  const fallbackMode = appVariant.id === "student" ? "scores" : "home";
  // 设计器已固定为「画廊 → 编辑器」两步流程，不能再叠加旧的全局答题卡侧栏。
  const showCardSidebar = false;
  const showScoresTab = canViewScores;

  // ── 移动端底部导航配置 ──
  const mobileNavItems = useMemo(() => {
    type NavItem = {
      id: AppMode;
      icon: ReactElement;
      label: string;
      shortLabel: string;
      onEnter?: () => void | Promise<void>;
    };
    const items: NavItem[] = [];
    if (canOpenMode("home")) {
      items.push({ id: "home", icon: <Home size={22} />, label: "首页", shortLabel: "首页" });
    }
    if (canDesign) {
      items.push({ id: "design", icon: <SquarePen size={22} />, label: "答题卡设计", shortLabel: "设计" });
    }
    if (canManageExams) {
      items.push({ id: "exam-manage", icon: <ClipboardList size={22} />, label: "考试管理", shortLabel: "考试", onEnter: async () => { await loadExams(); await loadExamGroups(); } });
    }
    if (canAnalyze) {
      items.push({ id: "analysis", icon: <BarChart3 size={22} />, label: "成绩分析", shortLabel: "分析", onEnter: loadExams });
    }
    if (showScoresTab) {
      items.push({ id: "scores", icon: <BarChart3 size={22} />, label: "我的成绩", shortLabel: "成绩" });
    }
    if (canManageAccounts) {
      items.push({ id: "account", icon: <Users size={22} />, label: "账号管理", shortLabel: "账号" });
    }
    // 移动端最多5个Tab
    return items.slice(0, 5);
  }, [canOpenMode, canDesign, canManageExams, canAnalyze, showScoresTab, canManageAccounts, loadExams, loadExamGroups]);

  useEffect(() => {
    latestCardRef.current = card;
  }, [card]);

  // v1.9.4: 拉取全局原卷标志（认证即可读），驱动导出拦截/自动弹窗/侧边栏高亮
  useEffect(() => {
    if (!user?.id || user.passwordChangeRequired) return;
    let active = true;
    void fetchJson<{ ok: boolean; data: { requireOriginalPaper: number; highlightMissingPaper: number } }>(
      "/api/system-settings/public"
    ).then((result) => {
      if (active && result.ok && result.data) setGlobalPaper(result.data);
    }).catch(() => {});
    return () => { active = false; };
  }, [user?.id, user?.passwordChangeRequired]);

  useEffect(() => {
    if (!user) return;
    const fromUrl = pathToMode(location.pathname);
    const nextMode = fromUrl && canOpenMode(fromUrl) ? fromUrl : fallbackMode;
    if (mode !== nextMode) setMode(nextMode);
    if (!fromUrl || !canOpenMode(fromUrl)) {
      navigate(MODE_PATH[fallbackMode], { replace: true });
    }
    modeInitialized.current = true;
  }, [user?.id, location.pathname, mode, canOpenMode, fallbackMode, navigate]);

  useEffect(() => {
    const flushOnHide = () => {
      if (document.visibilityState === "hidden") {
        saveCurrentCardBestEffort();
      }
    };
    const flushOnPageHide = () => saveCurrentCardBestEffort();
    window.addEventListener("pagehide", flushOnPageHide);
    document.addEventListener("visibilitychange", flushOnHide);
    window.addEventListener("beforeunload", flushOnPageHide);
    return () => {
      clearAutoSaveTimer();
      window.removeEventListener("pagehide", flushOnPageHide);
      document.removeEventListener("visibilitychange", flushOnHide);
      window.removeEventListener("beforeunload", flushOnPageHide);
    };
  }, []);

  useEffect(() => {
    if (!user || (!canDesign && !canGrade)) return;
    void refreshCards(canDesign);
  }, [user?.id, canDesign, canGrade]);

  // 加载用户设置（背景图、明暗方案等）
  useEffect(() => {
    if (!user) return;
    // 学生账号网页端始终无背景图，不采用账号里保存的透明度。
    if (isStudent) setShowBg(0);
    fetchJson<{ backgroundOpacity: number; colorScheme?: string; uiStyle?: string }>("/api/users/me/settings")
      .then((s) => {
        if (!s) return;
        if (!isStudent) setShowBg(s.backgroundOpacity ?? 0);
        setServerColorScheme(s.colorScheme ?? null);
        // v37: 明暗方案账号级持久化 —— 仅当用户从未在本机显式选择过（无 localStorage 覆盖）时，
        // 采用服务端 colorScheme；否则沿用本机偏好（保留 localStorage 回退，设备级优先）。
        // 本机一旦切换即触发下方「明暗变更→PATCH」回写，账号值随之更新（跨设备可恢复）。
        if (s.colorScheme && !localStorage.getItem("projectx-theme")) {
          setTheme(s.colorScheme === "dark" ? "dark" : "light");
        }
      })
      .catch(() => {});
  }, [user?.id, isStudent]);

  // v2.1.0: 登录后皮肤偏好同步（v2.3.0 语义：账号为权威，本会话显式选择优先）：
  // - sessionStorage 有「会话内显式选择」标记（登录页/设置页切换过皮肤，含默认值）
  //   → 本地优先，由下方「皮肤变更→PATCH」effect 同步到账号（登录页选择登录后保留）；
  // - 无标记（未显式选择过）→ 应用账号 themeSkin（换设备恢复账号偏好；
  //   老账号 theme_skin='flat' 保持 flat，不被新默认覆盖）。
  // 注：登录响应/me 的 theme_skin 已由 AuthContext 归一化为 themeSkin，此处不再兼容 snake_case。
  useEffect(() => {
    if (!user) return;
    const serverSkin = user.themeSkin || DEFAULT_SKIN;
    let chosen: string | null = null;
    try { chosen = sessionStorage.getItem(SKIN_CHOSEN_KEY); } catch { /* ignore */ }
    if (chosen) {
      setSkin(chosen);
    } else {
      setSkin(serverSkin);
    }
  }, [user?.id, user?.themeSkin]);

  // v2.1.0: 皮肤变更 → 同步到账号（已登录时）。fire-and-forget，离线/失败静默。
  // 评审 P2：Web 端缺了扫描端那道 skinPatchDecision 护栏。登录瞬态里「按账号偏好初始化」
  // 与「变更即回写」两条 effect 在同一轮中先后执行，闭包里的 skin 还是本机残留值——
  // 本机与账号皮肤不同 initialization 正要覆盖的那个值时，回写 effect 先把它 PATCH 回账号，
  // patchUserLocal 又把账号快照改成它，两条 effect 交替、PATCH 一发接一发。
  // 现在首见某个 user.id 的那一轮按「同步落定值」判定，不信任陈旧闭包 skin（与扫描端同一口径）。
  const skinPatchPrevUserRef = useRef<string | number | null>(null);
  useEffect(() => {
    const userId = user?.id ?? null;
    const serverSkin = user?.themeSkin || DEFAULT_SKIN;
    let chosen: string | null = null;
    try { chosen = sessionStorage.getItem(SKIN_CHOSEN_KEY); } catch { /* ignore */ }
    const decision = skinPatchDecision(skinPatchPrevUserRef.current, userId, skin, serverSkin, chosen);
    skinPatchPrevUserRef.current = decision.nextPrevUserId;
    if (!decision.patch) return;
    // R49：PATCH 成功后把值写回本地用户快照，A→B→A 才不会被「与登录快照相同」的判断跳过；
    // 失败则 refresh，避免本地与账号长期背离。
    void writeSkinPreference(
      skin,
      (applied) => patchUserLocal({ themeSkin: applied }),
      () => { void refreshUser(); }
    );
  }, [skin, user?.id, user?.themeSkin, writeSkinPreference, patchUserLocal, refreshUser]);

  // v37: 明暗变更 → 同步到账号（与皮肤同步对称）。仅在与服务端读取值不一致时写入；
  // fire-and-forget，离线/失败静默。账号值更新后，theme_change_events 审计与
  // 控制台「明暗（color_scheme）分布」统计自动恢复真实。
  useEffect(() => {
    if (!user) return;
    if (serverColorScheme !== null && theme === serverColorScheme) return;
    void fetchJson("/api/users/me/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ colorScheme: theme }),
    })
      .then(() => setServerColorScheme(theme))
      .catch(() => { /* 明暗偏好同步失败不打扰用户 */ });
  }, [theme, user?.id, serverColorScheme]);

  // 背景图：body::after 半透明浮层 (pointer-events:none 不挡交互)
  // 学生账号登录后始终关闭，忽略历史透明度，避免换账号后沿用上一会话的浮层。
  const backgroundOpacity = isStudent ? 0 : showBg;
  useEffect(() => {
    if (backgroundOpacity > 0) {
      document.documentElement.style.setProperty("--bg-opacity", String(backgroundOpacity));
      document.body.classList.add("has-bg-image");
    } else {
      document.documentElement.style.setProperty("--bg-opacity", "0");
      document.body.classList.remove("has-bg-image");
    }
    return () => {
      document.body.classList.remove("has-bg-image");
    };
  }, [backgroundOpacity]);

  // 日间/夜间模式切换
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("projectx-theme", theme);
    } catch {
      /* private browsing / storage disabled */
    }
  }, [theme]);

  // 皮肤（风格维度）同步：始终落盘 + 设 data-skin（默认皮肤 paper-edge 的 CSS 覆盖块
  // 依赖 data-skin 属性；「显式选择」语义由 SkinSwitcher 记 sessionStorage，
  // 登录同步 effect 据此区分显式选择与默认值落盘）。
  useEffect(() => {
    document.documentElement.dataset.skin = skin;
    try { localStorage.setItem("projectx-skin", skin); } catch { /* private browsing / storage disabled */ }
  }, [skin]);

  useEffect(() => {
    return () => {
      gradingProgressSourceRef.current?.close();
    };
  }, []);

  // 全局 ESC 返回上一级 (v1.4.7)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // 检查是否有输入框聚焦，跳过（让用户正常退出输入）
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      // 检查是否有弹层打开（弹层自行处理 ESC）：
      //  · [data-state="open"] 的 dialog/alertdialog —— v2 Dialog/Sheet（Radix 自带 ESC 关闭）
      // P5：App.tsx 内的旧 .modal-overlay/.modal-backdrop 已换成 v2 Dialog，
      // 必须同时识别 Radix 弹层，否则 ESC 会穿透到全局返回逻辑。
      if (
        document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
      ) return;

      // 成绩分析子页 → 返回考试选择
      if (mode === "analysis" && analysisTab !== "select") {
        setSelectedAnalysisExamId(null);
        setAnalysisTab("select");
        return;
      }
      // 赞助/使用说明 → 返回上一模式（同步 URL）
      if (mode === "sponsor" || mode === "guide" || mode === "permissions") {
        navigate(MODE_PATH[previousModeRef.current] ?? "/home");
        return;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, analysisTab]);

  // 进入阅卷模式时预加载考试列表
  useEffect(() => {
    if (mode === "exam-manage" && exams.length === 0) {
      loadExams();
    }
  }, [mode, exams.length]);

  // 制卡器内直接新建/导入答题卡时也要有考试列表可选，不能只在考试管理页加载。
  // loadExams 每次渲染都是新引用，且失败时会持续更新 state；不设一次性标记就会在
  // 暂无考试或请求失败时无限重发 GET /api/exams。
  const cardModalExamLoadRef = useRef(false);
  useEffect(() => {
    if (!showNewCardModal && !showImportCardModal) {
      cardModalExamLoadRef.current = false;
      return;
    }
    if (exams.length > 0 || cardModalExamLoadRef.current) return;
    cardModalExamLoadRef.current = true;
    void loadExams();
  }, [showNewCardModal, showImportCardModal, exams.length]);

  function clearAutoSaveTimer() {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }

  function acceptSavedCard(nextCard: AnswerCard | null, state: AutoSaveState = "idle") {
    clearAutoSaveTimer();
    if (nextCard) autoNameBlocks(nextCard);
    designHistoryRef.current = [];
    designFutureRef.current = [];
    setDesignHistoryVersion((version) => version + 1);
    editRevisionRef.current += 1;
    savedRevisionRef.current = editRevisionRef.current;
    if (nextCard) savedGradingBaselineRef.current.set(nextCard.id, buildGradingBaseline(nextCard));
    latestCardRef.current = nextCard;
    setCard(nextCard);
    setAutoSaveState(nextCard ? state : "idle");
  }

  function syncDesignHistory() {
    setDesignHistoryVersion((version) => version + 1);
  }

  function recordDesignSnapshot(snapshot: AnswerCard) {
    designHistoryRef.current = [...designHistoryRef.current.slice(-(DESIGN_HISTORY_LIMIT - 1)), cloneCard(snapshot)];
    designFutureRef.current = [];
    syncDesignHistory();
  }

  function applyDesignSnapshot(snapshot: AnswerCard) {
    const current = latestCardRef.current ?? card;
    if (!current || current.id !== snapshot.id) return;
    const restored = cloneCard(snapshot);
    // Undo/redo 恢复内容，但保留当前服务器版本；下一次自动保存会带回新 revision。
    restored.revision = current.revision;
    autoNameBlocks(restored);
    editRevisionRef.current += 1;
    latestCardRef.current = restored;
    setCard(restored);
    setSelectedBlockId((selected) =>
      selected && restored.bodyBlocks.some((block) => block.id === selected)
        ? selected
        : restored.bodyBlocks[0]?.id ?? null
    );
    setAutoSaveState("dirty");
    scheduleAutoSave();
  }

  function undoCard() {
    if (!card || isBusy || designHistoryRef.current.length === 0) return;
    const current = cloneCard(latestCardRef.current ?? card);
    const previous = designHistoryRef.current[designHistoryRef.current.length - 1];
    designHistoryRef.current = designHistoryRef.current.slice(0, -1);
    designFutureRef.current = [...designFutureRef.current.slice(-(DESIGN_HISTORY_LIMIT - 1)), current];
    applyDesignSnapshot(previous);
    syncDesignHistory();
  }

  function redoCard() {
    if (!card || isBusy || designFutureRef.current.length === 0) return;
    const current = cloneCard(latestCardRef.current ?? card);
    const next = designFutureRef.current[designFutureRef.current.length - 1];
    designFutureRef.current = designFutureRef.current.slice(0, -1);
    designHistoryRef.current = [...designHistoryRef.current.slice(-(DESIGN_HISTORY_LIMIT - 1)), current];
    applyDesignSnapshot(next);
    syncDesignHistory();
  }

  function scheduleAutoSave() {
    clearAutoSaveTimer();
    if (saveImpactOpenRef.current) return;
    autoSaveTimerRef.current = window.setTimeout(() => {
      if (saveImpactOpenRef.current) return;
      void flushPendingCardSave("auto");
    }, 1200);
  }

  async function persistCardSnapshot(
    snapshot: AnswerCard,
    revision: number,
    source: "auto" | "manual" | "switch" | "pdf" = "manual"
  ): Promise<AnswerCard> {
    const previousBaseline = savedGradingBaselineRef.current.get(snapshot.id) ?? null;
    setAutoSaveState("saving");
    if (source !== "auto") {
      setIsBusy(true);
      setStatus(source === "pdf" ? "正在保存并检查分值..." : "正在保存答题卡...");
    }
    try {
      const saved = await fetchJson<AnswerCard>(`/api/cards/${snapshot.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(snapshot)
      });

      const stillCurrent = latestCardRef.current?.id === snapshot.id;
      const noNewerEdits = editRevisionRef.current === revision;
      if (stillCurrent && noNewerEdits) {
        autoNameBlocks(saved);
        latestCardRef.current = saved;
        savedRevisionRef.current = revision;
        setCard(saved);
        setAutoSaveState("saved");
      } else if (stillCurrent) {
        scheduleAutoSave();
      }

      try {
        await refreshCards();
      } catch {
        // Saving succeeded; a stale sidebar timestamp is less important than preserving edits.
      }

      // 答案/分值（判分规则）变化已落库、且本卡有关联的已有成绩/阅卷期考试时，明确提示
      // 全部关联考试并引导一键重算变动的客观题（保留未改动题目与无关人工改分）。
      const nextBaseline = buildGradingBaseline(saved);
      const gradingChanged = previousBaseline !== null && previousBaseline.version !== nextBaseline.version;
      // 仅当本次手动保存落库时没有更新的未保存编辑才弹窗；否则保留旧基线，待后续最新草稿落库后再完整检测，
      // 防止自动保存提前推进服务端 revision 导致弹窗一键重算 409 并永久丢失本次改动题号。
      let impactFetchFailed = false;
      if (gradingChanged && source === "manual" && stillCurrent && noNewerEdits) {
        try {
          const allExams = asArray<ExamRecord>(await fetchJson<ExamRecord[]>("/api/exams"));
          setExams(allExams);
          // 异步拉取期间用户若已切卡或继续编辑，则不推进基线也不弹出过期 revision 的确认窗。
          if (latestCardRef.current?.id === saved.id && editRevisionRef.current === revision) {
            const allLinked = allExams
              .filter((exam) => exam.card_id === saved.id)
              .sort((a, b) => Number(a.id) - Number(b.id));
            const hasActiveOrGraded = allLinked.some((exam) =>
              exam.status === "grading"
              || exam.status === "closed"
              || exam.status === "active"
              || Number((exam as { graded_count?: number }).graded_count ?? 0) > 0
            );
            if (hasActiveOrGraded && previousBaseline) {
              const changedObjectiveQuestions: number[] = [];
              for (const [qNum, sig] of nextBaseline.objectiveSignatures.entries()) {
                if (previousBaseline.objectiveSignatures.get(qNum) !== sig) changedObjectiveQuestions.push(qNum);
              }
              changedObjectiveQuestions.sort((a, b) => a - b);
              const removedObjectiveQuestions: number[] = [];
              for (const qNum of previousBaseline.objectiveSignatures.keys()) {
                if (!nextBaseline.objectiveSignatures.has(qNum)) removedObjectiveQuestions.push(qNum);
              }
              removedObjectiveQuestions.sort((a, b) => a - b);
              const subjectiveChanged = previousBaseline.subjectiveSignature !== nextBaseline.subjectiveSignature;
              clearAutoSaveTimer();
              setSaveImpactResult(null);
              setSaveImpact({
                cardId: saved.id,
                revision: saved.revision ?? 0,
                // 展示与确认提交保持完全一致：覆盖本次 confirmedExamIds 全部关联考试。
                exams: allLinked,
                allLinkedExamIds: allLinked.map((exam) => Number(exam.id)),
                changedObjectiveQuestions,
                removedObjectiveQuestions,
                subjectiveChanged,
                nextBaseline,
              });
            } else {
              savedGradingBaselineRef.current.set(saved.id, nextBaseline);
            }
          }
        } catch {
          impactFetchFailed = true;
        }
      } else if (!gradingChanged) {
        savedGradingBaselineRef.current.set(saved.id, nextBaseline);
      }

      if (impactFetchFailed) setStatus("已保存，但受影响考试列表获取失败，请再次手动保存查看影响提示");
      else if (source === "auto") setStatus(gradingChanged
        ? "已自动保存。注意：本次修改涉及标准答案或分值，关联已有成绩的考试需在成绩修改中重算，请手动保存时确认受影响考试"
        : "已自动保存");
      else if (source === "pdf") setStatus("已保存，正在检查分值");
      else if (source === "switch") setStatus("已保存当前答题卡");
      else setStatus("已保存，并生成坐标布局数据");
      return saved;
    } catch (err) {
      setAutoSaveState("error");
      const message = err instanceof Error ? err.message : String(err);
      setStatus(source === "auto" ? `自动保存失败：${message}` : `保存失败：${message}`);
      throw err;
    } finally {
      if (source !== "auto") setIsBusy(false);
    }
  }

  async function flushPendingCardSave(
    source: "auto" | "manual" | "switch" | "pdf" = "manual",
    force = false
  ): Promise<AnswerCard | null> {
    clearAutoSaveTimer();
    const snapshot = latestCardRef.current;
    if (!snapshot) return null;
    const revision = editRevisionRef.current;
    if (!force && revision === savedRevisionRef.current) return snapshot;
    return persistCardSnapshot(cloneCard(snapshot), revision, source);
  }

  /**
   * 导出前的收敛：等到「手上这版就是已落库那版」。
   * 一次 PUT 期间用户可能又改了卡，persistCardSnapshot 会再排一次自动保存、却返回上一版，
   * 所以循环复查而不是只 flush 一次（安全 R45）。
   */
  async function settleCardForExport(card: AnswerCard): Promise<AnswerCard | null> {
    let settled = card;
    for (let attempt = 0; attempt < EXPORT_SETTLE_ATTEMPTS; attempt++) {
      if (editRevisionRef.current === savedRevisionRef.current) return settled;
      const next = await flushPendingCardSave("pdf");
      if (!next) return null;
      settled = next;
    }
    if (editRevisionRef.current !== savedRevisionRef.current) {
      setStatus("答题卡还在保存，导出已取消。请稍候几秒再试。");
      return null;
    }
    return settled;
  }

  function saveCurrentCardBestEffort() {
    const snapshot = latestCardRef.current;
    if (!snapshot || editRevisionRef.current === savedRevisionRef.current) return;
    clearAutoSaveTimer();
    const revision = editRevisionRef.current;
    void authFetch(`/api/cards/${snapshot.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snapshot),
      keepalive: true
    }).then(async (response) => {
      if (response.ok && editRevisionRef.current === revision) {
        savedRevisionRef.current = revision;
        setAutoSaveState("saved");
        // 评审 P2：这次 PUT 同样让服务器 revision +1。不接住返回值，本地 card.revision
        // 就停在改动前的版本，回到页面点导出会被自己的版本闸门判成「答题卡已被其他窗口改动」。
        // 页面真在卸载时读不到 body（连接被掐断），这里就什么也不更新——下次 flush 会带回正确版本。
        const saved = await response.json().catch(() => null) as AnswerCard | null;
        if (saved && typeof saved.revision === "number"
          && editRevisionRef.current === revision
          && latestCardRef.current?.id === saved.id) {
          latestCardRef.current = { ...latestCardRef.current!, revision: saved.revision };
          setCard((current) => (current ? { ...current, revision: saved.revision } : current));
        }
      }
    }).catch(() => undefined);
  }

  async function refreshCards(loadFirst = false) {
    const list = asArray<CardSummary>(await fetchJson<CardSummary[]>("/api/cards"));
    setCards(list);
    if (loadFirst && list.length > 0) {
      await loadCard(list[0].id);
    }
  }

  async function createCard(formData: NewCardFormData) {
    try {
      await flushPendingCardSave("switch");
    } catch (err) {
      // 当前卡保存失败时不要继续创建，错误交回弹窗显示；列表刷新不能掩盖原始错误。
      await refreshCards().catch(() => undefined);
      throw new Error(err instanceof Error ? err.message : "当前答题卡保存失败，未创建新卡");
    }
    setIsBusy(true);
    try {
      const created = await fetchJson<AnswerCard>("/api/cards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: formData.subject,
          subjectLabel: formData.subjectLabel,
          title: formData.title,
          examDate: formData.examDate,
          englishListening: formData.englishListening,
          chineseChoicePlacement: formData.chineseChoicePlacement,
          paperSize: formData.paperSize
        })
      });
      acceptSavedCard(created, "saved");
      setSelectedBlockId(created.bodyBlocks[0]?.id ?? null);

      // 处理考试关联
      let statusExtra = "";
      if (formData.examAction === "create") {
        const examName = formData.examName || formData.title;
        try {
          await fetchJson<any>("/api/exams", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            // 评审 P1-2：同步创建考试须带应考范围（年级/班级），后端强制至少其一
            body: JSON.stringify({ name: examName, cardId: created.id, subject: formData.subjectLabel, gradeId: formData.gradeId, classId: formData.classId })
          });
          statusExtra = "，已同步创建考试";
          await loadExams();
        } catch (err: any) {
          statusExtra = `，考试创建失败：${err?.message || "已存在同名考试"}`;
        }
      } else if (formData.examAction === "link" && formData.linkExamId) {
        try {
          await fetchJson(`/api/exams/${formData.linkExamId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cardId: created.id })
          });
          statusExtra = "，已关联到已有考试";
          await loadExams();
        } catch (err: any) {
          statusExtra = `，关联考试失败：${err?.message || "考试不存在"}`;
        }
      }

      setStatus(`已创建答题卡 「${created.title}」 (${created.id})${statusExtra}`);

      // v1.8.0: 自动弹出原卷上传面板（受全局「创建后提示上传原卷」控制）
      if (globalPaper.requireOriginalPaper !== 0) {
        setPaperPanelCardId(created.id);
        setShowPaperPanel(true);
      }
    } finally {
      // 列表刷新失败不能把 isBusy 卡死；新卡已经创建成功时也不该让弹窗误报失败。
      try { await refreshCards(); } catch { /* keep the created card usable */ }
      setIsBusy(false);
    }
  }

  async function loadCard(id: string) {
    if (latestCardRef.current?.id === id) {
      try {
        await flushPendingCardSave("switch");
      } catch {
        // Status is set by the shared save path.
      }
      return;
    }
    try {
      await flushPendingCardSave("switch");
    } catch {
      return;
    }
    setIsBusy(true);
    try {
      const loaded = await fetchJson<AnswerCard>(`/api/cards/${id}`);
      acceptSavedCard(loaded, "saved");
      setSelectedBlockId(loaded.bodyBlocks[0]?.id ?? null);
      setGradingResult(null);
      setStatus(`已载入 ${loaded.title}`);
    } finally {
      setIsBusy(false);
    }
  }

  async function saveCard() {
    if (!card) return;
    try {
      await flushPendingCardSave("manual", true);
    } catch {
      // Status is set by the shared save path.
    }
  }

  async function deleteCard(
    cardId: string,
    options: { unlinkExams?: boolean; deleteReferencedExams?: boolean } = {}
  ): Promise<boolean> {
    setIsBusy(true);
    try {
      const result = await fetchJson<{ ok: boolean; referencedExamCount: number; referencedExamNames: string[] }>(
        `/api/cards/${cardId}`,
        {
          method: "DELETE",
          headers: Object.keys(options).length > 0 ? { "Content-Type": "application/json" } : undefined,
          body: Object.keys(options).length > 0 ? JSON.stringify(options) : undefined
        }
      );
      setStatus(result.referencedExamCount > 0
        ? `已删除答题卡，并处理 ${result.referencedExamCount} 个关联考试`
        : "已删除答题卡");
      if (card?.id === cardId) {
        acceptSavedCard(null);
        setSelectedBlockId(null);
      }
      await refreshCards();
      await loadExams();
      return true;
    } catch (err) {
      const error = err as Error & {
        status?: number;
        referencedExamCount?: number;
        referencedExamNames?: string[];
      };
      if (error.status === 409 && typeof error.referencedExamCount === "number") {
        const target = cards.find((item) => item.id === cardId);
        setCardDeleteConflict({
          cardId,
          cardTitle: target?.title || cardId,
          referencedExamCount: error.referencedExamCount,
          referencedExamNames: Array.isArray(error.referencedExamNames) ? error.referencedExamNames : [],
          deleteReferencedExams: false
        });
        const names = Array.isArray(error.referencedExamNames) && error.referencedExamNames.length > 0
          ? `（${error.referencedExamNames.join("、")}）`
          : "";
        setStatus(`答题卡已被 ${error.referencedExamCount} 个考试引用${names}，请确认处理方式`);
      } else {
        setStatus(`删除失败：${error.message}`);
      }
      return false;
    } finally {
      setIsBusy(false);
    }
  }

  async function deleteExams(target: ExamDeleteTarget): Promise<boolean> {
    setIsBusy(true);
    try {
      const linkedCardIds = Array.from(new Set(target.exams.map((exam) => exam.card_id).filter((id): id is string => Boolean(id))));
      for (const exam of target.exams) {
        await fetchJson(`/api/exams/${exam.id}`, { method: "DELETE" });
      }
      setSelectedExamIds(new Set());
      if (analysisExamId && target.exams.some((exam) => exam.id === analysisExamId)) {
        setAnalysisExamId(null);
      }
      await loadExams();
      if (target.deleteLinkedCards) {
        for (const linkedCardId of linkedCardIds) {
          const deleted = await deleteCard(linkedCardId);
          if (!deleted) return false;
        }
      }
      setStatus(target.deleteLinkedCards
        ? `已删除 ${target.exams.length} 个考试，并删除关联答题卡`
        : target.exams.length > 1 ? `已删除 ${target.exams.length} 个考试` : "已删除考试");
      return true;
    } catch (err) {
      setStatus(`删除考试失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setIsBusy(false);
    }
  }

  async function exportCard(cardId: string) {
    try {
      const a = document.createElement("a");
      // 安全（R30）：下载链接走单次资源票据，不把主会话令牌写进会被历史/日志记录的 URL。
      a.href = await ticketedMediaUrl(`/api/cards/${cardId}/export`);
      a.download = `答题卡_${cardId}.projectx-card.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setStatus("正在导出答题卡...");
    } catch (err) {
      setStatus(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function openPdf(pdfUrl: string) {
    const opened = window.open(pdfUrl, "_blank", "noopener,noreferrer");
    if (!opened) {
      const a = document.createElement("a");
      a.href = pdfUrl;
      a.target = "_blank";
      a.rel = "noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  async function showExportCheck(savedCard: AnswerCard, pdfUrl: string) {
    // Optional metadata must never hold up exporting or invent a completed analysis.
    const pending: PdfWarningState = {
      validation: validateCardScores(savedCard), pdfUrl, cardId: savedCard.id,
    };
    setExportCheck(pending);
    const [info, kp] = await Promise.all([
      fetchJson<{ has_original_paper?: number; filename?: string; mime_type?: string }>(
        '/api/cards/' + savedCard.id + '/paper/info').catch(() => null),
      fetchJson<{ points?: Array<{ question_number: number; points: string[] }> }>(
        '/api/cards/' + savedCard.id + '/knowledge-points').catch(() => null),
    ]);
    setExportCheck(current => current === pending ? {
      ...pending,
      paperInfo: info ? { hasPaper: !!info.has_original_paper, filename: info.filename, mimeType: info.mime_type } : undefined,
      knowledgePoints: kp?.points ?? [],
    } : current);
  }

  function doFinalPdfExport(pdfUrl: string) {
    setExportCheck(null);
    openPdf(pdfUrl);
    setStatus("正在打开 PDF...");
  }

  async function exportPdfForCurrentCard() {
    let savedCard: AnswerCard | null = null;
    try {
      savedCard = await flushPendingCardSave("pdf");
      if (savedCard) savedCard = await settleCardForExport(savedCard);
    } catch {
      return;
    }
    if (!savedCard) return;

    // 安全 R45：PDF 在新标签页打开，服务端版本闸门回 409 时这边接不到，
    // 所以先在本地比一次 revision，不一致就当场说清楚，而不是让用户打开一个渲染失败的空白页。
    const serverCard = await fetchJson<AnswerCard>(`/api/cards/${savedCard.id}`).catch(() => null);
    const localRevision = typeof savedCard.revision === "number" ? savedCard.revision : undefined;
    const serverRevision = typeof serverCard?.revision === "number" ? serverCard.revision : undefined;
    if (localRevision !== undefined && serverRevision !== undefined && localRevision !== serverRevision) {
      setStatus(`答题卡已被其他窗口改动（本地 v${localRevision}，服务器 v${serverRevision}），请重新加载后再导出`);
      return;
    }
    const revision = localRevision ?? serverRevision;

    // 安全（R30）：PDF 地址走单次资源票据（可 await，不必把主令牌放进 URL）。
    const pdfUrl = await ticketedMediaUrl(
      `/api/cards/${savedCard.id}/pdf` + (revision === undefined ? "" : `?v=${revision}`)
    );
    await showExportCheck(savedCard, pdfUrl);
  }

  async function importCard() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setIsBusy(true);
      setStatus("正在读取答题卡...");
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data || data.format !== "projectx-card" || !data.card) {
          setStatus("不支持的文件格式，请使用 .projectx-card.json 导出文件");
          setIsBusy(false);
          return;
        }
        // Show import modal before sending to server
        setImportCardData(data);
        setShowImportCardModal(true);
      } catch (err) {
        setStatus(`导入失败：${err instanceof Error ? err.message : String(err)}`);
        setIsBusy(false);
      }
    };
    input.click();
  }

  async function handleImportConfirm(formData: ImportCardFormData) {
    if (!importCardData) return;
    setShowImportCardModal(false);
    setIsBusy(true);
    setStatus("正在导入答题卡...");
    try {
      const body = {
        ...importCardData,
        overrideTitle: formData.title,
        overrideSubject: formData.subject,
        overrideSubjectLabel: formData.subjectLabel,
        overrideExamDate: formData.examDate,
        examAction: formData.examAction,
        examName: formData.examName,
        linkExamId: formData.linkExamId
      };
      const result = await fetchJson<CardSummary & { createdExamId?: number; duplicateExamName?: string; idConflictMsg?: string }>("/api/cards/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      const msgs: string[] = [`已导入答题卡：${result.title} (${result.id})`];
      if (result.idConflictMsg) msgs.push(result.idConflictMsg);
      if (result.createdExamId) msgs.push(`已创建考试 #${result.createdExamId}`);
      if (result.duplicateExamName) msgs.push(`考试「${result.duplicateExamName}」已存在，跳过创建`);
      setStatus(msgs.join(" · "));
      await refreshCards();
      await loadExams();
      await loadCard(result.id);
    } catch (err) {
      setStatus(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsBusy(false);
      setImportCardData(null);
    }
  }

  async function copyCard(cardId: string): Promise<string | null> {
    if (isBusy) return null;
    setIsBusy(true);
    setStatus("正在复制答题卡...");
    try {
      const exported = await fetchJson<{
        format: "projectx-card";
        version: number;
        card: AnswerCard;
        layout: unknown;
        assets?: Record<string, string>;
      }>(`/api/cards/${encodeURIComponent(cardId)}/export`);
      const baseTitle = `${exported.card.title || cardId} 副本`;
      let lastConflict: unknown;
      for (let sequence = 1; sequence <= 100; sequence += 1) {
        const title = sequence === 1 ? baseTitle : `${baseTitle} ${sequence}`;
        try {
          const copied = await fetchJson<CardSummary>("/api/cards/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              format: exported.format,
              version: exported.version,
              card: exported.card,
              layout: exported.layout,
              assets: exported.assets ?? {},
              overrideTitle: title,
              examAction: "none",
            }),
          });
          let refreshed = true;
          try {
            await refreshCards();
          } catch {
            refreshed = false;
          }
          setStatus(`已复制为「${copied.title}」 (${copied.id})${refreshed ? "" : "，列表刷新失败，请手动刷新"}`);
          return copied.id;
        } catch (err) {
          if (Number((err as { status?: number })?.status) !== 409) throw err;
          lastConflict = err;
        }
      }
      throw lastConflict instanceof Error ? lastConflict : new Error("无法生成唯一的副本名称");
    } catch (err) {
      setStatus(`复制失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      setIsBusy(false);
    }
  }

  function updateCard(mutator: (draft: AnswerCard) => void) {
    if (!card) return;
    const previous = cloneCard(latestCardRef.current?.id === card.id ? latestCardRef.current : card);
    const draft = cloneCard(previous);
    mutator(draft);
    // v1.4.7: 自动为题块生成序号标题
    autoNameBlocks(draft);
    if (JSON.stringify(previous) !== JSON.stringify(draft)) recordDesignSnapshot(previous);
    editRevisionRef.current += 1;
    latestCardRef.current = draft;
    setCard(draft);
    setAutoSaveState("dirty");
    scheduleAutoSave();
  }

  /** 根据题块顺序和类型自动生成标题，如 "一、单选（共10题，共50分）"；格式与识别共用 cardModel */
  function autoNameBlocks(draft: AnswerCard) {
    // 数据保真（R46）：规范拼写是 `indefinite`（shared/types.ts 的 ObjectiveMode），
    // 这里此前只写了 `indeterminate`——合法的不定项题块取不到名字，只能落到兜底的「客观题」。
    const modeName: Record<string, string> = {
      single: "单选", multiple: "多选", indefinite: "不定项", indeterminate: "不定项"
    };
    let index = 0;
    for (const block of draft.bodyBlocks) {
      // 两级保护，缺一不可：
      // ① 人工命名的标题不再被自动命名覆盖（问题反馈 2026-09-23 第 2 条）——启发式，
      //    兜住历史数据里「手改后看起来不像自动串」的块，无需迁移即可生效；
      // ② titleLocked 显式标记——用户在编辑器里手改过标题就一定置位，比模式匹配更可靠，
      //    即使标题恰好长得像自动串（例如用户就爱写「一、单选（共10题，共50分）」）也不会被覆盖。
      const locked = (block as { titleLocked?: boolean }).titleLocked === true;
      if (locked || !isAutoBlockTitle(block.title)) {
        index++;
        continue;
      }
      if (block.type === "objective") {
        const obj = block as ObjectiveBlock;
        const typeName = modeName[obj.mode] ?? "客观题";
        const prefix = toChineseBlockIndex(index + 1);
        const count = obj.questionCount ?? 0;
        const total = objectiveBlockTotalScore(obj);
        block.title = buildAutoBlockTitle(prefix, typeName, count, total);
      } else if (block.type === "subjective") {
        const sub = block as SubjectiveBlock;
        let typeName = "解答题";
        if (sub.blockKind === "essay") {
          typeName = "作文";
        } else if (sub.blockKind === "fill_blank") {
          typeName = "填空题";
        } else {
          const isFillBlank = sub.questions.length > 0 && sub.questions[0]?.style === "manual_score_grid" && sub.questions.every((q) => q.kind === "blank");
          typeName = isFillBlank ? "填空题" : "解答题";
        }
        const prefix = toChineseBlockIndex(index + 1);
        const count = sub.questions.length;
        const total = subjectiveBlockTotalScore(sub);
        block.title = buildAutoBlockTitle(prefix, typeName, count, total);
      }
      index++;
    }
  }

  function updateBlock(blockId: string, mutator: (block: BodyBlock) => void) {
    updateCard((draft) => {
      const block = draft.bodyBlocks.find((item) => item.id === blockId);
      if (block) mutator(block);
    });
  }

  async function switchMode(nextMode: AppMode, afterSwitch?: () => void | Promise<void>) {
    if (!canOpenMode(nextMode)) {
      const safeMode = canOpenMode(fallbackMode) ? fallbackMode : mode;
      if (safeMode !== mode) {
        setMode(safeMode);
        navigate(MODE_PATH[safeMode]);
      }
      return;
    }
    if (mode === "design" && nextMode !== "design") {
      try {
        await flushPendingCardSave("switch");
      } catch {
        return;
      }
    }
    setMode(nextMode);
    navigate(MODE_PATH[nextMode]);
    try {
      await afterSwitch?.();
    } catch (err) {
      setStatus(`加载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function moveBlock(blockId: string, direction: -1 | 1) {
    updateCard((draft) => {
      const index = draft.bodyBlocks.findIndex((item) => item.id === blockId);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= draft.bodyBlocks.length) return;
      const [block] = draft.bodyBlocks.splice(index, 1);
      draft.bodyBlocks.splice(nextIndex, 0, block);
    });
  }

  function removeBlock(blockId: string) {
    updateCard((draft) => {
      draft.bodyBlocks = draft.bodyBlocks.filter((item) => item.id !== blockId);
      if (selectedBlockId === blockId) setSelectedBlockId(draft.bodyBlocks[0]?.id ?? null);
    });
  }

  function addObjectiveBlock(afterIndex?: number) {
    if (!card) return;
    const block = defaultObjective(findNextQuestionNumber(card));
    updateCard((draft) => {
      const index = afterIndex ?? draft.bodyBlocks.length - 1;
      draft.bodyBlocks.splice(index + 1, 0, block);
    });
    setSelectedBlockId(block.id);
  }

  function addSubjectiveBlock() {
    if (!card) return;
    const block = defaultSubjective(findNextQuestionNumber(card));
    updateCard((draft) => {
      draft.bodyBlocks.push(block);
    });
    setSelectedBlockId(block.id);
  }

  function addBlankBlock() {
    if (!card) return;
    const block = defaultBlankBlock(findNextQuestionNumber(card));
    updateCard((draft) => {
      draft.bodyBlocks.push(block);
    });
    setSelectedBlockId(block.id);
  }

  function addEssayBlock() {
    if (!card) return;
    const block = defaultEssayBlock(findNextQuestionNumber(card));
    updateCard((draft) => {
      draft.bodyBlocks.push(block);
    });
    setSelectedBlockId(block.id);
  }

  async function uploadImage(blockId: string, questionId: string, file: File) {
    if (!card) return;
    // PDFKit 直接嵌入 PNG/JPEG，浏览器能解码的其他格式会在导出时失败。
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (!(header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) &&
        !(header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47)) {
      setStatus("答题卡图片仅支持 PNG 或 JPEG，以便导出 PDF");
      return;
    }
    const source = new Image();
    source.src = URL.createObjectURL(file);
    try {
      await source.decode();
    } catch {
      setStatus("无法读取图片，请使用 PNG 或 JPEG 图片");
      return;
    } finally {
      URL.revokeObjectURL(source.src);
    }
    const scale = Math.min(48 / source.naturalWidth, 60 / source.naturalHeight);
    const form = new FormData();
    form.append("file", file);
    const uploaded = await fetchJson<{ assetId: string; originalName: string }>(`/api/cards/${card.id}/assets`, {
      method: "POST",
      body: form
    });
    if (latestCardRef.current?.id !== card.id) return;
    updateBlock(blockId, (block) => {
      if (block.type !== "subjective") return;
      const question = block.questions.find((item) => item.id === questionId);
      if (!question) return;
      question.images = [
        ...(question.images ?? []),
        {
          assetId: uploaded.assetId,
          originalName: uploaded.originalName,
          widthMm: source.naturalWidth * scale,
          heightMm: source.naturalHeight * scale,
          placement: { lockAspectRatio: true },
          align: "left"
        }
      ];
    });
    setStatus("图片已加入主观题，保存后写入答题卡配置");
  }

  function addGradingFiles(files: FileList | null) {
    if (!files) return;
    const nextFiles = Array.from(files).filter(isImageFile);
    // Single-sided card: filter out back-side images (filename ends with B.jpg / B.jpeg / B.png etc.)
    const isSingleSided = card?.sided === "single";
    const backSidePattern = /B\.(jpg|jpeg|png|bmp|tiff|tif)$/i;
    let skippedBacks = 0;
    const filteredFiles = isSingleSided
      ? nextFiles.filter((file) => {
          if (backSidePattern.test(file.name)) {
            skippedBacks++;
            return false;
          }
          return true;
        })
      : nextFiles;
    setGradingFiles((current) => {
      const seen = new Set(current.map((file) => `${file.name}_${file.size}_${file.lastModified}`));
      return [
        ...current,
        ...filteredFiles.filter((file) => {
          const key = `${file.name}_${file.size}_${file.lastModified}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
      ];
    });
    if (filteredFiles.length > 0 || skippedBacks > 0) {
      const parts: string[] = [];
      if (filteredFiles.length > 0) parts.push(`已加入 ${filteredFiles.length} 张待阅卷图片`);
      if (skippedBacks > 0) parts.push(`（单面答题卡：跳过 ${skippedBacks} 张背面）`);
      setStatus(parts.join(" "));
    }
  }

  function createGradingProgressId(): string {
    const randomPart =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID().replace(/-/g, "")
        : Math.random().toString(36).slice(2, 12);
    return `grading_${Date.now()}_${randomPart}`;
  }

  async function listenGradingProgress(cardId: string, progressId: string, initialTotal: number) {
    gradingProgressSourceRef.current?.close();
    setGradingProgress({ active: true, finished: 0, total: initialTotal });
    // 安全（R30）：SSE 地址用单次资源票据；票据按路径绑定，重连由上层重新发起。
    const streamUrl = await ticketedMediaUrl(`/api/cards/${encodeURIComponent(cardId)}/grading/progress/${encodeURIComponent(progressId)}`);
    const es = new EventSource(streamUrl);
    gradingProgressSourceRef.current = es;

    es.onmessage = (event) => {
      let data: GradingProgressEvent;
      try {
        data = JSON.parse(event.data) as GradingProgressEvent;
      } catch {
        // 忽略非 JSON 消息（如心跳），避免抛出未捕获异常
        return;
      }
      setGradingProgress({
        active: data.type !== "error",
        finished: data.finished,
        total: data.total
      });
      if (data.type === "start" || data.type === "progress") {
        setStatus(`识别答题卡，已识别 ${data.finished}/${data.total} 张`);
      }
      if (data.type === "done" || data.type === "error") {
        es.close();
      }
    };

    es.onerror = () => {
      es.close();
    };
  }

  async function gradeAnswerCardFiles() {
    if (!card || gradingFiles.length === 0) return;
    setIsBusy(true);
    const progressId = createGradingProgressId();
    listenGradingProgress(card.id, progressId, gradingFiles.length);
    setStatus(`识别答题卡，已识别 0/${gradingFiles.length} 张`);
    try {
      const form = new FormData();
      for (const file of gradingFiles) {
        form.append("files", file);
      }
      form.append("progressId", progressId);
      if (gradingExamId) {
        form.append("examId", gradingExamId);
      }
      const result = await fetchJson<CombinedGradingBatchResult>(`/api/cards/${card.id}/grading`, {
        method: "POST",
        body: form
      });
      setGradingResult(result);
      const msg = `阅卷完成：${result.rows.length} 张，${result.rows.reduce((sum, row) => sum + row.needsReviewCount, 0)} 题待复核`;
      const extra = !gradingExamId
        ? "（未选择考试，数据未落库）"
        : result.persistence?.status === "done"
          ? `，已持久化 ${result.persistence.persisted} 名学生并关闭考试`
          : `，仅持久化 ${result.persistence?.persisted ?? 0} 名学生，${result.persistence?.failedCount ?? 0} 项失败；考试未关闭，可修正后重试`;
      setStatus(msg + extra);
    } catch (error) {
      const failedResult = error as Error & Partial<CombinedGradingBatchResult>;
      if (Array.isArray(failedResult.rows) && failedResult.persistence) {
        setGradingResult(failedResult as CombinedGradingBatchResult);
        setStatus(
          `阅卷落库失败：已持久化 ${failedResult.persistence.persisted} 名学生，` +
          `${failedResult.persistence.failedCount} 项失败；考试未关闭，可修正后重试`
        );
      } else {
        setStatus(`阅卷失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      gradingProgressSourceRef.current?.close();
      gradingProgressSourceRef.current = null;
      setGradingProgress((current) => ({ ...current, active: false }));
      setIsBusy(false);
    }
  }

  async function loadExams() {
    try {
      const data = await fetchJson<ExamRecord[]>("/api/exams");
      setExams(asArray<ExamRecord>(data));
    } catch {
      setExams([]);
    } finally {
      setExamListRefreshKey((value) => value + 1);
    }
  }

  async function loadExamGroups() {
    try {
      const data = await fetchJson<Array<{ id: number; name: string; tag: string | null; grade_name: string | null; member_count: number; has_results: number; created_at: string }>>("/api/exam-groups");
      setExamGroups(asArray<{ id: number; name: string; tag: string | null; grade_name: string | null; member_count: number; has_results: number; created_at: string }>(data));
    } catch {
      setExamGroups([]);
    }
  }

  const railNavItems: Array<
    | { type: "item"; id: AppMode; icon: ReactElement; label: string; onClick?: () => void | Promise<void> }
    | { type: "group"; label: string }
  > = useMemo(() => {
    const items: typeof railNavItems = [];
    if (canOpenMode("home")) {
      items.push({ type: "item", id: "home", icon: <Home />, label: "首页" });
    }
    if (canDesign) {
      items.push({ type: "item", id: "design", icon: <SquarePen />, label: "答题卡设计" });
    }
    if (canManageExams) {
      items.push({
        type: "item",
        id: "exam-manage",
        icon: <ClipboardList />,
        label: "考试管理",
        onClick: async () => {
          await loadExams();
          await loadExamGroups();
        },
      });
    }
    if (canAnalyze) {
      items.push({ type: "item", id: "analysis", icon: <BarChart3 />, label: "成绩分析", onClick: loadExams });
    }
    if (showScoresTab) {
      items.push({ type: "item", id: "scores", icon: <BarChart3 />, label: "我的成绩" });
    }
    // 个人账号设置：所有已登录用户可访问（与「账号管理/全局设置」管理区相邻）
    if (canOpenMode("account-settings")) {
      items.push({ type: "item", id: "account-settings", icon: <UserCog />, label: "账号设置" });
    }
    if (canManageAccounts || canManageGlobal) {
      items.push({ type: "group", label: "管理" });
    }
    if (canManageAccounts) {
      items.push({ type: "item", id: "account", icon: <Users />, label: "账号管理" });
    }
    if (canManageGlobal) {
      items.push({ type: "item", id: "global-settings", icon: <Settings />, label: "全局设置" });
    }
    if (canManageGlobal) {
      items.push({ type: "item", id: "admin-console", icon: <BarChart3 />, label: "控制台" });
    }
    return items;
  }, [canOpenMode, canDesign, canManageExams, canAnalyze, showScoresTab, canManageAccounts, canManageGlobal, loadExams, loadExamGroups]);

  const selectedBlock = card?.bodyBlocks.find((block) => block.id === selectedBlockId) ?? null;
  const canUndoCard = designHistoryVersion >= 0 && designHistoryRef.current.length > 0;
  const canRedoCard = designHistoryVersion >= 0 && designFutureRef.current.length > 0;

  if (loading) {
    // P5：原先用 styles.css 的 .login-shell/.empty-text/.login-beian-footer，
    // 改为 v2 Card + Spinner；BeianFooter 仍 floating 贴右下，不参与居中流。
    return (
      <div className="relative flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-6">
        <Card className="flex flex-col items-center gap-3 px-8 py-7">
          <Spinner size={24} />
          <p className="text-sm font-medium text-muted-foreground">正在加载...</p>
        </Card>
        <BeianFooter floating />
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  const navigateBackFromInfo = () => navigate(MODE_PATH[previousModeRef.current] ?? "/home");
  const startReview = (examId: number, blockId: string) => setGradingPanel({ examId, blockId });

  const workspace: WorkspaceValue = {
    user,
    hasPermission,
    appVariant,
    variantAllows,
    mode,
    setMode,
    previousModeRef,
    navigateBackFromInfo,
    switchMode,
    cards,
    card,
    setCard,
    selectedBlockId,
    setSelectedBlockId,
    layout,
    selectedBlock,
    designScreen,
    setDesignScreen,
    updateCard,
    undoCard,
    redoCard,
    canUndoCard,
    canRedoCard,
    updateBlock,
    moveBlock,
    removeBlock,
    addObjectiveBlock,
    addSubjectiveBlock,
    addBlankBlock,
    addEssayBlock,
    uploadImage,
    subjectiveBlockKindLabel,
    loadCard,
    createCard,
    copyCard,
    exportCard,
    importCard,
    saveCard,
    exportPdfForCurrentCard,
    deleteCard,
    refreshCards,
    flushPendingCardSave,
    autoSaveState,
    autoSaveLabel,
    isBusy,
    setIsBusy,
    status,
    setStatus,
    gradingFiles,
    setGradingFiles,
    gradingExamId,
    setGradingExamId,
    cardOverride,
    setCardOverride,
    gradingResult,
    setGradingResult,
    gradingProgress,
    addGradingFiles,
    gradeAnswerCardFiles,
    exams,
    setExams,
    examListRefreshKey,
    examGroups,
    setExamGroups,
    examManageMode,
    setExamManageMode,
    showCreateExam,
    setShowCreateExam,
    showCreateGroup,
    setShowCreateGroup,
    selectedExamIds,
    setSelectedExamIds,
    selectedExamId,
    setSelectedExamId,
    newExamName,
    setNewExamName,
    newExamSubject,
    setNewExamSubject,
    newExamCardId,
    setNewExamCardId,
    loadExams,
    loadExamGroups,
    deleteExams,
    setExamDeleteTarget,
    setGroupDeleteTarget,
    setAssignedFormulaExamId,
    onStartReview: startReview,
    analysisTab,
    setAnalysisTab,
    selectedAnalysisExamId,
    setSelectedAnalysisExamId,
    analysisGroupId,
    setAnalysisGroupId,
    showGroupExport,
    setShowGroupExport,
    showImportCardModal,
    setShowImportCardModal,
    importCardData,
    setImportCardData,
    handleImportConfirm,
    showPaperPanel,
    setShowPaperPanel,
    paperPanelCardId,
    setPaperPanelCardId,
    exportCheck,
    setExportCheck,
    paperPreviewOpen,
    setPaperPreviewOpen,
    paperZoom,
    setPaperZoom,
    cardDeleteConflict,
    setCardDeleteConflict,
    theme,
    setTheme,
    skin,
    setSkin,
    showBg,
    setShowBg,
    drawerOpen,
    setDrawerOpen,
    canDesign,
    canManageExams,
    canGrade,
    canAnalyze,
    canViewScores,
    canManageAccounts,
    canManageGlobal,
    canWriteExam,
    showCardSidebar,
    showScoresTab,
    mobileNavItems,
  };

  const pageTitle =
    mode === "home"
      ? "首页"
      : mode === "scores"
        ? "我的成绩"
        : mode === "analysis"
          ? "成绩分析"
          : mode === "exam-manage"
            ? "考试管理"
            : mode === "account"
              ? "账号管理"
              : mode === "account-settings"
                ? "账号设置"
                : mode === "sponsor"
                ? "支持项目"
                : mode === "guide"
                  ? "使用说明"
                  : mode === "global-settings"
                    ? "全局设置"
                    : mode === "permissions"
                      ? "权限说明"
                      : mode === "design" && designScreen === "select"
                        ? "答题卡"
                        : mode === "design" ? "答题卡设计器" : card?.title ?? (canDesign ? "答题卡设计器" : "答题卡系统");

  const pageSubtitle =
    mode === "home"
      ? `欢迎，${user?.name ?? ""}`
      : mode === "scores"
        ? "仅展示本人成绩 · 只读"
        : mode === "analysis"
          ? "按考试查看成绩分布、题目分析与班级对比"
          : mode === "exam-manage"
            ? "创建、管理考试与阅卷批次"
            : mode === "account"
              ? "管理用户、班级与花名册"
              : mode === "account-settings"
                ? (isStudent ? "客户端与 AI 服务偏好" : "个人阅卷、客户端与 AI 服务偏好")
                : mode === "sponsor"
                ? "感谢您的信任与支持"
                : mode === "guide"
                  ? "Project-X 操作指南与常见问题"
                  : mode === "global-settings"
                    ? "系统级策略与服务商配置"
                    : mode === "permissions"
                      ? `${user.name} · ${user.role_display_name ?? user.role_name}`
                      : mode === "design" && designScreen === "select"
                        ? "选择或新建一张答题卡"
                        : card && mode === "design"
                          ? `${card.title} · ID:${card.id} · ${layout?.pages.length ?? 1} 页`
                          : card
                            ? `ID:${card.id} · ${layout?.pages.length ?? 1} 页`
                          : canDesign
                            ? "创建答题卡后开始编辑"
                            : `${user.name} · ${user.role_display_name ?? user.role_name}`;

  const designActions = canDesign && mode === "design" && (
    designScreen === "select" ? (
      <Button variant="primary" size="sm" onClick={() => setShowNewCardModal(true)} disabled={isBusy}>
        <Plus size={16} /> 新建答题卡
      </Button>
    ) : card ? (
      <>
        <Button variant="ghost" size="sm" onClick={() => setDesignScreen("select")}>
          <ArrowLeft size={16} /> 卡片列表
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="撤销"
          title="撤销（Ctrl/Cmd+Z）"
          disabled={!canUndoCard || isBusy}
          onClick={undoCard}
        >
          <Undo2 size={16} />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="重做"
          title="重做（Ctrl/Cmd+Shift+Z 或 Ctrl+Y）"
          disabled={!canRedoCard || isBusy}
          onClick={redoCard}
        >
          <Redo2 size={16} />
        </Button>
        <Button variant="ghost" size="sm" asChild>
          <a href={urlWithToken(`/api/cards/${card.id}/layout`)} target="_blank" rel="noreferrer">
            坐标 JSON
          </a>
        </Button>
        <Button variant="outline" size="sm" onClick={() => void exportPdfForCurrentCard()} disabled={isBusy}>
          <FileDown size={16} /> PDF
        </Button>
        <Button variant="primary" size="sm" onClick={() => void saveCard()} disabled={isBusy}>
          <Save size={16} /> 保存
        </Button>
        {autoSaveLabel && (
          <SaveStatus
            state={autoSaveState as SaveState}
            savedAt={autoSaveState === "saved" ? new Date().toLocaleTimeString() : undefined}
          />
        )}
      </>
    ) : null
  );

  return (
    <WorkspaceProvider value={workspace}>
       <TooltipProvider>
       <AppShell>
        <AppRail
          collapsed={effectiveRailCollapsed}
          className="relative"
          onMouseEnter={() => {
            if (railCollapseTimerRef.current !== null) window.clearTimeout(railCollapseTimerRef.current);
            if (railCollapsed && railAutoExpand) {
              // 延时展开（200ms）：鼠标短暂扫过侧栏边缘不触发，停留片刻才展开
              railExpandTimerRef.current = window.setTimeout(() => setRailExpandedOnHover(true), 200);
            }
          }}
          onMouseLeave={() => {
            if (railExpandTimerRef.current !== null) {
              window.clearTimeout(railExpandTimerRef.current);
              railExpandTimerRef.current = null;
            }
            if (!railCollapsed || !railAutoExpand) return;
            if (railCollapseTimerRef.current !== null) window.clearTimeout(railCollapseTimerRef.current);
            railCollapseTimerRef.current = window.setTimeout(() => setRailExpandedOnHover(false), 120);
          }}
        >
          <Button
            variant="outline"
            size="icon-sm"
            type="button"
            aria-label={effectiveRailCollapsed ? "展开侧边栏" : "收起侧边栏"}
            title={effectiveRailCollapsed ? "展开侧边栏" : "收起侧边栏"}
            className="absolute -right-3 top-1/2 z-50 -translate-y-1/2 rounded-full bg-card shadow-2"
            onClick={() => {
              setRailCollapsed((collapsed) => !collapsed);
              setRailExpandedOnHover(false);
            }}
          >
            <ChevronLeft className={cn("size-3.5 transition-transform duration-(--px-dur-2)", railCollapsed && "rotate-180")} />
          </Button>
          <AppRailBrand
            logo={<span className="text-sm font-bold">P</span>}
            title="Project-X"
            subtitle="答题卡设计系统"
            collapsed={effectiveRailCollapsed}
          />
          <AppRailNav>
            {railNavItems.map((it, idx) =>
              it.type === "group" ? (
                <AppRailGroupLabel key={`g-${idx}`} collapsed={effectiveRailCollapsed}>{it.label}</AppRailGroupLabel>
              ) : (
                <AppRailItem
                  key={it.id}
                  icon={it.icon}
                  label={it.label}
                  active={mode === it.id}
                  collapsed={effectiveRailCollapsed}
                  onClick={() => void switchMode(it.id, it.onClick)}
                />
              ),
            )}
          </AppRailNav>
          <AppRailFooter className={effectiveRailCollapsed ? "flex-col" : undefined}>
            {/* v2.1.0 前常驻的暗色模式一键按钮：原被皮肤菜单取代，本版恢复。
                明暗为设备级优先 + 账号级回写（data-theme + localStorage projectx-theme
                即时生效，切换经上方 effect 同步 users.color_scheme，跨设备可恢复）。 */}
            <button
              type="button"
              aria-label={theme === "dark" ? "切换到亮色模式" : "切换到暗色模式"}
              title={theme === "dark" ? "切换为亮色模式" : "切换为暗色模式"}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              className={cn(
                "inline-flex items-center justify-center rounded-md text-secondary-foreground",
                "transition-colors duration-(--px-dur-1) hover:bg-secondary hover:text-foreground",
                "h-control-md w-control-md",
                effectiveRailCollapsed ? "self-center" : undefined,
              )}
            >
              {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            {/* 宣传网站入口已挪到 PageHeader.actions 与暗色按钮并列（与暗色按钮同步 hidden lg:inline-flex），
                侧栏底部腾出空间给账号名称完整展示。小屏用户从 AccountMenu 下拉里的"访问宣传网站"项访问 */}
            <AccountMenu
              compact={effectiveRailCollapsed}
              onOpenSponsor={() => {
                previousModeRef.current = mode;
                void switchMode("sponsor");
              }}
              onOpenGuide={() => {
                previousModeRef.current = mode;
                void switchMode("guide");
              }}
              onOpenPermissions={() => {
                previousModeRef.current = mode;
                void switchMode("permissions");
              }}
            />
          </AppRailFooter>
        </AppRail>

        <AppMain>
          <PageHeader
            title={pageTitle}
            subtitle={pageSubtitle}
             leading={undefined}
            actions={
              <div className="flex items-center gap-2">
                {designActions}
                {/* 暗色模式一键按钮（与侧栏底部同源，≥lg 屏显示；皮肤切换已收敛至账户设置） */}
                <button
                  type="button"
                  aria-label={theme === "dark" ? "切换到亮色模式" : "切换到暗色模式"}
                  title={theme === "dark" ? "切换为亮色模式" : "切换为暗色模式"}
                  onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                  className={cn(
                    "inline-flex size-8 items-center justify-center rounded-md text-secondary-foreground",
                    "transition-colors duration-(--px-dur-1) hover:bg-secondary hover:text-foreground",
                    "hidden lg:inline-flex",
                  )}
                >
                  {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
                </button>
                {/* 宣传网站入口（与暗色按钮同步 lg 屏以上显示；小屏从 AccountMenu 下拉"访问宣传网站"项访问） */}
                <a
                  href={PROMO_SITE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="访问宣传网站"
                  title="访问宣传网站"
                  className={cn(
                    "inline-flex size-8 items-center justify-center rounded-md text-secondary-foreground",
                    "transition-colors duration-(--px-dur-1) hover:bg-secondary hover:text-foreground",
                    "hidden lg:inline-flex",
                  )}
                >
                  <ExternalLink size={18} />
                </a>
                <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
                  <button
                    type="button"
                    className="inline-flex h-control-md w-control-md items-center justify-center rounded-md text-secondary-foreground transition-colors duration-(--px-dur-1) hover:bg-secondary hover:text-foreground lg:hidden"
                    onClick={() => setDrawerOpen(true)}
                    aria-label="打开导航菜单"
                  >
                    <Menu size={20} />
                  </button>
                  <SheetContent side="left" className="w-[260px]">
                    <SheetHeader>
                      <SheetTitle>Project-X 导航</SheetTitle>
                    </SheetHeader>
                    <SheetBody>
                      <nav className="flex flex-col gap-1">
                        {railNavItems.map((it, idx) =>
                          it.type === "group" ? (
                            <div
                              key={`mg-${idx}`}
                              className="mt-3 mb-1 px-2 text-xs font-medium text-muted-foreground"
                            >
                              {it.label}
                            </div>
                          ) : (
                            <button
                              key={it.id}
                              type="button"
                              onClick={() => {
                                setDrawerOpen(false);
                                void switchMode(it.id, it.onClick);
                              }}
                              className={cn(
                                "flex h-9 items-center gap-2.5 rounded-md px-2.5 text-base font-medium transition-colors",
                                mode === it.id
                                  ? "bg-accent text-accent-foreground"
                                  : "text-secondary-foreground hover:bg-secondary hover:text-foreground",
                              )}
                            >
                              {it.icon}
                              {it.label}
                            </button>
                          ),
                        )}
                      </nav>
                    </SheetBody>
                  </SheetContent>
                </Sheet>
              </div>
            }
          />

          <AppContentRow>
            <AppContent width={mode === "home" ? "wide" : "full"} bare={mode !== "home"}>
              {/* C 阶段（2026-07-21）：真实 URL 路由渲染 —— 仅当前路径对应的页面挂载。 */}
              <Routes>
                {/* 根路径 → 兜底模式：登录页在任意 URL 渲染（App 级早退），登录后 URL 仍是 /，
                    若缺此路由会落到下方 * 兜底渲染 404；教师/管理员落到 /home、学生落到 /scores。 */}
                <Route path="/" element={<Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/home" element={canOpenMode("home") ? <HomeRoutePage /> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/design/*" element={canOpenMode("design") ? <Suspense fallback={routeFallback}><DesignPage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/exam-manage" element={canOpenMode("exam-manage") ? <Suspense fallback={routeFallback}><ExamManagePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/analysis" element={canOpenMode("analysis") ? <Suspense fallback={routeFallback}><AnalysisRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/scores" element={canOpenMode("scores") ? <Suspense fallback={routeFallback}><ScoresRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/account" element={canOpenMode("account") ? <Suspense fallback={routeFallback}><AccountRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/account-settings" element={canOpenMode("account-settings") ? <Suspense fallback={routeFallback}><AccountSettingsPage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/sponsor" element={canOpenMode("home") ? <Suspense fallback={routeFallback}><SponsorRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/permissions" element={canOpenMode("account") ? <Suspense fallback={routeFallback}><PermissionsRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/guide" element={canOpenMode("home") ? <Suspense fallback={routeFallback}><GuideRoutePage /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/global-settings" element={canOpenMode("global-settings") ? <Suspense fallback={routeFallback}><GlobalSettingsRoutePage onBack={() => void switchMode("home")} /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="/admin-console" element={canOpenMode("admin-console") ? <Suspense fallback={routeFallback}><AdminConsoleRoutePage onBack={() => void switchMode("home")} /></Suspense> : <Navigate to={MODE_PATH[fallbackMode]} replace />} />
                <Route path="*" element={<NotFound to={MODE_PATH[fallbackMode]} />} />
              </Routes>
            </AppContent>
          </AppContentRow>

          <StatusBar>
            <StatusItem plain>{status}</StatusItem>
            <StatusSpacer />
            <BeianFooter />
          </StatusBar>
        </AppMain>
       </AppShell>
       </TooltipProvider>

      {gradingPanel && (
        <div className="fixed inset-0 z-(--px-z-lightbox) bg-background">
          <Suspense fallback={routeFallback}>
            <GradePanel examId={gradingPanel.examId} blockId={gradingPanel.blockId} teacherId={user?.id ?? 0} onBack={() => setGradingPanel(null)} />
          </Suspense>
        </div>
      )}

      {/* 移动端底部导航栏 */}
      {showTabBar && (
        <nav className="hidden max-[480px]:fixed max-[480px]:inset-x-0 max-[480px]:bottom-0 max-[480px]:z-(--px-z-header) max-[480px]:flex max-[480px]:h-mobile-nav max-[480px]:border-t max-[480px]:border-border max-[480px]:bg-card max-[480px]:pb-(--px-safe-area-bottom) max-[768px]:landscape:h-12" aria-label="主导航">
          <div className="flex h-full w-full">
            {mobileNavItems.map((m) => (
              <button
                key={m.id}
                data-active={mode === m.id || undefined}
                onClick={() => void switchMode(m.id, m.onEnter)}
                type="button"
                title={m.label}
                aria-label={m.label}
                aria-current={mode === m.id ? "page" : undefined}
                className="flex flex-1 cursor-pointer flex-col items-center justify-center gap-1 border-0 bg-transparent text-[10px] font-medium text-muted-foreground data-[active]:text-primary max-[768px]:landscape:text-[9px] [&_svg]:size-[22px] [&_svg]:shrink-0"
              >
                {m.icon}
                <span>{m.shortLabel}</span>
              </button>
            ))}
          </div>
        </nav>
      )}

      <Toaster />

      <NewCardModal open={showNewCardModal} onClose={() => setShowNewCardModal(false)} onCreate={createCard} exams={exams} />
      {paperPanelCardId && (
        <Suspense fallback={null}>
          <PaperUploadPanel
            cardId={paperPanelCardId}
            open={showPaperPanel}
            onClose={() => setShowPaperPanel(false)}
            onUploaded={() => void refreshCards()}
          />
        </Suspense>
      )}
      <ImportCardModal
        open={showImportCardModal && importCardData !== null}
        initialTitle={importCardData?.card?.title ?? ""}
        initialSubject={importCardData?.card?.subject ?? ""}
        initialSubjectLabel={importCardData?.card?.subjectLabel ?? ""}
        initialExamDate={importCardData?.card?.examDate ?? ""}
        exams={exams.map(e => ({ id: e.id, name: e.name, subject: e.subject ?? null }))}
        onConfirm={(data) => void handleImportConfirm(data)}
        onClose={() => { setShowImportCardModal(false); setImportCardData(null); setIsBusy(false); }}
      />
      {exportCheck && (
        <PdfExportDialog check={exportCheck}
          onClose={() => setExportCheck(null)}
          onExport={() => doFinalPdfExport(exportCheck.pdfUrl)}
          onManagePaper={() => {
            setExportCheck(null);
            if (exportCheck.cardId) { setPaperPanelCardId(exportCheck.cardId); setShowPaperPanel(true); }
          }} />
      )}
      {paperPreviewOpen && (
        <Dialog
          open
          onOpenChange={(next) => { if (!next) { setPaperPreviewOpen(null); setPaperZoom(1); } }}
        >
          <DialogContent size="lg" hideClose className="max-w-[900px] p-0">
            <DialogHeader className="flex-row items-center justify-between py-3 pr-4">
              <DialogTitle className="text-base">原卷预览</DialogTitle>
              <div className="flex gap-1">
                <Button variant="ghost" size="icon-sm" type="button" onClick={() => setPaperZoom(z => Math.max(0.25, z - 0.25))} title="缩小" aria-label="缩小">−</Button>
                <Button variant="ghost" size="sm" type="button" onClick={() => setPaperZoom(1)} title="重置" className="tabular-nums">{Math.round(paperZoom * 100)}%</Button>
                <Button variant="ghost" size="icon-sm" type="button" onClick={() => setPaperZoom(z => Math.min(3, z + 0.25))} title="放大" aria-label="放大">+</Button>
                <Button variant="ghost" size="icon-sm" type="button" aria-label="关闭预览" onClick={() => { setPaperPreviewOpen(null); setPaperZoom(1); }}><X size={16} /></Button>
              </div>
            </DialogHeader>
            <DialogBody className="overflow-auto text-center">
              <img
                src={mediaUrl(`/api/cards/${paperPreviewOpen}/paper?format=image`)}
                alt="原卷"
                className="object-contain transition-[max-width,max-height] duration-(--px-dur-2) ease-standard"
                /* 动态值：缩放倍率由 paperZoom state 实时计算，无法用固定工具类表达 */
                style={{ maxWidth: `${paperZoom * 100}%`, maxHeight: `${paperZoom * 75}vh` }}
              />
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
      {saveImpact && (() => {
        const regradeDone = saveImpactResult?.tone === "success" || saveImpactResult?.tone === "warning";
        const hasObjectiveRecalc = saveImpact.changedObjectiveQuestions.length > 0;
        const closeImpactDialog = () => {
          savedGradingBaselineRef.current.set(saveImpact.cardId, saveImpact.nextBaseline);
          setSaveImpact(null);
          setSaveImpactResult(null);
        };
        const statusLabel = (st: string) =>
          st === "grading" ? "阅卷中" : st === "closed" ? "已结考" : st === "active" ? "进行中" : st === "draft" ? "草稿" : st;
        return (
        <Dialog open onOpenChange={(next) => { if (!next && !regradingImpact) closeImpactDialog(); }}>
          <DialogContent size="sm" className="max-w-[540px]">
            <DialogHeader>
              <DialogTitle>本次保存影响已有成绩的考试</DialogTitle>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-2">
              <p className="m-0 text-sm text-muted-foreground">
                本次修改了标准答案或分值（判分规则已变化），以下关联考试将受影响（卡片保存本身不会自动改写已有正式成绩）：
              </p>
              <ul className="m-0 flex flex-col gap-1 pl-4">
                {saveImpact.exams.map((exam) => (
                  <li key={exam.id} className="text-sm text-foreground">
                    {exam.name}{exam.subject ? `（${exam.subject}）` : ""} · {statusLabel(exam.status)}
                  </li>
                ))}
              </ul>
              {hasObjectiveRecalc && (
                <p className="m-0 text-sm text-muted-foreground">
                  变动客观题：第 {saveImpact.changedObjectiveQuestions.join("、")} 题。点击下方按钮将对上述全部关联考试按最新规则重算这些客观题，未变动题目及无关人工改分会保留。
                </p>
              )}
              {saveImpact.removedObjectiveQuestions.length > 0 && (
                <p className="m-0 text-sm text-muted-foreground">
                  本次删除了客观题（第 {saveImpact.removedObjectiveQuestions.join("、")} 题）：已有成绩中对应题目的历史得分不会自动清除，请在成绩修改中核对或重新导入扫描结果。
                </p>
              )}
              {saveImpact.subjectiveChanged && (
                <p className="m-0 text-sm text-muted-foreground">
                  本次还调整了主观题满分：已有主观题成绩不会自动缩放，请在扫描端按最新卡重判或进入「成绩修改 / 网上阅卷」核对主观题分数。
                </p>
              )}
              {saveImpactResult && (
                <p
                  role={saveImpactResult.tone === "error" ? "alert" : "status"}
                  className={saveImpactResult.tone === "error"
                    ? "m-0 text-sm text-destructive-fg"
                    : saveImpactResult.tone === "warning"
                      ? "m-0 text-sm text-warning-foreground"
                      : "m-0 text-sm text-foreground"}
                >
                  {saveImpactResult.message}
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              {hasObjectiveRecalc && !regradeDone && (
                <Button
                  variant="primary"
                  loading={regradingImpact}
                  disabled={regradingImpact}
                  onClick={async () => {
                    const targetExam = saveImpact.exams[0];
                    if (!targetExam || regradingImpact) return;
                    setRegradingImpact(true);
                    setSaveImpactResult(null);
                    try {
                      const resp = await fetchJson<{
                        ok: boolean;
                        updatedCount: number;
                        regradedQuestions: number;
                        warnings?: { assignedScoreError?: string; assignedScoreErrors?: Array<{ examId: number; error: string }> };
                      }>(`/api/exams/${targetExam.id}/regrade-objective`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          cardId: saveImpact.cardId,
                          revision: saveImpact.revision,
                          questionNumbers: saveImpact.changedObjectiveQuestions,
                          confirmedExamIds: saveImpact.allLinkedExamIds,
                        }),
                      });
                      savedGradingBaselineRef.current.set(saveImpact.cardId, saveImpact.nextBaseline);
                      const assignedErr = resp.warnings?.assignedScoreErrors?.length
                        ? resp.warnings.assignedScoreErrors.map((item) => `考试 #${item.examId}: ${item.error}`).join("；")
                        : resp.warnings?.assignedScoreError?.trim();
                      setSaveImpactResult(assignedErr
                        ? {
                            tone: "warning",
                            message: `已按新规则重算 ${resp.regradedQuestions} 道客观题（更新 ${resp.updatedCount} 人次），无关题目与人工改分已保留；但赋分重算失败：${assignedErr}，请在考试管理中重新计算赋分。`,
                          }
                        : {
                            tone: "success",
                            message: `已按新规则重算 ${resp.regradedQuestions} 道客观题（更新 ${resp.updatedCount} 人次），无关题目与人工改分已保留。`,
                          });
                    } catch (err) {
                      setSaveImpactResult({
                        tone: "error",
                        message: err instanceof Error ? err.message : "重算失败，请确认您拥有全部关联考试的整卷改分权限后重试",
                      });
                    } finally {
                      setRegradingImpact(false);
                    }
                  }}
                >
                  立即重算受影响客观题
                </Button>
              )}
              <Button
                variant={hasObjectiveRecalc && !regradeDone ? "outline" : "primary"}
                disabled={regradingImpact}
                onClick={closeImpactDialog}
              >
                {regradeDone ? "完成" : hasObjectiveRecalc ? "暂不重算" : "知道了"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        );
      })()}
      {cardDeleteConflict && (
        <Dialog open onOpenChange={(next) => { if (!next) setCardDeleteConflict(null); }}>
          <DialogContent size="sm" role="alertdialog" className="max-w-[460px]">
            <DialogHeader>
              <DialogTitle>确认删除答题卡</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="mt-0 text-sm tabular-nums">
                「{cardDeleteConflict.cardTitle}」已被 {cardDeleteConflict.referencedExamCount} 个考试引用。删除答题卡前需要先解除这些考试的关联。
              </p>
              {cardDeleteConflict.referencedExamNames.length > 0 && (
                <ul className="mt-2 mb-3.5 list-disc pl-5 text-sm text-muted-foreground">
                  {cardDeleteConflict.referencedExamNames.map((name) => <li key={name}>{name}</li>)}
                </ul>
              )}
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={cardDeleteConflict.deleteReferencedExams}
                  onCheckedChange={(checked) => setCardDeleteConflict({ ...cardDeleteConflict, deleteReferencedExams: checked === true })}
                  disabled={isBusy}
                />
                同时删除这些考试及其成绩/扫描数据
              </label>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={() => setCardDeleteConflict(null)} disabled={isBusy}>取消</Button>
              <Button
                variant="destructive"
                type="button"
                disabled={isBusy}
                onClick={async () => {
                  const target = cardDeleteConflict;
                  const ok = await deleteCard(target.cardId, {
                    unlinkExams: !target.deleteReferencedExams,
                    deleteReferencedExams: target.deleteReferencedExams
                  });
                  if (ok) setCardDeleteConflict(null);
                }}
              >
                {cardDeleteConflict.deleteReferencedExams ? "删除考试和答题卡" : "解绑考试并删除答题卡"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {examDeleteTarget && (
        <Dialog open onOpenChange={(next) => { if (!next) setExamDeleteTarget(null); }}>
          <DialogContent size="sm" role="alertdialog" className="max-w-[460px]">
            <DialogHeader>
              <DialogTitle>确认删除考试</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="mt-0 text-sm tabular-nums">
                将删除 {examDeleteTarget.exams.length} 个考试，并解除它们与答题卡的关联。
              </p>
              <ul className="mt-2 mb-3.5 list-disc pl-5 text-sm text-muted-foreground">
                {examDeleteTarget.exams.map((exam) => <li key={exam.id}>{exam.name}</li>)}
              </ul>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={examDeleteTarget.deleteLinkedCards}
                  onCheckedChange={(checked) => setExamDeleteTarget({ ...examDeleteTarget, deleteLinkedCards: checked === true })}
                  disabled={isBusy || !examDeleteTarget.exams.some((exam) => exam.card_id)}
                />
                同时删除关联答题卡
              </label>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={() => setExamDeleteTarget(null)} disabled={isBusy}>取消</Button>
              <Button
                variant="destructive"
                type="button"
                disabled={isBusy}
                onClick={async () => {
                  const target = examDeleteTarget;
                  const ok = await deleteExams(target);
                  if (ok) setExamDeleteTarget(null);
                }}
              >
                {examDeleteTarget.deleteLinkedCards ? "删除考试和答题卡" : "解绑答题卡并删除考试"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {groupDeleteTarget && (
        <Dialog open onOpenChange={(next) => { if (!next) setGroupDeleteTarget(null); }}>
          <DialogContent size="sm" role="alertdialog" className="max-w-[460px]">
            <DialogHeader>
              <DialogTitle>确认删除大考</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="mt-0 text-sm tabular-nums">
                将删除大考「<strong>{groupDeleteTarget.groupName}</strong>」。
                该大考关联了 <strong>{groupDeleteTarget.memberCount}</strong> 场考试。
              </p>
              <label className="flex cursor-pointer items-start gap-2 text-sm">
                <Checkbox
                  checked={groupDeleteTarget.deleteExams}
                  onCheckedChange={(checked) => setGroupDeleteTarget({ ...groupDeleteTarget, deleteExams: checked === true })}
                  disabled={isBusy}
                  className="mt-0.5"
                />
                <span>
                  <strong className="tabular-nums">同时删除这 {groupDeleteTarget.memberCount} 场关联考试</strong>
                  <br />
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <AlertTriangle size={15} aria-hidden="true" /> 考试的成绩、扫描数据将被永久删除，不可恢复
                  </span>
                </span>
              </label>
              {!groupDeleteTarget.deleteExams && (
                <p className="mt-2 mb-0 text-xs text-muted-foreground">
                  取消勾选则仅删除大考组，关联的考试保留不变。
                </p>
              )}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={() => setGroupDeleteTarget(null)} disabled={isBusy}>取消</Button>
              <Button
                variant="destructive"
                type="button"
                disabled={isBusy}
                className="tabular-nums"
                onClick={async () => {
                  const target = groupDeleteTarget;
                  try {
                    const qs = target.deleteExams ? "?deleteExams=1" : "";
                    const res = await authFetch(`/api/exam-groups/${target.groupId}${qs}`, { method: "DELETE" });
                    if (res.ok) {
                      setGroupDeleteTarget(null);
                      loadExamGroups();
                      if (target.deleteExams) loadExams();
                    }
                  } catch (err) {
                    setStatus(`删除失败: ${err instanceof Error ? err.message : String(err)}`);
                  }
                }}
              >
                {groupDeleteTarget.deleteExams ? `删除大考和 ${groupDeleteTarget.memberCount} 场考试` : "仅删除大考"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {assignedFormulaExamId != null && (
        <AssignedFormulaModal
          examId={assignedFormulaExamId}
          examName={exams.find((e) => e.id === assignedFormulaExamId)?.name ?? ""}
          subject={exams.find((e) => e.id === assignedFormulaExamId)?.subject ?? null}
          onClose={() => setAssignedFormulaExamId(null)}
          onSaved={() => loadExams()}
        />
      )}
      {showCreateGroup && (
        <CreateExamGroupModal
          onClose={() => setShowCreateGroup(false)}
          onCreated={() => { setShowCreateGroup(false); loadExamGroups(); }}
        />
      )}
      {showGroupExport && analysisGroupId != null && (
        <GroupExportModal
          groupId={analysisGroupId}
          onClose={() => setShowGroupExport(false)}
        />
      )}
      {blocker.state === "blocked" && (
        <Dialog open onOpenChange={(next) => { if (!next) blocker.reset?.(); }}>
          <DialogContent size="sm" role="alertdialog" hideClose>
            <DialogHeader>
              <DialogTitle>未保存的更改</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <p className="m-0 text-sm text-muted-foreground">
                答题卡设计页有未保存的修改，离开将丢失。确定离开吗？
              </p>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={() => blocker.reset?.()}>留在此页</Button>
              <Button
                variant="primary"
                type="button"
                onClick={async () => {
                  // 与 switchMode 行为对齐：离开前先尽力落盘，避免静默丢弃
                  // dirty 的答题卡编辑；落盘失败也不拦截 —— 用户已明确选择离开。
                  try { await flushPendingCardSave("switch"); } catch { /* 忽略落盘失败，仍然离开 */ }
                  blocker.proceed?.();
                }}>离开</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </WorkspaceProvider>
  );
}

export default App;
