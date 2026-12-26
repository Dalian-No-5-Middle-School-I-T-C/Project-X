import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { buildLayout } from "../src/shared/layout";
import { createDefaultCard } from "../src/shared/defaultCard";
import { cardFingerprint } from "../src/shared/cardVersion";
import type { AnswerCard, Rect, SubjectiveBlock } from "../src/shared/types";

const cwd = process.cwd();
const dir = mkdtempSync(path.join(tmpdir(), "question-images-"));
process.chdir(dir);
for (const key of Object.keys(process.env)) {
  if (/^PROJECTX_(MARIADB|MYSQL)_/.test(key)) delete process.env[key];
}
process.env.ANSWER_CARD_DATA_DIR = dir;
process.env.PROJECTX_DB_PATH = path.join(dir, "test.db");

function first(card: AnswerCard) {
  const block = buildLayout(card).pages[0].blocks[0];
  assert.ok(block.type === "subjective");
  return block.questions[0];
}

async function checkPdf(card: AnswerCard, frame: Rect, image: Rect) {
  const { createPdf } = await import("../src/apps/answer-card/server/pdf");
  const { cardAssetsDir } = await import("../src/apps/answer-card/server/storage");
  mkdirSync(cardAssetsDir(card.id), { recursive: true });
  await sharp({ create: { width: 120, height: 60, channels: 3, background: "#7cb4ca" } })
    .png().toFile(path.join(cardAssetsDir(card.id), "chart.png"));
  const doc = createPdf(card);
  const chunks: Buffer[] = [];
  doc.on("data", chunk => chunks.push(chunk));
  await new Promise<void>((resolve, reject) => {
    doc.on("end", resolve).on("error", reject);
    doc.end();
  });
  const data = new Uint8Array(Buffer.concat(chunks));
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await getDocument({ data }).promise;
  const ops = await (await pdf.getPage(1)).getOperatorList();
  const matches = (args: number[], expected: number[]) =>
    expected.every((v, i) => Math.abs(args[i] * 25.4 / 72 - v) < 0.002);
  assert.ok(ops.fnArray.some((op, i) => {
    if (op !== OPS.constructPath) return false;
    const paint = ops.fnArray.slice(i + 1).find(code => code !== OPS.setStrokeRGBColor);
    if (paint !== OPS.stroke) return false;
    const [commands, coords] = ops.argsArray[i];
    return commands[0] === OPS.rectangle && matches(coords, [frame.x, frame.y, frame.width, frame.height]);
  }), "填空样式解答题应有实际描边的完整外框");
  assert.ok(ops.fnArray.some((op, i) => op === OPS.transform &&
    matches(ops.argsArray[i], [image.width, 0, 0, -image.height, image.x, image.y + image.height])),
    "PDF 图片的变换应落在排版给出的毫米坐标");
  await pdf.destroy();
}

async function run() {
  const card = createDefaultCard("39539300", "huaxue");
  const block: SubjectiveBlock = {
    id: "answer", type: "subjective", blockKind: "answer", title: "18（共4小题，共14分）",
    questions: [{
      id: "q18", number: 18, score: 14, style: "manual_score_grid", kind: "plain_box",
      images: [{ assetId: "chart.png", originalName: "chart.png", align: "left", widthMm: 40, heightMm: 20 }],
      minHeightMm: 65
    }]
  };
  card.bodyBlocks = [block];
  const q = block.questions[0];
  const img = q.images![0];
  const legacy = first(card);
  assert.equal(legacy.images[0].rect.y, legacy.contentRect.y + 12);
  img.placement = { lockAspectRatio: true };
  const compact = first(card);
  assert.equal(compact.images[0].rect.y, compact.contentRect.y + 1);
  assert.deepEqual(compact.scoreCells, legacy.scoreCells);
  img.placement = { lockAspectRatio: true, offsetXmm: 999, offsetYmm: -50 };
  const clamped = first(card);
  const box = clamped.images[0].rect;
  assert.ok(box.x + box.width <= clamped.rect.x + clamped.rect.width);
  assert.ok(clamped.scoreCells.length && clamped.scoreCells.every(c => c.rect.y + c.rect.height < box.y));
  assert.equal(box.width / box.height, 2);
  q.kind = "blank";
  q.blanks = { count: 3, widthMm: 28, heightMm: 6 };
  img.placement = { lockAspectRatio: true, offsetXmm: 115, offsetYmm: 33 };
  const placed = first(card);
  assert.equal(placed.images[0].rect.x, placed.rect.x + 115);
  assert.equal(placed.images[0].rect.y, placed.rect.y + 33);
  await checkPdf(card, placed.rect, placed.images[0].rect);

  const oversized = structuredClone(card);
  const large = oversized.bodyBlocks[0];
  assert.ok(large.type === "subjective");
  for (const legacyFlow of [false, true]) {
    large.questions[0].images = ["a", "b"].map(assetId => ({
      assetId, widthMm: 100, heightMm: 150, align: "left", placement: { lockAspectRatio: true, legacyFlow }
    }));
    for (const kind of ["answer", "fill_blank"] as const) {
      large.blockKind = kind;
      const layout = buildLayout(oversized);
      const areas = layout.elements.filter(e => e.type === "image_area");
      assert.equal(areas.length, 2);
      const [a, b] = areas.map(e => e.rect);
      assert.ok(a.y + a.height <= b.y && b.y + b.height < layout.height);
      assert.ok(b.height > 0 && Math.abs(b.width * 1.5 - b.height) < 0.002);
      assert.ok(layout.warnings.length);
    }
  }

  const { initializeDatabase, getDatabase, detectDialect } = await import("../src/server/db/index");
  assert.equal(detectDialect(), "sqlite");
  initializeDatabase();
  const db = getDatabase();
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const repo = new CardRepository();
  delete img.placement;
  await repo.createCard(card);
  const before = (await repo.findById(card.id))!;
  db.exec("ALTER TABLE subjective_question_images DROP COLUMN placement_json");
  db.exec("DELETE FROM schema_migrations WHERE version = 72");
  const { runMigrations } = await import("../src/server/db/migrations");
  runMigrations(db);
  const upgraded = (await repo.findById(card.id))!;
  assert.equal(cardFingerprint(upgraded), cardFingerprint(before));
  assert.deepEqual(buildLayout(upgraded), buildLayout(before));
  img.placement = { lockAspectRatio: true, offsetXmm: 115, offsetYmm: 33 };
  await repo.updateCard(card);
  const saved = (await repo.findById(card.id))!;
  assert.deepEqual(first(saved).images, placed.images);
  assert.notEqual(cardFingerprint(saved), cardFingerprint(before));
  db.close();
  console.log("PASS: 旧卡升级、图片定位、评分栏避让、PDF 题框和图片坐标");
}

try {
  await run();
} finally {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
}
