import { imageBounds, positionImage } from "./questionImage";
import type {
  AnswerCard,
  BodyBlock,
  EssayGridConfig,
  LayoutDocument,
  LayoutElement,
  ObjectiveBlock,
  ObjectiveDensity,
  PageLayout,
  PageRenderBlock,
  Rect,
  StudentAreaLayout,
  SubjectiveBlock,
  SubjectiveQuestion
} from "./types";
import { formatBlankLabel } from "./blankLabels";
import { createCardQrCode } from "./cardIdentity";
import { DEFAULT_STUDENT_NOTES, normalizeLayoutVersion } from "./defaultCard";
import { ESSAY_ROW_GAP_MM } from "./essayGrid";
import { compactRichTextRuns, parseRichText, sliceRichTextRuns, type RichTextRun } from "./richText";
import { objectiveQuestionDefinitions, type ObjectiveQuestionDefinition } from "./grading";

let PAGE_WIDTH = 210;
let PAGE_HEIGHT = 297;
const OUTER_MARGIN_X = 17;
let MARGIN_X = OUTER_MARGIN_X;
const TOP_MARGIN = 14;
const BOTTOM_MARGIN = 18;
let BODY_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const A3_PANEL_GAP = 8;
let IS_A3 = false;
let activeLayoutVersion: AnswerCard["layoutVersion"] = 1;
let ACTIVE_WARNINGS: string[] = [];
const OPTIONS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

type DensitySettings = {
  maxColumns: number;
  rowHeight: number;
  optionGap: number;
  optionWidth: number;
  optionHeight: number;
  questionGap: number;
};

type BlankLineSpec = { label: string; widthMm: number; heightMm: number; rightAnnotation?: string };
type PlacedBlankLine = BlankLineSpec & { rect: Rect };

const DENSITY: Record<ObjectiveDensity, DensitySettings> = {
  loose: { maxColumns: 4, rowHeight: 7.7, optionGap: 8.1, optionWidth: 5.1, optionHeight: 3.0, questionGap: 6.4 },
  normal: { maxColumns: 4, rowHeight: 6.7, optionGap: 7.4, optionWidth: 4.8, optionHeight: 2.8, questionGap: 5.6 },
  compact: { maxColumns: 5, rowHeight: 5.9, optionGap: 6.7, optionWidth: 4.4, optionHeight: 2.5, questionGap: 4.8 },
  dense: { maxColumns: 6, rowHeight: 5.2, optionGap: 6.0, optionWidth: 4.1, optionHeight: 2.3, questionGap: 4.2 }
};
const OBJECTIVE_SETTINGS = DENSITY.compact;
const OBJECTIVE_FRAME_TOP = 6.2;
const OBJECTIVE_INNER_TOP = 1.4;
const OBJECTIVE_INNER_BOTTOM = 1.0;
const OBJECTIVE_ROW_MARKER_SIZE = 2.2;
const OBJECTIVE_OPTION_TOP_OFFSET = 0.9;
const OBJECTIVE_CONTENT_SIDE_INSET = 8.5;
const OBJECTIVE_LABEL_TO_OPTION_GAP = 6.3;
let OBJECTIVE_STANDARD_COLUMNS = 4;
const OBJECTIVE_GRID_CELL_QUESTIONS = 5;
const OBJECTIVE_VERTICAL_GROUP_QUESTIONS = 4;
const OBJECTIVE_VERTICAL_OPTION_GAP_MM = 1.4;
const OBJECTIVE_VERTICAL_OPTIONS_CELL_SLOTS = 6;
const OBJECTIVE_WIDE_OPTION_THRESHOLD = 5;
const OBJECTIVE_GRID_ROW_GAP = 0.4;

type ObjectiveArrangementMode = "rows" | "grid" | "vertical-grid" | "vertical-options";

/** 网格单元格槽位：span = 该题占据的物理行数（选项竖排题为多行）。 */
type ObjectiveGridSlot = { question: ObjectiveQuestionDefinition; span: number };

type ObjectiveRow =
  | { type: "standard"; questions: ObjectiveQuestionDefinition[] }
  | { type: "grid"; cells: ObjectiveGridSlot[][] }
  | { type: "wide"; question: ObjectiveQuestionDefinition };

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x: round(x), y: round(y), width: round(width), height: round(height) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function markerRects(): Array<{ role: string; rect: Rect }> {
  const w = 2.6;
  const heightFor = (role: "top" | "middle" | "bottom") => {
    if (!IS_A3) return 7;
    if (role === "middle") return 5.5;
    if (role === "bottom") return 9;
    return 7;
  };
  return [
    { role: "top-left", rect: rect(OUTER_MARGIN_X - 4.5, 21, w, heightFor("top")) },
    { role: "top-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, 21, w, heightFor("top")) },
    { role: "middle-left", rect: rect(OUTER_MARGIN_X - 4.5, 163, w, heightFor("middle")) },
    { role: "middle-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, 163, w, heightFor("middle")) },
    { role: "bottom-left", rect: rect(OUTER_MARGIN_X - 4.5, PAGE_HEIGHT - 35, w, heightFor("bottom")) },
    { role: "bottom-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, PAGE_HEIGHT - 35, w, heightFor("bottom")) }
  ];
}

function pagePanels(): PageLayout["panels"] {
  if (!IS_A3) {
    return [{ index: 0, role: "single", rect: rect(OUTER_MARGIN_X, 0, PAGE_WIDTH - OUTER_MARGIN_X * 2, PAGE_HEIGHT) }];
  }
  const width = (PAGE_WIDTH - OUTER_MARGIN_X * 2 - A3_PANEL_GAP * 2) / 3;
  return (["left", "middle", "right"] as const).map((role, index) => ({
    index,
    role,
    rect: rect(OUTER_MARGIN_X + index * (width + A3_PANEL_GAP), 0, width, PAGE_HEIGHT)
  }));
}

function activatePanel(panel: PageLayout["panels"][number]): void {
  MARGIN_X = panel.rect.x;
  BODY_WIDTH = panel.rect.width;
  OBJECTIVE_STANDARD_COLUMNS = IS_A3 ? 3 : 4;
}

function createPage(card: AnswerCard, pageNumber: number, includeTitle: boolean): PageLayout {
  const panels = pagePanels();
  const headerPanel = panels[0].rect;
  const qrCode = createCardQrCode(card.id, pageNumber, rect(headerPanel.x + 41, 12, 18, 18));
  const markers = markerRects();
  const elements: LayoutElement[] = markers.map((marker) => ({
    id: `p${pageNumber}_marker_${marker.role}`,
    type: "marker",
    role: marker.role,
    rect: marker.rect
  }));

  return {
    pageNumber,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    markers,
    header: {
      id: card.id,
      title: includeTitle ? card.title : undefined,
      idTextX: headerPanel.x + 4,
      idTextY: 26,
      qrCode,
      titleX: includeTitle ? headerPanel.x + headerPanel.width / 2 : undefined,
      titleY: includeTitle ? 37 : undefined
    },
    panels,
    blocks: [],
    elements
  };
}

// 按方框内可用宽度自动换行（保留显式换行符），返回换行后的行数组。
// sizePt 取保守值 8（略大于实际渲染的 7.5pt），确保估算行宽不超过渲染宽度，文字不溢出框。
function wrapNotesLines(text: string, innerWidthMm: number, sizePt = 8): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    if (raw.length === 0) {
      out.push("");
      continue;
    }
    let current = "";
    let width = 0;
    for (const ch of raw) {
      const w = /[\x00-\x7F]/.test(ch) ? (sizePt / 72) * 25.4 * 0.5 : (sizePt / 72) * 25.4;
      if (width + w > innerWidthMm && current.length > 0) {
        out.push(current);
        current = ch;
        width = w;
      } else {
        current += ch;
        width += w;
      }
    }
    out.push(current);
  }
  return out.filter((line) => line.trim().length > 0);
}

function layoutStudentArea(card: AnswerCard, page: PageLayout, y: number): StudentAreaLayout {
  const info = card.studentInfo;
  const rowCount = Math.max(1, info.studentNumberDigits);
  const rowH = 4.8;
  // 学号填涂区开关：默认（未定义或 true）显示；关闭后不生成涂写格，
  // 识别器对空 student_digits 返回 not_present 且不判失败（answer_recognition.cpp）
  const showStudentNumber = info.showStudentNumber !== false;
  // 手写字段行：姓名/班级默认显示（!== false），座位号/考号仅在显式开启时显示
  const textFields = [
    { label: "姓名", flag: info.showName !== false },
    { label: "班级", flag: info.showClass !== false },
    { label: "座位号", flag: info.showSeat === true },
    { label: "考号", flag: info.showExamNumber === true }
  ];
  const enabledFields = textFields.filter((field) => field.flag);

  const showNotes = info.showNotes === true;
  const rawNotes = showNotes ? (info.notesText || DEFAULT_STUDENT_NOTES) : "";
  const notesInnerW = (IS_A3 ? 48 : 66) - 14;
  const notesLines = showNotes ? wrapNotesLines(rawNotes, notesInnerW) : [];
  const notesLineH = 4.2;

  const infoWidth = IS_A3 ? 48 : 66;
  // 填涂号区需要 7 + rowCount*rowH（保底 29mm）；信息区按字段行数/注意事项自适应
  const digitAreaHeight = showStudentNumber ? Math.max(29, 7 + rowCount * rowH) : 0;
  const fieldRows: StudentAreaLayout["fieldRows"] = [];
  enabledFields.forEach((field, index) => {
    // 行距 12mm：第 0 行下划线在 y+14.5，标签基线在其上方 4.5mm（与 #201 渲染坐标一致）
    fieldRows.push({
      label: `${field.label}：`,
      labelX: MARGIN_X + 5,
      labelY: y + 10 + index * 12,
      lineX1: MARGIN_X + 18,
      lineX2: MARGIN_X + infoWidth - 9,
      lineY: y + 14.5 + index * 12
    });
  });
  const fieldsBottom = enabledFields.length > 0 ? y + 14.5 + (enabledFields.length - 1) * 12 : y + 10;
  const notesY = fieldsBottom + 5;
  const notesBottom =
    showNotes && notesLines.length > 0 ? notesY + notesLines.length * notesLineH : fieldsBottom + 2.5;
  const infoAreaHeight = Math.max(29, notesBottom - y);
  const areaHeight = Math.max(digitAreaHeight, infoAreaHeight);
  const infoRect = rect(MARGIN_X, y, infoWidth, areaHeight);
  // 关闭学号填涂区时 digitRect 宽度置 0（firstBodyY 据此跳过），并清空涂写格
  const digitRect = rect(
    MARGIN_X + infoWidth + 4,
    y,
    showStudentNumber ? BODY_WIDTH - infoWidth - 4 : 0,
    areaHeight
  );
  const digitCells: StudentAreaLayout["digitCells"] = [];
  const cellW = 4.6;
  const cellH = 2.8;
  const startX = digitRect.x + 13;
  const startY = digitRect.y + 8;
  const usableW = digitRect.width - 18;
  const colGap = usableW / 10;

  if (showStudentNumber) {
    for (let digitIndex = 0; digitIndex < rowCount; digitIndex += 1) {
      for (let digit = 0; digit <= 9; digit += 1) {
        const cell = rect(startX + digit * colGap, startY + digitIndex * rowH, cellW, cellH);
        digitCells.push({ digitIndex, digit, rect: cell });
        page.elements.push({
          id: `p${page.pageNumber}_student_${digitIndex}_${digit}`,
          type: "student_digit",
          digitIndex,
          digit,
          rect: cell
        });
      }
    }
  }

  page.studentArea = {
    infoRect,
    digitRect,
    digitCells,
    fieldRows,
    ...(showNotes && notesLines.length > 0 ? { notesLines, notesY } : {})
  };
  return page.studentArea;
}

function bodyBottom(): number {
  return PAGE_HEIGHT - BOTTOM_MARGIN;
}

function titleHeight(): number {
  return 8;
}

function objectiveArrangementMode(questions: ObjectiveQuestionDefinition[]): ObjectiveArrangementMode {
  if (questions.some(isVerticalQuestion)) {
    return "vertical-grid";
  }
  if (questions.some(isVerticalOptionsQuestion)) {
    return "vertical-options";
  }
  return questions.length >= 15 ? "grid" : "rows";
}

function isWideObjectiveQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionCount > OBJECTIVE_WIDE_OPTION_THRESHOLD;
}

function isVerticalQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionLayout === "vertical";
}

function isVerticalOptionsQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionLayout === "vertical-options";
}

/** 选项竖排题（A/B/C/D 纵向堆叠）自所在物理行顶部起占用的高度。 */
function objectiveQuestionContentHeight(question: ObjectiveQuestionDefinition): number {
  const settings = OBJECTIVE_SETTINGS;
  if (isVerticalOptionsQuestion(question)) {
    return OBJECTIVE_OPTION_TOP_OFFSET + question.optionCount * (settings.optionHeight + OBJECTIVE_VERTICAL_OPTION_GAP_MM);
  }
  return OBJECTIVE_OPTION_TOP_OFFSET + settings.optionHeight;
}

/** 该题需要预留的物理行数（行高 = rowHeight；竖排选项题按内容高度向上取整）。 */
function objectiveQuestionRowSpan(question: ObjectiveQuestionDefinition): number {
  if (!isVerticalOptionsQuestion(question)) return 1;
  return Math.max(1, Math.ceil(objectiveQuestionContentHeight(question) / OBJECTIVE_SETTINGS.rowHeight));
}

function isSoloRowQuestion(question: ObjectiveQuestionDefinition): boolean {
  return isWideObjectiveQuestion(question);
}

/**
 * 横排选项的水平间距：默认沿用密度设定，只在「该题实际可用的宽度」装不下时才收紧，
 * 避免选项压到相邻题目（正常 4 选项题目间距与此前完全一致）。
 */
function objectiveOptionGap(question: ObjectiveQuestionDefinition, availableWidthMm: number): number {
  const count = Math.max(1, question.optionCount);
  if (count <= 1) return OBJECTIVE_SETTINGS.optionGap;
  const available = availableWidthMm - OBJECTIVE_LABEL_TO_OPTION_GAP - OBJECTIVE_SETTINGS.optionWidth;
  return Math.max(1.2, Math.min(OBJECTIVE_SETTINGS.optionGap, available / (count - 1)));
}

function objectiveGridCellQuestions(mode: ObjectiveArrangementMode): number {
  if (mode === "vertical-grid") return OBJECTIVE_VERTICAL_GROUP_QUESTIONS;
  if (mode === "vertical-options") return OBJECTIVE_VERTICAL_OPTIONS_CELL_SLOTS;
  return OBJECTIVE_GRID_CELL_QUESTIONS;
}

function objectiveRowsForQuestions(questions: ObjectiveQuestionDefinition[], mode: ObjectiveArrangementMode): ObjectiveRow[] {
  const rows: ObjectiveRow[] = [];

  if (mode === "rows") {
    let standardRow: ObjectiveQuestionDefinition[] = [];
    const flushStandardRow = () => {
      if (standardRow.length > 0) {
        rows.push({ type: "standard", questions: standardRow });
        standardRow = [];
      }
    };

    for (const question of questions) {
      if (isSoloRowQuestion(question)) {
        flushStandardRow();
        rows.push({ type: "wide", question });
        continue;
      }

      standardRow.push(question);
      if (standardRow.length === OBJECTIVE_STANDARD_COLUMNS) {
        flushStandardRow();
      }
    }
    flushStandardRow();
    return rows;
  }

  const gridCellQuestions = objectiveGridCellQuestions(mode);
  let gridCells: ObjectiveGridSlot[][] = [[]];
  const flushGridRow = () => {
    const nonEmptyCells = gridCells.filter((cell) => cell.length > 0);
    if (nonEmptyCells.length > 0) {
      rows.push({ type: "grid", cells: nonEmptyCells });
    }
    gridCells = [[]];
  };

  for (const question of questions) {
    if (isSoloRowQuestion(question)) {
      flushGridRow();
      rows.push({ type: "wide", question });
      continue;
    }

    const span = objectiveQuestionRowSpan(question);
    let currentCell = gridCells[gridCells.length - 1];
    const cellUsed = currentCell.reduce((sum, slot) => sum + slot.span, 0);
    if (cellUsed + span > gridCellQuestions) {
      if (gridCells.length === OBJECTIVE_STANDARD_COLUMNS) {
        flushGridRow();
      } else {
        gridCells.push([]);
      }
      currentCell = gridCells[gridCells.length - 1];
    }

    currentCell.push({ question, span });
  }
  flushGridRow();
  return rows;
}

function objectiveRowHeight(row: ObjectiveRow): number {
  if (activeLayoutVersion >= 3 && row.type === "wide") return objectiveQuestionRowSpan(row.question);
  if (row.type === "grid") {
    return Math.max(...row.cells.map((cell) => cell.reduce((sum, slot) => sum + slot.span, 0)));
  }
  return 1;
}

