/// <reference types="vite/client" />

import { useState, useEffect, useRef } from "react";
import { useAuth } from "./auth/AuthContext";
import { fetchJson } from "./auth/api";
import { readServerUrl } from "./lib/scannerMode";
import { fetchCardDetailSynced, importCardLocally } from "./lib/scannerSync";
import { shortCardVersion } from "../../../shared/cardVersion";
import type { AnswerCard } from "../../../shared/types";
import { LoginPageScanner } from "./components/LoginPageScanner";
import { UploadProgressCard } from "./components/UploadProgressCard";
import { CardSelectPage } from "./components/CardSelectPage";
import { ScannerWorkspace } from "./components/ScannerWorkspace";
import { ScannerPostprocessPage } from "./components/ScannerPostprocessPage";
import { SkinOnboarding, shouldShowSkinOnboarding } from "./components/SkinOnboarding";
import { notify, Spinner } from "./components/ui/v2";
import { DEFAULT_SKIN, SKIN_CHOSEN_KEY } from "./components/SkinSwitcher";
import { skinPatchDecision } from "./lib/skinPatchGuard";
import { useSkinPreferenceWriter } from "./lib/skinSync";
import {
  clearActivePostprocess, clearPostprocessView, readActivePostprocess, readPostprocessSessions,
  resolvePersistCardId, writeActivePostprocess, writePostprocessSessions,
  type ExamOriginSource, type PostprocessSessionRef,
} from "./lib/postprocessResume";

type ExamScopeSnapshot = {
  examId: number | null;
  examSource: ExamOriginSource | null;
  examServerUrl: string;
};

function sameExamScope(a: ExamScopeSnapshot, b: ExamScopeSnapshot): boolean {
  if (a.examId !== b.examId) return false;
  if (a.examId === null) return true;
  if ((a.examSource ?? null) !== (b.examSource ?? null)) return false;
  if (a.examSource === "remote") {
    return a.examServerUrl.trim().replace(/\/+$/, "") === b.examServerUrl.trim().replace(/\/+$/, "");
  }
  return true;
}

// ── ScannerApp：三屏容器 ──
// page="select" → CardSelectPage（答题卡选择，含单科/大考双Tab）
// page="workspace" → ScannerWorkspace（TWAIN扫描 + 文件导入阅卷）
// page="postprocess" → ScannerPostprocessPage（每批扫完自动进入，可返回工作台续扫）

type Page = "select" | "workspace" | "postprocess";

