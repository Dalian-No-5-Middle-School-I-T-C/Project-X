/// <reference types="vite/client" />

import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpenCheck, ClipboardList, FileText, Globe, Layers, Search } from "lucide-react";
import { useIsMobile } from "../hooks/useMediaQuery";
import { ServerConfigDialog } from "./ServerConfigDialog";
import { ServerStatusIndicator } from "./ServerStatusIndicator";
import { SkinSwitcher } from "./SkinSwitcher";
import type { CardSummary, ExamGroupFilterItem } from "../../../../shared/types";
import { fetchJson } from "../auth/api";
import { readServerUrl } from "../lib/scannerMode";
import {
  fetchCardsSynced,
  fetchExamGroupsSyncedWithSource,
  fetchExamGroupDetailSyncedWithSource,
  fetchExamsSyncedWithSource,
  fetchGradesSynced,
  startPolling,
  type SyncedExam,
  type SyncSource,
} from "../lib/scannerSync";
import type { ExamOriginSource } from "../lib/postprocessResume";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableWrap,
} from "./ui/v2";

export interface SelectedScanTarget {
  cardId: string;
  cardTitle?: string;
  examId?: number | null;
  /** 审查 P1-1：把考试 ID 与来源绑定，避免远端 ID 误绑本机考试或本机回退 ID 误传远端。 */
  examSource?: ExamOriginSource | null;
  examServerUrl?: string;
  examName?: string;
  subject?: string;
  participantCount?: number;
}

interface Props {
  onSelectCard: (cardId: string, target?: SelectedScanTarget) => void;
  /** v2.5.0: 受控皮肤（由 ScannerApp 下发；未传时不渲染切换器，保持组件独立可用） */
  skin?: string;
  onSkinChange?: (skin: string) => void;
}

type MainMode = "exam" | "group" | "card";

interface GroupMember {
  examId: number;
  examName: string;
  subject: string;
  cardId: string | null;
  cardTitle: string | null;
  participantCount: number;
  gradedCount: number;
}

function examStatusBadge(status?: string) {
  if (status === "closed") return <Badge tone="neutral">已结束</Badge>;
  if (status === "grading") return <Badge tone="accent">阅卷中</Badge>;
  return <Badge tone="success">进行中</Badge>;
}