function objectivePhysicalRowOffsets(rows: ObjectiveRow[], mode: ObjectiveArrangementMode): number[] {
  const offsets: number[] = [];
  let yOffset = 0;

  rows.forEach((row, rowIndex) => {
    const rowHeight = objectiveRowHeight(row);
    for (let offset = 0; offset < rowHeight; offset += 1) {
      offsets.push(round(yOffset + offset * OBJECTIVE_SETTINGS.rowHeight));
    }
    yOffset += rowHeight * OBJECTIVE_SETTINGS.rowHeight;
    if (mode !== "rows" && rowIndex < rows.length - 1) {
      yOffset += OBJECTIVE_GRID_ROW_GAP;
    }
  });

  return offsets;
}

// V1/V2 PDFs allocated panels by row count, before measuring row gaps and tall options.
function legacyObjectiveRowCapacity(height: number): number {
  const firstRowHeight = OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + OBJECTIVE_SETTINGS.optionHeight + OBJECTIVE_INNER_BOTTOM;
  return Math.max(1, Math.floor((height - firstRowHeight) / OBJECTIVE_SETTINGS.rowHeight) + 1);
}

function objectiveSegmentForAvailableHeight(
  questions: ObjectiveQuestionDefinition[],
  mode: ObjectiveArrangementMode,
  availableHeightMm: number
): ObjectiveQuestionDefinition[] {
  const legacyRowLimit = legacyObjectiveRowCapacity(availableHeightMm);
  let segment: ObjectiveQuestionDefinition[] = [];

  for (const question of questions) {
    const candidate = [...segment, question];
    const exceedsPanel = activeLayoutVersion >= 3
      ? objectiveHeightForQuestions(candidate, mode) > availableHeightMm
      : objectiveRowsForQuestions(candidate, mode).reduce((sum, row) => sum + objectiveRowHeight(row), 0) > legacyRowLimit;
    if (segment.length > 0 && exceedsPanel) {
      return segment;
    }
    segment = candidate;
  }

  return segment.length > 0 ? segment : questions.slice(0, 1);
}

function objectiveHeightForQuestions(questions: ObjectiveQuestionDefinition[], mode: ObjectiveArrangementMode): number {
  const rows = objectiveRowsForQuestions(questions, mode);
  const rowOffsets = objectivePhysicalRowOffsets(rows, mode);
  if (rowOffsets.length === 0) {
    return OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + OBJECTIVE_INNER_BOTTOM;
  }
  const settings = OBJECTIVE_SETTINGS;
  let contentBottom = 0;
  let physicalRow = 0;
  // 逐题取「题所在物理行偏移 + 题内容高度」，选项竖排题的内容高度远超单行，需按题计算
  const noteQuestionBottom = (question: ObjectiveQuestionDefinition, slot: number) => {
    const slotOffset = rowOffsets[slot] ?? slot * settings.rowHeight;
    contentBottom = Math.max(contentBottom, slotOffset + objectiveQuestionContentHeight(question));
  };
  for (const row of rows) {
    if (row.type === "wide") {
      noteQuestionBottom(row.question, physicalRow);
      physicalRow += objectiveQuestionRowSpan(row.question);
    } else if (row.type === "standard") {
      row.questions.forEach((question) => noteQuestionBottom(question, physicalRow));
      physicalRow += 1;
    } else {
      row.cells.forEach((cell) => {
        let slotOffset = physicalRow;
        for (const slot of cell) {
          noteQuestionBottom(slot.question, slotOffset);
          slotOffset += slot.span;
        }
      });
      physicalRow += objectiveRowHeight(row);
    }
  }
  return OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + contentBottom + OBJECTIVE_INNER_BOTTOM;
}

function addObjectiveSegment(
  page: PageLayout,
  block: ObjectiveBlock,
  title: string,
  questions: ObjectiveQuestionDefinition[],
  mode: ObjectiveArrangementMode,
  y: number
): number {
  const settings = OBJECTIVE_SETTINGS;
  const objectiveRows = objectiveRowsForQuestions(questions, mode);
  const rowOffsets = objectivePhysicalRowOffsets(objectiveRows, mode);
  const blockHeight = objectiveHeightForQuestions(questions, mode);
  const blockRect = rect(MARGIN_X, y, BODY_WIDTH, blockHeight);
  const frameRect = rect(MARGIN_X, y + OBJECTIVE_FRAME_TOP, BODY_WIDTH, blockHeight - OBJECTIVE_FRAME_TOP);
  const itemAreaY = frameRect.y + OBJECTIVE_INNER_TOP;
  const contentStartX = frameRect.x + OBJECTIVE_CONTENT_SIDE_INSET;
  const contentWidth = frameRect.width - OBJECTIVE_CONTENT_SIDE_INSET * 2;
  const columnWidth = contentWidth / OBJECTIVE_STANDARD_COLUMNS;
  const rowMarkers = rowOffsets.map((rowOffset, row) => {
    const markerY =
      itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET + (settings.optionHeight - OBJECTIVE_ROW_MARKER_SIZE) / 2;
    const left = rect(frameRect.x + 3.4, markerY, OBJECTIVE_ROW_MARKER_SIZE, OBJECTIVE_ROW_MARKER_SIZE);
    const right = rect(frameRect.x + frameRect.width - 5.6, markerY, OBJECTIVE_ROW_MARKER_SIZE, OBJECTIVE_ROW_MARKER_SIZE);
    page.elements.push({
      id: `p${page.pageNumber}_obj_marker_${block.id}_${row}_left`,
      type: "objective_row_marker",
      blockId: block.id,
      row,
      side: "left",
      rect: left
    });
    page.elements.push({
      id: `p${page.pageNumber}_obj_marker_${block.id}_${row}_right`,
      type: "objective_row_marker",
      blockId: block.id,
      row,
      side: "right",
      rect: right
    });
    return { row, left, right };
  });
  const items: PageRenderBlock & { type: "objective" } = {
    type: "objective",
    blockId: block.id,
    title,
    rect: blockRect,
    frameRect,
    rowMarkers,
    items: [],
    density: "compact"
  };

  const addObjectiveQuestion = (question: ObjectiveQuestionDefinition, column: number, physicalRow: number) => {
    const questionNumber = question.questionNumber;
    const labelTextX = contentStartX + column * columnWidth;
    const labelX = labelTextX + 2.5;
    const rowOffset = rowOffsets[physicalRow] ?? physicalRow * settings.rowHeight;
    const labelY = itemAreaY + rowOffset + 2.9;
    const optionStartX = labelTextX + OBJECTIVE_LABEL_TO_OPTION_GAP;
    // 独占整行的题目（选项数超过阈值）可用宽度是整幅内容区，其余题目用所在列宽
    const optionGap = objectiveOptionGap(question, isSoloRowQuestion(question) ? contentWidth : columnWidth);
    const options = OPTIONS.slice(0, question.optionCount).map((label, optionIndex) => {
      // 横排：选项沿 X 展开；选项竖排：A/B/C/D 在题号下方纵向堆叠
      const optionRect = isVerticalOptionsQuestion(question)
        ? rect(
            optionStartX,
            itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET + optionIndex * (settings.optionHeight + OBJECTIVE_VERTICAL_OPTION_GAP_MM),
            settings.optionWidth,
            settings.optionHeight
          )
        : rect(
            optionStartX + optionIndex * optionGap,
            itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET,
            settings.optionWidth,
            settings.optionHeight
          );
      page.elements.push({
        id: `p${page.pageNumber}_obj_${block.id}_${questionNumber}_${label}`,
        type: "objective_option",
        blockId: block.id,
        questionNumber,
        option: label,
        rect: optionRect
      });
      return { label, rect: optionRect };
    });

    items.items.push({ questionNumber, options, labelX: round(labelX), labelY: round(labelY) });
  };

  let physicalRow = 0;
  for (const objectiveRow of objectiveRows) {
    if (objectiveRow.type === "wide") {
      addObjectiveQuestion(objectiveRow.question, 0, physicalRow);
      physicalRow += objectiveQuestionRowSpan(objectiveRow.question);
      continue;
    }

    if (objectiveRow.type === "standard") {
      objectiveRow.questions.forEach((question, column) => addObjectiveQuestion(question, column, physicalRow));
      physicalRow += 1;
      continue;
    }

    const rowHeight = objectiveRowHeight(objectiveRow);
    objectiveRow.cells.forEach((cell, column) => {
      let slotOffset = 0;
      for (const slot of cell) {
        addObjectiveQuestion(slot.question, column, physicalRow + slotOffset);
        slotOffset += slot.span;
      }
    });
    physicalRow += rowHeight;
  }

  page.blocks.push(items);
  return y + blockHeight + 4;
}

