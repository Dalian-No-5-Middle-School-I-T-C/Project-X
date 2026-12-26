import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { fetchJson, mediaUrl } from "../auth/api";
import { Button } from "./ui/v2";

type Rect = { x: number; y: number; width: number; height: number };
type Segment = {
  kind: "text" | "region";
  pageIndex: number | null;
  text?: string;
  rect?: Rect;
};
type Page = { pageIndex: number; filename: string; mimeType: string; isImage: boolean; imageUrl: string };
type Question = {
  questionNumber: number;
  scoreType: "objective" | "subjective";
  questionId: string;
  maxScore: number;
  mapping: { cardRevision: number; segments: Segment[]; version: number; confirmedAt: string; stale?: boolean } | null;
};
type Payload = { cardId: string; cardRevision: number; paperVersion: string; pages: Page[]; questions: Question[] };

function questionKey(question: Pick<Question, "questionNumber" | "scoreType" | "questionId">): string {
  return `${question.questionNumber}:${question.scoreType}:${question.questionId}`;
}

function pointerRect(image: HTMLImageElement, from: { x: number; y: number }, to: { x: number; y: number }): Rect | null {
  const bounds = image.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  const left = Math.max(0, Math.min(from.x, to.x));
  const top = Math.max(0, Math.min(from.y, to.y));
  const right = Math.min(bounds.width, Math.max(from.x, to.x));
  const bottom = Math.min(bounds.height, Math.max(from.y, to.y));
  if (right - left < 8 || bottom - top < 8) return null;
  return {
    x: left / bounds.width,
    y: top / bounds.height,
    width: (right - left) / bounds.width,
    height: (bottom - top) / bounds.height,
  };
}

