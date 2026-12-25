import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { rootDir } from "../storage";
import type { BridgeScanResult, ScanPage, ScannerSourcesResult } from "./scanner-types";

// 进行中的扫描子进程注册表：sessionId → 桥接子进程及其身份快照，
// 供取消接口终止扫描（M4b：不再只关 SSE，真正杀进程）
interface ActiveScan {
  child: ReturnType<typeof spawn>;
  identity: BridgeProcessIdentity;
  /** 是否已观察到退出（close / error 任一）。兜底强杀必须先看这个，只看 exitCode 会漏掉信号退出。 */
  exited: boolean;
  /** 兜底强杀的计时器；子进程一退出就清掉，避免在 PID 被复用后再去杀别的进程（安全 R38）。 */
  fallbackTimer?: ReturnType<typeof setTimeout>;
}

const activeScans = new Map<string, ActiveScan>();

// 已请求取消的会话集合：取消可能早于子进程注册到达（POST 202 后立即取消），
// 子进程尚未注册时无法杀进程，靠此集合在 runBridge spawn 前拦截启动
const cancelRequested = new Set<string>();

/** 启动时记录下来的「这是谁」，强杀前要用它确认 PID 还没被复用（安全 R38）。 */
export interface BridgeProcessIdentity {
  exePath: string;
  startedAtMs: number;
  parentPid: number;
}

/** 从操作系统读回的真实进程信息；任何一项读不到都不允许强杀。 */
export interface WindowsProcessInfo {
  exePath: string | null;
  startedAtMs: number | null;
  parentPid: number | null;
}

/** 启动时刻与系统记录的时刻允许的偏差：同一进程应为毫秒级，留 5 秒余量给时钟粒度。 */
const IDENTITY_TOLERANCE_MS = 5000;

/**
 * PID 在 Windows 上会被回收复用，`taskkill /F /T /PID` 打到的可能是一个完全无关的进程
 * （连它整棵子树一起带走）。三条同时成立才认账：父进程仍是本 Node 进程、可执行文件路径一致、
 * 创建时刻与记录的启动时刻吻合。任一项读不到（权限不足、进程已消失）一律判为不匹配。
 */
export function matchesBridgeProcess(actual: WindowsProcessInfo | null, expected: BridgeProcessIdentity): boolean {
  if (!actual || actual.exePath === null || actual.startedAtMs === null || actual.parentPid === null) return false;
  if (actual.parentPid !== expected.parentPid) return false;
  if (path.resolve(actual.exePath).toLowerCase() !== path.resolve(expected.exePath).toLowerCase()) return false;
  return Math.abs(actual.startedAtMs - expected.startedAtMs) <= IDENTITY_TOLERANCE_MS;
}

/**
 * 用 CIM 读回进程的真实身份。`CreationDate` 由 PowerShell 转成本地时间后按
 * `[DateTimeOffset]::new($dt)`（单参）取 epoch 毫秒——单参构造会沿用 DateTime 自身的时区语义，
 * 因此不会像「按字符串比较 ISO」那样在时区上翻车（参见第四批 R11 的 SQLite 时间窗事故）。
 */
export async function queryWindowsProcessInfo(pid: number): Promise<WindowsProcessInfo | null> {
  if (process.platform !== "win32") return null;
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return null;
  const script =
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${target}'; ` +
    `if ($p) { '{0}|{1}|{2}' -f [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds(), $p.ParentProcessId, $p.ExecutablePath }`;
  const stdout = await new Promise<string>((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 8000 },
      (error, out) => resolve(error ? "" : String(out)),
    );
  });
  const line = stdout.trim().split(/\r?\n/)[0];
  if (!line) return null;
  const [startedRaw, parentRaw, exeRaw] = line.split("|");
  const startedAtMs = Number(startedRaw);
  const parentPid = Number(parentRaw);
  return {
    exePath: exeRaw && exeRaw !== "null" ? exeRaw : null,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    parentPid: Number.isFinite(parentPid) ? parentPid : null,
  };
}

export type ForceKillDecision = "kill" | "skip-exited" | "skip-unverified";