function getScoreValues(score: number): Array<number | null> {
  if (score > 16) {
    const maxTens = Math.min(60, Math.floor(score / 10) * 10);
    const tens = Array.from({ length: Math.max(0, maxTens / 10) }, (_, index) => maxTens - index * 10).filter(
      (value) => value >= 10
    );
    return [...tens, null, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0.5];
  }

  const values: number[] = [];
  for (let value = score; value >= 0; value -= 1) {
    values.push(value);
  }
  if (!Number.isInteger(score)) {
    return values;
  }
  values.push(0.5);
  return values;
}

const V1_SCORE_CELL_STEP = 7.6;
const V1_SCORE_CELL_WIDTH = 6.8;
const V1_SCORE_CELL_HEIGHT = 6;
const V1_SCORE_HEADER_HEIGHT = 10;
const V2_SCORE_CELL_STEP = 5.6;
const V2_SCORE_CELL_WIDTH = 5;
const V2_SCORE_CELL_HEIGHT = 4;
const V2_SCORE_HEADER_HEIGHT = 6;
const BLANK_BLOCK_INSET_X = 6;
const BLANK_BLOCK_INSET_Y = 3;
const BLANK_ITEM_GAP_X = 1.6;
const BLANK_ITEM_ROW_HEIGHT = 11;
const BLANK_NUMBER_WIDTH = 8;
const V1_BLANK_SCORE_HEADER_HEIGHT = 7;
const BLANK_INNER_GAP_X = 2.4;
const BLANK_MAX_COLUMNS = 5;
const BLANK_MIN_LINE_WIDTH = 16;
const BLANK_MAX_SHRINK_RATIO = 0.7;
const BLANK_ROW_GAP_Y = 5;
const BLANK_ANNOTATION_CHAR_WIDTH = 2.2;
const BLANK_ANNOTATION_LINE_HEIGHT = 3.4;
const BLANK_ANNOTATION_GAP_Y = 1.5;
const BLANK_IMAGE_GAP_Y = 2;
const ESSAY_DEFAULT_CELL_MM = 7;
const ESSAY_DEFAULT_LINE_COLOR = "#222";
const ESSAY_DEFAULT_LINE_WIDTH = 0.15;
const ESSAY_GRID_INSET_X = 4;
const ESSAY_MAX_EMPTY_ADVANCES = 12;
const BLANK_ANNO_CHAR_WIDTH = 1.6;
const BLANK_ANNO_GAP = 1.2;

function addManualScoreCells(
  page: PageLayout,
  block: SubjectiveBlock,
  question: SubjectiveQuestion,
  y: number,
  rightX: number
): Array<{ score: number | null; rect: Rect }> {
  const values = getScoreValues(question.score);
  if (activeLayoutVersion >= 2 && question.score <= 0) return [];
  const step = activeLayoutVersion >= 2 ? V2_SCORE_CELL_STEP : V1_SCORE_CELL_STEP;
  const cellWidth = activeLayoutVersion >= 2 ? V2_SCORE_CELL_WIDTH : V1_SCORE_CELL_WIDTH;
  const cellHeight = activeLayoutVersion >= 2 ? V2_SCORE_CELL_HEIGHT : V1_SCORE_CELL_HEIGHT;
  const startX = rightX - values.length * step - 2;
  return values
    .map((score, index) => {
      const scoreRect = rect(startX + index * step, y, cellWidth, cellHeight);
      if (score !== null) {
        page.elements.push({
          id: `p${page.pageNumber}_score_${block.id}_${question.id}_${score}`,
          type: "score_cell",
          blockId: block.id,
          questionId: question.id,
          questionNumber: question.number,
          score,
          rect: scoreRect
        });
      }
      return { score, rect: scoreRect } as { score: number | null; rect: Rect };
    })
    .filter((cell) => cell.score !== null) as Array<{ score: number; rect: Rect }>;
}

function blankQuestionCount(question: SubjectiveQuestion): number {
  return Math.max(1, question.blanks?.items?.length ?? question.blanks?.count ?? 1);
}

function blankLineSpecs(question: SubjectiveQuestion): BlankLineSpec[] {
  const fallbackWidth = question.blanks?.widthMm ?? 22;
  const fallbackHeight = question.blanks?.heightMm ?? 6;
  const items = question.blanks?.items;
  if (items?.length) {
    return items.map((item, index) => ({
      label: item.label ?? formatBlankLabel(question.blanks?.labelStyle, index),
      widthMm: item.widthMm || fallbackWidth,
      heightMm: item.heightMm || fallbackHeight,
      rightAnnotation: item.rightAnnotation
    }));
  }

  return Array.from({ length: blankQuestionCount(question) }, (_, index) => ({
    label: formatBlankLabel(question.blanks?.labelStyle, index),
    widthMm: fallbackWidth,
    heightMm: fallbackHeight
  }));
}

function blankAnnotationWidth(text?: string): number {
  if (!text) return 0;
  return text.length * BLANK_ANNO_CHAR_WIDTH + BLANK_ANNO_GAP;
}

function blankLabelWidth(question: SubjectiveQuestion, index: number): number {
  const label = blankLineSpecs(question)[index]?.label ?? "";
  return label ? label.length * 1.8 + 0.8 : 0;
}

function maxBlankLabelWidth(question: SubjectiveQuestion): number {
  return Math.max(0, ...blankLineSpecs(question).map((_, index) => blankLabelWidth(question, index)));
}

/**
 * 填空题块：返回每个空的实际横线宽度（mm）。
 * 优先使用逐空自定义宽度；整列放不下时按比例整体缩小，且不低于最小线宽。
 */
function blankColumnLineWidths(question: SubjectiveQuestion, columnW: number, labelSlotWidth: number): number[] {
  const specs = blankLineSpecs(question);
  const blankCount = specs.length;
  if (blankCount === 0) return [];
  const labelWidth = labelSlotWidth * blankCount;
  const annoWidth = specs.reduce((sum, spec) => sum + blankAnnotationWidth(spec.rightAnnotation), 0);
  const available =
    columnW - BLANK_NUMBER_WIDTH - labelWidth - annoWidth - BLANK_INNER_GAP_X * Math.max(0, blankCount - 1) - 2;
  const totalRequested = specs.reduce((sum, spec) => sum + Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm), 0);
  const scale = totalRequested > 0 ? Math.min(1, Math.max(0, available) / totalRequested) : 1;
  return specs.map((spec) => Math.max(BLANK_MIN_LINE_WIDTH, round(spec.widthMm * scale)));
}

function blankQuestionFitsColumn(question: SubjectiveQuestion, columnW: number, labelSlotWidth: number): boolean {
  const specs = blankLineSpecs(question);
  const blankCount = specs.length;
  const labelWidth = labelSlotWidth * blankCount;
  const annoWidth = specs.reduce((sum, spec) => sum + blankAnnotationWidth(spec.rightAnnotation), 0);
  const minLineWidth = specs.reduce(
    (sum, spec) => sum + Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm * BLANK_MAX_SHRINK_RATIO),
    0
  );
  const needed =
    BLANK_NUMBER_WIDTH + labelWidth + annoWidth + minLineWidth + BLANK_INNER_GAP_X * Math.max(0, blankCount - 1) + 2;
  return needed <= columnW;
}

function blankBlockColumnCount(questions: SubjectiveQuestion[]): number {
  const labelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const usableW = BODY_WIDTH - BLANK_BLOCK_INSET_X * 2;
  const maxColumns = Math.min(BLANK_MAX_COLUMNS, questions.length);

  for (let columns = maxColumns; columns >= 1; columns -= 1) {
    const columnW = (usableW - BLANK_ITEM_GAP_X * (columns - 1)) / columns;
    if (questions.every((question) => blankQuestionFitsColumn(question, columnW, labelSlotWidth))) {
      return columns;
    }
  }

  return 1;
}

function blankScoreQuestion(questions: SubjectiveQuestion[]): SubjectiveQuestion | undefined {
  if (activeLayoutVersion >= 2) {
    return questions.find((question) => question.style === "manual_score_grid" && question.score > 0);
  }
  return questions.find((question) => question.style === "manual_score_grid") ?? questions[0];
}

/**
 * 按单元格宽度把注记文字按字符折行（中文按全角字符估算宽度）。
 * 折行按去掉 `**`/`*` 标记并折叠空白后的纯文本长度切，行文本与加粗/斜体片段
 * 都从同一个折叠后的 run 序列切片，保证两者严格同窗口（不因 trim/折叠错位）。
 */
