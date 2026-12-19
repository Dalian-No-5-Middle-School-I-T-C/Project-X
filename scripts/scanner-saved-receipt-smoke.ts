import assert from "node:assert/strict";
import { startScannerFlowFixture } from "./scanner-upload-flow-fixture";

const fixture = await startScannerFlowFixture();
try {
  const info = await (await fetch(`${fixture.baseUrl}/test/fixture`)).json();
  const { getMysqlDb } = await import("../src/server/db");
  const db = getMysqlDb();
  if (db.dialect === "mariadb") {
    // Historical installations may use different collations for these columns.
    await db.exec("ALTER TABLE users MODIFY student_number VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL");
    await db.exec("ALTER TABLE scanner_submissions MODIFY student_number VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL");
    // The project database defaults to unicode_ci while the TWAIN table uses
    // general_ci. Exercise that configuration even when the test DB uses defaults.
    await db.exec("ALTER TABLE scan_correction_pages MODIFY source_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL");
  }
  await db.run("UPDATE users SET student_number = 'ABC001' WHERE student_number = '91001'");
  const owner = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = 'ABC001'"))!;
  const request = (url: string, init?: RequestInit) => fetch(`${fixture.baseUrl}/api/scanner/upload${url}`, {
    ...init, headers: { ...init?.headers, "X-Api-Key": info.key },
  });
  const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  async function upload(studentId: string, selectedOptions: string[] = ["A"]) {
    const created = await request("/sessions", json({ cardId: info.cardId, cardVersion: info.version, pageCount: 1, name: "saved-receipt" }));
    assert.equal(created.status, 201);
    const { sessionId, uploadTokens } = await created.json();
    const form = new FormData();
    form.append("image", new Blob([Buffer.from(info.images.original, "base64")], { type: "image/png" }), "page.png");
    form.append("token", uploadTokens[0]); form.append("pageNum", "1"); form.append("side", "front");
    form.append("recognition", JSON.stringify({ status: "ok", studentId: { status: "ok", value: studentId }, pageNumber: 1,
      identity: { status: "verified", code: "QR_VERIFIED", cardId: info.cardId, pageNumber: 1 },
      geometry: { imageWidth: 24, imageHeight: 24, imageToLayout: [1,0,0,0,1,0,0,0,1], layoutToImage: [1,0,0,0,1,0,0,0,1] },
      questions: [{ questionNumber: 1, selectedOptions, confidence: 1 }], subjectiveQuestions: [],
    }));
    assert.equal((await request(`/sessions/${sessionId}/pages`, { method: "POST", body: form })).status, 200);
    return sessionId as string;
  }
  const sessionId = await upload(db.dialect === "mariadb" ? "abc001" : "ABC001");
  const complete = () => request(`/sessions/${sessionId}/complete`, json({ cardVersion: info.version }));
  const first = await complete();
  assert.equal(first.status, 200, await first.clone().text());
  const response = await request(`/sessions/${sessionId}/results`);
  assert.equal(response.status, 200, await response.clone().text());
  const batch = await response.json();
  assert.equal(batch.results.length, 1);
  assert.equal(batch.results[0].saved, true, "receipt lookup must use the database's student-number comparison");
  await db.run("UPDATE student_scores SET total_score = 3, objective_score = 3, manually_modified = 1 WHERE student_id = ?", owner.id);
  await db.run("UPDATE question_scores SET score = 3, manually_modified = 1 WHERE student_id = ?", owner.id);
  assert.equal((await complete()).status, 200);
  const score = (await db.get<{ total_score: number; manually_modified: number }>("SELECT total_score, manually_modified FROM student_scores WHERE student_id = ?", owner.id))!;
  assert.equal(Number(score.total_score), 3, "completion retry must preserve the teacher's score");
  assert.equal(Number(score.manually_modified), 1);
  assert.equal(Number((await db.get<{ score: number }>("SELECT score FROM question_scores WHERE student_id = ?", owner.id))!.score), 3);
  if (db.dialect === "sqlite") {
    const wrongCase = await upload("abc001");
    assert.equal((await request(`/sessions/${wrongCase}/complete`, json({ cardVersion: info.version }))).status, 409,
      "SQLite's case-sensitive student-number matching must be preserved");
  }
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const { enqueueScannerSubmission } = await import("../src/server/services/scannerSubmissions");
  const recordId = batch.results[0].pages[0].recordId;
  const oldStudent = batch.results[0].studentId;
  const preview = async () => {
    const response = await request(`/sessions/${sessionId}/results`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, await response.clone().text());
    const { results } = await response.json();
    assert.equal(results.length, 1);
    return [results[0].studentId, results[0].totalScore, results[0].saved];
  };
  const correct = async (tx: typeof db) => {
    const answers = [{ questionNumber: 1, selectedOptions: ["B"], confidence: 1 }];
    const row = await tx.get<{ recognition_json: string }>(
      "SELECT recognition_json FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id=?", recordId);
    const recognition = { ...JSON.parse(row!.recognition_json), questions: answers, studentId: { status: "ok", value: "91002" } };
    await tx.run("UPDATE twain_scan_records SET student_id='91002' WHERE id=?", recordId);
    await tx.run("UPDATE twain_recognition_results SET objective_json=? WHERE scan_record_id=?", JSON.stringify(answers), recordId);
    await tx.run("UPDATE scan_correction_pages SET recognition_json=?, revision=revision+1 WHERE source_type='twain_scan_record' AND source_id=?",
      JSON.stringify(recognition), recordId);
    await tx.run("UPDATE scanner_submissions SET student_number='91002', state='pending', result_json=NULL WHERE session_id=?", sessionId);
  };
  if (db.dialect === "mariadb") {
    // Commit on another connection after the route has read the card for grading.
    const findCard = CardRepository.prototype.findById;
    CardRepository.prototype.findById = async function (id) {
      const card = await findCard.call(this, id);
      CardRepository.prototype.findById = findCard;
      await db.transaction(correct);
      return card;
    };
    try {
      assert.deepEqual(await preview(), [oldStudent, 5, true]);
      assert.deepEqual(await preview(), ["91002", 0, false]);
    } finally { CardRepository.prototype.findById = findCard; }
  } else {
    const dirty = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writer = assert.rejects(enqueueScannerSubmission(() => db.transaction(async tx => {
      await correct(tx);
      dirty.resolve();
      await release.promise;
      throw new Error("roll back fixture correction");
    })), /roll back fixture correction/);
    try {
      await Promise.race([dirty.promise, writer]);
      const arrival = new Promise<void>(resolve => fixture.server.once("request", () => resolve()));
      const poll = preview();
      await Promise.race([arrival, poll]);
      await Promise.race([poll, new Promise(resolve => setTimeout(resolve, 60))]);
      release.resolve();
      assert.deepEqual(await poll, [oldStudent, 5, true]);
    } finally { release.resolve(); await writer; }
  }
  // 学号复用后重判甲的原卷，不能按学号改写到乙名下：回执首次入库绑定了稳定学生 ID。
  const { regradeScannerGroups } = await import("../src/server/services/scannerSubmissions");
  const card = (await new CardRepository().findById(info.cardId))!;
  const studentA = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = '91002'"))!;
  const studentB = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = '91003'"))!;
  const sessionA = await upload("91002", ["A"]);
  assert.equal((await request(`/sessions/${sessionA}/complete`, json({ cardVersion: info.version }))).status, 200);
  const sessionB = await upload("91003", ["B"]);
  assert.equal((await request(`/sessions/${sessionB}/complete`, json({ cardVersion: info.version }))).status, 200);
  await db.run("UPDATE users SET student_number = '92002' WHERE id = ?", studentA.id);
  await db.run("UPDATE users SET student_number = '91002' WHERE id = ?", studentB.id);
  const regrade = await regradeScannerGroups(card, sessionA, ["0"], null);
  assert.equal(regrade.ok, false, "学号已被乙复用后，甲的原卷重判必须拒绝");
  assert.match(regrade.results[0].message ?? "", /人工核对/, "拒绝时要提示人工核对归属");
  const scores = await db.all<{ student_id: number; total_score: number }>(
    "SELECT student_id, total_score FROM student_scores WHERE student_id IN (?, ?) ORDER BY student_id", studentA.id, studentB.id);
  assert.deepEqual(scores.map(row => [Number(row.student_id), Number(row.total_score)]),
    [[Number(studentA.id), 5], [Number(studentB.id), 0]], "两名学生的总分都不能被重判改写");
  const options = await db.all<{ student_id: number; selected_options: string | null; score: number }>(
    "SELECT student_id, selected_options, score FROM question_scores WHERE student_id IN (?, ?) ORDER BY student_id", studentA.id, studentB.id);
  assert.deepEqual(options.map(row => [Number(row.student_id), row.selected_options, Number(row.score)]),
    [[Number(studentA.id), '["A"]', 5], [Number(studentB.id), '["B"]', 0]], "选项与逐题分保持各自原卷");
  const receipt = await db.get<{ student_number: string; student_id: number }>(
    "SELECT student_number, student_id FROM scanner_submissions WHERE session_id = ? AND group_id = '0'", sessionA);
  assert.equal(receipt?.student_number, "91002");
  assert.equal(Number(receipt?.student_id), Number(studentA.id), "原卷回执仍归属甲");
  // 改答案让重算结果与缓存不同，迫使保存路径真正写分：回执归属仍是甲，不能写给乙。
  const changedCard = { ...card, bodyBlocks: card.bodyBlocks.map((block) => block.type === "objective"
    ? {
        ...block,
        answerKey: { ...(block.answerKey ?? {}), "1": ["B"] },
        questions: block.questions?.map((question) => question.questionNumber === 1
          ? { ...question, answerKey: ["B"] } : question),
      } : block) };
  await new CardRepository().updateCard(changedCard);
  const rebind = await request(`/sessions/${sessionA}/complete`, json({ cardVersion: info.version }));
  assert.equal(rebind.status, 409, "学号被复用后，重新保存甲的会话不能把回执改绑给乙");
  const afterRebind = await db.all<{ student_id: number; total_score: number }>(
    "SELECT student_id, total_score FROM student_scores WHERE student_id IN (?, ?) ORDER BY student_id", studentA.id, studentB.id);
  assert.deepEqual(afterRebind.map(row => [Number(row.student_id), Number(row.total_score)]),
    [[Number(studentA.id), 5], [Number(studentB.id), 0]], "拒绝改绑后两名学生的成绩保持不变");
  console.log(`PASS saved receipt (${db.dialect}): database collation, saved preview and idempotent completion preserve teacher scores`);
} finally { await fixture.close(); }