function ScannerAppInner({ onUploadRegion }: { onUploadRegion: (node: HTMLDivElement | null) => void }) {
  const { user, loading, patchUserLocal, refreshUser } = useAuth();
  // 皮肤偏好回写（R49）：与 web 端共用同一套「成功更新权威快照 / 失败以服务端为准」的实现。
  const writeSkinPreference = useSkinPreferenceWriter();

  const [page, setPage] = useState<Page>("select");
  const [selectedCardId, setSelectedCardId] = useState<string>("");
  const [selectedCardTitle, setSelectedCardTitle] = useState<string>("");
  const [selectedExamId, setSelectedExamId] = useState<number | null>(null);
  const [selectedExamSource, setSelectedExamSource] = useState<ExamOriginSource | null>(null);
  const [selectedExamServerUrl, setSelectedExamServerUrl] = useState<string>("");
  const [selectedExamName, setSelectedExamName] = useState<string>("");
  const [selectedParticipantCount, setSelectedParticipantCount] = useState<number>(0);
  // 面板卸载后的交接要查服务端页数，回调可能晚于换卡：晚到的旧批次只能落回原卡或卡片列表。
  const currentCardIdRef = useRef("");
  currentCardIdRef.current = selectedCardId;
  const currentExamScopeRef = useRef<ExamScopeSnapshot>({ examId: null, examSource: null, examServerUrl: "" });
  currentExamScopeRef.current = { examId: selectedExamId, examSource: selectedExamSource, examServerUrl: selectedExamServerUrl };
  /** 卸载清理里的异步交接可能晚于换账号：用当前账号判断内存会话归属，闭包里的 user 可能是上一个账号。 */
  const currentUserIdRef = useRef<number | null>(null);
  currentUserIdRef.current = user?.id ?? null;
  /** 每个扫描会话的发起账号与考试来源归属：晚到交接即使当前已换人或换考，也只能写回原槽位。 */
  const scanSessionOwnersRef = useRef(
    new Map<string, { userId: number; examId: number | null; examSource: ExamOriginSource | null; examServerUrl: string }>()
  );
  // v2.7.2：本卡已扫完的批次会话；返回工作台续扫后新批次累加进来，异常队列共用同一份
  const [postSessions, setPostSessions] = useState<PostprocessSessionRef[]>([]);
  /** 离开工作台时 selectedCardId 会先被清空，而扫描面板的卸载清理要等到提交阶段才归档；
   *  落盘得认「刚才那张卡 + 那场考试（含来源）」。账号一起记：换账号后不能把上一个账号的卡写进新账号的槽位。 */
  const lastSelectionRef = useRef<{
    userId: number;
    cardId: string;
    examId: number | null;
    examSource: ExamOriginSource | null;
    examServerUrl: string;
  } | null>(null);
  useEffect(() => {
    if (!selectedCardId || !user) return;
    lastSelectionRef.current = {
      userId: user.id,
      cardId: selectedCardId,
      examId: selectedExamId,
      examSource: selectedExamSource,
      examServerUrl: selectedExamServerUrl,
    };
  }, [selectedCardId, selectedExamId, selectedExamSource, selectedExamServerUrl, user?.id]);
  /** 后处理页点「继续扫描」→ 回到工作台并自动开下一批；工作台消费后清掉，避免再次进入重复开扫。 */
  const [pendingContinueScan, setPendingContinueScan] = useState(false);
  /** 扫描会话已创建、结果页还没接管。崩溃重载要靠活动卡标记找回这一批，不能只等完成或卸载。 */
  const [liveScanSessionId, setLiveScanSessionId] = useState<string | null>(null);
  // 安全 R35：离线用缓存卡进入时的工作台提示（版本 + 缓存时间），空串表示版本与服务器一致
  const [cardVersionNote, setCardVersionNote] = useState<string>("");
  // v2.1.0: 皮肤 = 风格维度（与明暗正交），同步策略与 web 端 App 保持一致。
  const [skin, setSkin] = useState<string>(() => {
    try {
      return localStorage.getItem("projectx-skin") || DEFAULT_SKIN;
    } catch {
      return DEFAULT_SKIN;
    }
  });
  // Task3: 先校验后切页 — 校验期间按钮 loading 防重 + 404 阻断切页并刷新列表
  const [validatingCardId, setValidatingCardId] = useState<string | null>(null);
  const selectCardReqRef = useRef(0);
  const [listRefreshKey, setListRefreshKey] = useState(0);
  // 首次进入强制选肤（与 web 端一致）：未走过引导时先二选一，确认后才进登录页。
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => shouldShowSkinOnboarding());
  // PATCH 回写护栏状态：记录上一轮见到的 user.id（见 lib/skinPatchGuard.ts）。
  const skinPatchPrevUserRef = useRef<string | number | null>(null);

  useEffect(() => {
    document.documentElement.dataset.density = "compact";
    return () => { delete document.documentElement.dataset.density; };
  }, []);

  // 皮肤同步：始终落盘 + 设 data-skin（默认 paper-edge 的 CSS 覆盖块依赖该属性）。
  useEffect(() => {
    document.documentElement.dataset.skin = skin;
    try { localStorage.setItem("projectx-skin", skin); } catch { /* ignore storage failures */ }
  }, [skin]);

  // 登录后皮肤偏好同步（v2.3.0 语义：账号为权威，本会话显式选择优先）：
  // - sessionStorage 有「会话内显式选择」标记（首次引导 / 未来切换入口）→ 本地优先；
  // - 无标记 → 应用账号 themeSkin（换设备恢复账号偏好；登出时 AuthContext 清除标记，
  //   避免换账号登录继承旧皮肤）。
  useEffect(() => {
    if (!user) return;
    const serverSkin = user.themeSkin || DEFAULT_SKIN;
    let chosen: string | null = null;
    try { chosen = sessionStorage.getItem(SKIN_CHOSEN_KEY); } catch { /* ignore */ }
    setSkin(chosen || serverSkin);
  }, [user?.id, user?.themeSkin]);

  // 皮肤变更（含首次引导的选择）→ 登录状态下 PATCH 同步到账号偏好。fire-and-forget。
  // 经 skinPatchDecision 护栏：登录瞬态（冷启动恢复会话/重登/换账号）不信任本轮
  // 闭包里的陈旧 skin，防止「登录前切换的本机旧皮肤」覆盖账号偏好（PR #260 缺陷）。
  useEffect(() => {
    const userId = user?.id ?? null;
    const serverSkin = user?.themeSkin || DEFAULT_SKIN;
    let chosen: string | null = null;
    try { chosen = sessionStorage.getItem(SKIN_CHOSEN_KEY); } catch { /* ignore */ }
    const decision = skinPatchDecision(skinPatchPrevUserRef.current, userId, skin, serverSkin, chosen);
    skinPatchPrevUserRef.current = decision.nextPrevUserId;
    if (!decision.patch) return;
    // R49：PATCH 成功后必须把值写回本地用户快照，否则「切 A→B→A」的最后一步
    // 会因为与登录快照一致而被上面的判断跳过，账号最终留在 B。
    void writeSkinPreference(
      skin,
      (applied) => patchUserLocal({ themeSkin: applied }),
      () => { void refreshUser(); }
    );
  }, [skin, user?.id, user?.themeSkin, writeSkinPreference, patchUserLocal, refreshUser]);

  // 闪退/白屏后回到应用：上次停在这张卡的扫描后处理，就恢复会话列表并直接打开，
  // 否则草稿还在本机却没有入口。只在刚登录且尚未选卡时触发。
  useEffect(() => {
    if (!user || selectedCardId) return;
    // 只读本人槽位：同机其他账号的标记原样留着，他们回来时仍能自动回到自己的后处理页。
    const active = readActivePostprocess(user.id);
    if (!active) return;
    const sessions = readPostprocessSessions(active.cardId, user.id, active.examId, active.examSource, active.examServerUrl);
    if (!sessions.length) {
      clearActivePostprocess(user.id);
      return;
    }
    setSelectedCardId(active.cardId);
    setSelectedCardTitle(active.cardTitle);
    setSelectedExamId(active.examId);
    setSelectedExamSource(active.examSource);
    setSelectedExamServerUrl(active.examServerUrl);
    setSelectedExamName(active.examName);
    setSelectedParticipantCount(active.participantCount);
    setPostSessions(sessions);
    setPage("postprocess");
  }, [user?.id, selectedCardId]);

  // 会话列表随卡片（及显式考试来源）落到本机：崩溃重载后仍能回到同一批卷且同卡不同考/不同端不互串。
  // 未登录/登录态过期时不写：否则会把 userId 改成 null，崩溃后同一账号也恢复不了。
  useEffect(() => {
    // 返回卡片列表时 selectedCardId 已清空，但面板卸载清理刚归档的批次要归到刚才那张卡/那场考上。
    const targetCardId = resolvePersistCardId(selectedCardId, lastSelectionRef.current, user?.id);
    if (!targetCardId || !user) return;
    const targetExamId = selectedCardId ? selectedExamId : (lastSelectionRef.current?.examId ?? null);
    const targetExamSource = selectedCardId ? selectedExamSource : (lastSelectionRef.current?.examSource ?? null);
    const targetExamServerUrl = selectedCardId ? selectedExamServerUrl : (lastSelectionRef.current?.examServerUrl ?? "");
    writePostprocessSessions(targetCardId, postSessions, user.id, targetExamId, targetExamSource, targetExamServerUrl);
    // 只有在后处理页才记「活动卡」；老师主动回到工作台后崩溃，重载应回工作台，
    // 而不是被一个仅因存在历史会话就写回的标记拉回后处理。
    const liveScan = liveScanSessionId !== null && postSessions.some((item) => item.sessionId === liveScanSessionId);
    if (selectedCardId && postSessions.length && (page === "postprocess" || liveScan)) {
      writeActivePostprocess(selectedCardId, selectedCardTitle, user.id, {
        examId: selectedExamId,
        examSource: selectedExamSource,
        examServerUrl: selectedExamServerUrl,
        examName: selectedExamName,
        participantCount: selectedParticipantCount,
      });
    } else clearActivePostprocess(user.id);
  }, [selectedCardId, selectedCardTitle, selectedExamId, selectedExamSource, selectedExamServerUrl, selectedExamName, selectedParticipantCount, postSessions, page, user?.id, liveScanSessionId]);

  // 登出/会话过期时清掉工作台选择，避免下一个登录账号继承上一人的扫描会话。
  // 同账号重登也要忘掉上次选卡：否则空的内存列表会按「刚才那张卡」写回去，把已保存批次盖掉。
  useEffect(() => {
    if (user) return;
    lastSelectionRef.current = null;
    setLiveScanSessionId(null);
    if (!selectedCardId) return;
    setSelectedCardId("");
    setSelectedCardTitle("");
    setSelectedExamId(null);
    setSelectedExamSource(null);
    setSelectedExamServerUrl("");
    setSelectedExamName("");
    setSelectedParticipantCount(0);
    setPostSessions([]);
    setPage("select");
  }, [user?.id, selectedCardId]);

  if (loading) {
    return (
      <div className="flex h-[100dvh] w-full flex-col items-center justify-center gap-3 bg-background">
        <Spinner size={28} />
        <p className="m-0 text-sm text-muted-foreground">加载中…</p>
      </div>
    );
  }

  if (!user) {
    if (showOnboarding) {
      return (
        <SkinOnboarding
          onComplete={() => {
            try { setSkin(localStorage.getItem("projectx-skin") || DEFAULT_SKIN); } catch { /* ignore */ }
            setShowOnboarding(false);
          }}
          subtitle="请选择一套界面皮肤后再登录；选择会保存在本机并同步到账号。"
          footerNote="如需更改皮肤，可随时在登录页右上角的调色盘按钮切换；登录后也可在各页面顶栏右侧切换。"
        />
      );
    }
    return <LoginPageScanner skin={skin} onSkinChange={setSkin} />;
  }

  if (page === "postprocess" && selectedCardId) {

    return (
      <ScannerPostprocessPage
        onUploadRegion={onUploadRegion}
        cardId={selectedCardId}
        cardTitle={selectedExamName || selectedCardTitle}
        examId={selectedExamId}
        examSource={selectedExamSource}
        examServerUrl={selectedExamServerUrl}
        sessions={postSessions}
        userId={user?.id ?? null}
        onSessionRemoved={(sessionId) => setPostSessions(prev => prev.filter(item => item.sessionId !== sessionId))}
        onSessionsEmptied={sessionIds => {
          if (
            currentUserIdRef.current !== user.id
            || currentCardIdRef.current !== selectedCardId
            || !sameExamScope(currentExamScopeRef.current, {
              examId: selectedExamId,
              examSource: selectedExamSource,
              examServerUrl: selectedExamServerUrl,
            })
          ) return;
          setPostSessions(current => current.filter(item => !sessionIds.has(item.sessionId)));
          setLiveScanSessionId(current => current && sessionIds.has(current) ? null : current);
        }}
        onBack={() => {
          clearActivePostprocess(user?.id);
          clearPostprocessView(selectedCardId, user?.id, selectedExamId, selectedExamSource, selectedExamServerUrl);
          setPage("workspace");
        }}
        onContinueScan={() => {
          clearPostprocessView(selectedCardId, user?.id, selectedExamId, selectedExamSource, selectedExamServerUrl);
          setLiveScanSessionId(null);
          setPendingContinueScan(true);
          setPage("workspace");
        }}
      />
    );
  }

  if (page === "workspace" && selectedCardId) {
    // 审查 P1-2：渲染时固定当前工作台所属的账号/卡/考试来源，防止晚到的异步回调串入后续切入的新考试。
    const workspaceOrigin = {
      userId: user.id,
      cardId: selectedCardId,
      examId: selectedExamId,
      examSource: selectedExamSource,
      examServerUrl: selectedExamServerUrl,
    };
    return (
      <ScannerWorkspace
        cardId={selectedCardId}
        cardTitle={selectedCardTitle}
        examId={selectedExamId}
        examSource={selectedExamSource}
        examServerUrl={selectedExamServerUrl}
        examName={selectedExamName}
        participantCount={selectedParticipantCount}
        cardVersionNote={cardVersionNote}
        onBack={() => {
          clearActivePostprocess(user?.id);
          setSelectedCardId("");
          setSelectedCardTitle("");
          setSelectedExamId(null);
          setSelectedExamSource(null);
          setSelectedExamServerUrl("");
          setSelectedExamName("");
          setSelectedParticipantCount(0);
          // 不清 postSessions：面板卸载清理紧接着会归档当前批次，先清空会让落盘只剩这一批；
          // 选另一张卡时会被它自己的恢复列表整体替换。
          setPage("select");
        }}
        autoStartScan={pendingContinueScan}
        onAutoStartConsumed={() => setPendingContinueScan(false)}
        onScanSessionStarted={(sid, opts) => {
          scanSessionOwnersRef.current.set(sid, {
            userId: workspaceOrigin.userId,
            examId: workspaceOrigin.examId,
            examSource: workspaceOrigin.examSource,
            examServerUrl: workspaceOrigin.examServerUrl,
          });
          const isCurrentTarget = !opts?.stale
            && currentUserIdRef.current === workspaceOrigin.userId
            && currentCardIdRef.current === workspaceOrigin.cardId
            && sameExamScope(currentExamScopeRef.current, workspaceOrigin);
          if (isCurrentTarget) {
            setLiveScanSessionId(sid);
            setPostSessions(prev => prev.some(p => p.sessionId === sid) ? prev : [...prev, { sessionId: sid, pageCount: 0 }]);
          } else {
            const stored = readPostprocessSessions(
              workspaceOrigin.cardId,
              workspaceOrigin.userId,
              workspaceOrigin.examId,
              workspaceOrigin.examSource,
              workspaceOrigin.examServerUrl
            );
            if (!stored.some(item => item.sessionId === sid)) {
              writePostprocessSessions(
                workspaceOrigin.cardId,
                [...stored, { sessionId: sid, pageCount: 0 }],
                workspaceOrigin.userId,
                workspaceOrigin.examId,
                workspaceOrigin.examSource,
                workspaceOrigin.examServerUrl
              );
            }
          }
        }}
        onScanSessionAbandoned={(originCardId, sid) => {
          setLiveScanSessionId(prev => prev === sid ? null : prev);
          const owner = scanSessionOwnersRef.current.get(sid) ?? {
            userId: workspaceOrigin.userId,
            examId: workspaceOrigin.examId,
            examSource: workspaceOrigin.examSource,
            examServerUrl: workspaceOrigin.examServerUrl,
          };
          scanSessionOwnersRef.current.delete(sid);
          const sameAccount = currentUserIdRef.current === owner.userId;
          const activeTargetCard = resolvePersistCardId(currentCardIdRef.current, lastSelectionRef.current, currentUserIdRef.current);
          const activeTargetScope: ExamScopeSnapshot = currentCardIdRef.current
            ? currentExamScopeRef.current
            : {
                examId: lastSelectionRef.current?.examId ?? null,
                examSource: lastSelectionRef.current?.examSource ?? null,
                examServerUrl: lastSelectionRef.current?.examServerUrl ?? "",
              };
          if (sameAccount && activeTargetCard === originCardId && sameExamScope(activeTargetScope, owner)) {
            setPostSessions(prev => prev.filter(p => p.sessionId !== sid));
          } else {
            const stored = readPostprocessSessions(originCardId, owner.userId, owner.examId, owner.examSource, owner.examServerUrl);
            writePostprocessSessions(
              originCardId,
              stored.filter(item => item.sessionId !== sid),
              owner.userId,
              owner.examId,
              owner.examSource,
              owner.examServerUrl
            );
          }
        }}
        onBatchArchived={(originCardId, sid, pageCount) => {
          setLiveScanSessionId(prev => prev === sid ? null : prev);
          const owner = scanSessionOwnersRef.current.get(sid) ?? {
            userId: workspaceOrigin.userId,
            examId: workspaceOrigin.examId,
            examSource: workspaceOrigin.examSource,
            examServerUrl: workspaceOrigin.examServerUrl,
          };
          scanSessionOwnersRef.current.delete(sid);
          const sameAccount = currentUserIdRef.current === owner.userId;
          const activeTargetCard = resolvePersistCardId(currentCardIdRef.current, lastSelectionRef.current, currentUserIdRef.current);
          const activeTargetScope: ExamScopeSnapshot = currentCardIdRef.current
            ? currentExamScopeRef.current
            : {
                examId: lastSelectionRef.current?.examId ?? null,
                examSource: lastSelectionRef.current?.examSource ?? null,
                examServerUrl: lastSelectionRef.current?.examServerUrl ?? "",
              };
          if (sameAccount && activeTargetCard === originCardId && sameExamScope(activeTargetScope, owner)) {
            setPostSessions(prev => [...prev.filter(p => p.sessionId !== sid), { sessionId: sid, pageCount }]);
          } else {
            const stored = readPostprocessSessions(originCardId, owner.userId, owner.examId, owner.examSource, owner.examServerUrl);
            writePostprocessSessions(
              originCardId,
              [...stored.filter(item => item.sessionId !== sid), { sessionId: sid, pageCount }],
              owner.userId,
              owner.examId,
              owner.examSource,
              owner.examServerUrl
            );
          }
        }}
        onScansComplete={(sid, pageCount) => {
          const owner = scanSessionOwnersRef.current.get(sid) ?? {
            userId: workspaceOrigin.userId,
            examId: workspaceOrigin.examId,
            examSource: workspaceOrigin.examSource,
            examServerUrl: workspaceOrigin.examServerUrl,
          };
          scanSessionOwnersRef.current.delete(sid);
          setLiveScanSessionId(prev => prev === sid ? null : prev);
          const sameTarget = currentUserIdRef.current === owner.userId
            && currentCardIdRef.current === workspaceOrigin.cardId
            && sameExamScope(currentExamScopeRef.current, owner);
          if (sameTarget) {
            setPostSessions(prev => [...prev.filter(p => p.sessionId !== sid), { sessionId: sid, pageCount }]);
          } else {
            const stored = readPostprocessSessions(workspaceOrigin.cardId, owner.userId, owner.examId, owner.examSource, owner.examServerUrl);
            writePostprocessSessions(
              workspaceOrigin.cardId,
              [...stored.filter(item => item.sessionId !== sid), { sessionId: sid, pageCount }],
              owner.userId,
              owner.examId,
              owner.examSource,
              owner.examServerUrl
            );
          }
        }}
        postprocessBatchCount={postSessions.length}
        onOpenPostprocess={() => setPage("postprocess")}
        skin={skin}
        onSkinChange={setSkin}
      />
    );
  }

  return (
    <>
      <CardSelectPage
        key={listRefreshKey}
        skin={skin}
        onSkinChange={setSkin}
        onSelectCard={async (cardId, target) => {
          if (validatingCardId) return;
          const selectReqId = ++selectCardReqRef.current;
          setValidatingCardId(cardId);
          const nextExamId = typeof target?.examId === "number" && Number.isSafeInteger(target.examId) && target.examId > 0
            ? target.examId
            : null;
          const nextExamSource: ExamOriginSource | null =
            nextExamId !== null && (target?.examSource === "remote" || target?.examSource === "local")
              ? target.examSource
              : null;
          const nextExamServerUrl = nextExamSource === "remote"
            ? (target?.examServerUrl ?? "").trim().replace(/\/+$/, "")
            : "";
          const nextExamScope: ExamScopeSnapshot = {
            examId: nextExamId,
            examSource: nextExamSource,
            examServerUrl: nextExamServerUrl,
          };
          const nextExamName = target?.examName ?? "";
          const nextParticipantCount = typeof target?.participantCount === "number" ? target.participantCount : 0;
          try {
            // 审查 P1-3 + P2-2：选定远端考试前、拉卡后与导入后全程核验实时服务器地址和选择代次，
            // 避免校验途中切换服务器仍导入旧卡并跳转工作台。
            const serverMatchesTarget = () =>
              nextExamSource !== "remote"
              || (Boolean(nextExamServerUrl) && readServerUrl().trim().replace(/\/+$/, "") === nextExamServerUrl);
            if (!serverMatchesTarget()) {
              notify.error("服务器配置已变更，已刷新考试列表，请重新选择考试");
              setListRefreshKey((k) => k + 1);
              return;
            }
            const { card, stale, source: cardSource, serverUrl: cardServerUrl } = await fetchCardDetailSynced(cardId, nextExamSource === "local");
            if (selectReqId !== selectCardReqRef.current) return;
            if (!serverMatchesTarget() || (nextExamSource === "remote" && cardSource === "remote" && cardServerUrl !== nextExamServerUrl)) {
              notify.error("校验答题卡期间服务器已变更，已刷新考试列表，请重新选择考试");
              setListRefreshKey((k) => k + 1);
              return;
            }
            // 安全 R35：远端连不上时这份卡来自本机缓存，服务器上的布局/答案可能已经改过。
            // 不静默进入工作区——把版本摆出来，让老师显式选择「离线继续」。
            if (stale) {
              const version = card ? shortCardVersion(card as AnswerCard) : "未知";
              const updatedAt = (card as { updatedAt?: string } | null)?.updatedAt || "未知";
              const proceed = confirm(
                `无法连接服务器，读到的是本机缓存的答题卡：\n\n` +
                  `名称：${(card as { title?: string } | null)?.title || cardId}\n` +
                  `本机版本：${version}（缓存于 ${updatedAt}）\n\n` +
                  `服务器上的版面或答案可能已经修改，按旧卡识别会把分数算错，` +
                  `且上传时会被服务器拒绝（版本不一致）。\n\n` +
                  `仍要以本机缓存版本离线继续吗？`,
              );
              if (!proceed || selectReqId !== selectCardReqRef.current || !serverMatchesTarget()) return;
              setCardVersionNote(`本机缓存版本 ${version}（未连上服务器，${updatedAt}）`);
              setSelectedCardId(cardId);
              setSelectedCardTitle(card?.title || target?.cardTitle || cardId);
              setSelectedExamId(nextExamId);
              setSelectedExamSource(nextExamSource);
              setSelectedExamServerUrl(nextExamServerUrl);
              setSelectedExamName(nextExamName);
              setSelectedParticipantCount(nextParticipantCount);
              const restored = readPostprocessSessions(cardId, user?.id, nextExamId, nextExamSource, nextExamServerUrl);
              const active = readActivePostprocess(user?.id);
              setPostSessions(restored);
              setPage(restored.length && active?.cardId === cardId && active.userId === user?.id && sameExamScope(active, nextExamScope) ? "postprocess" : "workspace");
              return;
            }
            // 远端新建的卡不在本机库：直扫/阅卷只读本机服务，先进本机库（幂等 upsert）
            if (cardSource === "remote" && card && typeof (card as { id?: string }).id === "string") {
              await importCardLocally(card as { id: string });
            }
            if (selectReqId !== selectCardReqRef.current || !serverMatchesTarget()) {
              notify.error("进入工作台前服务器已变更，已刷新考试列表，请重新选择考试");
              setListRefreshKey((k) => k + 1);
              return;
            }
            setCardVersionNote("");
            setSelectedCardId(cardId);
            setSelectedCardTitle(card?.title || target?.cardTitle || cardId);
            setSelectedExamId(nextExamId);
            setSelectedExamSource(nextExamSource);
            setSelectedExamServerUrl(nextExamServerUrl);
            setSelectedExamName(nextExamName);
            setSelectedParticipantCount(nextParticipantCount);
            const restored = readPostprocessSessions(cardId, user?.id, nextExamId, nextExamSource, nextExamServerUrl);
            const active = readActivePostprocess(user?.id);
            setPostSessions(restored);
            setPage(restored.length && active?.cardId === cardId && active.userId === user?.id && sameExamScope(active, nextExamScope) ? "postprocess" : "workspace");
          } catch (e: unknown) {
            const err = e as { status?: number; message?: string };
            if (err?.status === 404) {
              notify.error("该答题卡已在服务器删除，已刷新列表");
              setListRefreshKey((k) => k + 1);
              return;
            }
            notify.error(err?.message || "加载答题卡失败，请重试");
          } finally {
            setValidatingCardId(null);
          }
        }}
      />
      {validatingCardId && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-background/60 backdrop-blur-[2px]">
          <div className="flex items-center gap-2 rounded-md border bg-card px-4 py-2 shadow-2">
            <Spinner size={16} />
            <span className="text-sm">校验答题卡…</span>
          </div>
        </div>
      )}
    </>
  );
}

/** 扫描端页面共用全局上传进度卡。 */
export function ScannerApp() {
  const [uploadRegion, setUploadRegion] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <ScannerAppInner onUploadRegion={setUploadRegion} />
      <UploadProgressCard region={uploadRegion} />
    </>
  );
}