function wrapAnnotationLines(text: string, maxWidthMm: number): Array<{ text: string; runs: RichTextRun[] }> {
  const runs = compactRichTextRuns(parseRichText(text));
  const plain = runs.map((run) => run.text).join("");
  if (!plain) return [];
  const charsPerLine = Math.max(1, Math.floor(maxWidthMm / BLANK_ANNOTATION_CHAR_WIDTH));
  const lines: Array<{ text: string; runs: RichTextRun[] }> = [];
  for (let i = 0; i < plain.length; i += charsPerLine) {
    const end = Math.min(i + charsPerLine, plain.length);
    lines.push({ text: plain.slice(i, end), runs: sliceRichTextRuns(runs, i, end) });
  }
  return lines;
}

type FillBlankCellLayout = {
  annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }>;
  blanks: Rect[];
  blankLabels: string[];
  blankRightAnnotations: string[];
  images: Array<{ assetId: string; originalName?: string; rect: Rect }>;
  bottom: number;
};

/**
 * 填空题块单元格内容布局：文字注释（折行）→ 逐空横线（每空独立宽度，可换行）→ 图片。
 * 返回内容绝对坐标与内容底部位置，供高度估算与正式排版共用。
 */
function layoutFillBlankCell(
  question: SubjectiveQuestion,
  cellRect: Rect,
  labelSlotWidth: number,
  pushImageElement?: (image: { assetId: string; originalName?: string; rect: Rect }) => void
): FillBlankCellLayout {
  const widths = blankColumnLineWidths(question, cellRect.width, labelSlotWidth);
  const specs = blankLineSpecs(question);
  const cellRight = cellRect.x + cellRect.width - 2;
  const startX = cellRect.x + BLANK_NUMBER_WIDTH;
  let cursorY = cellRect.y + 2;

  const annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }> = [];
  if (question.annotation?.trim()) {
    const lines = wrapAnnotationLines(question.annotation, Math.max(8, cellRect.width - BLANK_NUMBER_WIDTH - 3));
    lines.forEach((line, index) => {
      annotationLines.push({
        text: line.text,
        rect: rect(
          cellRect.x + BLANK_NUMBER_WIDTH + 1,
          cursorY + index * BLANK_ANNOTATION_LINE_HEIGHT,
          cellRect.width - BLANK_NUMBER_WIDTH - 2,
          BLANK_ANNOTATION_LINE_HEIGHT
        ),
        runs: line.runs
      });
    });
    cursorY += lines.length * BLANK_ANNOTATION_LINE_HEIGHT + BLANK_ANNOTATION_GAP_Y;
  }

  const blanks: Rect[] = [];
  const blankLabels: string[] = [];
  const blankRightAnnotations: string[] = [];
  let x = startX;
  let blankY = cursorY;
  let rowHeight = 0;
  specs.forEach((spec, index) => {
    const lineWidth = widths[index] ?? Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm);
    const lineHeight = Math.max(4, spec.heightMm || 6);
    const annoWidth = blankAnnotationWidth(spec.rightAnnotation);
    const itemWidth = labelSlotWidth + lineWidth + annoWidth + BLANK_INNER_GAP_X;
    const hasPrevOnRow = x > startX;
    if (hasPrevOnRow && x + itemWidth > cellRight) {
      x = startX;
      blankY += rowHeight + BLANK_ROW_GAP_Y;
      rowHeight = 0;
    }
    const blankX = x + labelSlotWidth;
    blanks.push(rect(blankX, blankY, lineWidth, lineHeight));
    blankLabels.push(spec.label);
    blankRightAnnotations.push(spec.rightAnnotation ?? "");
    x = blankX + lineWidth + annoWidth + BLANK_INNER_GAP_X;
    rowHeight = Math.max(rowHeight, lineHeight);
  });
  const blanksBottom = blanks.length > 0 ? Math.max(...blanks.map((blank) => blank.y + blank.height)) : cursorY;

  const images: Array<{ assetId: string; originalName?: string; rect: Rect }> = [];
  let imageY = blanksBottom + 2;
  for (const image of question.images ?? []) {
    const maxImageWidth = Math.max(10, cellRect.width - 4);
    const scale = image.widthMm > maxImageWidth ? maxImageWidth / image.widthMm : 1;
    const imageWidth = image.widthMm * scale;
    const imageHeight = image.heightMm * scale;
    const imageX =
      image.align === "center"
        ? cellRect.x + (cellRect.width - imageWidth) / 2
        : image.align === "right"
          ? cellRect.x + cellRect.width - imageWidth - 2
          : cellRect.x + 2;
    const box = positionImage(image, cellRect, imageBounds(cellRect, cellRect, true, true, activeLayoutVersion >= 2),
      rect(imageX, imageY, imageWidth, imageHeight));
    const imageRect = rect(box.x, box.y, box.width, box.height);
    images.push({ assetId: image.assetId, originalName: image.originalName, rect: imageRect });
    if (pushImageElement) pushImageElement({ assetId: image.assetId, originalName: image.originalName, rect: imageRect });
    imageY += imageHeight + BLANK_IMAGE_GAP_Y;
  }
  const bottom = images.length > 0 ? imageY - BLANK_IMAGE_GAP_Y : blanksBottom;

  return { annotationLines, blanks, blankLabels, blankRightAnnotations, images, bottom };
}

function fillBlankCellHeight(question: SubjectiveQuestion, columnW: number, labelSlotWidth: number): number {
  const cell = layoutFillBlankCell(question, rect(0, 0, columnW, 0), labelSlotWidth);
  return Math.max(BLANK_ITEM_ROW_HEIGHT, cell.bottom + 5);
}

function blankRowHeights(questions: SubjectiveQuestion[], columns: number, columnW: number, labelSlotWidth: number): number[] {
  const rows = Math.ceil(questions.length / columns);
  const heights: number[] = [];
  for (let row = 0; row < rows; row += 1) {
    let height = 0;
    for (let col = 0; col < columns; col += 1) {
      const question = questions[row * columns + col];
      if (question) height = Math.max(height, fillBlankCellHeight(question, columnW, labelSlotWidth));
    }
    heights.push(height);
  }
  return heights;
}

function answerBlankLabelWidth(spec: BlankLineSpec): number {
  return spec.label ? spec.label.length * 1.8 + 0.8 : 0;
}

function layoutAnswerBlankLines(question: SubjectiveQuestion, contentRect: Rect): PlacedBlankLine[] {
  const specs = blankLineSpecs(question);
  const gapX = 4;
  const gapY = 4;
  const leftInset = 5;
  const usableWidth = contentRect.width - leftInset - 5;
  let x = contentRect.x + leftInset;
  let y = contentRect.y + 13;
  let rowHeight = 0;
  const placed: PlacedBlankLine[] = [];

  specs.forEach((spec) => {
    const labelWidth = answerBlankLabelWidth(spec);
    const annoWidth = blankAnnotationWidth(spec.rightAnnotation);
    const itemWidth = labelWidth + spec.widthMm + annoWidth;
    const rowHasItems = x > contentRect.x + leftInset;
    if (rowHasItems && x + itemWidth > contentRect.x + leftInset + usableWidth) {
      x = contentRect.x + leftInset;
      y += rowHeight + gapY;
      rowHeight = 0;
    }

    const blankX = x + labelWidth;
    const blankRect = rect(blankX, y, spec.widthMm, spec.heightMm);
    placed.push({ ...spec, rect: blankRect });
    x = blankX + spec.widthMm + annoWidth + gapX;
    rowHeight = Math.max(rowHeight, spec.heightMm);
  });

  return placed;
}

function answerBlankLinesHeight(question: SubjectiveQuestion): number {
  const contentRect = rect(0, 0, BODY_WIDTH, 1);
  const placed = layoutAnswerBlankLines(question, contentRect);
  if (placed.length === 0) return 0;
  const bottom = Math.max(...placed.map((item) => item.rect.y + item.rect.height));
  return bottom + 8;
}

function subjectiveQuestionHeight(question: SubjectiveQuestion): number {
  const scoreHeader = activeLayoutVersion === 1 && question.style === "manual_score_grid" ? 11 : 0;
  const blanksHeight = question.kind === "blank" ? answerBlankLinesHeight(question) : 0;
  const compact = question.images?.length && question.images.every(image => image.placement && !image.placement.legacyFlow);
  const imageHeight = (question.images ?? []).reduce((sum, image) => {
    const scale = image.placement && !image.placement.legacyFlow ? Math.min(1, (BODY_WIDTH - 12) / image.widthMm) : 1;
    return sum + image.heightMm * scale + 3;
  }, 0);
  const baseHeight = compact && activeLayoutVersion >= 2 && !question.annotation?.trim() ? 7 : 18;
  const annotationHeight = answerAnnotationHeight(question);
  const fixedLinesHeight = fixedAnswerLinesHeight(question);
  return Math.max(
    question.minHeightMm,
    baseHeight + scoreHeader + blanksHeight + imageHeight + annotationHeight,
    fixedLinesHeight > 0 ? fixedLinesHeight + annotationHeight : 0
  );
}

