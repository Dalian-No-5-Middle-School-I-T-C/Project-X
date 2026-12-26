export interface ScannerSource {
  name: string;
}

/**
 * 检测失败的可区分根因。native 侧（新版 scanner-bridge）直接给出 code；
 * 旧版 exe 只有字段缺失的 JSON，由 twain-bridge 从 stderr / 退出码反推，
 * 保证「不重编译 exe 也能拿到可定位的结论」。
 */
export type ScannerSourcesCode =
  | "OK"                    // 枚举到数据源
  | "NO_SOURCES"            // DSM 正常，但一台扫描仪驱动都没有
  | "DSM_LOAD_FAILED"       // TWAINDSM.dll 缺失/损坏/被隔离
  | "OPENDSM_FAILED"        // DSM_Entry(OPENDSM) 失败（设备离线、环境受限、位宽不匹配）
  | "WINDOW_CREATE_FAILED"  // 桥接进程无法创建 TWAIN 宿主窗口
  | "BRIDGE_MISSING"        // scanner-bridge.exe 未找到，或无法启动（缺运行库/位宽错误）
  | "BRIDGE_EXIT_NONZERO"   // 桥接进程非零退出且没有可用输出
  | "BRIDGE_NO_OUTPUT"      // 桥接进程输出了无法解析的内容
  | "UNKNOWN";

export interface ScannerSourcesResult {
  status: "ok" | "error";
  sources: ScannerSource[];
  message?: string;
  /** 按根因给出的可操作建议（位宽、驱动、运行库等） */
  hint?: string;
  code?: ScannerSourcesCode;
  /** 当前扫描端进程位宽：32 位驱动只能被 ia32 版枚举，反之亦然 */
  arch?: string;
  dsmLoaded?: boolean;
  dsmPath?: string;
  /** DSM 加载失败时各候选路径的探试记录 */
  dsmSearch?: string;
  openDsmRc?: number;
  conditionCode?: number;
  windowCreated?: boolean;
  /** 桥接进程 stderr 原文：现场自证的原始证据 */
  bridgeStderr?: string;
  exitCode?: number | null;
}

export interface ScannerCapabilities {
  sourceName: string;
  maxDpi: number;
  supportsDuplex: boolean;
  supportsADF: boolean;
  colorModes: string[];
  paperSizes: string[];
}

export interface ScanPage {
  path: string;
  page: number;
  side: "front" | "back";
  width: number;
  height: number;
  dpi_x?: number;
  dpi_y?: number;
}

export interface BridgeScanResult {
  status: "ok" | "error";
  page_count: number;
  pages: ScanPage[];
  message?: string;
}

export interface ScanSessionConfig {
  identityMode?: "strict" | "legacy";
  cardId: string;
  /** 扫描端按考试入口发起时显式绑定的考试 ID；多场活跃考试共用同一张答题卡时用于消歧 */
  examId?: number | null;
  /** 会话考试来源（'remote' 表示远端考试在本机暂存，服务端一律禁入本机正式成绩并隔离本机历史回执） */
  examOrigin?: "remote" | "local" | null;
  sessionName: string;
  sourceName: string;
  dpi: number;
  duplex: boolean;
  colorMode: "gray" | "color" | "bw";
  paperSize: "A4" | "Letter" | "A3";
  maxPages: number;
  showUi?: boolean;
  /**
   * 等待下一页（ADF 送纸）的空闲超时，毫秒。
   * 由路由层 normalizePageTimeoutMs 兜底为 PAGE_TIMEOUT_DEFAULT_MS（60s）后必定带上——
   * 随包预编译 exe 的内部默认仍是 15s，所以「留空」不能依赖 native。
   */
  pageTimeoutMs?: number;
}

export interface LiveObjectiveAnswerSummary {
  q: number;
  a: string;
}

export interface ScanProgressEvent {
  ocrStatus?: string;
  sessionId: string;
  /**
   * "warning" 表示「流程继续，但结果与设定不符」——目前用于扫描分辨率被驱动替代
   * （issue #331 ①）与整批一张红笔分数都没读到（issue #331 ③）。它不是 "error"：纸已经扫出来
   * 了，只是密度不是软件里设的那一份，或分数格里根本没读到笔迹，必须让老师在出分前看见而不是只留日志。
   */
  type: "scanning" | "page_done" | "ocr_start" | "ocr_page_done" | "ocr_done" | "error" | "warning" | "done" | "cancelled";
  recordId?: string;
  pageNum?: number;
  side?: string;
  /** 排版页序号、所属学生份分组索引及每份物理纸张数（用于多页/双面实时份数统计） */
  layoutPage?: number;
  groupIndex?: number;
  totalLayoutPages?: number;
  sheetsPerStudent?: number;
  totalPages?: number;
  /** 实时流式扫描/识别计数器（随扫随增） */
  scannedCount?: number;
  recognizedCount?: number;
  failedCount?: number;
  ocrQueueSize?: number;
  /** page_done 携带的图像尺寸与实际 DPI */
  width?: number;
  height?: number;
  dpiX?: number;
  dpiY?: number;
  /** ocr_page_done 携带的实时监控摘要 */
  studentId?: string | null;
  studentConf?: number;
  objectiveAnswers?: LiveObjectiveAnswerSummary[];
  objectiveScore?: number | null;
  subjectiveScore?: number | null;
  totalScore?: number | null;
  maxScore?: number | null;
  needsReviewCount?: number;
  scanQuality?: number | null;
  message?: string;
}