/**
 * 兜底强杀的判定，抽成纯函数是为了让 verify 脚本能直接断言「认不出身份就不杀」，
 * 不必真去 spawn 一个 Windows 桥接进程。
 */
export function decideForceKill(
  actual: WindowsProcessInfo | null,
  expected: BridgeProcessIdentity,
  exited: boolean,
): ForceKillDecision {
  if (exited) return "skip-exited";
  return matchesBridgeProcess(actual, expected) ? "kill" : "skip-unverified";
}

/** 兜底强杀：先确认「这个 PID 还是我们启动的那个桥接进程」，认不出来就不杀。 */
async function forceKillBridgeTree(active: ActiveScan): Promise<void> {
  if (hasExited(active)) return;
  const pid = active.child.pid;
  if (!pid) return;
  const info = await queryWindowsProcessInfo(pid);
  // 异步查询期间子进程可能已经自己退出了，判定要拿查询后的最新状态再做一次。
  const decision = decideForceKill(info, active.identity, hasExited(active));
  if (decision !== "kill") {
    console.warn(
      `[twain-bridge] 已跳过兜底强杀（${decision}）：无法确认 PID ${pid} 仍是本次启动的桥接进程` +
        `（可能已退出且 PID 被系统复用），交由桥接超时兜底，不会波及无关进程`,
    );
    return;
  }
  execFile("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true }, () => {
    // 强杀结果不阻塞调用方；失败时进程也会被桥接超时兜底
  });
}

function hasExited(active: ActiveScan): boolean {
  return active.exited || active.child.exitCode !== null || active.child.signalCode !== null;
}

/** 子进程退出（error / close 任一）：标记退出并清掉兜底强杀计时器——留着它就会在 PID 被复用后误杀。 */
function retireActiveScan(sessionId: string): void {
  const active = activeScans.get(sessionId);
  activeScans.delete(sessionId);
  if (!active) return;
  active.exited = true;
  if (active.fallbackTimer) clearTimeout(active.fallbackTimer);
}

/** 仅供验证脚本断言：仍被视为「活着」的桥接子进程数（退出后必须归零，否则兜底强杀会打到复用的 PID）。 */
export function liveBridgeCount(): number {
  let n = 0;
  for (const active of activeScans.values()) {
    if (!hasExited(active)) n++;
  }
  return n;
}

/** 取消指定会话的扫描：记录取消意图 + 杀主进程，2 秒后若仍存活且身份可确认，用 taskkill /F /T 强杀进程树。
 *  返回是否找到并终止了正在运行的子进程（未注册的由 cancelRequested 拦截）。 */
export function cancelScan(sessionId: string): boolean {
  cancelRequested.add(sessionId);

  const active = activeScans.get(sessionId);
  if (!active || hasExited(active)) {
    return false; // 子进程尚未注册或已退出，交由 runBridge 的取消检查拦截
  }

  active.child.kill(); // Windows 下 SIGTERM → TerminateProcess

  const timer = setTimeout(() => {
    void forceKillBridgeTree(active);
  }, 2000);
  timer.unref();
  active.fallbackTimer = timer;
  return true;
}

/** 该会话是否处于已请求取消状态（scan() 重试前判断用，避免取消被当成设备失败重试） */
export function isCancelRequested(sessionId: string): boolean {
  return cancelRequested.has(sessionId);
}


function processResourcesPath(): string | undefined {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
}

function nativeResourceDir(): string {
  return process.arch === "ia32" ? "win-ia32" : "win-x64";
}

function nativeBuildPlatform(): string {
  return process.arch === "ia32" ? "Win32" : "x64";
}

export function resolveScannerBridgeExe(): string {
  const configured = process.env.SCANNER_BRIDGE_EXE;
  const resourcesPath = processResourcesPath();
  const resourceDir = nativeResourceDir();
  const buildPlatform = nativeBuildPlatform();
  const candidates = [
    configured,
    resourcesPath ? path.join(resourcesPath, "native", resourceDir, "scanner-bridge.exe") : undefined,
    path.join(rootDir, "resources", "native", resourceDir, "scanner-bridge.exe"),
    path.join(rootDir, "native", "ScannerBridge", "scanner-bridge", buildPlatform, "Release", "scanner-bridge.exe"),
    path.join(rootDir, "native", "ScannerBridge", "scanner-bridge", buildPlatform, "Debug", "scanner-bridge.exe")
  ].filter((item): item is string => Boolean(item));

  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`未找到扫描仪桥接程序，已检查路径：${candidates.join("; ")}`);
  }
  return found;
}

