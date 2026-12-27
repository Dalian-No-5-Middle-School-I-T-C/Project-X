// DesignPage — 答题卡设计器（严格按 design/designer-sandbox.html + demo.html 视觉规格）
// 两级流程：select=卡片画廊 / editor=三栏工作台
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  Copy,
  FileDown,
  FileUp,
  ListPlus,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Save,
  SquarePen,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { Group, Panel as ResizePanel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { useWorkspace } from "../WorkspaceContext";
import type { ObjectiveBlock, SubjectiveBlock } from "../../../../shared/types";
import { CURRENT_LAYOUT_VERSION } from "../../../../shared/defaultCard";
import type { AnswerCard, LayoutDocument } from "../../../../shared/types";
import { fetchJson } from "../auth/api";
import { cn } from "../lib/utils";
import { editablePlacement } from "./QuestionImageControls";
import { CardPreview, ObjectiveEditor, SubjectiveEditor } from "./DesignEditors";
import {
  Button,
  Card,
  CardDescription,
  CardTitle,
  ContextItem,
  ContextPanel,
  ContextPanelBody,
  ContextPanelHeader,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectItem,
} from "../components/ui/v2";

function formatDate(d?: string) {
  if (!d) return "";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return d;
  return date.toLocaleDateString("zh-CN");
}

export function DesignPage() {
  const {
    card,
    cards,
    layout,
    selectedBlockId,
    setSelectedBlockId,
    designScreen,
    setDesignScreen,
    loadCard,
    createCard,
    copyCard,
    exportCard,
    importCard,
    deleteCard,
    saveCard,
    exportPdfForCurrentCard,
    updateCard,
    undoCard,
    redoCard,
    updateBlock,
    moveBlock,
    removeBlock,
    addObjectiveBlock,
    addSubjectiveBlock,
    addBlankBlock,
    addEssayBlock,
    uploadImage,
    subjectiveBlockKindLabel,
    isBusy,
    autoSaveState,
    autoSaveLabel,
    canDesign,
  } = useWorkspace();

  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; cardId: string } | null>(null);
  const [cardQuery, setCardQuery] = useState("");

  const selectedBlock = card ? (card.bodyBlocks.find((b) => b.id === selectedBlockId) ?? null) : null;
  const visibleCards = cards.filter((item) => {
    const query = cardQuery.trim().toLowerCase();
    if (!query) return true;
    return `${item.title} ${item.subjectLabel ?? ""} ${item.subject ?? ""} ${item.examDate ?? ""}`
      .toLowerCase().includes(query);
  });

  // 右栏检查器：以标签页分离「基本信息」与「选中块设置」，避免同窄栏内堆叠混淆。
  const [inspectorTab, setInspectorTab] = useState<"info" | "block">("info");
  useEffect(() => {
    setInspectorTab(selectedBlock ? "block" : "info");
  }, [selectedBlock?.id]);

  useEffect(() => {
    if (designScreen !== "editor") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement
        && target.closest("input, textarea, select, [contenteditable='true']")) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) redoCard();
        else undoCard();
      } else if (key === "y") {
        event.preventDefault();
        redoCard();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [designScreen, undoCard, redoCard]);

  // 三栏工作台（react-resizable-panels v4）：左右栏可拖拽调宽、左栏可折叠，
  // 布局经 useDefaultLayout 记忆到 localStorage（key 前缀 react-resizable-panels:）。
  // 面板尺寸统一用百分比字符串（评审 P2，2026-08-22）：此前左右栏为像素数值、
  // 中间栏为百分比，混合单位导致真实浏览器首次加载左栏被压到 ~2.2% 并自动折叠；
  // 布局 key 升到 -v2 使旧版已损坏的持久化布局失效（defaultLayout 优先级高于 defaultSize）。
  const blocksPanelRef = usePanelRef();
  const [blocksCollapsed, setBlocksCollapsed] = useState(false);
  const designerPanelLayout = useDefaultLayout({ id: "designer-panels-v2" });
  const toggleBlocksPanel = () => {
    const handle = blocksPanelRef.current;
    if (!handle) return;
    if (handle.isCollapsed()) {
      handle.expand();
      setBlocksCollapsed(false);
    } else {
      handle.collapse();
      setBlocksCollapsed(true);
    }
  };

  const blockSubLabel = (block: typeof selectedBlock) => {
    if (!block) return "";
    if (block.type === "objective") {
      return `${block.questionStart}–${block.questionStart + block.questionCount - 1} 题`;
    }
    return `${block.questions.length} 小题`;
  };

  const enterEditor = async (id: string) => {
    await loadCard(id);
    setDesignScreen("editor");
  };

  const createAndEnter = async () => {
    if (!canDesign) return;
    // 快捷创建「未命名答题卡」：subject/examDate 为后端必填，
    // 使用「其他」科目（无科目模板 → 空白卡）与当天日期作为默认值。
    const today = new Date();
    const examDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    try {
      // 257-08: 避免固定标题 409，去重后缀“空格+数字”（如 未命名答题卡 2）
      const baseTitle = "未命名答题卡";
      const existing = new Set(cards.map((c) => c.title));
      let title = baseTitle;
      let seq = 2;
      while (existing.has(title)) {
        title = `${baseTitle} ${seq++}`;
      }
      await createCard({
        title,
        subject: "other",
        subjectLabel: "",
        examDate,
        examAction: "none",
        paperSize: "A4",
      });
      setDesignScreen("editor");
    } catch (err) {
      alert(`创建答题卡失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteCard = async (id: string) => {
    const item = cards.find((c) => c.id === id);
    const ok = await deleteCard(id);
    if (ok && card?.id === id) {
      setDesignScreen("select");
    }
    if (ok) {
      setCtxMenu(null);
    }
    return ok;
  };

  // ── 选择画廊 ──
  if (designScreen === "select") {
    return (
      <div className="flex h-full flex-col overflow-auto p-6 pt-8">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-90 min-w-56 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              value={cardQuery}
              onChange={(event) => setCardQuery(event.target.value)}
              placeholder="搜索答题卡标题、科目或日期"
              aria-label="搜索答题卡"
              className="pl-9"
            />
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">
            显示 {visibleCards.length} / {cards.length} 张
          </span>
          <Button variant="outline" size="sm" icon={<FileUp size={15} />} onClick={() => void importCard()} disabled={!canDesign || isBusy}>
            导入答题卡
          </Button>
        </div>
        {cards.length === 0 ? (
          <EmptyState
            icon={<SquarePen />}
            title="暂无答题卡"
            description="创建第一张答题卡，开始设计你的考试。"
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" size="sm" onClick={createAndEnter} disabled={!canDesign}>
                  <Plus size={16} /> 新建答题卡
                </Button>
                <Button variant="outline" size="sm" onClick={() => void importCard()} disabled={!canDesign || isBusy}>
                  <FileUp size={16} /> 导入答题卡
                </Button>
              </div>
            }
          />
        ) : visibleCards.length === 0 ? (
          <EmptyState
            icon={<Search />}
            title="没有匹配的答题卡"
            description="请调整搜索词，或清空搜索查看全部答题卡。"
            action={<Button variant="outline" size="sm" onClick={() => setCardQuery("")}>清空搜索</Button>}
          />
        ) : (
          <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(228px,1fr))] items-stretch gap-4">
            {visibleCards.map((c) => (
              <Card
                key={c.id}
                interactive
                className="relative flex h-[248px] cursor-pointer flex-col overflow-hidden"
                onClick={() => void enterEditor(c.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({ x: e.clientX, y: e.clientY, cardId: c.id });
                }}
              >
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`打开「${c.title}」的操作菜单`}
                  className="absolute top-2 right-2 z-10 border border-border-subtle bg-card/90"
                  onClick={(event) => {
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    setCtxMenu({
                      x: Math.max(8, rect.right - 144),
                      y: rect.bottom + 4,
                      cardId: c.id,
                    });
                  }}
                >
                  <MoreHorizontal size={15} />
                </Button>
                <CardThumbnail cardId={c.id} />
                <div className="flex h-[68px] shrink-0 flex-col justify-center gap-1 overflow-hidden px-3 py-2.5">
                  <CardTitle className="truncate text-sm" title={c.title}>{c.title}</CardTitle>
                  <CardDescription className="truncate text-xs">
                    {c.subjectLabel || "未设科目"} · {formatDate(c.examDate)}
                  </CardDescription>
                </div>
              </Card>
            ))}
            <button
              type="button"
              onClick={createAndEnter}
              disabled={!canDesign}
              className={cn(
                "flex h-[248px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong bg-card text-sm text-muted-foreground",
                "transition-colors duration-(--px-dur-1) hover:border-primary hover:text-accent-foreground",
                "disabled:opacity-50",
              )}
            >
              <span className="text-3xl font-light leading-none">+</span>
              <span>新建答题卡</span>
            </button>
          </div>
        )}

        {ctxMenu && (
          <>
            <div
              className="fixed inset-0 z-(--px-z-modal)"
              onClick={() => setCtxMenu(null)}
            />
            <div
              className="fixed z-[calc(var(--px-z-modal)+1)] min-w-[144px] overflow-hidden rounded-md border border-border-subtle bg-popover py-1 shadow-3"
              // 动态值：右键菜单出现位置 = 鼠标坐标，无法用工具类表达
              style={{ left: ctxMenu.x, top: ctxMenu.y }}
            >
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary"
                onClick={() => {
                  void enterEditor(ctxMenu.cardId);
                  setCtxMenu(null);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canDesign || isBusy}
                onClick={() => {
                  const cardId = ctxMenu.cardId;
                  setCtxMenu(null);
                  void copyCard(cardId);
                }}
              >
                <Copy size={14} aria-hidden /> 复制为新卡
              </button>
              <button
                type="button"
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary"
                onClick={() => {
                  const cardId = ctxMenu.cardId;
                  setCtxMenu(null);
                  void exportCard(cardId);
                }}
              >
                <FileDown size={14} aria-hidden /> 导出答题卡
              </button>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-destructive-fg hover:bg-destructive-soft disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canDesign || isBusy}
                onClick={() => {
                  const item = cards.find((c) => c.id === ctxMenu.cardId);
                  if (confirm(`确定删除「${item?.title ?? ctxMenu.cardId}」？此操作不可撤销。`)) {
                    void handleDeleteCard(ctxMenu.cardId);
                  }
                }}
              >
                删除
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ── 编辑器 ──
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 三栏工作台：Panel 宽度可拖拽（Separator），左栏可折叠；宽度记忆见 useDefaultLayout */}
      <Group
        orientation="horizontal"
        id="designer-panels-v2"
        className="min-h-0 flex-1"
        defaultLayout={designerPanelLayout.defaultLayout}
        onLayoutChanged={designerPanelLayout.onLayoutChanged}
      >
        <ResizePanel
          id="blocks"
          className="flex h-full min-h-0 flex-col"
          defaultSize="30%"
          minSize="15%"
          maxSize="40%"
          collapsible
          collapsedSize="2%"
          panelRef={blocksPanelRef}
          onResize={(size) => setBlocksCollapsed(size.inPixels < 60)}
        >
          <ContextPanel className="w-full min-h-0 flex-1 border-r-0">
            {blocksCollapsed ? (
              <div className="flex flex-col items-center gap-1 pt-2">
                <Button variant="ghost" size="icon-sm" aria-label="展开题块面板" onClick={toggleBlocksPanel}>
                  <PanelLeftOpen size={14} />
                </Button>
              </div>
            ) : (
              <>
                <ContextPanelHeader>
                  <span className="text-sm font-semibold text-foreground">正文题块</span>
                  <span className="flex items-center gap-1">
                    <span className="text-xs tabular-nums text-muted-foreground">{card?.bodyBlocks.length ?? 0} 块</span>
                    <Button variant="ghost" size="icon-sm" aria-label="折叠题块面板" onClick={toggleBlocksPanel}>
                      <PanelLeftClose size={14} />
                    </Button>
                  </span>
                </ContextPanelHeader>
                <ContextPanelBody>
            {card?.bodyBlocks.length ? (
              card.bodyBlocks.map((block, idx) => (
                <ContextItem
                  key={block.id}
                  active={selectedBlockId === block.id}
                  title={block.title || "未命名块"}
                  meta={`${block.type === "objective" ? "客观题" : subjectiveBlockKindLabel(block as never)} · ${blockSubLabel(block)}`}
                  onClick={() => setSelectedBlockId(block.id)}
                  trailing={
                    <span className="flex items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="上移"
                        disabled={idx === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveBlock(block.id, -1);
                        }}
                      >
                        <ArrowUp size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="下移"
                        disabled={idx === (card?.bodyBlocks.length ?? 0) - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveBlock(block.id, 1);
                        }}
                      >
                        <ArrowDown size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="在后面插入客观题"
                        onClick={(e) => {
                          e.stopPropagation();
                          addObjectiveBlock(idx);
                        }}
                      >
                        <Plus size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="删除块"
                        className="text-destructive-fg hover:bg-destructive-soft"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirm(`确定删除「${block.title || block.id}」？`)) {
                            removeBlock(block.id);
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </span>
                  }
                />
              ))
            ) : (
              <EmptyState size="sm" icon={<ListPlus />} title="暂无题块" description="点击下方按钮添加第一个题块。" />
            )}

            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button variant="outline" size="sm" onClick={() => addObjectiveBlock()}>
                客观题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addBlankBlock()}>
                填空题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addSubjectiveBlock()}>
                解答题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addEssayBlock()}>
                作文块
              </Button>
            </div>
          </ContextPanelBody>
              </>
            )}
          </ContextPanel>
        </ResizePanel>

        <Separator id="blocks-canvas" className="w-1 shrink-0 bg-border-subtle/70 transition-colors hover:bg-primary/60" />

        {/* Canvas */}
        <ResizePanel id="canvas" className="flex h-full min-h-0 flex-col" defaultSize="40%" minSize="40%">
        <section className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
          {layout?.warnings.length ? (
            <div className="mx-4 mt-3 rounded-md border border-warning-border bg-warning-soft p-2.5 text-xs text-warning-fg">
              {layout.warnings.map((w, i) => (
                <p key={i} className="m-0 flex items-start gap-1.5">
                  <TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden />
                  {w}
                </p>
              ))}
            </div>
          ) : null}

          {/* CardPreview 直接置于高度确定的滚动容器内：若再包一层高度随内容增长的
              包装层，fit-page 的 ResizeObserver 测量会与 SVG 高度互相反馈导致无限放大。 */}
          <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
            {card && layout ? (
              <CardPreview card={card} layout={layout} onMoveImage={(blockId, questionId, index, offsetXmm, offsetYmm) => {
                setSelectedBlockId(blockId);
                updateBlock(blockId, block => {
                  if (block.type !== "subjective") return;
                  const image = block.questions.find(q => q.id === questionId)?.images?.[index];
                  if (image) image.placement = { ...editablePlacement(image), offsetXmm, offsetYmm };
                });
              }} />
            ) : (
              <EmptyState
                icon={<SquarePen />}
                title="选择或新建答题卡"
                description="从左侧列表选择答题卡，或返回卡片列表新建。"
                action={
                  <Button variant="outline" size="sm" onClick={() => setDesignScreen("select")}>
                    <ArrowLeft size={16} /> 卡片列表
                  </Button>
                }
              />
            )}
          </div>
        </section>
        </ResizePanel>

        <Separator id="canvas-inspector" className="w-1 shrink-0 bg-border-subtle/70 transition-colors hover:bg-primary/60" />

        {/* Inspector：宽度可拖拽，默认 30%（约为原 380px，按窗口比例自适应） */}
        <ResizePanel id="inspector" className="flex h-full min-h-0 flex-col" defaultSize="30%" minSize="20%" maxSize="40%">
        <aside className="flex w-full min-h-0 flex-1 flex-col overflow-hidden bg-card">
          {card ? (
            <>
              <div className="flex shrink-0 border-b border-border-subtle">
              <button
                type="button"
                onClick={() => setInspectorTab("info")}
                className={cn(
                  "flex-1 px-3 py-2 text-sm font-medium transition-colors",
                  inspectorTab === "info" ? "border-b-2 border-primary text-foreground" : "text-secondary-foreground hover:text-foreground"
                )}
              >
                基本信息
              </button>
              <button
                type="button"
                disabled={!selectedBlock}
                onClick={() => setInspectorTab("block")}
                className={cn(
                  "flex-1 px-3 py-2 text-sm font-medium transition-colors",
                  inspectorTab === "block" ? "border-b-2 border-primary text-foreground" : "text-secondary-foreground hover:text-foreground",
                  !selectedBlock && "cursor-not-allowed opacity-50"
                )}
              >
                选中块设置
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
              {inspectorTab === "info" ? (
                <BasicInfoPanel card={card} updateCard={updateCard} />
              ) : (
                selectedBlock && (
                  <Panel className="shrink-0">
                    <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">
                      选中块设置
                    </div>
                    <div className="flex flex-col gap-3 p-3">
                      {selectedBlock.type === "objective" ? (
                        <ObjectiveEditor
                          block={selectedBlock as ObjectiveBlock}
                          card={card}
                          onChange={(mutator) => updateBlock(selectedBlock.id, mutator)}
                        />
                      ) : (
                        <SubjectiveEditor
                          block={selectedBlock as SubjectiveBlock}
                          card={card}
                          layoutVersion={card.layoutVersion ?? 1}
                          onChange={(mutator) => updateBlock(selectedBlock.id, mutator)}
                          onUpload={uploadImage}
                        />
                      )}
                    </div>
                  </Panel>
                )
              )}
              {layout && layout.warnings.length > 0 && (
                <Panel className="shrink-0">
                  <details className="group" open>
                    <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-sm font-semibold text-foreground">
                      排版警告
                      <span className="text-muted-foreground transition-transform group-open:rotate-90">▶</span>
                    </summary>
                    <div className="flex flex-col gap-2 p-3 pt-0">
                      {layout.warnings.map((w, i) => (
                        <div key={i} className="rounded-md border border-warning-border bg-warning-soft p-2 text-xs text-warning-fg">
                          {w}
                        </div>
                      ))}
                    </div>
                  </details>
                </Panel>
              )}
            </div>
            </>
          ) : (
            <EmptyState
              size="sm"
              icon={<SquarePen />}
              title="请新建或载入答题卡"
              description="选择一张答题卡后开始编辑。"
            />
          )}
        </aside>
        </ResizePanel>
      </Group>
    </div>
  );
}

function CardThumbnail({ cardId }: { cardId: string }) {
  const [data, setData] = useState<{ card: AnswerCard; layout: LayoutDocument } | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.all([
      fetchJson<AnswerCard>(`/api/cards/${encodeURIComponent(cardId)}`),
      fetchJson<LayoutDocument>(`/api/cards/${encodeURIComponent(cardId)}/layout`),
    ]).then(([card, layout]) => {
      if (active) setData({ card, layout });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [cardId]);

  return (
    <div className="flex h-[180px] shrink-0 items-center justify-center overflow-hidden border-b border-border-subtle bg-muted">
      {data ? <CardPreview card={data.card} layout={data.layout} firstPageOnly /> : <span className="self-center text-xs text-muted-foreground">正在生成预览</span>}
    </div>
  );
}

function BasicInfoPanel({
  card,
  updateCard,
}: {
  card: NonNullable<ReturnType<typeof useWorkspace>["card"]>;
  updateCard: ReturnType<typeof useWorkspace>["updateCard"];
}) {
  return (
    <Panel className="shrink-0">
      <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">基本信息</div>
      <div className="flex flex-col gap-3 p-3">
        <Field label="标题">
          <Input value={card.title} onChange={(e) => updateCard((d) => void (d.title = e.target.value))} />
        </Field>
        {card.subjectLabel && (
          <div className="flex items-center justify-between text-sm">
            <span className="text-secondary-foreground">科目</span>
            <span className="font-semibold text-foreground">{card.subjectLabel}</span>
          </div>
        )}
        {card.examDate && (
          <div className="flex items-center justify-between text-sm">
            <span className="text-secondary-foreground">考试时间</span>
            <span className="font-semibold text-foreground">{card.examDate}</span>
          </div>
        )}
        <Field label="答题卡纸型">
          <Select
            value={card.paper?.size ?? "A4"}
            onValueChange={(value) =>
              updateCard((d) => {
                const size = value as "A4" | "A3";
                d.paper = { size, orientation: size === "A3" ? "landscape" : "portrait" };
              })
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="A4">A4 纵向</SelectItem>
              <SelectItem value="A3">A3 横向三版</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {(card.layoutVersion ?? 1) < CURRENT_LAYOUT_VERSION && (
          <div className="rounded-md border border-info-border bg-info-soft p-2.5 text-xs text-info-fg">
            <strong className="block text-sm font-semibold">当前使用兼容排版</strong>
            <p className="mt-1">本卡沿用原印刷坐标。新版按客观题的实际高度分页，升级后请重新打印答题卡。</p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => {
                if (confirm("升级后，已经打印的旧答题卡不能再按新坐标识别。确认升级并立即重排吗？")) {
                  updateCard((d) => void (d.layoutVersion = CURRENT_LAYOUT_VERSION));
                }
              }}
            >
              升级到新排版
            </Button>
          </div>
        )}
        <Field label="学号位数">
          <Input
            type="number"
            min={1}
            max={12}
            value={card.studentInfo.studentNumberDigits}
            onChange={(e) =>
              updateCard((d) => void (d.studentInfo.studentNumberDigits = Number(e.target.value)))
            }
          />
        </Field>
        <Field label="答题卡面">
          <Select
            value={card.sided ?? "double"}
            onValueChange={(value) => updateCard((d) => void (d.sided = value as "single" | "double"))}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="single">单面（仅正面有题）</SelectItem>
              <SelectItem value="double">双面（正反面均有题）</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
    </Panel>
  );
}

function BlockListPanel({
  card,
  selectedBlockId,
  onSelect,
}: {
  card: NonNullable<ReturnType<typeof useWorkspace>["card"]>;
  selectedBlockId: string | null;
  onSelect: (id: string) => void;
}) {
  const { subjectiveBlockKindLabel } = useWorkspace();
  return (
    <Panel>
      <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">正文题块</div>
      <div className="flex flex-col gap-2 p-3">
        {card.bodyBlocks.length === 0 ? (
          <span className="text-center text-sm text-muted-foreground">暂无题块</span>
        ) : (
          card.bodyBlocks.map((block) => (
            <ContextItem
              key={block.id}
              active={selectedBlockId === block.id}
              title={block.title || "未命名块"}
              meta={block.type === "objective" ? "客观题" : subjectiveBlockKindLabel(block as never)}
              onClick={() => onSelect(block.id)}
            />
          ))
        )}
      </div>
    </Panel>
  );
}