/**
 * 固定行数全部排出所需的题目高度（不含注记）。V1 的题块高度包含标题占位，
 * V2 标题另行叠加；与 addSubjectiveQuestion 里 firstLineY / lineBottom 的排布公式对齐。
 */
function fixedAnswerLinesHeight(question: SubjectiveQuestion): number {
  if (question.kind !== "lined_answer" || !question.lineGrid?.enabled) return 0;
  const count = Math.min(question.lineGrid.fixedLineCount ?? 0, 30);
  if (count <= 0) return 0;
  const spacing = question.lineGrid.lineSpacingMm || 8;
  const linesHeight = (count - 1) * spacing;
  if (activeLayoutVersion >= 2) {
    const hasHeader = question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false;
    return (hasHeader ? 14 : 10) + linesHeight + 4;
  }
  const header = question.style === "manual_score_grid" ? V1_SCORE_HEADER_HEIGHT : 0;
  return titleHeight() + header + 12 + linesHeight + 5;
}

/** 注记文字（横线上方说明）占用的高度：行数按整幅栏宽估算，与 addSubjectiveQuestion 的排布一致。 */
function answerAnnotationHeight(question: SubjectiveQuestion): number {
  if (!question.annotation?.trim()) return 0;
  const lines = wrapAnnotationLines(question.annotation, Math.max(8, BODY_WIDTH - 12));
  if (lines.length === 0) return 0;
  return lines.length * BLANK_ANNOTATION_LINE_HEIGHT + BLANK_ANNOTATION_GAP_Y;
}

function blankSubjectiveSegmentHeight(questions: SubjectiveQuestion[], blockTitle: string, includeScoreHeader = true): number {
  const titleH = blockTitle ? titleHeight() : 0;
  const scoreHeader = includeScoreHeader && blankScoreQuestion(questions)
    ? (activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : V1_BLANK_SCORE_HEADER_HEIGHT)
    : 0;
  const columns = blankBlockColumnCount(questions);
  const usableW = BODY_WIDTH - BLANK_BLOCK_INSET_X * 2;
  const columnW = (usableW - BLANK_ITEM_GAP_X * (columns - 1)) / columns;
  const labelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const rowHeights = blankRowHeights(questions, columns, columnW, labelSlotWidth);
  const contentH = rowHeights.reduce((sum, height) => sum + height, 0);
  return titleH + scoreHeader + BLANK_BLOCK_INSET_Y * 2 + contentH;
}

function addSubjectiveQuestion(
  page: PageLayout,
  block: SubjectiveBlock,
  question: SubjectiveQuestion,
  blockTitle: string,
  y: number
): number {
  const questionHeight = subjectiveQuestionHeight(question);
  const titleH = blockTitle ? titleHeight() : 0;
  const height = activeLayoutVersion >= 2 ? questionHeight + titleH : questionHeight;
  const blockRect = rect(MARGIN_X, y, BODY_WIDTH, height);
  const questionY = y + titleH;
  const questionRect = rect(MARGIN_X, questionY, BODY_WIDTH, activeLayoutVersion >= 2 ? questionHeight : height - titleH);
  const scoreHeaderH = activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : (question.style === "manual_score_grid" ? V1_SCORE_HEADER_HEIGHT : 0);
  const contentRect = rect(
    questionRect.x,
    questionRect.y + scoreHeaderH,
    questionRect.width,
    questionRect.height - scoreHeaderH
  );
  const scoreCells: Array<{ score: number | null; rect: Rect }> = [];
  const lineYs: number[] = [];
  const blanks: Rect[] = [];
  const blankLabels: string[] = [];
  const blankRightAnnotations: string[] = [];
  const images: Array<{ assetId: string; originalName?: string; rect: Rect }> = [];

  if (question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false) {
    scoreCells.push(...addManualScoreCells(page, block, question, questionRect.y + (activeLayoutVersion >= 2 ? 1 : 1.6), MARGIN_X + BODY_WIDTH));
  }

  // 横线上方的注记文字（问题反馈 2026-09-23 第 3 条）：
  // 解答题/作文块此前没有注记入口，这里与填空题一致地排在作答区上方，并按占用高度下移作答区。
  const annotationOffset = answerAnnotationHeight(question);
  const hasV2ScoreHeader = activeLayoutVersion >= 2 && question.style === "manual_score_grid" && scoreCells.length > 0;
  const annotationTopY = activeLayoutVersion >= 2
    ? questionRect.y + (hasV2ScoreHeader ? 14 : 10)
    : contentRect.y + 12;
  const annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }> = [];
  if (question.annotation?.trim()) {
    wrapAnnotationLines(question.annotation, Math.max(8, BODY_WIDTH - 12)).forEach((line, index) => {
      annotationLines.push({
        text: line.text,
        rect: rect(MARGIN_X + 6, annotationTopY + index * BLANK_ANNOTATION_LINE_HEIGHT, BODY_WIDTH - 12, BLANK_ANNOTATION_LINE_HEIGHT),
        runs: line.runs
      });
    });
  }

  if (question.kind === "lined_answer" && question.lineGrid?.enabled) {
    const lineSpacing = question.lineGrid.lineSpacingMm || 8;
    const fixedCount = question.lineGrid.fixedLineCount;
    const firstLineY = activeLayoutVersion >= 2
      ? questionRect.y + (hasV2ScoreHeader ? 14 : 10) + annotationOffset
      : contentRect.y + 12 + annotationOffset;
    const lineBottom = activeLayoutVersion >= 2 ? questionRect.y + questionRect.height - 4 : contentRect.y + contentRect.height - 5;

    if (fixedCount && fixedCount > 0) {
      for (let i = 0; i < Math.min(fixedCount, 30); i++) {
        const lineY = firstLineY + i * lineSpacing;
        if (lineY <= lineBottom + 0.5) lineYs.push(round(lineY));
      }
    } else {
      for (let lineY = firstLineY; activeLayoutVersion >= 2 ? lineY <= lineBottom : lineY < lineBottom; lineY += lineSpacing) {
        lineYs.push(round(lineY));
      }
    }
  }

  if (question.kind === "blank") {
    const answerRect = annotationOffset > 0
      ? rect(contentRect.x, contentRect.y + annotationOffset, contentRect.width, Math.max(0, contentRect.height - annotationOffset))
      : contentRect;
    const placedBlanks = layoutAnswerBlankLines(question, answerRect);
    blanks.push(...placedBlanks.map((item) => item.rect));
    blankLabels.push(...placedBlanks.map((item) => item.label));
    blankRightAnnotations.push(...placedBlanks.map((item) => item.rightAnnotation || ""));
  }

  const area = imageBounds(questionRect, contentRect, false, question.kind === "blank", activeLayoutVersion >= 2);
  const flowTop = Math.max(area.y, ...annotationLines.map(line => line.rect.y + line.rect.height + 1),
    ...blanks.map(blank => blank.y + blank.height + 2));
  // 手动定位仍保留原来的流式槽位，拖动时题高和后面的图片不会跳动。
  let imageY = question.images?.[0]?.placement && !question.images[0].placement.legacyFlow ? flowTop : contentRect.y + 12 + annotationOffset;
  for (const image of question.images ?? []) {
    const maxImageWidth = Math.max(10, BODY_WIDTH - 12);
    const scale = image.widthMm > maxImageWidth ? maxImageWidth / image.widthMm : 1;
    const imageWidth = image.widthMm * scale;
    const imageHeight = image.heightMm * scale;
    if (scale < 1) {
      ACTIVE_WARNINGS.push(`${block.title} 第 ${question.number} 题的图片宽度超过当前版面，已按比例缩小。`);
    }
    const x =
      image.align === "center"
        ? MARGIN_X + (BODY_WIDTH - imageWidth) / 2
        : image.align === "right"
          ? MARGIN_X + BODY_WIDTH - imageWidth - 4
          : MARGIN_X + 6;
    const box = positionImage(image, questionRect, area, rect(x, imageY, imageWidth, imageHeight));
    const imageRect = rect(box.x, box.y, box.width, box.height);
    images.push({ assetId: image.assetId, originalName: image.originalName, rect: imageRect });
    page.elements.push({
      id: `p${page.pageNumber}_image_${block.id}_${question.id}_${image.assetId}`,
      type: "image_area",
      blockId: block.id,
      questionId: question.id,
      assetId: image.assetId,
      rect: imageRect
    });
    imageY += imageHeight + 3;
  }

  page.elements.push({
    id: `p${page.pageNumber}_subj_${block.id}_${question.id}`,
    type: "subjective_box",
    blockId: block.id,
    questionId: question.id,
    questionNumber: question.number,
    rect: questionRect
  });

  page.blocks.push({
    type: "subjective",
    blockId: block.id,
    title: blockTitle,
    rect: blockRect,
    questions: [
      {
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        score: question.score,
        style: question.style,
        kind: question.kind,
        rect: questionRect,
        contentRect,
        scoreCells,
        lineYs,
        lineGrid: question.lineGrid,
        scoreGrid: question.scoreGrid,
        blanks,
        blankLabels,
        blankRightAnnotations,
        annotationLines,
        blankLabelStyle: question.blanks?.labelStyle,
        blankLabelSlotWidth: maxBlankLabelWidth(question),
        images
      }
    ]
  });

  return y + height + 4;
}