/** runBridge 失败时携带的桥接进程信息，供上层给出可定位的结论 */
export interface BridgeFailure extends Error {
  bridgeExitCode?: number | null;
  bridgeStderr?: string;
  bridgeStdout?: string;
}

function bridgeFailure(message: string, fields: Omit<BridgeFailure, keyof Error>): BridgeFailure {
  return Object.assign(new Error(message), fields);
}

const PAGE_SAVED_PREFIX = "[ScannerBridge][PAGE_SAVED] ";

/**
 * 解析新版 scanner-bridge 逐页落盘后在 stderr 上刷出的事件行：
 * `[ScannerBridge][PAGE_SAVED] {"path":"...","page":1,"side":"front","width":...,"height":...,"dpi_x":...,"dpi_y":...}`
 * 仅在落盘 rename 完成后由原生侧发出，供扫描服务端边扫边出图与流式入队识别。
 */
export function parseBridgePageSavedLine(line: string): ScanPage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(PAGE_SAVED_PREFIX)) return null;
  const rawJson = trimmed.slice(PAGE_SAVED_PREFIX.length).trim();
  if (!rawJson) return null;
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof obj.path !== "string" || !obj.path.trim()) return null;
    const side = obj.side === "back" ? "back" : obj.side === "front" ? "front" : null;
    if (!side) return null;
    const page = Number(obj.page);
    const width = Number(obj.width);
    const height = Number(obj.height);
    if (!Number.isFinite(page) || page <= 0) return null;
    const result: ScanPage = {
      path: obj.path,
      page: Math.trunc(page),
      side,
      width: Number.isFinite(width) && width >= 0 ? Math.trunc(width) : 0,
      height: Number.isFinite(height) && height >= 0 ? Math.trunc(height) : 0,
    };
    const dpiX = Number(obj.dpi_x);
    const dpiY = Number(obj.dpi_y);
    if (Number.isFinite(dpiX) && dpiX > 0) result.dpi_x = dpiX;
    if (Number.isFinite(dpiY) && dpiY > 0) result.dpi_y = dpiY;
    return result;
  } catch {
    return null;
  }
}

