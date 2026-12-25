/**
 * 扫描后处理的续接状态。
 *
 * 闪退/白屏后 React state 全丢：`postSessions` 没了，工作台也回不到后处理页，
 * 本机草稿即使还在也打不开。这里把「这批卡有哪些会话」和「上次停在哪张卷」存到
 * localStorage，重载后按卡号恢复；不涉及服务器状态，只是导航记忆。
 */
const SESSIONS_PREFIX = "projectx-postprocess-sessions/v1";
const ACTIVE_KEY = "projectx-postprocess-active/v1";
const VIEW_PREFIX = "projectx-postprocess-view/v1";
const ROTATION_PREFIX = "projectx-postprocess-rotation/v1";

export interface PostprocessSessionRef { sessionId: string; pageCount: number; }
export interface PostprocessViewState {
  view: "results" | "correction" | "queue";
  sessionId: string;
  groupId: string;
  /** 同一组可能有多条异常项（考号 + 存疑等）：恢复时要回到具体那一条，不能只按组找第一条。 */
  itemId?: string;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : null;
  } catch {
    return null;
  }
}

let warnedWriteFailure = false;

function writeJson(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // 恢复标记只是导航记忆：失败时不影响本次操作，但要留下一次痕迹，
    // 否则现场只会看到「崩溃后怎么没回到原处」而没有任何线索。
    if (!warnedWriteFailure) {
      warnedWriteFailure = true;
      console.warn("[scanner] 本机恢复标记写入失败（配额已满或存储被禁用），崩溃后可能无法自动回到上次位置");
    }
    return false;
  }
}

export type ExamOriginSource = "remote" | "local";

export interface ExamScopeRef {
  examId?: number | null;
  examSource?: ExamOriginSource | null;
  examServerUrl?: string;
}

function normalizeExamScope(examId?: number | null): number | null {
  return typeof examId === "number" && Number.isSafeInteger(examId) && examId > 0 ? examId : null;
}

function normalizeExamOriginSegment(examId?: number | null, examSource?: ExamOriginSource | null, examServerUrl?: string): string {
  const id = normalizeExamScope(examId);
  if (id === null) return "";
  const src = examSource === "remote" ? "remote" : examSource === "local" ? "local" : "unspecified";
  const server = src === "remote" ? (examServerUrl ?? "").trim().replace(/\/+$/, "") : "";
  return server ? `/exam:${src}:${encodeURIComponent(server)}:${id}` : `/exam:${src}:${id}`;
}

export function readPostprocessSessions(
  cardId: string,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): PostprocessSessionRef[] {
  const saved = readJson<{ at?: number; userId?: unknown; sessions?: unknown }>(
    sessionsKey(cardId, userId, examId, examSource, examServerUrl)
  );
  if (!saved || typeof saved.at !== "number" || !Array.isArray(saved.sessions)) return [];
  if (userId != null && saved.userId !== userId) return [];
  return saved.sessions.filter((item): item is PostprocessSessionRef => Boolean(item)
    && typeof (item as PostprocessSessionRef).sessionId === "string"
    && typeof (item as PostprocessSessionRef).pageCount === "number");
}

export function writePostprocessSessions(
  cardId: string,
  sessions: PostprocessSessionRef[],
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): void {
  if (!cardId) return;
  writeJson(sessionsKey(cardId, userId, examId, examSource, examServerUrl), {
    at: Date.now(),
    userId: typeof userId === "number" ? userId : null,
    sessions,
  });
}

/** 扫描机常多人共用且同卡可能复用到多场/多端考试：按「账号 + 卡（+ 来源/地址/考试）」隔离恢复列表。 */
function sessionsKey(
  cardId: string,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): string {
  const base = `${SESSIONS_PREFIX}/${typeof userId === "number" ? userId : "anon"}/${encodeURIComponent(cardId)}`;
  return `${base}${normalizeExamOriginSegment(examId, examSource, examServerUrl)}`;
}

/**
 * 落盘该记到哪张卡上：有当前选择就用它；选择已被清空（返回卡片列表）时用「刚才那张卡」，
 * 但必须同一个账号——否则上一个账号的卡会被写进新账号的槽位，覆盖人家自己的恢复列表。
 */
export function resolvePersistCardId(
  selectedCardId: string,
  last: { userId: number; cardId: string } | null,
  userId?: number | null,
): string {
  if (selectedCardId) return selectedCardId;
  if (!last || userId == null || last.userId !== userId) return "";
  return last.cardId;
}

/**
 * 扫描机多人共用：活动卡也按账号存。共用一个槽位的话，后登录的人既看不到前一个人的
 * 恢复入口，还会在登录时把它删掉，前一个人回来就失去自动回到后处理页的机会。
 */
function activeKey(userId?: number | null): string {
  return `${ACTIVE_KEY}/${typeof userId === "number" ? userId : "anon"}`;
}

export interface ActivePostprocessInfo {
  cardId: string;
  cardTitle: string;
  examId: number | null;
  examSource: ExamOriginSource | null;
  examServerUrl: string;
  examName: string;
  participantCount: number;
  userId: number | null;
  at: number;
}