function addBlankSubjectiveSegment(
  page: PageLayout,
  block: SubjectiveBlock,
  questions: SubjectiveQuestion[],
  blockTitle: string,
  includeScoreHeader: boolean,
  y: number
): number {
  const height = blankSubjectiveSegmentHeight(questions, blockTitle, includeScoreHeader);
  const titleH = blockTitle ? titleHeight() : 0;
  const blockRect = rect(MARGIN_X, y, BODY_WIDTH, height);
  const frameRect = rect(MARGIN_X, y + titleH, BODY_WIDTH, height - titleH);
  const renderQuestions: Extract<PageRenderBlock, { type: "subjective" }>["questions"] = [];
  const columns = blankBlockColumnCount(questions);
  const itemAreaW = frameRect.width - BLANK_BLOCK_INSET_X * 2;
  const columnW = (itemAreaW - BLANK_ITEM_GAP_X * (columns - 1)) / columns;
  const scoreQuestion = includeScoreHeader ? blankScoreQuestion(questions) : undefined;
  const scoreCellsByQuestionId = new Map<string, Array<{ score: number | null; rect: Rect }>>();
  const scoreHeader = scoreQuestion ? (activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : V1_BLANK_SCORE_HEADER_HEIGHT) : 0;
  const blankLabelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const rowHeights = blankRowHeights(questions, columns, columnW, blankLabelSlotWidth);

  if (scoreQuestion && scoreQuestion.scoreGrid?.enabled !== false) {
    scoreCellsByQuestionId.set(
      scoreQuestion.id,
      addManualScoreCells(page, block, scoreQuestion, frameRect.y + 1.6, frameRect.x + frameRect.width)
    );
  }

  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    const col = index % columns;
    const row = Math.floor(index / columns);
    const itemX = frameRect.x + BLANK_BLOCK_INSET_X + col * (columnW + BLANK_ITEM_GAP_X);
    const itemY =
      frameRect.y + scoreHeader + BLANK_BLOCK_INSET_Y + rowHeights.slice(0, row).reduce((sum, h) => sum + h, 0);
    const cellRect = rect(itemX, itemY, columnW, rowHeights[row]);
    const cell = layoutFillBlankCell(question, cellRect, blankLabelSlotWidth, (image) => {
      page.elements.push({
        id: `p${page.pageNumber}_image_${block.id}_${question.id}_${image.assetId}`,
        type: "image_area",
        blockId: block.id,
        questionId: question.id,
        assetId: image.assetId,
        rect: image.rect
      });
    });

    page.elements.push({
      id: `p${page.pageNumber}_subj_${block.id}_${question.id}`,
      type: "subjective_box",
      blockId: block.id,
      questionId: question.id,
      questionNumber: question.number,
      rect: cellRect
    });

    renderQuestions.push({
      blockId: block.id,
      questionId: question.id,
      questionNumber: question.number,
      score: question.score,
      style: question.id === scoreQuestion?.id ? "manual_score_grid" : "plain_subjective",
      kind: question.kind,
      rect: cellRect,
      contentRect: cellRect,
      scoreCells: scoreCellsByQuestionId.get(question.id) ?? [],
      lineYs: [],
      lineGrid: question.lineGrid,
      scoreGrid: question.scoreGrid,
      blanks: cell.blanks,
      blankLabels: cell.blankLabels,
      blankRightAnnotations: cell.blankRightAnnotations,
      annotationLines: cell.annotationLines,
      blankLabelStyle: question.blanks?.labelStyle,
      blankLabelSlotWidth,
      images: cell.images
    });
  }

  page.blocks.push({
    type: "subjective",
    blockId: block.id,
    title: blockTitle,
    rect: blockRect,
    frameRect,
    questions: renderQuestions
  });

  return y + height + 4;
}

function availableHeight(y: number): number {
  return bodyBottom() - y;
}

function firstBodyY(card: AnswerCard, page: PageLayout): number {
  const studentArea = layoutStudentArea(card, page, 48);
  const infoBottom = studentArea.infoRect.y + studentArea.infoRect.height;
  const digitBottom =
    studentArea.digitRect.width > 0 ? studentArea.digitRect.y + studentArea.digitRect.height : 0;
  return Math.max(infoBottom, digitBottom) + 5;
}

function nextPageY(): number {
  return 36;
}

export function buildLayout(card: AnswerCard): LayoutDocument {
  IS_A3 = card.paper?.size === "A3";
  activeLayoutVersion = normalizeLayoutVersion(card.layoutVersion);
  PAGE_WIDTH = IS_A3 ? 420 : 210;
  PAGE_HEIGHT = 297;
  MARGIN_X = OUTER_MARGIN_X;
  BODY_WIDTH = IS_A3
    ? (PAGE_WIDTH - OUTER_MARGIN_X * 2 - A3_PANEL_GAP * 2) / 3
    : PAGE_WIDTH - OUTER_MARGIN_X * 2;
  OBJECTIVE_STANDARD_COLUMNS = IS_A3 ? 3 : 4;
  const warnings: string[] = [];
  ACTIVE_WARNINGS = warnings;
  const pages: PageLayout[] = [createPage(card, 1, true)];
  let page = pages[0];
  let panelIndex = 0;
  activatePanel(page.panels[panelIndex]);
  let y = firstBodyY(card, page);

  const nextPanel = () => {
    panelIndex += 1;
    if (panelIndex >= page.panels.length) {
      page = createPage(card, pages.length + 1, false);
      pages.push(page);
      panelIndex = 0;
    }
    activatePanel(page.panels[panelIndex]);
    y = nextPageY();
  };

  // 前进到下一个「物理页」：作文块等需独占整页的内容使用，避免跨栏碎片。
  const nextPage = () => {
    page = createPage(card, pages.length + 1, false);
    pages.push(page);
    panelIndex = 0;
    activatePanel(page.panels[panelIndex]);
    y = nextPageY();
  };

  const ensureSpace = (height: number) => {
    if (height > availableHeight(y) && page.blocks.length > 0) {
      nextPanel();
    }
  };

  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      let remaining = objectiveQuestionDefinitions(block);
      const arrangementMode = objectiveArrangementMode(remaining);
      let firstSegment = true;

      while (remaining.length > 0) {
        if (activeLayoutVersion >= 3) {
          ensureSpace(objectiveHeightForQuestions([remaining[0]], arrangementMode));
        } else if (page.blocks.length > 0) {
          const firstRow = objectiveRowsForQuestions(remaining, arrangementMode)[0];
          if (objectiveRowHeight(firstRow) > legacyObjectiveRowCapacity(availableHeight(y))) nextPanel();
        }
        const segmentQuestions = objectiveSegmentForAvailableHeight(remaining, arrangementMode, availableHeight(y));
        const height = objectiveHeightForQuestions(segmentQuestions, arrangementMode);

        ensureSpace(height);
        if (height > availableHeight(y)) {
          warnings.push(`${block.title} 的题量较多，当前密度下单页空间不足，已尽量分页排版。`);
        }

        y = addObjectiveSegment(
          page,
          block,
          firstSegment ? block.title : `${block.title}（续）`,
          segmentQuestions,
          arrangementMode,
          y
        );
        remaining = remaining.slice(segmentQuestions.length);
        firstSegment = false;

        if (remaining.length > 0) {
          nextPanel();
        }
      }
      continue;
    }

    layoutSubjectiveBlock(block, ensureSpace, nextPanel, nextPage, () => page, (nextY) => {
      y = nextY;
    }, () => y);
  }

  const allElements = pages.flatMap((item) => item.elements);
  return {
    cardId: card.id,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    pages,
    elements: allElements,
    warnings
  };
}

/* ── Essay Grid Layout ─────────────────────────────── */