function runBridge(
  args: string[],
  timeoutMs = 120_000,
  sessionId?: string,
  env?: NodeJS.ProcessEnv,
  refreshOnProgress = false,
  onPageSaved?: (page: ScanPage) => void,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const exePath = resolveScannerBridgeExe();

  // 取消检查：用户已请求取消（可能早于本函数执行），直接拒绝启动扫描
  if (sessionId && cancelRequested.has(sessionId)) {
    return Promise.reject(new Error("扫描已取消"));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(exePath, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: env ?? process.env
    });

    if (sessionId) {
      const active: ActiveScan = {
        child,
        // 身份快照（安全 R38）：兜底强杀前先比对这三项，避免打到被复用的 PID。
        identity: { exePath, startedAtMs: Date.now(), parentPid: process.pid },
        exited: false,
      };
      activeScans.set(sessionId, active);
      // 子进程已注册，后续取消走杀进程路径，清除待启动拦截标志
      cancelRequested.delete(sessionId);
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stderrDecoder = new StringDecoder("utf8");
    let stderrLine = "";
    let stderrEnded = false;
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const handleStderrLine = (line: string) => {
      // 不限页数时按实际帧进度续期，避免运行超过一小时的正常批次被总时长截断。
      if (refreshOnProgress && (/^\[ScannerBridge\] (?:Page \d+ (?:front|back): capturing|page \d+ done, pending=)/.test(line)
        || line.trimStart().startsWith(PAGE_SAVED_PREFIX))) {
        timeout.refresh();
      }
      if (onPageSaved) {
        const savedPage = parseBridgePageSavedLine(line);
        if (savedPage) {
          try {
            onPageSaved(savedPage);
          } catch (cbErr) {
            console.error("[twain-bridge] onPageSaved callback failed:", cbErr);
          }
        }
      }
      logBridgeStderr(line);
    };

    const flushStderr = () => {
      if (stderrEnded) return;
      stderrEnded = true;
      const tail = stderrLine + stderrDecoder.end();
      stderrLine = "";
      if (tail) handleStderrLine(tail);
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      const lines = (stderrLine + stderrDecoder.write(chunk)).split("\n");
      stderrLine = lines.pop() ?? "";
      for (const line of lines) {
        handleStderrLine(line);
      }
    });
    child.stderr.on("end", flushStderr);

    child.on("error", (error) => {
      clearTimeout(timeout);
      if (sessionId) {
        retireActiveScan(sessionId);
      }
      // spawn 级失败：exe 不存在、无权执行等。0xC0000135/0xC000007B 这类
      // DLL 加载失败会在 close 事件里以退出码形式出现，不走这里。
      reject(bridgeFailure(`无法启动扫描桥接程序（${error.message}）`, {
        bridgeExitCode: null,
        bridgeStderr: Buffer.concat(stderrChunks).toString("utf8").trim()
      }));
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      flushStderr();
      if (sessionId) {
        retireActiveScan(sessionId);
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();

      if (timedOut) {
        reject(bridgeFailure(`扫描仪桥接程序超时（${timeoutMs}ms）`, {
          bridgeExitCode: code,
          bridgeStderr: stderr,
          bridgeStdout: stdout
        }));
        return;
      }

      if (code !== 0 && !stdout.trim()) {
        reject(bridgeFailure(describeBridgeFailure(code, stderr), {
          bridgeExitCode: code,
          bridgeStderr: stderr,
          bridgeStdout: stdout
        }));
        return;
      }

      // 注意：非零退出码但 stdout 有内容属于正常路径——native 的 list/scan 在
      // 「没有可用数据源」时也会输出结构化 JSON 并返回 1，stderr 里的细节由调用方取用。
      resolve({ stdout, stderr, code });
    });
  });
}