export function readActivePostprocess(userId?: number | null): ActivePostprocessInfo | null {
  const saved = readJson<{
    cardId?: unknown;
    cardTitle?: unknown;
    examId?: unknown;
    examSource?: unknown;
    examServerUrl?: unknown;
    examName?: unknown;
    participantCount?: unknown;
    userId?: unknown;
    at?: unknown;
  }>(activeKey(userId));
  if (!saved || typeof saved.cardId !== "string" || typeof saved.at !== "number") return null;
  if (userId != null && saved.userId !== userId) return null;
  const parsedExamId = Number(saved.examId);
  const examSource: ExamOriginSource | null =
    saved.examSource === "remote" ? "remote" : saved.examSource === "local" ? "local" : null;
  return {
    cardId: saved.cardId,
    cardTitle: typeof saved.cardTitle === "string" ? saved.cardTitle : saved.cardId,
    examId: Number.isSafeInteger(parsedExamId) && parsedExamId > 0 ? parsedExamId : null,
    examSource,
    examServerUrl: typeof saved.examServerUrl === "string" ? saved.examServerUrl : "",
    examName: typeof saved.examName === "string" ? saved.examName : "",
    participantCount: typeof saved.participantCount === "number" && saved.participantCount >= 0 ? saved.participantCount : 0,
    userId: typeof saved.userId === "number" ? saved.userId : null,
    at: saved.at,
  };
}

export function writeActivePostprocess(
  cardId: string,
  cardTitle: string,
  userId: number | null | undefined,
  exam?: { examId?: number | null; examSource?: ExamOriginSource | null; examServerUrl?: string; examName?: string; participantCount?: number }
): void {
  if (!cardId) return;
  writeJson(activeKey(userId), {
    cardId,
    cardTitle,
    examId: normalizeExamScope(exam?.examId),
    examSource: exam?.examSource === "remote" ? "remote" : exam?.examSource === "local" ? "local" : null,
    examServerUrl: (exam?.examServerUrl ?? "").trim().replace(/\/+$/, ""),
    examName: exam?.examName ?? "",
    participantCount: typeof exam?.participantCount === "number" && exam.participantCount >= 0 ? exam.participantCount : 0,
    userId: typeof userId === "number" ? userId : null,
    at: Date.now(),
  });
}

export function clearActivePostprocess(userId?: number | null): void {
  try { localStorage.removeItem(activeKey(userId)); } catch { /* ignore */ }
}

/** 多人共用一台扫描机或同卡复用到多场/多端考试时，停留视图按「账号 + 卡（+ 来源/地址/考试）」隔离。 */
export function readPostprocessView(
  cardId: string,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): PostprocessViewState | null {
  const saved = readJson<PostprocessViewState & { at?: number }>(viewKey(cardId, userId, examId, examSource, examServerUrl));
  if (!saved || typeof saved.at !== "number") return null;
  if (saved.view !== "results" && saved.view !== "correction" && saved.view !== "queue") return null;
  if (typeof saved.sessionId !== "string" || typeof saved.groupId !== "string") return null;
  return {
    view: saved.view,
    sessionId: saved.sessionId,
    groupId: saved.groupId,
    ...(typeof saved.itemId === "string" ? { itemId: saved.itemId } : {}),
  };
}

export function writePostprocessView(
  cardId: string,
  state: PostprocessViewState,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): void {
  writeJson(viewKey(cardId, userId, examId, examSource, examServerUrl), { ...state, at: Date.now() });
}

/** 正常离开后处理页时清掉停留位置；只有闪退/进程崩溃不会走到这里，才会在下次打开时恢复。 */
export function clearPostprocessView(
  cardId: string,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): void {
  try { localStorage.removeItem(viewKey(cardId, userId, examId, examSource, examServerUrl)); } catch { /* ignore */ }
}

function viewKey(
  cardId: string,
  userId?: number | null,
  examId?: number | null,
  examSource?: ExamOriginSource | null,
  examServerUrl?: string,
): string {
  const base = `${VIEW_PREFIX}/${typeof userId === "number" ? userId : "anon"}/${encodeURIComponent(cardId)}`;
  return `${base}${normalizeExamOriginSegment(examId, examSource, examServerUrl)}`;
}

export type CardImageRotation = 0 | 90 | 180 | 270;

/** 横向扫描件的显示旋转按「账号 + 卡」记住：同一张卡切到下一份不再回到 0°。 */
export function readPostprocessRotation(cardId: string, userId?: number | null): CardImageRotation {
  const saved = readJson<{ rotation?: unknown; userId?: unknown }>(rotationKey(cardId, userId));
  if (!saved || (userId != null && saved.userId !== userId)) return 0;
  return saved.rotation === 90 || saved.rotation === 180 || saved.rotation === 270 ? saved.rotation : 0;
}

export function writePostprocessRotation(cardId: string, rotation: CardImageRotation, userId?: number | null): void {
  if (!cardId) return;
  writeJson(rotationKey(cardId, userId), { rotation, userId: typeof userId === "number" ? userId : null });
}

function rotationKey(cardId: string, userId?: number | null): string {
  return `${ROTATION_PREFIX}/${typeof userId === "number" ? userId : "anon"}/${encodeURIComponent(cardId)}`;
}
