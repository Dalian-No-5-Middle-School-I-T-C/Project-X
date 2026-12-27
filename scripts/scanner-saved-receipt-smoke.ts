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
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const { cardFingerprint, gradingVersion } = await import("../src/shared/cardVersion");
  const { buildLayout } = await import("../src/shared/layout");
  const cardRepo = new CardRepository();
  const reviewCard = (await cardRepo.findById(info.cardId))!;
  reviewCard.bodyBlocks.push({
    id: "review-only", type: "subjective", blockKind: "answer", title: "仅网阅主观题",
    questions: [{
      id: "review-only-q", number: 2, score: 10, style: "manual_score_grid",
      kind: "plain_box", minHeightMm: 20, scoreGrid: { enabled: false },
    }],
  });
  await cardRepo.updateCard(reviewCard);
  info.version = cardFingerprint((await cardRepo.findById(info.cardId))!);
  assert.equal(buildLayout((await cardRepo.findById(info.cardId))!).pages.length, 1,
    "加入无分数格主观题后夹具仍保持单页");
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
  const remoteScores = await request(`/sessions/${sessionId}/saved-scores`);
  assert.equal(remoteScores.status, 200);
  assert.deepEqual((await remoteScores.json()).scores.map((r: any) => [r.studentNumber, r.totalScore]),
    [[db.dialect === "mariadb" ? "abc001" : "ABC001", 3]], "远端回读按用户表排序规则核对学号，保留上传时的大小写");
  assert.equal(Number((await db.get<{ score: number }>("SELECT score FROM question_scores WHERE student_id = ?", owner.id))!.score), 3);
  if (db.dialect === "sqlite") {
    const wrongCase = await upload("abc001");
    assert.equal((await request(`/sessions/${wrongCase}/complete`, json({ cardVersion: info.version }))).status, 409,
      "SQLite's case-sensitive student-number matching must be preserved");
  }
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
    const recognition = { ...JSON.parse(row!.recognition_json), questions: answers, studentId: { status: "ok", value: "91009" } };
    await tx.run("UPDATE twain_scan_records SET student_id='91009' WHERE id=?", recordId);
    await tx.run("UPDATE twain_recognition_results SET objective_json=? WHERE scan_record_id=?", JSON.stringify(answers), recordId);
    await tx.run("UPDATE scan_correction_pages SET recognition_json=?, revision=revision+1 WHERE source_type='twain_scan_record' AND source_id=?",
      JSON.stringify(recognition), recordId);
    await tx.run("UPDATE scanner_submissions SET student_number='91009', state='pending', result_json=NULL WHERE session_id=?", sessionId);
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
      assert.deepEqual(await preview(), [oldStudent, 3, true]);
      assert.deepEqual(await preview(), ["91009", 0, false]);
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
      assert.deepEqual(await poll, [oldStudent, 3, true]);
    } finally { release.resolve(); await writer; }
  }
  // 学号复用后重判甲的原卷，不能按学号改写到乙名下：回执首次入库绑定了稳定学生 ID。
  const { regradeScannerGroups, processScannerSession } = await import("../src/server/services/scannerSubmissions");
  const card = (await new CardRepository().findById(info.cardId))!;
  const studentA = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = '91002'"))!;
  const studentB = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = '91003'"))!;
  const sessionA = await upload("91002", ["A"]);
  const savedA = await request(`/sessions/${sessionA}/complete`, json({ cardVersion: info.version }));
  assert.equal(savedA.status, 200, await savedA.clone().text());
  const sessionB = await upload("91003", ["B"]);
  assert.equal((await request(`/sessions/${sessionB}/complete`, json({ cardVersion: info.version }))).status, 200);
  const remoteRecord = (await db.get<{ id: string }>("SELECT id FROM twain_scan_records WHERE session_id=?", sessionA))!.id;
  const regradeBody = { cardId: info.cardId, studentNumber: "91002", recordId: remoteRecord, version: gradingVersion(card) };
  const endpoint = `/sessions/${sessionA}/regrade`;
  assert.equal((await request(endpoint, json({ ...regradeBody, recordId: "other" }))).status, 409);
  assert.equal((await request(endpoint, json({ ...regradeBody, version: "old" }))).status, 409);
  assert.equal((await request(endpoint, json({ ...regradeBody, examId: 2147483647 }))).status, 409);
  await db.run("UPDATE student_scores SET total_score=0,objective_score=0 WHERE student_id=?", studentA.id);
  await db.run("UPDATE question_scores SET score=0 WHERE student_id=?", studentA.id);
  // 晨测对所有教师可见，但“可见”不能升级为整卷重判写权限。无关学科教师即使没有
  // 题块分配和权限矩阵，也必须在这里被整卷授权门拒绝，且不能改动任何正式分。
  const boundExam = (await db.get<{ exam_id: number }>(
    "SELECT exam_id FROM scanner_submissions WHERE session_id=? AND group_id='0'",
    sessionA,
  ))!;
  await db.run("UPDATE exams SET exam_mode='quiz' WHERE id=?", boundExam.exam_id);
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { authService } = await import("../src/server/services/AuthService");
  await new UserRepository().createUser({
    username: "scanner-regrade-unrelated", password: "pass-1234", name: "无关学科教师",
    role_id: 2, subject: "语文", teacher_role: "subject_teacher",
  });
  const unrelatedLogin = await authService.login("scanner-regrade-unrelated", "pass-1234");
  assert.equal(unrelatedLogin.success, true);
  const deniedRegrade = await fetch(`${fixture.baseUrl}/api/scanner/upload${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${unrelatedLogin.token}` },
    body: JSON.stringify(regradeBody),
  });
  assert.equal(deniedRegrade.status, 403, await deniedRegrade.clone().text());
  assert.equal(Number((await db.get<{ total_score: number }>(
    "SELECT total_score FROM student_scores WHERE student_id=?", studentA.id,
  ))?.total_score), 0, "整卷授权被拒时不得写入正式分");
  const refreshed = await request(endpoint, json(regradeBody));
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  assert.equal((await refreshed.json()).totalScore, 5);
  const reread = await request(`/sessions/${sessionA}/saved-scores`);
  assert.equal(reread.status, 200, await reread.clone().text());
  assert.deepEqual((await reread.json()).scores, [{
    studentNumber: "91002", recordIds: [remoteRecord], totalScore: 5, objectiveScore: 5, subjectiveScore: 0,
  }]);
  assert.equal(Number((await db.get<{ total_score: number }>("SELECT total_score FROM student_scores WHERE student_id=?", studentA.id))?.total_score), 5);
  async function teacherScore(value: number) {
    await db.run("UPDATE student_scores SET total_score=?, objective_score=?, manually_modified=1 WHERE student_id=?", value, value, studentB.id);
    await db.run("UPDATE question_scores SET score=?, selected_options=?, manually_modified=1 WHERE student_id=?", value, JSON.stringify(["C"]), studentB.id);
  }
  await teacherScore(5);
  const manual = await processScannerSession(card, sessionB, "preview");
  assert.deepEqual(manual.results.map(r => [r.saved, r.totalScore]), [[true, 5]], "首次改分后直接展示正式分");
  assert.equal((await regradeScannerGroups(card, sessionB, ["0"])).results[0].totalScore, 5);
  await teacherScore(3);
  const retried = await processScannerSession(card, sessionB, "save");
  assert.deepEqual(retried.results.map(r => [r.saved, r.totalScore, r.objectiveScore]), [[true, 3, 3]],
    "重判后老师再次改分，重试保存不能恢复旧回执分或机器分");
  await db.run("UPDATE objective_questions SET scoring_rule_json=? WHERE block_id=?",
    JSON.stringify({ type: "fixed_partial", partialScore: 1, wrongOrExtraScore: -1 }), "flow_q");
  const penaltyCard = (await new CardRepository().findById(info.cardId))!;
  const changedRule = await processScannerSession(penaltyCard, sessionB, "preview");
  assert.deepEqual(changedRule.results.map(r => [r.saved, r.totalScore]), [[false, -1]], "规则变化后预览新判分");
  const staleRetry = await processScannerSession(penaltyCard, sessionB, "save");
  assert.match(staleRetry.failures[0]?.message ?? "", /重判/);
  assert.equal(Number((await db.get<{total_score:number}>("SELECT total_score FROM student_scores WHERE student_id=?", studentB.id))!.total_score), 3);
  assert.equal((await regradeScannerGroups(penaltyCard, sessionB, ["0"])).results[0].totalScore, 3);
  for (const mode of ["validate", "save", "preview"] as const) {
    const refreshed = await processScannerSession(penaltyCard, sessionB, mode);
    assert.deepEqual(refreshed.failures, []);
    assert.deepEqual(refreshed.results.map(r => [r.saved, r.totalScore, r.objectiveScore, r.subjectiveScore]),
      [[true, 3, 3, 0]], "重判后的人工分在刷新和整批重试时必须保持已入库");
  }
  const retained = (await db.get<{ total_score: number; score: number; selected_options: string; manually_modified: number }>(
    `SELECT s.total_score,q.score,q.selected_options,q.manually_modified FROM student_scores s
     JOIN question_scores q ON s.exam_id=q.exam_id AND s.student_id=q.student_id WHERE s.student_id=?`, studentB.id))!;
  assert.deepEqual([Number(retained.total_score), Number(retained.score), JSON.parse(retained.selected_options), Number(retained.manually_modified)],
    [3, 3, ["C"], 1]);
  await db.run("UPDATE question_scores SET score=-1 WHERE student_id=?", studentB.id);
  const penalty = await regradeScannerGroups(penaltyCard, sessionB, ["0"]);
  assert.equal(penalty.results[0].totalScore, -1, JSON.stringify(penalty));
  assert.equal(Number((await db.get<{ score: number }>("SELECT score FROM question_scores WHERE student_id=?", studentB.id))?.score), -1);
  await db.run("UPDATE objective_questions SET scoring_rule_json=NULL WHERE block_id=?", "flow_q");
  await db.run("UPDATE question_scores SET manually_modified=0 WHERE student_id=?", studentB.id);
  assert.equal((await regradeScannerGroups(card, sessionB, ["0"])).results[0].totalScore, 0);
  // 禁用分数格的主观题不会被原生识别上报；重判必须补回已保存的网阅分，不能把总分写成 0。
  const reviewSession = await upload("91004", ["A"]);
  assert.equal((await request(`/sessions/${reviewSession}/complete`, json({ cardVersion: info.version }))).status, 200);
  const reviewStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91004'"))!;
  const reviewExam = (await db.get<{ exam_id: number }>(
    "SELECT exam_id FROM scanner_submissions WHERE session_id=? AND group_id='0'",
    reviewSession,
  ))!.exam_id;
  await db.run(
    `INSERT INTO question_scores
     (exam_id,student_id,question_number,question_id,score,max_score,score_type,selected_options,manually_modified)
     VALUES (?,?,'2','review-only-q',7,10,'subjective',NULL,1)`,
    reviewExam, reviewStudent.id,
  );
  await db.run(
    "UPDATE student_scores SET objective_score=5,subjective_score=7,total_score=12,manually_modified=1 WHERE exam_id=? AND student_id=?",
    reviewExam, reviewStudent.id,
  );
  const reviewRegrade = await regradeScannerGroups(card, reviewSession, ["0"]);
  assert.equal(reviewRegrade.results[0]?.totalScore, 12,
    "重判保留未出现在原生识别数组中的已保存主观题成绩");
  const reviewedResult = JSON.parse((await db.get<{ result_json: string }>(
    "SELECT result_json FROM scanner_submissions WHERE session_id=? AND group_id='0'",
    reviewSession,
  ))!.result_json);
  assert.deepEqual(reviewedResult.subjectiveQuestions.map((question: any) =>
    [question.questionNumber, question.score, question.maxScore]), [[2, 7, 10]]);
  assert.equal(Number((await db.get<{ total_score: number }>(
    "SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?",
    reviewExam, reviewStudent.id,
  ))!.total_score), 12, "重判落库总分与逐题主观分保持一致");
  const reviewReadback = await request(`/sessions/${reviewSession}/results`);
  assert.equal(reviewReadback.status, 200, await reviewReadback.clone().text());
  const reviewBatch = (await reviewReadback.json()).results[0];
  assert.deepEqual(
    [reviewBatch.totalScore, reviewBatch.maxScore, reviewBatch.objectiveMaxScore, reviewBatch.subjectiveMaxScore],
    [12, 15, 5, 10],
    "已保存回执回读同时保留正式总分和包含网阅主观题的各级满分",
  );
  // 版式在扫描完成后发生变化时，即使页数和二维码仍吻合，也不能把旧识别按新卡保存。
  const layoutGuardSession = await upload("91005", ["A"]);
  await db.run("UPDATE twain_scan_sessions SET layout_fingerprint=? WHERE id=?", "0".repeat(24), layoutGuardSession);
  const layoutGuard = await request(`/sessions/${layoutGuardSession}/complete`, json({ cardVersion: info.version }));
  assert.equal(layoutGuard.status, 409, await layoutGuard.clone().text());
  assert.equal(await db.get(
    "SELECT id FROM student_scores WHERE exam_id=? AND student_id=(SELECT id FROM users WHERE student_number='91005')",
    reviewExam,
  ), null, "版式变化被拒后不得写入正式成绩");
  const stale = structuredClone(card);
  const objective = stale.bodyBlocks.find(b => b.type === "objective")!;
  objective.answerKey = { 1: ["C"] };
  if (objective.questions?.length) objective.questions[0].answerKey = ["C"];
  assert.match((await regradeScannerGroups(stale, sessionA, ["0"])).results[0].message ?? "", /变化|不匹配|版式/);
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