function parseBridgeJson(stdout: string): Record<string, unknown> {
  const text = stdout.trim();
  if (!text) throw new Error("扫描仪桥接程序返回空数据");
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * 把桥接进程的 stderr 逐行写进服务端日志（Electron 下即 main.log）。
 * native 侧的关键诊断（CAP_XFERCOUNT 协商结果、每页 pending 张数、FEEDERLOADED 复核、
 * 等纸超时退出原因）只打在 stderr；此前 runBridge 捕获后无人读取，
 * 「只扫一张」这类现场问题完全没有取证手段。行级原文照搬，不做裁剪。
 */
function logBridgeStderr(stderr: string): void {
  for (const line of stderr.split(/\r?\n/)) {
    const text = line.trim();
    if (text) console.log(`[scanner-bridge] ${text}`);
  }
}

/** 把桥接进程的常见 Windows 退出码翻译成可操作的中文提示（探测/扫描共用）。 */
export function describeBridgeFailure(code: number | null, stderr: string): string {
  if (code === null || code === undefined) {
    return `扫描仪桥接程序被异常终止${stderr ? `：${stderr}` : ""}`;
  }
  const unsigned = code >>> 0;
  // 0xC0000135 STATUS_DLL_NOT_FOUND：进程启动时未能解析到某个依赖 DLL。
  // v2.5.6：2.5.5 起运行库已随包分发，故"缺少 VC++ 运行库"不再是唯一解释——
  // 现场实测 DLL 齐全却仍报此码时，多为安装不完整或文件被安全软件隔离。
  // 文案改为并列可能原因，不再一口断定缺运行库（避免误导排查方向）。
  if (unsigned === 0xc0000135) {
    return "扫描组件无法启动（缺少运行库或文件被安全软件隔离）。" +
      "请确认安装完整，尤其是 resources/native/" + nativeResourceDir() + " 下的运行库文件，" +
      "并把安装目录加入安全软件白名单。该错误由 Windows 报告，与扫描仪或驱动无关。";
  }
  // 0xC000007B STATUS_INVALID_IMAGE_FORMAT：位宽不匹配或 DLL 损坏
  if (unsigned === 0xc000007b) {
    return "扫描桥接程序无法加载（映像格式无效，通常为 32/64 位不匹配）。" +
      "请确认当前安装包位数与扫描仪驱动位数一致：老旧扫描仪多为 32 位驱动，需使用 ia32 版扫描端。";
  }
  // 0xC0000142 STATUS_DLL_INIT_FAILED：DLL 初始化失败（运行库被安全软件拦截或版本冲突）
  if (unsigned === 0xc0000142) {
    return "扫描桥接程序启动失败（DLL 初始化失败）。" +
      "常见原因是安全软件拦截了安装目录下的运行库，或将安装目录放入了受限路径。请调整后重试。";
  }
  // 0xC0000005 ACCESS_VIOLATION：多为 TWAIN 驱动与 32 位进程不兼容或驱动损坏
  if (unsigned === 0xc0000005) {
    return "扫描桥接程序在访问 TWAIN 设备时崩溃（常见原因：扫描仪驱动与 32 位进程不兼容或驱动损坏）。" +
      "请重装/更新扫描仪驱动后重试，期间可用「导入阅卷」方式导入已扫好的图片判分。";
  }
  return `扫描仪桥接程序退出，错误码：${code}${stderr ? `，错误信息：${stderr}` : ""}`;
}

/** 当前扫描端进程位宽对应的原生资源目录名（与 nativeResourceDir 一致的对外可读形式）。 */
function runtimeArch(): string {
  return process.arch === "ia32" ? "ia32" : process.arch === "x64" ? "x64" : process.arch;
}

/** 位宽不匹配是「检测不到扫描仪」的高频根因，且从现象上无法与「没接设备」区分，故显式提示。 */
export function archMismatchHint(): string {
  if (process.arch === "ia32") {
    return "当前为 32 位扫描端，只能枚举 32 位 TWAIN 驱动；若该扫描仪仅提供 64 位驱动，请改用 x64 版扫描端。";
  }
  if (process.arch === "x64") {
    return "当前为 64 位扫描端，只能枚举 64 位 TWAIN 驱动；老旧扫描仪多为 32 位驱动，此时请改用 ia32 版扫描端。";
  }
  return "";
}

const FALLBACK_SOURCES_MESSAGE: Record<string, string> = {
  DSM_LOAD_FAILED: "无法加载 TWAIN 数据源管理器（TWAINDSM.dll）",
  OPENDSM_FAILED: "TWAIN 数据源管理器打开失败",
  WINDOW_CREATE_FAILED: "扫描桥接程序无法创建 TWAIN 宿主窗口",
  NO_SOURCES: "未枚举到任何扫描仪驱动",
  BRIDGE_EXIT_NONZERO: "扫描桥接程序异常退出",
  BRIDGE_NO_OUTPUT: "扫描桥接程序未返回可解析的结果",
  BRIDGE_MISSING: "未找到扫描桥接程序",
  UNKNOWN: "扫描仪检测失败"
};

/**
 * 从桥接输出反推根因。新版 exe 直接给出 `code`；旧版 exe 只有字段缺失的 JSON，
 * 用 stderr 关键字与退出码兜底推断——保证不重编译 exe 也能拿到可定位的结论。
 */
export function deriveSourcesCode(
  payload: Record<string, unknown>,
  stderr: string,
  exitCode: number | null
): string {
  const explicit = payload.code;
  if (typeof explicit === "string" && explicit) return explicit;

  const log = `${stderr}\n${typeof payload.message === "string" ? payload.message : ""}`;
  if (/OPENDSM/i.test(log) || /ConditionCode/i.test(log)) return "OPENDSM_FAILED";
  if (/TWAINDSM|twain_32|LoadLibrary|DSM/i.test(log) && /fail|无法|失败|缺少|错误|error/i.test(log)) {
    return "DSM_LOAD_FAILED";
  }
  // 旧版 exe 的 list 会输出合法 JSON（可能是空的 sources 数组）并以 1 退出（1 = 无源）：
  // 先按输出判定，避免把「正常但无驱动」误报成「桥接程序异常退出」（评审 P2）。
  if (Array.isArray(payload.sources)) return payload.sources.length > 0 ? "OK" : "NO_SOURCES";
  if (exitCode !== null && exitCode !== 0) return "BRIDGE_EXIT_NONZERO";
  return "NO_SOURCES";
}

export async function listSources(): Promise<ScannerSourcesResult> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;

  try {
    const outcome = await runBridge(["list"], 15_000);
    stdout = outcome.stdout;
    stderr = outcome.stderr;
    exitCode = outcome.code;
  } catch (error) {
    // 桥接程序压根起不来（exe 缺失 / 缺运行库 / 位宽错误）：describeBridgeFailure 已给出中文原因
    const failure = error as BridgeFailure;
    const startedButExited = failure.bridgeExitCode !== undefined && failure.bridgeExitCode !== null;
    const code = startedButExited ? "BRIDGE_EXIT_NONZERO" : "BRIDGE_MISSING";
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      sources: [],
      code,
      message,
      hint: startedButExited
        ? "桥接程序已启动但立即退出，通常是运行库缺失或位数不匹配；详见下方原始输出。"
        : "请确认安装包完整（resources/native 目录存在）后重新安装。",
      arch: runtimeArch(),
      exitCode: failure.bridgeExitCode ?? null,
      bridgeStderr: failure.bridgeStderr
    };
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseBridgeJson(stdout);
  } catch (error) {
    return {
      status: "error",
      sources: [],
      code: "BRIDGE_NO_OUTPUT",
      message: `${FALLBACK_SOURCES_MESSAGE.BRIDGE_NO_OUTPUT}：${error instanceof Error ? error.message : String(error)}`,
      hint: "这通常意味着安装的扫描端与本机不兼容（位数或运行库）。请附上下方原始输出以便定位。",
      arch: runtimeArch(),
      exitCode,
      bridgeStderr: stderr
    };
  }

  const code = deriveSourcesCode(payload, stderr, exitCode);
  const rawSources = Array.isArray(payload.sources) ? payload.sources : [];
  const sources = rawSources
    .map((item) => (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
      ? { name: (item as { name: string }).name }
      : null))
    .filter((item): item is { name: string } => item !== null && item.name.length > 0);

  const ok = code === "OK" && sources.length > 0;

  return {
    status: ok ? "ok" : "error",
    sources,
    code: code as ScannerSourcesResult["code"],
    message: ok
      ? undefined
      : (typeof payload.message === "string" && payload.message) || FALLBACK_SOURCES_MESSAGE[code] || FALLBACK_SOURCES_MESSAGE.UNKNOWN,
    hint: ok ? undefined : (typeof payload.hint === "string" && payload.hint) || archMismatchHint(),
    arch: typeof payload.arch === "string" ? payload.arch : runtimeArch(),
    dsmLoaded: typeof payload.dsm_loaded === "boolean" ? payload.dsm_loaded : undefined,
    dsmPath: typeof payload.dsm_path === "string" ? payload.dsm_path : undefined,
    dsmSearch: typeof payload.dsm_search === "string" ? payload.dsm_search : undefined,
    openDsmRc: typeof payload.open_dsm_rc === "number" ? payload.open_dsm_rc : undefined,
    conditionCode: typeof payload.condition_code === "number" ? payload.condition_code : undefined,
    windowCreated: typeof payload.window_created === "boolean" ? payload.window_created : undefined,
    bridgeStderr: stderr || undefined,
    exitCode
  };
}