/** Exam-scoped, teacher-confirmed source locations for one scored question. */
export function ExamQuestionSourcesPanel({ examId }: { examId: number }) {
  const loadEpoch = useRef(0);
  const [payload, setPayload] = useState<Payload | null>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [selectedPage, setSelectedPage] = useState<number | null>(null);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [sourceText, setSourceText] = useState("");
  const [drawStart, setDrawStart] = useState<{ x: number; y: number } | null>(null);
  const [drawRect, setDrawRect] = useState<Rect | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (preserveSelection = true) => {
    const epoch = ++loadEpoch.current;
    try {
      const next = await fetchJson<Payload>(`/api/exams/${examId}/question-sources`);
      if (epoch !== loadEpoch.current) return;
      setPayload(next);
      const nextKey = preserveSelection && next.questions.some(q => questionKey(q) === selectedKey)
        ? selectedKey
        : next.questions[0] ? questionKey(next.questions[0]) : "";
      setSelectedKey(nextKey);
      const current = next.questions.find(q => questionKey(q) === nextKey);
      const currentSegments = current?.mapping && !current.mapping.stale ? current.mapping.segments : [];
      setSegments(currentSegments);
      setSourceText(currentSegments.filter(s => s.kind === "text").map(s => s.text).join("\n"));
      setSelectedPage(next.pages[0]?.pageIndex ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取原题来源失败");
    }
  }, [examId, selectedKey]);

  useEffect(() => {
    setPayload(null);
    void load(false);
    return () => { loadEpoch.current++; };
  }, [examId]);

  const selected = useMemo(
    () => payload?.questions.find(question => questionKey(question) === selectedKey) ?? null,
    [payload, selectedKey],
  );
  const selectedPageInfo = payload?.pages.find(page => page.pageIndex === selectedPage) ?? null;
  const selectedRegion = segments.find(segment => segment.kind === "region" && segment.pageIndex === selectedPage)?.rect ?? null;

  function chooseQuestion(key: string) {
    const question = payload?.questions.find(item => questionKey(item) === key);
    setSelectedKey(key);
    const currentSegments = question?.mapping && !question.mapping.stale ? question.mapping.segments : [];
    setSegments(currentSegments);
    setSourceText(currentSegments.filter(segment => segment.kind === "text").map(segment => segment.text).join("\n"));
    setNotice(null);
    setError(null);
  }

  function addRegion(rect: Rect) {
    if (selectedPage === null) return;
    setSegments(current => current.length >= 19 ? current : [
      ...current,
      { kind: "region", pageIndex: selectedPage, rect },
    ]);
  }

  async function save() {
    if (!payload || !selected) return;
    const cleanedText = sourceText.trim().slice(0, 12_000);
    const nextSegments = [
      ...segments.filter(segment => segment.kind === "region"),
      ...(cleanedText ? [{ kind: "text" as const, pageIndex: selectedPage, text: cleanedText }] : []),
    ];
    if (nextSegments.length === 0) {
      setError("请先框选原题区域，或粘贴教师核对过的原题文字。");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fetchJson(`/api/exams/${examId}/question-sources`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          questionNumber: selected.questionNumber,
          scoreType: selected.scoreType,
          questionId: selected.questionId,
          cardRevision: payload.cardRevision,
          paperVersion: payload.paperVersion,
          expectedVersion: selected.mapping?.version ?? null,
          segments: nextSegments,
        }),
      });
      setNotice("已保存教师确认的本场原题来源。");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请刷新后重新核对");
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!selected?.mapping) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fetchJson(`/api/exams/${examId}/question-sources`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          questionNumber: selected.questionNumber,
          scoreType: selected.scoreType,
          questionId: selected.questionId,
          expectedVersion: selected.mapping.version,
        }),
      });
      setNotice("已撤销本场题目来源；学生侧讲解将停止使用它。");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "撤销失败，请刷新后重试");
    } finally {
      setBusy(false);
    }
  }

  function localPoint(event: ReactPointerEvent<HTMLImageElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function pointerDown(event: ReactPointerEvent<HTMLImageElement>) {
    if (event.button !== 0 || busy) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrawStart(localPoint(event));
    setDrawRect(null);
  }

  function pointerMove(event: ReactPointerEvent<HTMLImageElement>) {
    if (!drawStart) return;
    setDrawRect(pointerRect(event.currentTarget, drawStart, localPoint(event)));
  }

  function pointerUp(event: ReactPointerEvent<HTMLImageElement>) {
    if (!drawStart) return;
    const rect = pointerRect(event.currentTarget, drawStart, localPoint(event));
    if (rect) addRegion(rect);
    setDrawStart(null);
    setDrawRect(null);
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-secondary/40 p-4">
      <div>
        <h4 className="m-0 text-base font-semibold text-foreground">本场原题位置（教师确认）</h4>
        <p className="mb-0 mt-1 text-xs text-muted-foreground">
          每场考试单独保存。学生单题讲解只使用已确认的本题来源；更新答题卡后必须重新核对。
        </p>
      </div>
      {!payload ? (
        <p className="m-0 text-sm text-muted-foreground">{error ?? "正在读取逐题成绩与原卷页…"}</p>
      ) : payload.questions.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">本场尚无逐题成绩记录，当前没有可确认的题目。</p>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-sm text-foreground">
            题目
            <select
              className="rounded-md border border-border bg-background px-3 py-2"
              value={selectedKey}
              disabled={busy}
              onChange={event => chooseQuestion(event.target.value)}
            >
              {payload.questions.map(question => (
                <option key={questionKey(question)} value={questionKey(question)}>
                  第 {question.questionNumber} 题 · {question.scoreType === "objective" ? "客观题" : "主观题"} · 满分 {question.maxScore}
                  {question.mapping?.stale ? " · 需重新确认" : question.mapping ? " · 已确认" : " · 未确认"}
                </option>
              ))}
            </select>
          </label>
          {payload.pages.length > 0 && (
            <>
              <label className="flex flex-col gap-1 text-sm text-foreground">
                原卷页
                <select
                  className="rounded-md border border-border bg-background px-3 py-2"
                  value={selectedPage ?? ""}
                  disabled={busy}
                  onChange={event => setSelectedPage(event.target.value ? Number(event.target.value) : null)}
                >
                  {payload.pages.map(page => (
                    <option key={page.pageIndex} value={page.pageIndex}>第 {page.pageIndex} 页 · {page.filename}</option>
                  ))}
                </select>
              </label>
              {selectedPageInfo?.isImage ? (
                <div className="relative max-h-[60vh] overflow-auto rounded border border-border bg-background">
                  <div className="relative inline-block">
                    <img
                      src={mediaUrl(selectedPageInfo.imageUrl)}
                      alt={`原卷第 ${selectedPageInfo.pageIndex} 页，可拖动框选本题`}
                      className="block max-h-[60vh] max-w-full touch-none select-none object-contain"
                      draggable={false}
                      onPointerDown={pointerDown}
                      onPointerMove={pointerMove}
                      onPointerUp={pointerUp}
                      onPointerCancel={() => { setDrawStart(null); setDrawRect(null); }}
                    />
                    {(drawRect ?? selectedRegion) && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute border-2 border-primary bg-primary/15"
                        style={{
                          left: `${(drawRect ?? selectedRegion)!.x * 100}%`,
                          top: `${(drawRect ?? selectedRegion)!.y * 100}%`,
                          width: `${(drawRect ?? selectedRegion)!.width * 100}%`,
                          height: `${(drawRect ?? selectedRegion)!.height * 100}%`,
                        }}
                      />
                    )}
                  </div>
                  <p className="m-0 p-2 text-xs text-muted-foreground">在原卷图上拖动框选题干；可切换页码并继续补充跨页题目。</p>
                </div>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">当前原卷页不是图片。请在文字来源中粘贴教师核对过的题干与必要材料。</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={selectedPage === null || busy}
                  onClick={() => setSegments(current => current.filter(segment => segment.pageIndex !== selectedPage || segment.kind !== "region"))}
                >
                  清除本页框选
                </Button>
                {segments.filter(segment => segment.kind === "region").map((segment, index) => (
                  <span key={`region-${segment.pageIndex}`} className="rounded bg-background px-2 py-1 text-xs text-muted-foreground">
                    已框选第 {segment.pageIndex} 页
                  </span>
                ))}
              </div>
            </>
          )}
          <label className="flex flex-col gap-1 text-sm text-foreground">
            教师核对过的题干 / 共用材料（可选）
            <textarea
              className="min-h-24 rounded-md border border-border bg-background px-3 py-2 text-sm"
              value={sourceText}
              disabled={busy}
              onChange={event => setSourceText(event.target.value)}
              maxLength={12_000}
              placeholder="可粘贴本题题干、选项及确有必要的共用材料。不要粘贴未向学生开放的答案或评分规则。"
            />
          </label>
          {error && <p role="alert" className="m-0 text-sm text-destructive">{error}</p>}
          {notice && <p role="status" className="m-0 text-sm text-success">{notice}</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={busy} disabled={!selected} onClick={() => void save()}>
              确认并保存本题来源
            </Button>
            <Button variant="outline" loading={busy} disabled={!selected?.mapping} onClick={() => void revoke()}>
              撤销确认
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => void load()}>
              刷新来源
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