function layoutEssayBlock(
  block: SubjectiveBlock,
  nextPanel: () => void,
  getPage: () => PageLayout,
  setY: (value: number) => void,
  getY: () => number
): void {
  const question = block.questions[0];
  if (!question) return;

  const grid: EssayGridConfig = question.essayGrid ?? {
    columns: 0, rows: 0, cellWidthMm: ESSAY_DEFAULT_CELL_MM,
    cellHeightMm: ESSAY_DEFAULT_CELL_MM, targetChars: 600,
    showTitle: true, lineColor: ESSAY_DEFAULT_LINE_COLOR,
    lineWidthMm: ESSAY_DEFAULT_LINE_WIDTH, showFrame: true, showWordScale: true,
  };
  const cellW = Math.max(1, grid.cellWidthMm || ESSAY_DEFAULT_CELL_MM);
  const cellH = Math.max(1, grid.cellHeightMm || ESSAY_DEFAULT_CELL_MM);
  const showTitle = grid.showTitle !== false;
  const showFrame = grid.showFrame !== false;

  // 每栏独立算列数（栏内居中）；A4 单栏。一行只占一栏宽（A3 即纸宽三等分），
  // 一栏填满后换下一栏 / 下一页，而不是让一行横跨三栏（问题反馈 2026-09-23 第 4、5 条）。
  const panelW = BODY_WIDTH;
  const panelInsetX = ESSAY_GRID_INSET_X;
  const usableW = panelW - panelInsetX * 2;
  const columns = grid.columns > 0 ? grid.columns : Math.max(1, Math.floor(usableW / cellW));

  // 标题区高度统一基准；续写栏标题区留白。
  const gridTopBase = showTitle ? 9 : 2;
  const bottomPad = 2;

  // 目标总格子数 = targetChars；跨栏/跨页连续生成，直到累计格子数 >= 目标字数。
  const targetCells = Math.max(1, grid.targetChars || 600);
  let produced = 0;          // 全局已生成格子数
  let isFirstPanelOverall = true;

  while (produced < targetCells) {
    const startY = getY();
    const availableH = availableHeight(startY) - gridTopBase - bottomPad - 4;
    // 行缝（essayGrid.ts）计入高度分配：blockHeight = gridTop + n*(cellH+gap) - gap + bottomPad，
    // 与 essayGridGeometry 的行数公式互为逆运算，保证预览/PDF 解出的行数与分配一致。
    let rowsThisPanel = Math.max(0, Math.floor((availableH + ESSAY_ROW_GAP_MM) / (cellH + ESSAY_ROW_GAP_MM)));
    if (rowsThisPanel <= 0) {
      // 格子高度超过整栏可用高度：换栏/换页也放不下，直接停在当前进度并提示，
      // 避免此前 nextPhysicalPage() + continue 在极端参数下不断建空页。
      ACTIVE_WARNINGS.push(`${block.title} 的格子高度超过版心可用高度，作文格未完整排布。`);
      break;
    }

    const minRowsNeeded = Math.ceil((targetCells - produced) / columns);
    const rowsToDraw = Math.min(rowsThisPanel, minRowsNeeded);
    const blockHeight = gridTopBase + rowsToDraw * (cellH + ESSAY_ROW_GAP_MM) - ESSAY_ROW_GAP_MM + bottomPad;

    const blockRect = rect(MARGIN_X, startY, panelW, blockHeight);
    getPage().blocks.push({
      type: "subjective",
      blockId: block.id,
      title: isFirstPanelOverall ? block.title : "",
      rect: blockRect,
      frameRect: showFrame ? blockRect : undefined,
      essayStartCell: produced,
      questions: [{
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        score: question.score,
        style: question.style,
        kind: question.kind,
        rect: blockRect,
        contentRect: rect(MARGIN_X + panelInsetX, startY + gridTopBase, usableW, blockHeight - gridTopBase - bottomPad),
        scoreCells: [],
        lineYs: [],
        blanks: [],
        images: [],
      }],
    });

    produced += rowsToDraw * columns;
    setY(startY + blockHeight + 4);
    isFirstPanelOverall = false;

    if (produced < targetCells) {
      nextPanel();
    }
  }
}

// 单题不能跨栏切开。只在插图编辑导致整题放不进空栏时缩图，原始尺寸留在卡配置中。
function fitQuestionImages(question: SubjectiveQuestion, measure: (q: SubjectiveQuestion) => number): SubjectiveQuestion {
  const images = question.images;
  if (!images?.some(image => image.placement)) return question;
  const limit = availableHeight(nextPageY()) - 1;
  if (measure(question) <= limit) return question;
  const scaled = (factor: number) => ({
    ...question,
    images: images.map(image => ({
      ...image, widthMm: image.widthMm * factor, heightMm: image.heightMm * factor
    }))
  });
  // 按实际排版测高，兼顾多图、按栏宽缩放、注记、横线与最小题高。
  let low = 0.001;
  let high = 1;
  if (measure(scaled(low)) > limit) {
    ACTIVE_WARNINGS.push(`第 ${question.number} 题超过整栏高度，请减少内容或调低题高。`);
    return question;
  }
  for (let i = 0; i < 14; i++) {
    const mid = (low + high) / 2;
    if (measure(scaled(mid)) <= limit) low = mid;
    else high = mid;
  }
  ACTIVE_WARNINGS.push(`第 ${question.number} 题的图片超过整栏高度，已按比例缩小。`);
  return scaled(low);
}

function layoutSubjectiveBlock(
  block: SubjectiveBlock,
  ensureSpace: (height: number) => void,
  nextPanel: () => void,
  nextPhysicalPage: () => void,
  getPage: () => PageLayout,
  setY: (value: number) => void,
  getY: () => number
): void {
  if (activeLayoutVersion >= 2) {
    for (const question of block.questions) {
      if (question.style === "manual_score_grid" && question.score <= 0) {
        ACTIVE_WARNINGS.push(`${block.title} 第 ${question.number} 题启用了分数格，但分值为 0；分数格暂不显示，请先设置分值。`);
      }
    }
  }
  const isEssayBlock = block.blockKind === "essay";

  if (isEssayBlock) {
    // 作文块独占新物理页：若当前页已有内容，先跳到下一物理页顶部，
    // 避免作文格嵌入上一页答题区（截图所见「第一页底部窄条」问题）。
    if (getPage().blocks.length > 0) {
      nextPhysicalPage();
    }
    layoutEssayBlock(block, nextPanel, getPage, setY, getY);
    return;
  }

  const isFillBlankBlock =
    block.blockKind === "fill_blank" ||
    (!block.blockKind &&
      !block.title.includes("解答") &&
      block.questions.length > 0 &&
      block.questions.every((question) => question.kind === "blank"));

  if (isFillBlankBlock) {
    let remaining = block.questions.map(q => fitQuestionImages(q,
      item => blankSubjectiveSegmentHeight([item], block.title || "续", true)));
    let firstSegment = true;

    while (remaining.length > 0) {
      const title = firstSegment ? block.title : `${block.title}（续）`;
      const firstHeight = blankSubjectiveSegmentHeight([remaining[0]], title, firstSegment);

      ensureSpace(firstHeight);
      if (firstHeight > availableHeight(getY()) && (getPage().blocks.length > 0 || remaining[0].images?.some(img => img.placement))) {
        nextPanel();
      }

      let count = 0;
      let height = firstHeight;
      for (let index = 1; index <= remaining.length; index += 1) {
        const nextQuestions = remaining.slice(0, index);
        const nextHeight = blankSubjectiveSegmentHeight(nextQuestions, title, firstSegment);
        if (index > 1 && nextHeight > availableHeight(getY())) break;
        count = index;
        height = nextHeight;
      }

      const segmentQuestions = remaining.slice(0, Math.max(1, count));
      const nextY = addBlankSubjectiveSegment(getPage(), block, segmentQuestions, title, firstSegment, getY());
      setY(nextY);
      remaining = remaining.slice(segmentQuestions.length);
      firstSegment = false;

      if (remaining.length > 0) {
        nextPanel();
      }
    }
    return;
  }

  let firstQuestion = true;

  for (const source of block.questions) {
    const title = firstQuestion ? block.title : "";
    const question = fitQuestionImages(source, q => subjectiveQuestionHeight(q) + (title ? titleHeight() : 0));
    const height = subjectiveQuestionHeight(question) + (title ? titleHeight() : 0);

    ensureSpace(height);
    if (height > availableHeight(getY()) && (getPage().blocks.length > 0 || question.images?.some(img => img.placement))) {
      nextPanel();
    }

    const nextY = addSubjectiveQuestion(getPage(), block, question, title, getY());
    setY(nextY);
    firstQuestion = false;
  }
}