/** 每帧预算含完整等纸超时与 5s 传输余量，另留最终等纸及 5 分钟配置/收尾余量。
 * 不限页数时用一小时看门狗，并由真实帧进度续期。maxPages 按图像帧计数。 */
export function scanTimeoutMs(maxPages: number, pageTimeoutMs = 60_000): number {
  const pageWaitMs = Number.isFinite(pageTimeoutMs) && pageTimeoutMs > 0 ? Math.ceil(pageTimeoutMs) : 60_000;
  if (maxPages > 0) return Math.max(600_000, (maxPages + 1) * pageWaitMs + maxPages * 5_000 + 300_000);
  return 3_600_000;
}

export async function scan(config: {
  sourceName: string;
  dpi: number;
  duplex: boolean;
  colorMode: string;
  paperSize: string;
  outputDir: string;
  filePrefix: string;
  maxPages: number;
  showUi?: boolean;
  /** 等下一页(ADF 送纸)的空闲超时;路由层恒会传规范化后的值(默认 60s),不要指望 exe 内部默认(旧包为 15s) */
  pageTimeoutMs?: number;
}, sessionId?: string, onPageSaved?: (page: ScanPage) => void): Promise<BridgeScanResult> {
  const args: string[] = [
    "scan",
    "--source", config.sourceName,
    "--dpi", String(config.dpi),
    "--mode", config.colorMode,
    "--size", config.paperSize,
    "--output", config.outputDir,
    "--prefix", config.filePrefix,
    // native 的 --max-pages 按物理张计数（pageNum 每张 +1，双面时背面复用同一号），
    // 而 config.maxPages 是「页」语义（双面=张×2）。直接透传会让双面一次扫到 2 倍张数，
    // 故折算回张数再交给 native；超时与上传页容量仍按页（config.maxPages）估算。
    "--max-pages", String(config.duplex ? Math.ceil(config.maxPages / 2) : config.maxPages)
  ];

  if (config.pageTimeoutMs && config.pageTimeoutMs > 0) {
    args.push("--page-timeout-ms", String(config.pageTimeoutMs));
  }

  if (config.duplex) {
    args.push("--duplex");
  }

  if (config.showUi) {
    args.push("--show-ui");
  }

  const frameLimit = config.duplex ? Math.ceil(config.maxPages / 2) * 2 : config.maxPages;
  const timeoutMs = scanTimeoutMs(frameLimit, config.pageTimeoutMs);
  // 单次尝试：设备无响应/零页失败在 native 侧以「结构化 JSON + 非零退出码」返回，
  // runBridge 只要 stdout 有内容就 resolve（不抛错），因此这类目标场景必须在这里
  // 把零页设备失败转成抛错，才能进入下面的双 DSM 重试。
  // 已有部分页（page_count>0）属中途失败，重试会重复扫描同一批纸，不重试。
  const attempt = async (env?: NodeJS.ProcessEnv): Promise<BridgeScanResult> => {
    const { stdout } = await runBridge(args, timeoutMs, sessionId, env, config.maxPages === 0, onPageSaved);
    const result = parseBridgeJson(stdout) as unknown as BridgeScanResult;
    if (result.status === "error" && result.page_count === 0) {
      const message = result.message || "扫描未产生任何页面";
      // Configuration and empty-feeder results cannot improve by changing DSM.
      if (!/DSM|未找到可用扫描仪|无法打开扫描仪|MSG_ENABLEDS/.test(message)) return result;
      throw Object.assign(new Error(message), { retryDsm: true });
    }
    return result;
  };
  try {
    return await attempt();
  } catch (firstError) {
    // 主动取消不重试；用户显式指定过 TWAIN_DSM_DLL 时尊重其配置，不自动切换
    if ((sessionId && isCancelRequested(sessionId)) || process.env.TWAIN_DSM_DLL
      || !(firstError as { retryDsm?: boolean }).retryDsm) throw firstError;
    const firstMessage = firstError instanceof Error ? firstError.message : String(firstError);
    console.warn(`[scanner] 首次扫描尝试失败（${firstMessage}），改用系统 twain_32.dll 重试一次`);
    try {
      return await attempt({ ...process.env, TWAIN_DSM_DLL: "C:\\Windows\\twain_32.dll" });
    } catch (secondError) {
      const secondMessage = secondError instanceof Error ? secondError.message : String(secondError);
      throw new Error(
        "扫描仪无响应（指示灯未转绿）。已先后尝试 TWAIN 2.x（TWAINDSM.dll）与系统兼容模式（twain_32.dll）均失败。\n" +
          `模式一：${firstMessage}\n模式二：${secondMessage}\n` +
          "建议：1) 关闭其它扫描软件（如柯达采集软件）后重试；2) 重启扫描仪；3) 重装/更新柯达 TWAIN 驱动。"
      );
    }
  }
}
