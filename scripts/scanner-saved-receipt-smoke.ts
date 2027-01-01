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
  const { regradeScannerGroups, processScannerSession, bindLegacyReceiptOwner, invalidateScanRecognition } = await import("../src/server/services/scannerSubmissions");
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
  // ── 补充审核回归（基于 a62896a1 的 5 个 P1）──
  const answerBCard = { ...card, bodyBlocks: card.bodyBlocks.map((block) => block.type === "objective"
    ? {
        ...block,
        answerKey: { ...(block.answerKey ?? {}), "1": ["B"] },
        questions: block.questions?.map((question) => question.questionNumber === 1
          ? { ...question, answerKey: ["B"] } : question),
      } : block) };
  const scoreOf = async (studentId: number) => Number((await db.get<{ total_score: number }>(
    "SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", reviewExam, studentId))!.total_score);

  // 快照人工分 + 判分规则变化：91004 原卷含人工客观分与仅网阅主观分（question_id 为空，同网上阅卷写入形态），
  // 重复卷撤分后快照保留人工分；改答案后显式保存原卷应合并保留人工分（含合成禁用分数格主观题条目）。
  {
    await db.run("UPDATE question_scores SET question_id=NULL, manually_modified=1 WHERE exam_id=? AND student_id=? AND question_number='2'", reviewExam, reviewStudent.id);
    await db.run("UPDATE question_scores SET manually_modified=1 WHERE exam_id=? AND student_id=? AND question_number='1'", reviewExam, reviewStudent.id);
    const dupSession = await upload("91004", ["A"]);
    assert.equal((await request(`/sessions/${dupSession}/complete`, json({ cardVersion: info.version }))).status, 409, "重复卷完整保存应被冲突拒绝");
    const snapshot = JSON.parse((await db.get<{ score_snapshot: string }>(
      "SELECT score_snapshot FROM scanner_submissions WHERE session_id=? AND group_id='0'", reviewSession))!.score_snapshot);
    assert.equal(Number(snapshot.score.total_score), 12, "撤分快照保留含人工分的原正式成绩");
    assert.equal(await db.get("SELECT student_id FROM student_scores WHERE exam_id=? AND student_id=?", reviewExam, reviewStudent.id) ?? null, null, "撤分后正式分已移除");
    // 教师已裁定保留原卷：重复卷回执作废，显式保存原卷走快照合并分支（同号双回执时保存会被重复学号门拒绝）。
    await db.run("UPDATE scanner_submissions SET state='discarded' WHERE session_id=?", dupSession);
    await new CardRepository().updateCard(answerBCard as typeof card);
    const restored = await processScannerSession(card, reviewSession, "save", "0");
    assert.equal(restored.results[0]?.saved, true, JSON.stringify(restored));
    assert.equal(await scoreOf(reviewStudent.id), 12, "规则变化时快照人工分合并落分（Q1 人工 5 + 仅网阅主观人工 7）");
    assert.deepEqual(
      [restored.results[0]?.totalScore, restored.results[0]?.maxScore, restored.results[0]?.objectiveMaxScore, restored.results[0]?.subjectiveMaxScore],
      [12, 15, 5, 10],
      "快照合并禁用分数格主观题后各级满分同步重算，不再出现得分大于满分",
    );
    const mergedCache = await db.get<{ total_score: number; max_score: number }>(
      "SELECT total_score, max_score FROM twain_student_grading_results WHERE session_id=? AND student_id='91004'", reviewSession);
    assert.deepEqual([Number(mergedCache!.total_score), Number(mergedCache!.max_score)], [12, 15], "twain_student_grading_results 缓存同步记录合并后的满分");
    const mergedQ1 = await db.get<{ score: number; selected_options: string; manually_modified: number }>(
      "SELECT score, selected_options, manually_modified FROM question_scores WHERE exam_id=? AND student_id=? AND question_number='1'", reviewExam, reviewStudent.id);
    assert.deepEqual([Number(mergedQ1!.score), JSON.parse(mergedQ1!.selected_options), Number(mergedQ1!.manually_modified)], [5, ["A"], 1], "人工客观分保留选项、钳制分与人工标记");
    const mergedQ2 = await db.get<{ score: number; manually_modified: number }>(
      "SELECT score, manually_modified FROM question_scores WHERE exam_id=? AND student_id=? AND question_number='2'", reviewExam, reviewStudent.id);
    assert.deepEqual([Number(mergedQ2!.score), Number(mergedQ2!.manually_modified)], [7, 1], "禁用分数格主观题人工分合成回正式分且保留人工标记");
    // 紧接着再重判一次：因为 manually_modified=1 已保留，人工客观分与网阅主观分都不会被后续重判冲掉。
    const freshBForCheck = (await new CardRepository().findById(info.cardId))!;
    const regradeAfterMerge = await regradeScannerGroups(freshBForCheck, reviewSession, ["0"]);
    assert.equal(regradeAfterMerge.results[0]?.ok, true, JSON.stringify(regradeAfterMerge));
    assert.equal(await scoreOf(reviewStudent.id), 12, "合并快照后再次重判仍保留人工客观分与网阅主观分");
    await new CardRepository().updateCard(card);
  }

  // 非并发「先撤分拍快照（旧答案 A）→ 改答案（新答案 B）→ 用最新卡恢复保存原卷」：
  // 即使锁外 card 与锁内 currentCard 同为 B，也不能恢复 A 版本的旧快照 5 分再写成 B 版本回执。
  {
    const seqStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91006'"))!;
    const seqSession = await upload("91006", ["A"]);
    assert.equal((await request(`/sessions/${seqSession}/complete`, json({ cardVersion: info.version }))).status, 200);
    assert.equal(await scoreOf(seqStudent.id), 5);
    const seqDup = await upload("91006", ["B"]);
    assert.equal((await request(`/sessions/${seqDup}/complete`, json({ cardVersion: info.version }))).status, 409);
    await db.run("UPDATE scanner_submissions SET state='discarded' WHERE session_id=?", seqDup);
    await new CardRepository().updateCard(answerBCard as typeof card);
    const freshB = (await new CardRepository().findById(info.cardId))!;
    const seqRestored = await processScannerSession(freshB, seqSession, "save", "0");
    assert.equal(seqRestored.results[0]?.saved, true, JSON.stringify(seqRestored));
    assert.equal(await scoreOf(seqStudent.id), 0, "先撤分后改答案再恢复原卷必须按新答案落 0 分而非恢复旧快照 5 分");
    const seqReceipt = JSON.parse((await db.get<{ result_json: string }>(
      "SELECT result_json FROM scanner_submissions WHERE session_id=? AND group_id='0'", seqSession))!.result_json);
    assert.equal(seqReceipt.gradingVersion, gradingVersion(freshB));
    assert.equal(seqReceipt.totalScore, 0, "回执总分与正式成绩同为新答案口径 0 分");
    await new CardRepository().updateCard(card);
    // 清理 seqSession 回执以便下方 P1-4 复用 91006
    await db.run("UPDATE scanner_submissions SET state='discarded' WHERE session_id=?", seqSession);
    await db.run("DELETE FROM question_scores WHERE exam_id=? AND student_id=?", reviewExam, seqStudent.id);
    await db.run("DELETE FROM student_scores WHERE exam_id=? AND student_id=?", reviewExam, seqStudent.id);
  }

  // P1-4：全班扫齐自动关场（此处直接置 closed 且从未公布）后，首次公布前改答案显式重判已有卷要落分；关场后新卷仍被挡。
  {
    const closedStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91006'"))!;
    const closedSession = await upload("91006", ["A"]);
    assert.equal((await request(`/sessions/${closedSession}/complete`, json({ cardVersion: info.version }))).status, 200);
    assert.equal(await scoreOf(closedStudent.id), 5);
    // 新卷会话先建好（改答案会变版本指纹），关场断言只测状态过滤本身。
    const lateSession = await upload("91007", ["A"]);
    await db.run("UPDATE exams SET status='closed', score_published=0 WHERE id=?", reviewExam);
    await new CardRepository().updateCard(answerBCard as typeof card);
    const freshB = (await new CardRepository().findById(info.cardId))!;
    const closedRegrade = await regradeScannerGroups(freshB, closedSession, ["0"]);
    assert.equal(closedRegrade.results[0]?.ok, true, JSON.stringify(closedRegrade));
    assert.equal(closedRegrade.results[0]?.totalScore, 0, "关场未公布时已有卷显式重判按新答案落分");
    assert.equal(await scoreOf(closedStudent.id), 0);
    await new CardRepository().updateCard(card);
    assert.equal((await request(`/sessions/${lateSession}/complete`, json({ cardVersion: info.version }))).status, 409,
      "关场后新卷入库仍被拒绝");
    assert.equal(await db.get("SELECT student_id FROM student_scores WHERE exam_id=? AND student_id=(SELECT id FROM users WHERE student_number='91007')", reviewExam), null,
      "关场后新卷不得写入正式成绩");
    await db.run("UPDATE exams SET status='grading' WHERE id=?", reviewExam);
  }

  // P1-5：v75 旧回执（student_id 为 NULL、无 gradingVersion）不得仅凭同分/同作答自动绑给
  // 当前学号持有者；无切图物理证据时须由教师显式核验绑定，绑定后重判才能完成。
  {
    const legacyStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91008'"))!;
    const legacySession = await upload("91008", ["A"]);
    assert.equal((await request(`/sessions/${legacySession}/complete`, json({ cardVersion: info.version }))).status, 200);
    const legacyReceipt = (await db.get<{ result_json: string; pages_json: string }>(
      "SELECT result_json, pages_json FROM scanner_submissions WHERE session_id=?", legacySession))!;
    const legacyResult = JSON.parse(legacyReceipt.result_json);
    const legacyPages = (JSON.parse(legacyReceipt.pages_json) as Array<{ recordId: string }>)
      .map(page => page.recordId);
    delete legacyResult.gradingVersion;
    await db.run("UPDATE scanner_submissions SET student_id=NULL, result_json=? WHERE session_id=?",
      JSON.stringify(legacyResult), legacySession);
    await new CardRepository().updateCard(answerBCard as typeof card);
    const freshB = (await new CardRepository().findById(info.cardId))!;
    const deniedLegacy = await regradeScannerGroups(freshB, legacySession, ["0"]);
    assert.equal(deniedLegacy.results[0]?.ok, false, "无切图证据的旧回执不得按同分/当前学号自动绑定");
    assert.match(deniedLegacy.results[0]?.message ?? "", /人工核对|缺少可核验/);
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession))?.student_id ?? null, null,
      "自动解析被拒后旧回执保持未绑定");
    assert.equal(await scoreOf(legacyStudent.id), 5, "自动解析被拒不得改动原主已有正式分");
    const legacyActor = await db.run(
      "INSERT INTO users (username,password_hash,name,role_id) VALUES ('legacy-owner-verifier','test-only','归属核验教师',2)");
    const boundByTeacher = await bindLegacyReceiptOwner({
      sessionId: legacySession, groupId: "0", studentId: Number(legacyStudent.id),
      expectedPages: legacyPages, actorId: Number(legacyActor.lastInsertRowid),
    });
    assert.equal(boundByTeacher.studentId, Number(legacyStudent.id));
    assert.equal(Number((await db.get<{ student_id: number }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession))!.student_id),
    Number(legacyStudent.id), "教师显式核验后旧回执绑定到原学生账号 ID");
    assert(await db.get(
      "SELECT id FROM answer_overrides WHERE exam_id=? AND override_type='receipt_owner' AND new_value LIKE ?",
      reviewExam, `%${legacySession}%`), "人工归属绑定必须写审计");
    const legacyRegrade = await regradeScannerGroups(freshB, legacySession, ["0"]);
    assert.equal(legacyRegrade.results[0]?.ok, true, JSON.stringify(legacyRegrade));
    assert.equal(legacyRegrade.results[0]?.totalScore, 0, "人工绑定后可按新答案完成重判");
    assert.equal(await scoreOf(legacyStudent.id), 0);
    await new CardRepository().updateCard(card);
  }

  // P1-5 强物理绑定证据：即使全考场有多名同分同选项学生（分数证据不唯一），
  // 只要 answer_block_crops 按扫描页 UUID 唯一绑定到原主，旧回执仍可自动核验绑定并重判。
  {
    const legacyStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91008'"))!;
    const legacySession = (await db.get<{ session_id: string }>(
      "SELECT session_id FROM scanner_submissions WHERE student_number='91008' AND state='saved' LIMIT 1"))!.session_id;
    const legacyPage = (await db.get<{ id: string }>(
      "SELECT id FROM twain_scan_records WHERE session_id=? LIMIT 1", legacySession))!.id;
    // 先把 91008 恢复为 5 分（与 91002 完全同分同选项），清掉 student_id 模拟旧回执，再挂一张切图物理绑定记录。
    await regradeScannerGroups(card, legacySession, ["0"]);
    assert.equal(await scoreOf(legacyStudent.id), 5);
    await db.run("UPDATE scanner_submissions SET student_id=NULL WHERE session_id=?", legacySession);
    const cropId = `crop-legacy-evidence-${legacyPage}`;
    await db.run(
      `INSERT INTO answer_block_crops (id, exam_id, card_id, block_id, block_type, student_id, student_number, source_type, source_record_id, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, status)
       VALUES (?, ?, ?, 'sub-1', 'subjective', ?, '91008', 'twain_scan_record', ?, 1, 0, '[2]', '{"x":0,"y":0,"w":100,"h":100}', '/tmp/legacy-crop.png', 100, 100, 200, 'reviewed')`,
      cropId, reviewExam, info.cardId, legacyStudent.id, legacyPage);
    await new CardRepository().updateCard(answerBCard as typeof card);
    const freshB = (await new CardRepository().findById(info.cardId))!;
    const cropBoundRegrade = await regradeScannerGroups(freshB, legacySession, ["0"]);
    assert.equal(cropBoundRegrade.results[0]?.ok, true, JSON.stringify(cropBoundRegrade));
    assert.equal(cropBoundRegrade.results[0]?.totalScore, 0, "同分场景下靠 answer_block_crops 强物理绑定仍可重判");
    const bound = await db.get<{ student_id: number }>("SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession);
    assert.equal(Number(bound!.student_id), Number(legacyStudent.id));
    await db.run("DELETE FROM answer_block_crops WHERE id=?", cropId);
    await new CardRepository().updateCard(card);
  }

  // P1-5：未绑定旧回执遇到同号不同副本时不得按当前学号撤分/污染成绩或自造切图归属；
  // 教师显式核验原卷页集合后再绑定，随后仍可完成重判。
  {
    const legacyStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91008'"))!;
    const legacySession = (await db.get<{ session_id: string }>(
      "SELECT session_id FROM scanner_submissions WHERE student_number='91008' AND state='saved' LIMIT 1"))!.session_id;
    const legacyReceipt = (await db.get<{ pages_json: string }>(
      "SELECT pages_json FROM scanner_submissions WHERE session_id=?", legacySession))!;
    const legacyPages = (JSON.parse(legacyReceipt.pages_json) as Array<{ recordId: string }>)
      .map(page => page.recordId);
    await db.run("UPDATE scanner_submissions SET student_id=NULL WHERE session_id=?", legacySession);
    const dupLegacy = await upload("91008", ["B"]);
    assert.equal((await request(`/sessions/${dupLegacy}/complete`, json({ cardVersion: info.version }))).status, 409, "未绑定旧回执遇到不同副本仍须进入人工核对");
    await db.run("UPDATE scanner_submissions SET state='discarded' WHERE session_id=?", dupLegacy);
    const untouched = await db.get<{ student_id: number | null; score_snapshot: string | null }>(
      "SELECT student_id, score_snapshot FROM scanner_submissions WHERE session_id=?", legacySession);
    assert.equal(untouched?.student_id ?? null, null, "冲突处理不得凭当前学号自动绑定旧回执");
    assert.equal(untouched?.score_snapshot ?? null, null, "未绑定旧回执不得被当前学号持有者的撤分快照污染");
    const legacyActor = await db.run(
      "INSERT INTO users (username,password_hash,name,role_id) VALUES ('legacy-owner-restore','test-only','恢复核验教师',2)");
    await bindLegacyReceiptOwner({
      sessionId: legacySession, groupId: "0", studentId: Number(legacyStudent.id),
      expectedPages: legacyPages, actorId: Number(legacyActor.lastInsertRowid),
    });
    await new CardRepository().updateCard(answerBCard as typeof card);
    const freshBForBind = (await new CardRepository().findById(info.cardId))!;
    const restoredLegacy = await regradeScannerGroups(freshBForBind, legacySession, ["0"]);
    assert.equal(restoredLegacy.results[0]?.ok, true, JSON.stringify(restoredLegacy));
    assert.equal(await scoreOf(legacyStudent.id), 0, "作废冲突副本并显式绑定后可完成重判");
    const boundAfterWithdraw = await db.get<{ student_id: number }>("SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession);
    assert.equal(Number(boundAfterWithdraw!.student_id), Number(legacyStudent.id), "恢复保存后补齐旧回执 student_id 绑定");
    await new CardRepository().updateCard(card);
  }

  // P1-5 负面：证据指向原主但学号已被复用、以及双人同分证据不唯一时，都拒绝自动绑定且不写分。
  {
    const legacyStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91008'"))!;
    const legacySession = (await db.get<{ session_id: string }>(
      "SELECT session_id FROM scanner_submissions WHERE student_number='91008' AND state='saved' LIMIT 1"))!.session_id;
    await db.run("UPDATE scanner_submissions SET student_id=NULL WHERE session_id=?", legacySession);
    const student91006 = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91006'"))!;
    // 先把同为 0 分的 91006 改为 2 分，使证据唯一指向原主；再把原主学号改走、由新账号接用 91008。
    await db.run("UPDATE student_scores SET total_score=2, objective_score=2 WHERE student_id=?", student91006.id);
    await db.run("UPDATE question_scores SET score=2 WHERE student_id=? AND question_number='1'", student91006.id);
    await db.run("UPDATE users SET student_number='94008' WHERE id=?", legacyStudent.id);
    const reuser = await db.run(
      "INSERT INTO users (username,password_hash,name,role_id,student_number) VALUES ('legacy-reuser','test-only','学号接用者',3,'91008')");
    const deniedReuse = await regradeScannerGroups(card, legacySession, ["0"]);
    assert.equal(deniedReuse.results[0]?.ok, false, JSON.stringify(deniedReuse));
    assert.match(deniedReuse.results[0]?.message ?? "", /人工核对/, "证据指向与当前学号持有者不一致时拒绝自动绑定");
    assert.equal((await db.get<{ student_id: number | null }>("SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession))?.student_id ?? null, null,
      "拒绝时回执仍未绑定");
    assert.equal(await db.get("SELECT student_id FROM student_scores WHERE student_id=?", reuser.lastInsertRowid) ?? null, null, "接用者不得被写入原卷成绩");
    assert.equal(await scoreOf(legacyStudent.id), 0, "原主正式分不因误绑重判被改动");
    // 双人同分（且另一名同分学生同样为未绑定旧回执，无法被排除）：恢复 91006 为 0 分后证据不再唯一，同样拒绝且不绑定。
    await db.run("UPDATE scanner_submissions SET student_id=NULL WHERE student_number='91006' AND state='saved'");
    await db.run("UPDATE student_scores SET total_score=0, objective_score=0 WHERE student_id=?", student91006.id);
    await db.run("UPDATE question_scores SET score=0 WHERE student_id=? AND question_number='1'", student91006.id);
    const deniedAmbiguous = await regradeScannerGroups(card, legacySession, ["0"]);
    assert.equal(deniedAmbiguous.results[0]?.ok, false, JSON.stringify(deniedAmbiguous));
    assert.match(deniedAmbiguous.results[0]?.message ?? "", /缺少可核验/, "双人同分证据不唯一时拒绝自动绑定");
    assert.equal((await db.get<{ student_id: number | null }>("SELECT student_id FROM scanner_submissions WHERE session_id=?", legacySession))?.student_id ?? null, null,
      "不唯一时回执仍未绑定");
    // 清理：删除接用账号、学号归还原主、回执恢复绑定。
    await db.run("UPDATE scanner_submissions SET student_id=? WHERE student_number='91006' AND state='saved'", student91006.id);
    await db.run("DELETE FROM users WHERE id=?", reuser.lastInsertRowid);
    await db.run("UPDATE users SET student_number='91008' WHERE id=?", legacyStudent.id);
    await db.run("UPDATE scanner_submissions SET student_id=? WHERE session_id=?", legacyStudent.id, legacySession);
  }

  // P1-1：/complete 在锁外读到旧卡期间并发改答案（updateCard 落库），锁内必须按最新规则重算落分且回执版本一致。
  {
    // MariaDB 分支的 correct() 已把一个回执改到 91009 并提交，本用例用未占用的 91010 避撞。
    const concStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number='91010'"))!;
    const concSession = await upload("91010", ["A"]);
    const findByIdOrig = CardRepository.prototype.findById;
    const paused = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let armed = true;
    CardRepository.prototype.findById = async function (id: string) {
      const found = await findByIdOrig.call(this, id);
      if (armed && id === info.cardId) {
        armed = false;
        paused.resolve();
        await gate.promise;
      }
      return found;
    };
    try {
      const completePromise = request(`/sessions/${concSession}/complete`, json({ cardVersion: info.version }));
      let pauseTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        paused.promise,
        new Promise<never>((_resolve, reject) => { pauseTimer = setTimeout(() => reject(new Error("等待 /complete 锁外读卡暂停超时（路由读卡入口可能已变更）")), 15_000); }),
      ]);
      if (pauseTimer) clearTimeout(pauseTimer);
      await new CardRepository().updateCard(answerBCard as typeof card);
      gate.resolve();
      const concResponse = await completePromise;
      assert.equal(concResponse.status, 200, await concResponse.clone().text());
    } finally {
      gate.resolve();
      CardRepository.prototype.findById = findByIdOrig;
    }
    assert.equal(await scoreOf(concStudent.id), 0, "并发改答案后按新答案给分（选 A 不再错得 5 分）");
    assert.equal(Number((await db.get<{ score: number }>(
      "SELECT score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number='1'", reviewExam, concStudent.id))!.score), 0);
    const freshB = (await new CardRepository().findById(info.cardId))!;
    const concReceipt = JSON.parse((await db.get<{ result_json: string }>(
      "SELECT result_json FROM scanner_submissions WHERE session_id=?", concSession))!.result_json);
    assert.equal(concReceipt.gradingVersion, gradingVersion(freshB), "回执判分版本与锁内重算口径一致");
    // 响应口径与落库一致：预览顶层总分与逐页 grading 都按新答案 0 分（纯识别重算删除时此处变红）。
    const concPreview = await (await request(`/sessions/${concSession}/results`)).json();
    assert.equal(concPreview.results[0].totalScore, 0);
    assert.equal(concPreview.results[0].pages[0].totalScore, 0);
    assert.equal(concPreview.results[0].pages[0].grading.objectiveScore, 0);
    // 服务层直调保存响应（旧卡入参）：返回批次的逐页 grading 必须按锁内新卡计算，
    // 删除 sourceCard 传递时此处变红（预览接口重读卡，测不到这一路）。
    const lateSessionId = (await db.get<{ session_id: string }>(
      "SELECT session_id FROM scanner_submissions WHERE student_number='91007' LIMIT 1"))!.session_id;
    const direct = await processScannerSession(card, lateSessionId, "save");
    assert.equal(direct.results[0]?.totalScore, 0, JSON.stringify(direct));
    assert.equal(direct.results[0]?.pages[0]?.grading.objectiveScore, 0, "直调保存响应逐页 grading 按锁内新卡口径");
    await new CardRepository().updateCard(card);
  }

  // P1-3：学号复用后从乙打开整卡订正必须拿到乙自己的原卷并只改乙成绩；甲改号后仍能打开自己的已绑定原卷。
  {
    const { studentCorrection, saveStudentCorrection } = await import("../src/server/services/scanCorrection");
    const recordB = (await db.get<{ id: string }>("SELECT id FROM twain_scan_records WHERE session_id=?", sessionB))!.id;
    await db.run("UPDATE users SET student_number='93002' WHERE id=?", studentA.id);
    await db.run("UPDATE users SET student_number='91002' WHERE id=?", studentB.id);
    const docForB = await studentCorrection(card, reviewExam, studentB.id);
    assert.equal(docForB.pages[0].sourceId, recordB, "乙学号复用甲旧学号时打开的是乙自己的原卷，不是甲的");
    const docForA = await studentCorrection(card, reviewExam, studentA.id);
    assert.equal(docForA.pages[0].sourceId, remoteRecord, "甲改号后仍按账号 ID 打开自己的原卷");
    const page = docForB.pages[0];
    const cellA = page.layout.elements.find((cell: any) => cell.type === "objective_option" && cell.questionNumber === 1 && cell.option === "A");
    const cellB = page.layout.elements.find((cell: any) => cell.type === "objective_option" && cell.questionNumber === 1 && cell.option === "B");
    assert(cellA && cellB, "订正页必须包含第 1 题 A/B 选项格");
    const aTotalBefore = await scoreOf(studentA.id);
    const bEdits = [{
      sourceId: page.sourceId,
      revision: page.revision,
      selected: [...page.selected.filter((id: string) => id !== cellB.id), cellA.id],
      touched: [cellA.id, cellB.id],
    }];
    // 打开后回执被改绑他人时保存必须拒绝且两边分数都不变（读取选择与保存预检共同守卫）。
    await db.run("UPDATE scanner_submissions SET student_id=? WHERE session_id=?", studentA.id, sessionB);
    await assert.rejects(saveStudentCorrection(card, reviewExam, studentB.id, bEdits, null), /归属|未找到/, "回执改绑他人后订正保存必须拒绝");
    assert.equal(await scoreOf(studentB.id), 0, "改绑拒绝时乙正式分不变");
    assert.equal(await scoreOf(studentA.id), aTotalBefore, "改绑拒绝时甲正式分不变");
    await db.run("UPDATE scanner_submissions SET student_id=? WHERE session_id=?", studentB.id, sessionB);
    await saveStudentCorrection(card, reviewExam, studentB.id, bEdits, null);
    assert.equal(await scoreOf(studentB.id), 5, "订正只改写乙的正式成绩（B 卷改选 A 得 5 分）");
    assert.equal(await scoreOf(studentA.id), aTotalBefore, "订正不触碰甲的正式成绩");
    const receiptOwner = await db.get<{ student_id: number }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionB);
    assert.equal(Number(receiptOwner!.student_id), Number(studentB.id), "乙的回执仍绑定乙账号 ID");
    // 还原乙卷到改选前状态，避免影响后续学号复用重判用例的分数基线。
    const restoreDoc = await studentCorrection(card, reviewExam, studentB.id);
    const restorePage = restoreDoc.pages[0];
    await saveStudentCorrection(card, reviewExam, studentB.id, [{
      sourceId: restorePage.sourceId,
      revision: restorePage.revision,
      selected: [...restorePage.selected.filter((id: string) => id !== cellA.id), cellB.id],
      touched: [cellA.id, cellB.id],
    }], null);
    assert.equal(await scoreOf(studentB.id), 0, "还原后乙卷恢复选 B 的 0 分基线");
    await db.run("UPDATE users SET student_number='91003' WHERE id=?", studentB.id);
    await db.run("UPDATE users SET student_number='91002' WHERE id=?", studentA.id);
  }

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

  // 12/30 补充评论场景：甲改号并把原成绩改为 2 分，乙接用甲旧学号且与甲旧回执完全同作答/5 分。
  // 两条旧回执都未绑定且没有切图证据时，分数/作答匹配不能把甲原卷自动判给乙。
  {
    await new CardRepository().updateCard(card);
    const legacyA = await db.run(
      "INSERT INTO users (username,password_hash,name,role_id,student_number) VALUES ('ambiguous-legacy-a','test-only','旧号甲',3,'95001')");
    const legacyB = await db.run(
      "INSERT INTO users (username,password_hash,name,role_id,student_number) VALUES ('ambiguous-legacy-b','test-only','接号乙',3,'95002')");
    for (const id of [legacyA.lastInsertRowid, legacyB.lastInsertRowid]) {
      await db.run("INSERT INTO exam_participants (exam_id,student_id,source) VALUES (?,?,'explicit')", reviewExam, id);
    }
    const sessionOldA = await upload("95001", ["A"]);
    assert.equal((await request(`/sessions/${sessionOldA}/complete`, json({ cardVersion: info.version }))).status, 200);
    const sessionOldB = await upload("95002", ["A"]);
    assert.equal((await request(`/sessions/${sessionOldB}/complete`, json({ cardVersion: info.version }))).status, 200);
    const receiptA = (await db.get<{ pages_json: string; result_json: string }>(
      "SELECT pages_json, result_json FROM scanner_submissions WHERE session_id=?", sessionOldA))!;
    const receiptB = (await db.get<{ pages_json: string; result_json: string }>(
      "SELECT pages_json, result_json FROM scanner_submissions WHERE session_id=?", sessionOldB))!;
    const pagesA = (JSON.parse(receiptA.pages_json) as Array<{ recordId: string }>).map(page => page.recordId);
    const resultA = JSON.parse(receiptA.result_json);
    delete resultA.gradingVersion;
    await db.run("UPDATE scanner_submissions SET student_id=NULL, result_json=? WHERE session_id=?", JSON.stringify(resultA), sessionOldA);
    await db.run("UPDATE scanner_submissions SET student_id=NULL WHERE session_id=?", sessionOldB);
    assert.equal(Number((await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM answer_block_crops
       WHERE source_type='twain_scan_record' AND source_record_id IN (${pagesA.map(() => "?").join(",")})`,
      ...pagesA))!.n), 0, "该场景必须没有切图归属证据");
    // 甲原成绩被老师改为 2 分；乙接用甲旧学号且正式分/作答与旧回执完全一致。
    await db.run("UPDATE student_scores SET total_score=2,objective_score=2,subjective_score=0,manually_modified=1 WHERE exam_id=? AND student_id=?",
      reviewExam, legacyA.lastInsertRowid);
    await db.run("UPDATE question_scores SET score=2,manually_modified=1 WHERE exam_id=? AND student_id=?",
      reviewExam, legacyA.lastInsertRowid);
    await db.run("UPDATE users SET student_number='95003' WHERE id=?", legacyA.lastInsertRowid);
    await db.run("UPDATE users SET student_number='95001' WHERE id=?", legacyB.lastInsertRowid);

    const ambiguous = await regradeScannerGroups(card, sessionOldA, ["0"]);
    assert.equal(ambiguous.results[0]?.ok, false, "同作答同分且无切图证据时不得自动选中当前学号持有者");
    assert.match(ambiguous.results[0]?.message ?? "", /人工核对|缺少可核验/);
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldA))?.student_id ?? null, null,
    "歧义场景不得改动甲旧回执归属");
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldB))?.student_id ?? null, null,
    "歧义场景不得改动乙旧回执归属");
    assert.deepEqual(
      (await db.all<{ student_id: number; total_score: number }>(
        "SELECT student_id,total_score FROM student_scores WHERE student_id IN (?,?) ORDER BY student_id",
        legacyA.lastInsertRowid, legacyB.lastInsertRowid,
      )).map(row => [Number(row.student_id), Number(row.total_score)]),
      [[Number(legacyA.lastInsertRowid), 2], [Number(legacyB.lastInsertRowid), 5]],
      "自动解析被拒后甲 2 分、乙 5 分及逐题作答均不得变化",
    );
    const saveAttempt = await processScannerSession(card, sessionOldA, "save", "0");
    assert.equal(saveAttempt.results[0]?.saved ?? false, false,
      "自动保存路径同样不得把甲旧原卷写给接用旧号的乙");
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldA))?.student_id ?? null, null);
    await assert.rejects(
      () => invalidateScanRecognition(sessionOldA, pagesA[0]),
      /归属核验/,
      "未绑定已保存旧回执不能通过重新识别清空保存态后绕回新上传绑定",
    );
    const afterDeniedRetry = await db.get<{ state: string; result_json: string | null; student_id: number | null }>(
      "SELECT state, result_json, student_id FROM scanner_submissions WHERE session_id=?", sessionOldA);
    assert.equal(afterDeniedRetry?.state, "saved");
    assert.ok(afterDeniedRetry?.result_json);
    assert.equal(afterDeniedRetry?.student_id ?? null, null);
    assert.equal(await scoreOf(Number(legacyA.lastInsertRowid)), 2, "拒绝旧回执重试不得改动甲的成绩");
    assert.equal(await scoreOf(Number(legacyB.lastInsertRowid)), 5, "拒绝旧回执重试不得改动乙的成绩");

    // 人工入口仍可把甲旧原卷显式绑定回甲；绑定后重判不得触碰乙的正式分。
    const machineBind = await request(`/sessions/${sessionOldA}/groups/0/owner`, json({
      studentId: Number(legacyA.lastInsertRowid), expectedPages: pagesA,
    }));
    assert.equal(machineBind.status, 403, "扫描机 API Key 不得代替教师执行旧回执人工归属核验");
    const { UserRepository } = await import("../src/server/repositories/UserRepository");
    const { authService } = await import("../src/server/services/AuthService");
    await new UserRepository().createUser({
      username: "ambiguous-owner-verifier", password: "pass-1234", name: "歧义核验管理员",
      role_id: 1,
    });
    const auditorLogin = await authService.login("ambiguous-owner-verifier", "pass-1234");
    assert.equal(auditorLogin.success, true);
    for (const invalidStudentId of [true, [legacyA.lastInsertRowid]]) {
      const invalidBind = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions/${sessionOldA}/groups/0/owner`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${auditorLogin.token}` },
        body: JSON.stringify({ studentId: invalidStudentId, expectedPages: pagesA }),
      });
      assert.equal(invalidBind.status, 400, `非数字 studentId ${JSON.stringify(invalidStudentId)} 必须被拒绝`);
    }
    const teacherBind = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions/${sessionOldA}/groups/0/owner`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auditorLogin.token}` },
      body: JSON.stringify({ studentId: Number(legacyA.lastInsertRowid), expectedPages: pagesA }),
    });
    assert.equal(teacherBind.status, 200, await teacherBind.clone().text());
    assert.equal((await teacherBind.json()).studentId, Number(legacyA.lastInsertRowid));
    const afterManualBind = await regradeScannerGroups(card, sessionOldA, ["0"]);
    assert.equal(afterManualBind.results[0]?.ok, true, JSON.stringify(afterManualBind));
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldA))?.student_id ?? null,
    Number(legacyA.lastInsertRowid));
    assert.equal(await scoreOf(Number(legacyB.lastInsertRowid)), 5, "人工核验绑定甲后重判不能改写接号乙的成绩");
    assert.equal((await db.get<{ student_id: number | null }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldB))?.student_id ?? null, null);

    // 乙以接用的旧学号首次新传时，只允许和乙自己的回执/未绑定同号卷比较，
    // 不得把已绑定回甲的旧回执当成乙的重复卷，更不能撤走甲的成绩。
    const newBSession = await upload("95001", ["B"]);
    const newBComplete = await request(`/sessions/${newBSession}/complete`, json({ cardVersion: info.version }));
    assert.equal(newBComplete.status, 200, await newBComplete.clone().text());
    assert.equal(await scoreOf(Number(legacyA.lastInsertRowid)), 2, "乙接号后新上传不得撤走甲的原卷成绩");
    assert.equal(Number((await db.get<{ student_id: number }>(
      "SELECT student_id FROM scanner_submissions WHERE session_id=?", sessionOldA))!.student_id),
    Number(legacyA.lastInsertRowid), "甲的回执归属不得被乙的新上传冲突流程改动");
  }
  console.log(`PASS saved receipt (${db.dialect}): database collation, saved preview and idempotent completion preserve teacher scores`);
} finally { await fixture.close(); }