export function CardSelectPage({ onSelectCard, skin, onSkinChange }: Props) {
  const [cfgOpen, setCfgOpen] = useState(false);
  const [mainMode, setMainMode] = useState<MainMode>("exam");

  // ── Exam list states ──
  const [exams, setExams] = useState<SyncedExam[]>([]);
  const [examsOrigin, setExamsOrigin] = useState<{ source: ExamOriginSource; serverUrl: string }>({ source: "local", serverUrl: "" });
  const [examSearch, setExamSearch] = useState("");
  const [examSubjectFilter, setExamSubjectFilter] = useState("");
  const [examLoading, setExamLoading] = useState(true);
  const [grades, setGrades] = useState<Array<{ id: number; name: string }>>([]);
  const [gradeId, setGradeId] = useState("");

  // ── Card list states (secondary fallback mode) ──
  const [cards, setCards] = useState<CardSummary[]>([]);
  const [search, setSearch] = useState("");
  const [subjectFilter, setSubjectFilter] = useState("");
  const [loading, setLoading] = useState(false);

  // ── Group states ──
  const [groups, setGroups] = useState<ExamGroupFilterItem[]>([]);
  const [groupSearch, setGroupSearch] = useState("");
  const [groupLoading, setGroupLoading] = useState(false);
  const [expandedGroupId, setExpandedGroupId] = useState<number | null>(null);
  const expandedGroupIdRef = useRef<number | null>(null);
  expandedGroupIdRef.current = expandedGroupId;
  const groupDetailReqRef = useRef(0);
  const [groupMembers, setGroupMembers] = useState<GroupMember[]>([]);
  const [groupMembersOrigin, setGroupMembersOrigin] = useState<{ source: ExamOriginSource; serverUrl: string }>({ source: "local", serverUrl: "" });
  const [membersFailed, setMembersFailed] = useState(false);
  const [membersLoading, setMembersLoading] = useState(false);
  // 审查 P1-3 + P2-2：为单场考试、答题卡、大考与年级列表增加请求代次校验，防止切服后旧请求晚到污染列表与来源。
  const examsReqRef = useRef(0);
  const cardsReqRef = useRef(0);
  const groupsReqRef = useRef(0);
  const gradesReqRef = useRef(0);
  const lastServerUrlRef = useRef(readServerUrl().trim().replace(/\/+$/, ""));

  const [syncSource, setSyncSource] = useState<SyncSource | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  function isAuthError(e: any): boolean {
    const s = e?.status;
    return s === 401 || s === 403 || !!e?.remoteAuthFailed;
  }

  // ── Load helpers (silent=false 为首次加载带 Spinner，silent=true 为后台静默刷新) ──
  const loadExams = async (opts?: { silent?: boolean }) => {
    const reqId = ++examsReqRef.current;
    const silent = !!opts?.silent;
    if (!silent) setExamLoading(true);
    try {
      const { data, source, serverUrl } = await fetchExamsSyncedWithSource();
      if (reqId !== examsReqRef.current) return;
      setExams(Array.isArray(data) ? data : []);
      setExamsOrigin({
        source: source === "remote" ? "remote" : "local",
        serverUrl: source === "remote" ? serverUrl : "",
      });
      setSyncSource(source);
      if (!silent) setSyncError(null);
    } catch (e: any) {
      if (reqId !== examsReqRef.current) return;
      if (isAuthError(e)) {
        setSyncError(e.message || "同步失败：API Key 无效或无权限，请检查服务器配置");
      } else if (e?.status === 404 && !silent) {
        setSyncError("远端服务器未启用扫描客户端同步接口，仅显示本机数据");
        try {
          const localData = await fetchJson<SyncedExam[]>("/api/exams?limit=200");
          if (reqId !== examsReqRef.current) return;
          setExams(Array.isArray(localData) ? localData : []);
          setExamsOrigin({ source: "local", serverUrl: "" });
          setSyncSource("local");
        } catch {
          if (reqId !== examsReqRef.current) return;
          setExams([]);
        }
      } else if (!silent) setExams([]);
    } finally {
      if (reqId === examsReqRef.current) setExamLoading(false);
    }
  };

  const loadCards = async (opts?: { silent?: boolean }) => {
    const reqId = ++cardsReqRef.current;
    const silent = !!opts?.silent;
    if (!silent) setLoading(true);
    try {
      const { data, source } = await fetchCardsSynced();
      if (reqId !== cardsReqRef.current) return;
      setCards(Array.isArray(data as unknown as CardSummary[]) ? (data as unknown as CardSummary[]) : []);
      setSyncSource((prev) => prev ?? source);
      if (!silent) setSyncError(null);
    } catch (e: any) {
      if (reqId !== cardsReqRef.current) return;
      if (isAuthError(e)) {
        setSyncError(e.message || "同步失败：API Key 无效或无权限，请检查服务器配置");
      } else if (e?.status === 404 && !silent) {
        setSyncError("远端服务器未启用扫描客户端同步接口，仅显示本机数据");
        const localData = await fetchJson<any[]>("/api/cards?limit=500");
        if (reqId !== cardsReqRef.current) return;
        setCards(Array.isArray(localData) ? localData : []);
        setSyncSource("local");
      } else if (!silent) setCards([]);
    } finally {
      if (reqId === cardsReqRef.current) setLoading(false);
    }
  };

  // 组 ID 只在各自数据库内唯一。列表换源时，旧详情和在途请求一起失效。
  const groupBaseRef = useRef("");
  function replaceGroups(data: ExamGroupFilterItem[], base: string) {
    if (base !== groupBaseRef.current || !data.some(group => group.id === expandedGroupIdRef.current)) {
      groupDetailReqRef.current++;
      setExpandedGroupId(null);
      setGroupMembers([]);
      setMembersLoading(false);
    }
    groupBaseRef.current = base;
    setGroups(data);
  }

  const loadGroups = async (opts?: { silent?: boolean }) => {
    const reqId = ++groupsReqRef.current;
    const silent = !!opts?.silent;
    if (!silent) setGroupLoading(true);
    try {
      const { data, serverUrl } = await fetchExamGroupsSyncedWithSource();
      if (reqId !== groupsReqRef.current) return;
      replaceGroups(Array.isArray(data) ? data : [], serverUrl);
      if (!silent) setSyncError(null);
    } catch (e: any) {
      if (reqId !== groupsReqRef.current) return;
      if (isAuthError(e)) {
        setSyncError(e.message || "同步失败：API Key 无效或无权限，请检查服务器配置");
      } else if (e?.status === 404 && !silent) {
        setSyncError("远端服务器未启用扫描客户端同步接口，仅显示本机数据");
        const localData = await fetchJson<any[]>("/api/exam-groups");
        if (reqId !== groupsReqRef.current) return;
        replaceGroups(Array.isArray(localData) ? localData : [], "");
      } else if (!silent) replaceGroups([], "");
    } finally {
      if (reqId === groupsReqRef.current) setGroupLoading(false);
    }
  };

  const loadGrades = async (opts?: { silent?: boolean }) => {
    const reqId = ++gradesReqRef.current;
    try {
      const d = await fetchGradesSynced();
      if (reqId !== gradesReqRef.current) return;
      setGrades(Array.isArray(d) ? d : []);
      if (!opts?.silent) setSyncError(null);
    } catch (e: any) {
      if (reqId !== gradesReqRef.current) return;
      if (isAuthError(e)) {
        setSyncError(e.message || "同步失败：API Key 无效或无权限，请检查服务器配置");
      } else if (!opts?.silent) setGrades([]);
    }
  };

  const loadExpandedGroup = async (groupId: number, opts?: { silent?: boolean }) => {
    const reqId = ++groupDetailReqRef.current;
    if (!opts?.silent) {
      setMembersFailed(false);
      setMembersLoading(true);
      setGroupMembers([]);
    }
    try {
      const { data, source, serverUrl } = await fetchExamGroupDetailSyncedWithSource(groupId, groupBaseRef.current);
      // 审查 P2-11 + P1-3：快速切换展开的大考组或切服后晚到响应，只接受当前展开组且最新一次请求的数据，并使用发起时的 serverUrl。
      if (reqId !== groupDetailReqRef.current || expandedGroupIdRef.current !== groupId) return;
      const members: GroupMember[] = (data.members || []).map((m: any) => ({
        examId: m.examId ?? m.exam_id,
        examName: m.examName ?? m.exam_name ?? `考试${m.examId ?? m.exam_id}`,
        subject: m.subject ?? "",
        cardId: m.cardId ?? m.card_id ?? null,
        cardTitle: m.cardTitle ?? m.card_title ?? null,
        participantCount: Number(m.participantCount ?? m.participant_count ?? 0) || 0,
        gradedCount: Number(m.gradedCount ?? m.graded_count ?? 0) || 0,
      }));
      setGroupMembersOrigin({
        source: source === "remote" ? "remote" : "local",
        serverUrl: source === "remote" ? serverUrl : "",
      });
      setMembersFailed(false);
      setGroupMembers(members);
    } catch {
      if (reqId !== groupDetailReqRef.current || expandedGroupIdRef.current !== groupId) return;
      if (!opts?.silent) {
        setGroupMembers([]);
        setMembersFailed(true);
      }
    } finally {
      // 审查 P2-7：静默刷新抢占为最新请求并结束时同样要清掉 loading，避免首次非静默请求的加载态永久卡住。
      if (reqId === groupDetailReqRef.current) setMembersLoading(false);
    }
  };

  const reloadAllAfterServerChange = () => {
    const nextUrl = readServerUrl().trim().replace(/\/+$/, "");
    lastServerUrlRef.current = nextUrl;
    examsReqRef.current += 1;
    cardsReqRef.current += 1;
    groupsReqRef.current += 1;
    gradesReqRef.current += 1;
    groupDetailReqRef.current += 1;
    // 审查 P2-2：切服立即清空旧服务器的全部列表、来源与大考展开状态，避免新服返回 401 时界面残留旧服数据。
    setExams([]);
    setExamsOrigin({ source: "local", serverUrl: "" });
    setCards([]);
    setGroups([]);
    setGrades([]);
    setSyncSource(null);
    setExamSubjectFilter("");
    setGradeId("");
    setSubjectFilter("");
    setExpandedGroupId(null);
    setGroupMembers([]);
    setGroupMembersOrigin({ source: "local", serverUrl: "" });
    setMembersLoading(false);
    setSyncError(null);
    void loadExams();
    void loadGroups();
    void loadGrades();
    void loadCards({ silent: true });
  };

  // ── Initial load ──
  useEffect(() => {
    void loadExams();
    void loadGroups();
    void loadGrades();
    void loadCards({ silent: true });
  }, []);

  // 30s polling + visibilitychange 静默刷新（不触发 Spinner，不遮列表）
  useEffect(() => {
    const onStorage = () => {
      const cur = readServerUrl().trim().replace(/\/+$/, "");
      if (cur !== lastServerUrlRef.current) reloadAllAfterServerChange();
    };
    window.addEventListener("storage", onStorage);
    const stopPoll = startPolling({
      intervalMs: 30000,
      onUpdate: () => {
        const cur = readServerUrl().trim().replace(/\/+$/, "");
        if (cur !== lastServerUrlRef.current) {
          reloadAllAfterServerChange();
          return;
        }
        void loadExams({ silent: true });
        void loadGroups({ silent: true });
        void loadGrades({ silent: true });
        void loadCards({ silent: true });
        if (expandedGroupId != null) void loadExpandedGroup(expandedGroupId, { silent: true });
      },
    });
    return () => {
      window.removeEventListener("storage", onStorage);
      stopPoll();
    };
  }, [expandedGroupId]);

  // ── Load group members on expand (remote-first) ──
  useEffect(() => {
    if (expandedGroupId == null) {
      groupDetailReqRef.current += 1;
      setGroupMembers([]);
      setMembersLoading(false);
      return;
    }
    void loadExpandedGroup(expandedGroupId);
  }, [expandedGroupId]);

  // ── Extract subjects from exams / cards ──
  const examSubjects = useMemo(() => {
    const set = new Set<string>();
    for (const e of exams) if (e.subject) set.add(e.subject);
    return Array.from(set).sort();
  }, [exams]);

  const cardSubjects = useMemo(() => {
    const set = new Set<string>();
    for (const c of cards) if (c.subjectLabel) set.add(c.subjectLabel);
    return Array.from(set).sort();
  }, [cards]);

  // ── Filter exams ──
  const filteredExams = useMemo(() => {
    let list = exams;
    const q = examSearch.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (e) =>
          (e.name || "").toLowerCase().includes(q) ||
          (e.subject || "").toLowerCase().includes(q) ||
          (e.card_title || "").toLowerCase().includes(q) ||
          (e.grade_name || "").toLowerCase().includes(q) ||
          (e.class_name || "").toLowerCase().includes(q)
      );
    }
    if (examSubjectFilter) {
      list = list.filter((e) => e.subject === examSubjectFilter);
    }
    if (gradeId) {
      const targetGrade = Number(gradeId);
      list = list.filter((e) => Number(e.grade_id) === targetGrade);
    }
    return list;
  }, [exams, examSearch, examSubjectFilter, gradeId]);

  // ── Filter cards ──
  const filteredCards = useMemo(() => {
    let list = cards;
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (c) =>
          c.id.toLowerCase().includes(q) ||
          (c.title || "").toLowerCase().includes(q) ||
          (c.subjectLabel || "").toLowerCase().includes(q)
      );
    }
    if (subjectFilter) {
      list = list.filter((c) => c.subjectLabel === subjectFilter);
    }
    return list;
  }, [cards, search, subjectFilter]);

  // ── Filter groups ──
  const filteredGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (g) => g.name.toLowerCase().includes(q) || (g.tag || "").toLowerCase().includes(q)
    );
  }, [groups, groupSearch]);

  const handleSelectExam = (exam: SyncedExam) => {
    if (!exam.card_id) return;
    onSelectCard(exam.card_id, {
      cardId: exam.card_id,
      cardTitle: exam.card_title || exam.name,
      examId: exam.id,
      examSource: examsOrigin.source,
      examServerUrl: examsOrigin.serverUrl,
      examName: exam.name,
      subject: exam.subject,
      participantCount: Number(exam.participant_count ?? 0) || 0,
    });
  };

  return (
    <main className="flex h-[100dvh] w-full flex-col overflow-hidden bg-background text-foreground">
      <section className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden">
        {/* ── Topbar ── */}
        <header className="flex min-h-[56px] shrink-0 items-center gap-3 border-b border-border-subtle bg-card px-6 py-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-xl font-semibold">
              <ClipboardList size={22} className="shrink-0 text-primary" />
              答题卡扫描端
            </h1>
            <p className="m-0 mt-0.5 text-xs text-muted-foreground">
              选择考试进入扫描工作台
            </p>
          </div>
          {skin !== undefined && onSkinChange && (
            <div className="ml-auto flex items-center gap-2">
              <ServerStatusIndicator />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="服务器连接"
                onClick={() => setCfgOpen(true)}
              >
                <Globe size={16} />
              </Button>
              <SkinSwitcher skin={skin} onSkinChange={onSkinChange} />
              <ServerConfigDialog
                mode="dialog"
                open={cfgOpen}
                onOpenChange={setCfgOpen}
                onSaved={reloadAllAfterServerChange}
              />
            </div>
          )}
        </header>

        <div className="flex min-h-0 flex-col overflow-hidden">
          {syncError && (
            <div className="mx-8 mt-4 rounded-md border border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
              {syncError}
            </div>
          )}
          {/* ── Filter header ── */}
          <div className="shrink-0 px-8 pt-6">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 className="m-0 mb-1 text-lg font-semibold">
                  {mainMode === "card" ? "选择答题卡" : "选择考试"}
                </h2>
                <p className="m-0 text-sm text-muted-foreground">
                  {mainMode === "exam"
                    ? "点击已绑定答题卡的考试进入扫描"
                    : mainMode === "group"
                      ? "展开大考组选择对应学科考试"
                      : "按答题卡进入扫描"}
                </p>
              </div>
              <SegmentedControl
                aria-label="选择模式"
                value={mainMode}
                onValueChange={(m) => {
                  setMainMode(m);
                  setExpandedGroupId(null);
                  if (m === "card" && cards.length === 0) void loadCards();
                }}
                items={[
                  { value: "exam", label: "单场考试", icon: <BookOpenCheck size={14} /> },
                  { value: "group", label: "大考", icon: <Layers size={14} /> },
                  { value: "card", label: "答题卡", icon: <FileText size={14} /> },
                ]}
              />
            </div>

            {/* ── Filters ── */}
            <div className="mb-5 mt-4 flex flex-wrap items-end gap-3">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">搜索</span>
                <div className="relative">
                  <Search
                    size={14}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    type="search"
                    className="w-60 pl-8"
                    placeholder={
                      mainMode === "exam"
                        ? "搜索考试名称、学科或答题卡..."
                        : mainMode === "group"
                          ? "搜索大考名称..."
                          : "搜索答题卡 ID 或名称..."
                    }
                    value={mainMode === "exam" ? examSearch : mainMode === "group" ? groupSearch : search}
                    onChange={(e) => {
                      if (mainMode === "exam") setExamSearch(e.target.value);
                      else if (mainMode === "group") setGroupSearch(e.target.value);
                      else setSearch(e.target.value);
                    }}
                  />
                </div>
              </div>

              {mainMode === "exam" && grades.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">年级</span>
                  <Select value={gradeId || "__all__"} onValueChange={(v) => setGradeId(v === "__all__" ? "" : v)}>
                    <SelectTrigger className="w-36">
                      <SelectValue placeholder="全部年级" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__all__">全部年级</SelectItem>
                      {grades.map((g) => (
                        <SelectItem key={g.id} value={String(g.id)}>
                          {g.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {mainMode === "exam" && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">学科</span>
                  <Select
                    value={examSubjectFilter || "__all__"}
                    onValueChange={(v) => setExamSubjectFilter(v === "__all__" ? "" : v)}
                  >
                    <SelectTrigger className="w-36">
                      <SelectValue placeholder="全部学科" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__all__">全部学科</SelectItem>
                      {examSubjects.map((s) => (
                        <SelectItem key={s} value={s}>
                          {s}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {mainMode === "card" && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">学科</span>
                  <Select
                    value={subjectFilter || "__all__"}
                    onValueChange={(v) => setSubjectFilter(v === "__all__" ? "" : v)}
                  >
                    <SelectTrigger className="w-40">
                      <SelectValue placeholder="全部学科" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__all__">全部学科</SelectItem>
                      {cardSubjects.map((s) => (
                        <SelectItem key={s} value={s}>
                          {s}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {mainMode === "exam" && filteredExams.length > 0 && (
                <span className="self-end pb-2 text-sm text-muted-foreground">
                  共 {filteredExams.length} 场考试
                </span>
              )}
              {mainMode === "group" && filteredGroups.length > 0 && (
                <span className="self-end pb-2 text-sm text-muted-foreground">
                  共 {filteredGroups.length} 个大考
                </span>
              )}
              {mainMode === "card" && filteredCards.length > 0 && (
                <span className="self-end pb-2 text-sm text-muted-foreground">
                  共 {filteredCards.length} 张答题卡
                </span>
              )}
            </div>
          </div>

          {/* ── Scrollable content ── */}
          <div className="min-h-0 flex-1 overflow-auto px-8 pb-6">
            {/* ── Exam list (default) ── */}
            {mainMode === "exam" && !examLoading && filteredExams.length === 0 && (
              <EmptyState
                icon={<BookOpenCheck size={40} />}
                title={exams.length === 0 ? "暂无考试" : "没有匹配的考试"}
                description={exams.length === 0 ? "请在「考试管理」中创建考试并绑定答题卡" : undefined}
              />
            )}
            {mainMode === "exam" && !examLoading && filteredExams.length > 0 && (
              <ExamListTable exams={filteredExams} onSelect={handleSelectExam} />
            )}
            {mainMode === "exam" && examLoading && (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
                <Spinner size={24} />
                <span className="text-sm">正在加载考试列表...</span>
              </div>
            )}

            {/* ── Group: group list ── */}
            {mainMode === "group" && !groupLoading && filteredGroups.length === 0 && (
              <EmptyState
                icon={<Layers size={40} />}
                title={groups.length === 0 ? "暂无大考组" : "没有匹配的大考组"}
                description={groups.length === 0 ? "请在「考试管理」中创建" : undefined}
              />
            )}
            {mainMode === "group" && !groupLoading && filteredGroups.length > 0 && (
              <GroupCardList
                groups={filteredGroups}
                expandedGroupId={expandedGroupId}
                onToggleExpand={(id) => setExpandedGroupId(expandedGroupId === id ? null : id)}
                groupMembers={groupMembers}
                membersLoading={membersLoading}
                membersFailed={membersFailed}
                onSelectMember={(m) => {
                  if (!m.cardId) return;
                  onSelectCard(m.cardId, {
                    cardId: m.cardId,
                    cardTitle: m.cardTitle || m.examName,
                    examId: m.examId,
                    examSource: groupMembersOrigin.source,
                    examServerUrl: groupMembersOrigin.serverUrl,
                    examName: m.examName,
                    subject: m.subject,
                    participantCount: m.participantCount,
                  });
                }}
              />
            )}
            {mainMode === "group" && groupLoading && (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
                <Spinner size={24} />
                <span className="text-sm">正在加载大考组...</span>
              </div>
            )}

            {/* ── Card fallback list ── */}
            {mainMode === "card" && !loading && filteredCards.length === 0 && (
              <EmptyState
                icon={<ClipboardList size={40} />}
                title={cards.length === 0 ? "暂无答题卡" : "没有匹配的答题卡"}
                description={cards.length === 0 ? "请在「设计」中创建" : undefined}
              />
            )}
            {mainMode === "card" && !loading && filteredCards.length > 0 && (
              <CardListTable
                cards={filteredCards}
                onSelect={(cardId) => {
                  const found = cards.find((c) => c.id === cardId);
                  onSelectCard(cardId, {
                    cardId,
                    cardTitle: found?.title || cardId,
                    examId: null,
                    examName: "",
                    subject: found?.subjectLabel || "",
                    participantCount: 0,
                  });
                }}
              />
            )}
            {mainMode === "card" && loading && (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
                <Spinner size={24} />
                <span className="text-sm">正在加载答题卡...</span>
              </div>
            )}
          </div>
        </div>

        {/* ── Statusbar (sync source hint) ── */}
        <footer className="flex h-statusbar shrink-0 items-center justify-between border-t border-border-subtle bg-card px-4 text-xs text-muted-foreground">
          <span>
            {syncSource === "remote"
              ? "已同步远端"
              : syncSource === "offline-cache"
                ? "离线·显示缓存"
                : syncSource === "local"
                  ? "本地数据"
                  : ""}
          </span>
          <span>{syncSource ? "30s 自动刷新 · 切回窗口即刷新" : ""}</span>
        </footer>
      </section>
    </main>
  );
}

// ── Exam list table ──
function ExamListTable({
  exams,
  onSelect,
}: {
  exams: SyncedExam[];
  onSelect: (exam: SyncedExam) => void;
}) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return (
      <div className="flex flex-col gap-2">
        {exams.map((exam) => {
          const bound = Boolean(exam.card_id);
          return (
            <Card
              key={exam.id}
              interactive={bound}
              onClick={() => bound && onSelect(exam)}
              className={`flex flex-col gap-2 p-4 ${bound ? "" : "opacity-75"}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-medium text-foreground">{exam.name}</span>
                {bound ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(exam);
                    }}
                  >
                    进入扫描
                  </Button>
                ) : (
                  <Badge tone="warning">未绑定答题卡</Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>{exam.subject || "—"}</span>
                {exam.grade_name && <span>{exam.grade_name}{exam.class_name ? ` · ${exam.class_name}` : ""}</span>}
                <span>
                  {typeof exam.participant_count === "number" || typeof exam.graded_count === "number"
                    ? `应考 ${exam.participant_count ?? "—"} / 已录 ${exam.graded_count ?? "—"}`
                    : "人数 —"}
                </span>
                {exam.card_title && <span className="truncate">答题卡：{exam.card_title}</span>}
              </div>
            </Card>
          );
        })}
      </div>
    );
  }

  return (
    <TableWrap className="rounded-lg border border-border-subtle bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>考试名称</TableHead>
            <TableHead>学科</TableHead>
            <TableHead>答题卡</TableHead>
            <TableHead numeric>已录 / 应考</TableHead>
            <TableHead>状态</TableHead>
            <TableHead>日期</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {exams.map((exam) => {
            const bound = Boolean(exam.card_id);
            const scopeLabel = [exam.grade_name, exam.class_name].filter(Boolean).join(" · ");
            return (
              <TableRow
                key={exam.id}
                clickable={bound}
                className={bound ? undefined : "opacity-75"}
                onClick={() => bound && onSelect(exam)}
              >
                <TableCell className="font-medium">
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-foreground">{exam.name}</span>
                    {scopeLabel && <span className="truncate text-xs text-muted-foreground">{scopeLabel}</span>}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">{exam.subject || "—"}</TableCell>
                <TableCell>
                  {bound ? (
                    <span className="block max-w-[220px] truncate text-xs text-foreground">
                      {exam.card_title || exam.card_id}
                    </span>
                  ) : (
                    <Badge tone="warning">未绑定答题卡</Badge>
                  )}
                </TableCell>
                <TableCell numeric className="tabular-nums text-xs text-muted-foreground">
                  {typeof exam.participant_count === "number" || typeof exam.graded_count === "number"
                    ? `${exam.graded_count ?? "—"} / ${exam.participant_count ?? "—"}`
                    : "—"}
                </TableCell>
                <TableCell>{examStatusBadge(exam.status)}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {exam.exam_date || (exam.created_at ? String(exam.created_at).slice(0, 10) : "—")}
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    variant={bound ? "ghost" : "outline"}
                    size="sm"
                    disabled={!bound}
                    title={bound ? "进入扫描工作台" : "请先在考试管理中为该考试绑定答题卡"}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (bound) onSelect(exam);
                    }}
                  >
                    {bound ? "进入扫描" : "未绑定"}
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableWrap>
  );
}

// ── Card list table ──
function CardListTable({
  cards,
  onSelect,
}: {
  cards: CardSummary[];
  onSelect: (id: string) => void;
}) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return (
      <div className="flex flex-col gap-2">
        {cards.map((card) => (
          <Card
            key={card.id}
            interactive
            onClick={() => onSelect(card.id)}
            className="flex flex-col gap-2 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-foreground">
                {card.title || "未命名答题卡"}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(card.id);
                }}
              >
                选择
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>ID:{card.id}</span>
              <span>{card.subjectLabel || "—"}</span>
              <span>{card.examDate || "—"}</span>
            </div>
          </Card>
        ))}
      </div>
    );
  }

  return (
    <TableWrap className="rounded-lg border border-border-subtle bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>答题卡名称</TableHead>
            <TableHead>科目</TableHead>
            <TableHead>日期</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {cards.map((card) => (
            <TableRow key={card.id} clickable onClick={() => onSelect(card.id)}>
              <TableCell className="font-medium">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{card.title || "未命名答题卡"}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">ID:{card.id}</span>
                </span>
              </TableCell>
              <TableCell className="text-muted-foreground">{card.subjectLabel || "—"}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{card.examDate || "—"}</TableCell>
              <TableCell className="text-right">
                <Button variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); onSelect(card.id); }}>
                  选择
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableWrap>
  );
}

// ── Group card list ──
function GroupCardList({
  groups,
  expandedGroupId,
  onToggleExpand,
  groupMembers,
  membersLoading,
  membersFailed,
  onSelectMember,
}: {
  groups: ExamGroupFilterItem[];
  expandedGroupId: number | null;
  onToggleExpand: (id: number) => void;
  groupMembers: GroupMember[];
  membersLoading: boolean;
  membersFailed: boolean;
  onSelectMember: (member: GroupMember) => void;
}) {
  return (
    <TableWrap className="rounded-lg border border-border-subtle bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>大考名称</TableHead>
            <TableHead>标签</TableHead>
            <TableHead numeric>科目数</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map((g) => {
            const isExpanded = expandedGroupId === g.id;
            return [
              <TableRow key={g.id} clickable onClick={() => onToggleExpand(g.id)}>
                <TableCell className="font-medium">{g.name}</TableCell>
                <TableCell>
                  {g.tag ? (
                    <Badge tone="accent">{g.tag}</Badge>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell numeric>{g.member_count}科</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); onToggleExpand(g.id); }}>
                    {isExpanded ? "收起" : "展开"}
                  </Button>
                </TableCell>
              </TableRow>,
              isExpanded ? (
                <TableRow key={`${g.id}__detail`} className="hover:bg-transparent">
                  <TableCell colSpan={4} className="bg-secondary py-2">
                    {membersLoading ? (
                      <p className="m-0 py-2 text-sm text-muted-foreground">加载中...</p>
                    ) : membersFailed ? (
                      <p className="m-0 py-2 text-sm text-destructive">大考成员加载失败，请收起后重新展开</p>
                    ) : groupMembers.length === 0 ? (
                      <p className="m-0 py-2 text-sm text-muted-foreground">该大考组暂无关联考试</p>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {groupMembers.map((m, idx) => (
                          <div
                            key={m.examId}
                            role="button"
                            tabIndex={0}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (m.cardId) onSelectMember(m);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && m.cardId) onSelectMember(m);
                            }}
                            className={`flex items-center gap-3 rounded-md px-3 py-1.5 ${
                              m.cardId ? "cursor-pointer hover:bg-card" : "cursor-default opacity-55"
                            }`}
                          >
                            <span className="w-6 shrink-0 text-right text-xs text-muted-foreground">
                              {idx + 1}.
                            </span>
                            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                              {m.examName}
                            </span>
                            <Badge tone="neutral">{m.subject || "—"}</Badge>
                            {m.cardTitle && (
                              <span className="hidden max-w-[180px] truncate text-xs text-muted-foreground md:inline">
                                {m.cardTitle}
                              </span>
                            )}
                            <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                              {m.gradedCount}/{m.participantCount}
                            </span>
                            <span className="shrink-0 text-xs text-primary">
                              {m.cardId ? "进入扫描 ▶" : "未绑定答题卡"}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ) : null,
            ];
          })}
        </TableBody>
      </Table>
    </TableWrap>
  );
}
