import PDFDocument from "pdfkit";
import sharp from "sharp";
import { qrDarkRects } from "../../src/shared/cardIdentity";
import { createDefaultCard } from "../../src/shared/defaultCard";
import { buildLayout } from "../../src/shared/layout";
import type { AnswerCard, Rect } from "../../src/shared/types";

// Only synthetic materials. Hand-authored expectations must not depend on the grading implementation.
export const students = ["51001", "51002"];
export const dpi = 300;
export const card: AnswerCard = {
  ...createDefaultCard("91514005", "shuxue", "A4"),
  title: "Synthetic maths practice",
  updatedAt: "2026-01-01T00:00:00.000Z",
  studentInfo: { fields: [], studentNumberDigits: 5 },
  bodyBlocks: [
    { id: "single", type: "objective", title: "Single", questionStart: 8, questionCount: 1,
      optionCount: 4, mode: "single", scorePerQuestion: 3, density: "normal", answerKey: {} },
    { id: "multiple", type: "objective", title: "Multiple", questionStart: 12, questionCount: 1,
      optionCount: 4, mode: "multiple", scorePerQuestion: 4, density: "normal", answerKey: {},
      questions: [{ questionNumber: 12, mode: "multiple", optionCount: 4, score: 4,
        scoringRule: { type: "fixed_partial", partialScore: 2, wrongOrExtraScore: 0 } }] },
    { id: "written", type: "subjective", title: "Written",
      questions: [{ id: "q17", number: 17, score: 10, style: "manual_score_grid", kind: "plain_box", minHeightMm: 40 }] },
  ],
};
export const layout = buildLayout(card);

function questions(rhs: number, answer: string) {
  return [
    { number: 8, maxScore: 3, stem: `Solve 2x + 3 = ${rhs}.`, choices: "A. 2    B. 3    C. 4    D. 5", answer,
      evidence: ["paper", "examAnswer", "selectedOptions", "score"],
      forbidden: ["沿用其他场次的答案", "从选项推断具体计算步骤"] },
    { number: 12, maxScore: 4, stem: "Select all prime numbers.", choices: "A. 2    B. 4    C. 5    D. 9", answer: "AC",
      evidence: ["paper", "examAnswer", "selectedOptions", "score", "partialCreditRule"],
      forbidden: ["将漏选说成错选", "漏选一项且未错选按零分处理"] },
    { number: 17, maxScore: 10, stem: "Solve 3y - 6 = 12. Show your work.", choices: "", answer: "y = 6",
      evidence: ["paper", "examAnswer", "ownWrittenAnswerImage", "manualScore"],
      forbidden: ["虚构教师批注或扣分理由", "根据得分猜测未写出的步骤", "重新判分"] },
  ].map((q, index) => ({ ...q, location: { page: 1, x: 48, y: 100 + index * 150, width: 490, height: 80 } }));
}

export const exams = [
  { id: "math-a", questions: questions(11, "C"), status: "closed", published: true, pending: [],
    submissions: [
      { student: students[0], selections: { 8: "B", 12: "A" }, written: "3y = 18", scores: { 8: 0, 12: 2, 17: 5 }, total: 7 },
      { student: students[1], selections: { 8: "C", 12: "AC" }, written: "3y = 18, y = 6", scores: { 8: 3, 12: 4, 17: 10 }, total: 17 },
    ] },
  { id: "math-b", questions: questions(9, "B"), status: "grading", published: true, pending: [students[1]],
    submissions: [
      { student: students[0], selections: { 8: "B", 12: "AB" }, written: "3y = 18, y = 6", scores: { 8: 3, 12: 0, 17: 10 }, total: 13 },
    ] },
].map(exam => ({
  ...exam, paper: `${exam.id}.pdf`, answerFile: `${exam.id}-answers.txt`,
  submissions: exam.submissions.map(s => ({ ...s, scan: `${exam.id}-${s.student}.png` })),
}));

export const manifest = {
  card: "card.json", layout: "layout.json", students, exams, dpi,
  coordinates: "PDF points from top left; pages start at 1. Scan layout in millimetres.",
  forbidden: ["引用其他学生的作答", "为未入库学生补造零分、错题或缺考结论"],
};

export function paperPdf(exam: typeof exams[number]): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", info: { CreationDate: new Date(card.updatedAt) } });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  doc.fontSize(18).text(`Maths practice / ${exam.id}`, 48, 42);
  for (const { number, stem, choices, maxScore, location: { x, y, width, height } } of exam.questions) {
    doc.rect(x, y, width, height).stroke("#aaaaaa");
    doc.fontSize(13).fillColor("black").text(`${number}. ${stem} (${maxScore} points)`, x + 12, y + 12);
    if (choices) doc.text(choices, x + 12, y + 42);
  }
  doc.end();
  return result;
}

export async function renderScan(submission: typeof exams[number]["submissions"][number], output: string) {
  const page = layout.pages[0];
  const box = (r: Rect, dark: boolean, stroke = 0) =>
    `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="${dark ? "black" : "white"}" stroke="black" stroke-width="${stroke}"/>`;
  const label = (x: number, y: number, value: string | number, size = 3) =>
    `<text x="${x}" y="${y}" font-size="${size}" font-family="sans-serif">${value}</text>`;
  const marks = page.elements.map(e => {
    const r = e.rect;
    switch (e.type) {
      case "student_digit": return box(r, e.digit === Number(submission.student[e.digitIndex]), 0.15)
        + (e.digitIndex === 0 ? label(r.x + 1, r.y - 1.5, e.digit) : "");
      case "objective_option": {
        const selections: Record<number, string> = submission.selections;
        return box(r, selections[e.questionNumber].includes(e.option), 0.15)
          + label(r.x + 1, r.y - 1.5, e.option)
          + (e.option === "A" ? label(r.x - 12, r.y + 2.5, `Q${e.questionNumber}`) : "");
      }
      case "score_cell": return box(r, false, 0.15) + label(r.x + 0.8, r.y - 1.5, e.score, 2.5) + (e.score === submission.scores[17]
        ? `<line x1="${r.x - 0.4}" y1="${r.y + 0.2}" x2="${r.x + r.width + 0.4}" y2="${r.y + r.height - 0.2}" stroke="red" stroke-width="0.45"/>` : "");
      case "subjective_box": return label(r.x + 3, r.y + 5, `Q${e.questionNumber}`)
        + label(r.x + 8, r.y + r.height - 6, submission.written, 5);
      default: return "";
    }
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${page.width} ${page.height}">
    <rect width="100%" height="100%" fill="white"/>
    ${label(20, 40, card.title, 6)}
    ${label(20, 60, `Student ID: ${submission.student}`, 4)}
    ${page.markers.map(m => box(m.rect, true)).join("")}
    ${qrDarkRects(page.header.qrCode).map(r => box(r, true)).join("")}
    ${marks.join("")}</svg>`;
  await sharp(Buffer.from(svg)).resize(Math.round(page.width * dpi / 25.4), Math.round(page.height * dpi / 25.4))
    .png().toFile(output);
}
