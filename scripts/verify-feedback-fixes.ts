/**
 * 反馈修复专项回归（#2 解答题行数、#8/#3 原卷知识点校验、#4 成绩多 Sheet 导出）。
 *
 * 全部走真实执行路径（真 layout、真 Express + 真 SQLite、真 XLSX 工作簿解析）：
 *  1. 解答题行数：固定行数 1..30（含边界值 0/-1/31/NaN 与关闭横线格）同步到 minHeightMm 与 buildLayout 的 lineYs。
 *  2. Excel 工作表名清洗：空白+首尾单引号、非法字符、Emoji 代理对、截断尾随单引号、大小写碰撞去重。
 *  3. 原卷知识点：AI 响应驼峰/下划线双字段与小数题号（13.1/17.1）归一；PUT 接口权限（401/403）、
 *     404 不存在答题卡、400 缺失/非法/超长/缺体、大小写去重、空数组清空与 knowledge_points_text 同步；
 *     仓储层 replaceAll / mergeByCard 拦截 undefined。
 *  4. 成绩导出：默认导出 Sheet1 为「总表」+ 其余各班独立命名 Sheet（跨年级同名班消歧、多班学生在总表去重/
 *     在各班分表完整保留、未分班兜底、赋分列、侧表数据行与标题行）；单班导出（含 classId=0 未分班、
 *     不存在的 classId 返回 404、0 成绩空考试）；非法 classId/columns 400；缺失 can_view_students 403；
 *     getScoreTableData 回归。
 *
 * 运行：
 *   npm run verify:feedback-fixes           # 临时 SQLite
 *   npm run verify:feedback-fixes:mariadb   # 专用空 MariaDB（PROJECTX_MARIADB_DATABASE=projectx_feedback_fixes_test）
 * 隔离：临时数据目录、临时 token 目录、本地随机端口。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import XLSX from "xlsx";

const useMariadb = process.argv.includes("--mariadb");
if (useMariadb) {
  assert.equal(process.env.PROJECTX_MARIADB_HOST, "127.0.0.1", "MariaDB 模式必须显式设置 PROJECTX_MARIADB_HOST=127.0.0.1");
  assert.equal(
    process.env.PROJECTX_MARIADB_DATABASE,
    "projectx_feedback_fixes_test",
    "MariaDB 模式仅允许使用专用空库 projectx_feedback_fixes_test"
  );
  assert.ok(process.env.PROJECTX_MARIADB_USER, "请显式设置 PROJECTX_MARIADB_USER");
  assert.ok(process.env.PROJECTX_MARIADB_PASSWORD, "请显式设置 PROJECTX_MARIADB_PASSWORD");
} else {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PROJECTX_MARIADB_") || key.startsWith("PROJECTX_MYSQL_")) delete process.env[key];
  }
}

let failures = 0;
let passed = 0;

function ok(condition: boolean, label: string): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
    return;
  }
  failures += 1;
  console.error(`  ✗ ${label}`);
}

function section(title: string): void {
  console.log(`\n── ${title}`);
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "projectx-feedback-fixes-"));
process.env.PROJECTX_DB_PATH = path.join(tmpDir, "feedback-fixes.db");
process.env.PROJECTX_TOKEN_DIR = path.join(tmpDir, "tokens");
process.env.ANSWER_CARD_DATA_DIR = path.join(tmpDir, "data");
delete process.env.PROJECTX_ENABLE_SCANNER;

let appServer: Server | null = null;
let dbInitialized = false;
const originalCwd = process.cwd();
let closeDbFn: (() => void) | null = null;
let resetAdapterFn: (() => Promise<void>) | null = null;

try {
// ── 1. 解答题行数与排版一致性（#2） ────────────────────────
section("1. 解答题行数与 buildLayout 一致性");
{
  const { defaultSubjective, answerLineCount, heightForAnswerLines } = await import("../src/apps/answer-card/client/cardModel");
  const { createDefaultCard } = await import("../src/shared/defaultCard");
  const { buildLayout } = await import("../src/shared/layout");

  const card = createDefaultCard("card_lines_verify_01");
  const subjBlock = defaultSubjective(66);
  card.bodyBlocks = [subjBlock];
  const q = subjBlock.questions[0];

  const findPlacedQuestion = (layout: ReturnType<typeof buildLayout>, qId: string) =>
    layout.pages
      .flatMap((p) => p.blocks)
      .flatMap((b) => (b.type === "subjective" ? b.questions : []))
      .find((item) => item.questionId === qId);

  // 设置 11 行、间距 7mm：框高与实际渲染横线数都应严格为 11 行
  q.kind = "lined_answer";
  q.lineGrid = { ...(q.lineGrid ?? { lineColor: "#222", lineWidthMm: 0.15, insetLeftMm: 4, insetRightMm: 4 }), enabled: true, lineSpacingMm: 7, fixedLineCount: 11 };
  q.minHeightMm = heightForAnswerLines(11, 7);
  ok(answerLineCount(q) === 11, "answerLineCount 优先读 fixedLineCount=11");
  const layout11 = buildLayout(card);
  const placed11 = findPlacedQuestion(layout11, q.id);
  ok(placed11?.lineYs.length === 11, `11 行解答题 buildLayout 实际画出 11 条横线（实际 ${placed11?.lineYs.length}）`);

  // 上限 30 行：不再被旧的 Math.min(20, ...) 截断
  q.lineGrid.fixedLineCount = 25;
  q.minHeightMm = heightForAnswerLines(25, 7);
  ok(q.minHeightMm === 14 + 25 * 7, `25 行高度计算未被 20 行截断（实际 ${q.minHeightMm}mm）`);
  ok(answerLineCount(q) === 25, "answerLineCount 支持 >20 的行数（25 行）");
  const layout25 = buildLayout(card);
  const placed25 = findPlacedQuestion(layout25, q.id);
  ok(placed25?.lineYs.length === 25, `25 行解答题 buildLayout 实际画出 25 条横线（实际 ${placed25?.lineYs.length}）`);

  // 边界夹紧与禁用横线格
  ok(heightForAnswerLines(0, 7) === 21 && heightForAnswerLines(-5, 7) === 21, "0/-5 行夹紧到 1 行高度");
  ok(heightForAnswerLines(35, 7) === 14 + 30 * 7, "超上限 35 行夹紧到 30 行高度");
  q.lineGrid.fixedLineCount = 35;
  ok(answerLineCount(q) === 30, "answerLineCount 上限夹紧到 30");
  q.lineGrid.fixedLineCount = Number.NaN;
  q.minHeightMm = 49;
  ok(answerLineCount(q) === 5, "fixedLineCount=NaN 时安全回落按 minHeightMm 估算");
  q.lineGrid.enabled = false;
  q.kind = "plain_box";
  const layoutPlain = buildLayout(card);
  const placedPlain = findPlacedQuestion(layoutPlain, q.id);
  ok(placedPlain?.lineYs.length === 0, "关闭横线格切回空白框后不渲染横线");
}

// ── 2. Excel Sheet 名称清洗与去重（#4） ─────────────────────
section("2. Excel 工作表名清洗与去重");
{
  const { buildUniqueSheetName } = await import("../src/server/routes/export-scores");
  const used = new Set<string>();
  const s1 = buildUniqueSheetName("总表", used);
  const s2 = buildUniqueSheetName("总表", used);
  const s3 = buildUniqueSheetName("高一/1班:测试*[?]", used);
  const s4 = buildUniqueSheetName("  '1班'  ", used);
  const s5 = buildUniqueSheetName(`${"a".repeat(30)}'b`, used);
  const s6 = buildUniqueSheetName("ClassA", used);
  const s7 = buildUniqueSheetName("classa", used);
  const s8 = buildUniqueSheetName("'''   '''", used);
  const s9 = buildUniqueSheetName(`高一🚀${"班".repeat(29)}测试`, used);

  ok(s1 === "总表", "首个工作表保留原名「总表」");
  ok(s2 === "总表 (2)", `撞名自动消歧（实际 ${s2}）`);
  ok(!/[\\/?*[\]:]/.test(s3), `非法字符已清洗（实际 ${s3}）`);
  ok(s4 === "1班", `带空白与首尾单引号已剥离（实际 ${s4}）`);
  ok(!s5.endsWith("'") && Array.from(s5).length <= 31, `截断后尾随单引号已剥离（实际 ${s5}）`);
  ok(s6 === "ClassA" && s7 === "classa (2)", `大小写碰撞去重（实际 ${s6} / ${s7}）`);
  ok(s8 === "未命名", `纯引号与空白回落「未命名」（实际 ${s8}）`);
  ok(s9.length <= 31 && !/[\uD800-\uDBFF]$/.test(s9), `含 Emoji 按 UTF-16 安全截断 <=31 且不破坏代理对（len=${s9.length}）`);

  const wb = XLSX.utils.book_new();
  for (const name of [s1, s2, s3, s4, s5, s6, s7, s8, s9]) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["ok"]]), name);
  }
  ok(wb.SheetNames.length === 9, "全部 9 个边界工作表名均可成功写入 XLSX 工作簿");
}

// ── 3 & 4. 真 HTTP + 真 SQLite 集成验证 ────────────────────
  mkdirSync(path.join(tmpDir, "run"), { recursive: true });
  process.chdir(path.join(tmpDir, "run"));

  const { initializeDatabase, ensureDefaultAdmin, closeDatabase, getMysqlDb } = await import("../src/server/db/index");
  const { initMariadbSchema, resetAdapter } = await import("../src/server/db/mysql");
  closeDbFn = closeDatabase;
  resetAdapterFn = resetAdapter;
  const { authService } = await import("../src/server/services/AuthService");
  const { loadRolePermissions, ROLE_IDS } = await import("../src/server/auth/permissions");
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { AnalysisRepository } = await import("../src/server/repositories/AnalysisRepository");
  const { KnowledgePointRepository, KnowledgePointValidationError } = await import("../src/server/repositories/KnowledgePointRepository");
  const { normalizeAnalyzedKnowledgePoints } = await import("../src/apps/answer-card/server/routes/paper-routes");
  const { createApp } = await import("../src/apps/answer-card/server/index");

  if (useMariadb) {
    const preDb = getMysqlDb();
    assert.equal(preDb.dialect, "mariadb", "应连接到真实 MariaDB 适配器");
    const tables = await preDb.all("SHOW TABLES");
    assert.equal(tables.length, 0, "MariaDB 模式要求专用空库 projectx_feedback_fixes_test");
    await initMariadbSchema();
    dbInitialized = true;
    await ensureDefaultAdmin();
    await loadRolePermissions(true);
  } else {
    initializeDatabase();
    dbInitialized = true;
    await ensureDefaultAdmin();
    await loadRolePermissions(true);
  }

  const db = getMysqlDb();
  const bootstrapPath = path.join(tmpDir, "bootstrap-admin.txt");
  const adminPassword = readFileSync(bootstrapPath, "utf8").trim();
  const adminRow = await db.get<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  assert.ok(adminRow, "默认管理员应存在");
  const changed = await authService.changePassword(adminRow.id, adminPassword, "FeedbackFixes-Verify-2026");
  assert.ok(changed.success, "管理员应能改密");
  const adminLogin = await authService.login("admin", "FeedbackFixes-Verify-2026");
  assert.ok(adminLogin.success && adminLogin.token, "管理员应能登录");

  const userRepo = new UserRepository();
  const studentAccount = await userRepo.createUser({ username: "stu_auth_check", password: "stu-pw-2026", name: "受限学生", role_id: ROLE_IDS.STUDENT, student_number: "99999" });
  const teacherNoStudents = await userRepo.createUser({ username: "t_no_students", password: "tea-pw-2026", name: "无名单权限教师", role_id: ROLE_IDS.TEACHER });
  const studentLogin = await authService.login("stu_auth_check", "stu-pw-2026");
  const teacherLogin = await authService.login("t_no_students", "tea-pw-2026");
  assert.ok(studentLogin.success && studentLogin.token && teacherLogin.success && teacherLogin.token, "测试账号应能登录");
  assert.ok(studentAccount.id > 0 && teacherNoStudents.id > 0);

  appServer = createServer(await createApp());
  await new Promise<void>((resolve) => appServer!.listen(0, "127.0.0.1", resolve));
  const port = (appServer.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { Authorization: `Bearer ${adminLogin.token}`, "Content-Type": "application/json" };
  const studentHeaders = { Authorization: `Bearer ${studentLogin.token}`, "Content-Type": "application/json" };
  const teacherHeaders = { Authorization: `Bearer ${teacherLogin.token}`, "Content-Type": "application/json" };

  // ── 3. 原卷知识点归一与保存校验（#8 & #3） ────────────────
  section(`3. 原卷知识点分析归一与保存校验（真 HTTP + 真 ${useMariadb ? "MariaDB" : "SQLite"}）`);
  {
    const normalizedAi = normalizeAnalyzedKnowledgePoints([
      { questionNumber: 3, points: ["Word", "  ", "word"] },
      { question_number: 13.1, points: ["古诗鉴赏"] },
      { questionNumber: 1, points: ["地点场景"] },
      { questionNumber: undefined, points: ["坏数据"] },
      { questionNumber: 0, points: ["零号题"] },
      { questionNumber: 2, points: ["   "] },
    ]);
    ok(normalizedAi.length === 3, `AI 响应保留整数与小数题号并剔除无效项（实际 ${normalizedAi.length}）`);
    ok(
      normalizedAi[0].question_number === 1
      && normalizedAi[1].question_number === 3 && normalizedAi[1].points.length === 1 && normalizedAi[1].points[0] === "Word"
      && normalizedAi[2].questionNumber === 13.1 && normalizedAi[2].question_number === 13.1,
      "AI 响应支持小数题号 13.1、大小写不敏感去重并同时输出双字段"
    );

    const cardId = "card_kp_verify_01";
    await db.run("INSERT INTO answer_cards (id, title) VALUES (?, ?)", cardId, "英语听力测试卡");

    // 鉴权门禁：未登录 401、学生 403、不存在 cardId 404
    const unauthPut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: [] }),
    });
    ok(unauthPut.status === 401, `未登录保存知识点返回 401（实际 ${unauthPut.status}）`);

    const stuPut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: studentHeaders, body: JSON.stringify({ points: [] }),
    });
    ok(stuPut.status === 403, `学生账号保存知识点返回 403（实际 ${stuPut.status}）`);

    const missingCardPut = await fetch(`${base}/api/cards/nonexistent_card_999/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [{ question_number: 1, point_text: "细节理解" }] }),
    });
    ok(missingCardPut.status === 404, `不存在的 cardId 返回 404（实际 ${missingCardPut.status}）`);

    // 各类非法输入 → 必须 400 而非 500
    const badMissingQn = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [{ point_text: "细节理解" }] }),
    });
    ok(badMissingQn.status === 400, `缺失 question_number 返回 400（实际 ${badMissingQn.status}）`);

    const badZeroQn = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [{ question_number: 0, point_text: "细节理解" }] }),
    });
    ok(badZeroQn.status === 400, `非正数题号返回 400（实际 ${badZeroQn.status}）`);

    const badEmptyText = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [{ question_number: 1, point_text: "   " }] }),
    });
    ok(badEmptyText.status === 400, `空白知识点返回 400（实际 ${badEmptyText.status}）`);

    const badTooLong = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [{ question_number: 1, point_text: "字".repeat(51) }] }),
    });
    ok(badTooLong.status === 400, `超 50 字符知识点返回 400（实际 ${badTooLong.status}）`);

    const badNoBody = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: { Authorization: `Bearer ${adminLogin.token}` },
    });
    ok(badNoBody.status === 400, `缺体请求返回 400（实际 ${badNoBody.status}）`);

    // 仓储层直调防 undefined（replaceAll + mergeByCard）
    const kpRepo = new KnowledgePointRepository();
    let replaceBlocked = false;
    try {
      await kpRepo.replaceAll(cardId, [{ question_number: undefined as unknown as number, point_text: "原因推断" }]);
    } catch (err) {
      replaceBlocked = err instanceof KnowledgePointValidationError;
    }
    ok(replaceBlocked, "KnowledgePointRepository.replaceAll 拦截 undefined");

    let mergeBlocked = false;
    try {
      await kpRepo.mergeByCard(cardId, [{ question_number: undefined as unknown as number, point_text: "原因推断" }]);
    } catch (err) {
      mergeBlocked = err instanceof KnowledgePointValidationError;
    }
    ok(mergeBlocked, "KnowledgePointRepository.mergeByCard 拦截 undefined");

    // 合法保存：含驼峰别名、小数题号 13.1、大小写重复去重
    const goodPut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        points: [
          { questionNumber: 1, pointText: "Word" },
          { question_number: 1, point_text: "word" },
          { question_number: 13.1, point_text: "古诗鉴赏" },
        ],
      }),
    });
    const goodBody = await goodPut.json() as { success?: boolean; count?: number };
    ok(goodPut.status === 200 && goodBody.count === 2, `合法保存含小数题号 13.1 并去重为 2 条（status=${goodPut.status}, count=${goodBody.count}）`);

    const getRes = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, { headers: adminHeaders });
    const getBody = await getRes.json() as { points: Array<{ question_number: number; points: string[] }> };
    ok(
      getRes.status === 200
      && getBody.points.length === 2
      && getBody.points[0].question_number === 1 && getBody.points[0].points[0] === "Word"
      && getBody.points[1].question_number === 13.1 && getBody.points[1].points[0] === "古诗鉴赏",
      "保存后 GET 正确回读整数与小数题号"
    );

    const cardRow = await db.get<{ knowledge_points_text: string }>("SELECT knowledge_points_text FROM answer_cards WHERE id = ?", cardId);
    ok(cardRow?.knowledge_points_text === "1. Word\n13.1. 古诗鉴赏", `answer_cards.knowledge_points_text 事务同步正确（实际 ${JSON.stringify(cardRow?.knowledge_points_text)}）`);

    // mergeByCard 合法追加
    await kpRepo.mergeByCard(cardId, [{ question_number: 17.1, point_text: "文言断句" }]);
    const afterMerge = await kpRepo.findByCardIdGrouped(cardId);
    ok(afterMerge.some((g) => g.question_number === 17.1 && g.points[0] === "文言断句"), "mergeByCard 支持小数题号 17.1 追加");

    await kpRepo.replaceAll(cardId, Array.from({ length: 100 }, (_, index) => ({
      question_number: index + 1,
      point_text: `原人工标注${index + 1}`,
    })), { syncCardTextBackup: true });
    const scopedVersion = await kpRepo.getVersion(cardId);
    const scopedPut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        version: scopedVersion,
        confirmedQuestions: [91, 100],
        points: [
          { question_number: 91, point_text: "教师确认新建议" },
          { question_number: 100, point_text: "教师确认末题建议" },
        ],
      }),
    });
    const scopedBody = await scopedPut.json() as { count?: number; version?: string };
    const scopedRows = await kpRepo.findByCardIdGrouped(cardId);
    const beforeNinety = scopedRows.filter((row) => row.question_number <= 90);
    ok(scopedPut.status === 200 && scopedBody.count === 2 && scopedBody.version !== scopedVersion &&
      beforeNinety.length === 90 &&
      beforeNinety.every((row, index) => row.question_number === index + 1 && row.points.length === 1 && row.points[0] === `原人工标注${index + 1}`) &&
      scopedRows.find((row) => row.question_number === 91)?.points.join("|") === "教师确认新建议" &&
      scopedRows.find((row) => row.question_number === 100)?.points.join("|") === "教师确认末题建议",
    `100 题卡选择性保存（status=${scopedPut.status}, count=${scopedBody.count}, versionChanged=${scopedBody.version !== scopedVersion}, before90=${beforeNinety.length}, q91=${scopedRows.find((row) => row.question_number === 91)?.points.join("|")}, q100=${scopedRows.find((row) => row.question_number === 100)?.points.join("|")})`);

    const stalePut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        version: scopedVersion,
        confirmedQuestions: [90],
        points: [{ question_number: 90, point_text: "过期结果" }],
      }),
    });
    ok(stalePut.status === 409 && !(await kpRepo.findByCardIdGrouped(cardId))
      .find((row) => row.question_number === 90)?.points.includes("过期结果"),
    "过期版本拒绝保存，不能覆盖并发更新后的知识点");

    // 空数组清空知识点
    const clearPut = await fetch(`${base}/api/cards/${cardId}/knowledge-points`, {
      method: "PUT", headers: adminHeaders, body: JSON.stringify({ points: [] }),
    });
    const afterClear = await kpRepo.findByCardId(cardId);
    const cardRowCleared = await db.get<{ knowledge_points_text: string }>("SELECT knowledge_points_text FROM answer_cards WHERE id = ?", cardId);
    ok(clearPut.status === 200 && afterClear.length === 0 && cardRowCleared?.knowledge_points_text === "", "传空数组清空知识点及文本备份");
  }

  // ── 4. 成绩导出多 Sheet 与单班导出（#4） ──────────────────
  section("4. 成绩导出：默认总表+各班 Sheet、单班导出与权限边界");
  {
    const g1 = await db.run("INSERT INTO grades (name) VALUES (?)", "高一");
    const g2 = await db.run("INSERT INTO grades (name) VALUES (?)", "高二");
    const cG1C1 = await db.run("INSERT INTO classes (name, grade_id) VALUES (?, ?)", "1班", g1.lastInsertRowid);
    const cG1C2 = await db.run("INSERT INTO classes (name, grade_id) VALUES (?, ?)", "2班", g1.lastInsertRowid);
    const cG2C1 = await db.run("INSERT INTO classes (name, grade_id) VALUES (?, ?)", "1班", g2.lastInsertRowid);

    const s1 = await userRepo.createUser({ username: "stu_e1", password: "pw", name: "张三", role_id: ROLE_IDS.STUDENT, student_number: "10001" });
    const s2 = await userRepo.createUser({ username: "stu_e2", password: "pw", name: "李四", role_id: ROLE_IDS.STUDENT, student_number: "10002" });
    const s3 = await userRepo.createUser({ username: "stu_e3", password: "pw", name: "王五", role_id: ROLE_IDS.STUDENT, student_number: "10003" });
    const s4 = await userRepo.createUser({ username: "stu_e4", password: "pw", name: "赵六", role_id: ROLE_IDS.STUDENT, student_number: "10004" });

    await db.run("INSERT INTO class_students (student_id, class_id) VALUES (?, ?)", s1.id, cG1C1.lastInsertRowid);
    await db.run("INSERT INTO class_students (student_id, class_id) VALUES (?, ?)", s2.id, cG1C1.lastInsertRowid);
    await db.run("INSERT INTO class_students (student_id, class_id) VALUES (?, ?)", s2.id, cG1C2.lastInsertRowid);
    await db.run("INSERT INTO class_students (student_id, class_id) VALUES (?, ?)", s3.id, cG2C1.lastInsertRowid);

    const examRes = await db.run(
      "INSERT INTO exams (name, subject, status, grade_id, card_id, assigned_formula) VALUES (?, ?, ?, ?, ?, ?)",
      "期中数学测试", "数学", "closed", g1.lastInsertRowid, "card_kp_verify_01", '{"type":"linear"}'
    );
    const examId = Number(examRes.lastInsertRowid);

    // 含 0 分考生与赋分，验证假值 0 与 hasAssignedScore
    const scoreRows = [
      { sid: s1.id, total: 95, assigned: 98, obj: 45, subj: 50 },
      { sid: s2.id, total: 88, assigned: 90, obj: 40, subj: 48 },
      { sid: s3.id, total: 92, assigned: 95, obj: 42, subj: 50 },
      { sid: s4.id, total: 0, assigned: 30, obj: 0, subj: 0 },
    ];
    for (const r of scoreRows) {
      await db.run(
        "INSERT INTO student_scores (exam_id, student_id, total_score, assigned_score, objective_score, subjective_score) VALUES (?, ?, ?, ?, ?, ?)",
        examId, r.sid, r.total, r.assigned, r.obj, r.subj
      );
    }

    // 权限校验：教师关闭 can_view_students 时应被 403 拦截
    await db.run(
      "INSERT INTO teacher_permissions (teacher_id, grade_id, subject, can_view_scores, can_view_charts, can_view_students) VALUES (?, ?, ?, 1, 1, 0)",
      teacherNoStudents.id, g1.lastInsertRowid, "数学"
    );
    const blockedTeacherResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: teacherHeaders,
      body: JSON.stringify({ examId, columns: ["studentName", "totalScore"], sideTableN: 0, gapCols: 1 }),
    });
    ok(blockedTeacherResp.status === 403, `缺失 can_view_students 的教师导出返回 403（实际 ${blockedTeacherResp.status}）`);

    // getScoreTableData 回归校验
    const analysisRepo = new AnalysisRepository();
    const tableAll = await analysisRepo.getScoreTableData(examId);
    const tableG1C1 = await analysisRepo.getScoreTableData(examId, Number(cG1C1.lastInsertRowid));
    ok(
      tableAll.rows.length === 4 && tableAll.rows[3].totalScore === 0
      && tableG1C1.rows.length === 2 && tableG1C1.rows[0].studentName === "张三",
      "getScoreTableData 重构后总表去重、0 分保留与单班筛选一致"
    );

    // 4a. 默认导出（不传 classId）
    const allResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        examId,
        columns: ["studentNumber", "studentName", "className", "totalScore", "assignedScore", "gradeRank", "classRank"],
        sideTableN: 2,
        gapCols: 1,
      }),
    });
    ok(allResp.status === 200, `默认成绩导出返回 200（实际 ${allResp.status}）`);
    const allWb = XLSX.read(Buffer.from(await allResp.arrayBuffer()), { type: "buffer" });

    ok(allWb.SheetNames[0] === "总表", `第 1 个工作表名为「总表」（实际 ${allWb.SheetNames[0]}）`);
    ok(
      allWb.SheetNames.length === 5
      && allWb.SheetNames.includes("高一-1班")
      && allWb.SheetNames.includes("2班")
      && allWb.SheetNames.includes("高二-1班")
      && allWb.SheetNames.includes("未分班"),
      `工作表包含总表 + 消歧后的各班 + 未分班（实际 ${JSON.stringify(allWb.SheetNames)}）`
    );

    const summarySheet = allWb.Sheets["总表"];
    const summaryStudents = XLSX.utils.sheet_to_json<Record<string, unknown>>(summarySheet)
      .filter((r) => r["考号"] != null && r["考号"] !== "");
    ok(summaryStudents.length === 4, `总表去重后为 4 名学生（实际 ${summaryStudents.length}）`);
    ok(
      summaryStudents[0]["姓名"] === "张三" && summaryStudents[0]["赋分"] === 98
      && summaryStudents[3]["姓名"] === "赵六" && summaryStudents[3]["原始分"] === 0,
      "总表按年排升序、包含赋分列并保留 0 分学生"
    );
    // 7 列 + 1 间隙 = 索引 8 → 列 I（I1=年排, I2=1, K2=95, I5=年级前2名）
    ok(
      summarySheet["I1"]?.v === "年排"
      && summarySheet["I2"]?.v === 1 && summarySheet["K2"]?.v === 95
      && summarySheet["I5"]?.v === "年级前2名",
      `总表侧表表头/数据/标题均正确（I1=${summarySheet["I1"]?.v}, I2=${summarySheet["I2"]?.v}, K2=${summarySheet["K2"]?.v}, I5=${summarySheet["I5"]?.v}）`
    );

    const g1c1Sheet = allWb.Sheets["高一-1班"];
    const g1c1Students = XLSX.utils.sheet_to_json<Record<string, unknown>>(g1c1Sheet)
      .filter((r) => r["考号"] != null && r["考号"] !== "");
    const g1c2Students = XLSX.utils.sheet_to_json<Record<string, unknown>>(allWb.Sheets["2班"])
      .filter((r) => r["考号"] != null && r["考号"] !== "");
    const unassignedStudents = XLSX.utils.sheet_to_json<Record<string, unknown>>(allWb.Sheets["未分班"])
      .filter((r) => r["考号"] != null && r["考号"] !== "");
    ok(
      g1c1Students.length === 2 && g1c1Students[0]["姓名"] === "张三" && g1c1Students[0]["班排"] === 1
      && g1c1Students[1]["姓名"] === "李四" && g1c1Students[1]["班排"] === 2,
      "高一-1班 Sheet 含张三(班排1)与李四(班排2)"
    );
    ok(
      g1c1Sheet["I1"]?.v === "班排" && g1c1Sheet["I5"]?.v === "本班前2名",
      `班级 Sheet 侧表表头与标题正确（I1=${g1c1Sheet["I1"]?.v}, I5=${g1c1Sheet["I5"]?.v}）`
    );
    ok(g1c2Students.length === 1 && g1c2Students[0]["姓名"] === "李四" && g1c2Students[0]["班排"] === 1, "2班 Sheet 保留多班学生李四(班排1)");
    ok(unassignedStudents.length === 1 && unassignedStudents[0]["姓名"] === "赵六", "未分班 Sheet 含无班级学生赵六");

    // 4b. 指定单个班级导出（传 classId）
    const singleResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId, classId: Number(cG1C1.lastInsertRowid), columns: ["studentNumber", "studentName", "totalScore", "classRank"], sideTableN: 0, gapCols: 0 }),
    });
    const disp = decodeURIComponent(singleResp.headers.get("content-disposition") ?? "");
    const singleWb = XLSX.read(Buffer.from(await singleResp.arrayBuffer()), { type: "buffer" });
    ok(
      singleResp.status === 200 && disp.includes('filename="scores.xlsx"') && disp.includes("1班")
      && singleWb.SheetNames.length === 1 && singleWb.SheetNames[0] === "1班",
      `单班导出含 ASCII 回退与单 Sheet「1班」（sheets=${JSON.stringify(singleWb.SheetNames)}）`
    );

    // 4c. /api/analysis/exams/:examId/classes 应包含未分班（classId=0），且指定 classId=0 可单表导出未分班
    const examClassesResp = await fetch(`${base}/api/analysis/exams/${examId}/classes`, { headers: adminHeaders });
    const examClassesBody = await examClassesResp.json() as Array<{ classId: number; className: string }>;
    ok(
      examClassesResp.status === 200 && examClassesBody.some((c) => c.classId === 0),
      `考试班级接口在存在无班级考生时返回 classId=0 选项（实际 ${JSON.stringify(examClassesBody.map((c) => c.classId))}）`
    );

    const unassignedResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId, classId: 0, columns: ["studentName", "totalScore"], sideTableN: 1, gapCols: 1 }),
    });
    const unassignedWb = XLSX.read(Buffer.from(await unassignedResp.arrayBuffer()), { type: "buffer" });
    ok(
      unassignedResp.status === 200 && unassignedWb.SheetNames.length === 1 && unassignedWb.SheetNames[0] === "未分班"
      && unassignedWb.Sheets["未分班"]["D4"]?.v === "未分班前1名",
      `classId=0 导出单个「未分班」Sheet 且侧表标题为「未分班前1名」（D4=${unassignedWb.Sheets["未分班"]["D4"]?.v}）`
    );

    // 4d. 指定不存在的 classId → 404
    const notFoundClassResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId, classId: 999999, columns: ["studentName"], sideTableN: 0, gapCols: 1 }),
    });
    ok(notFoundClassResp.status === 404, `不存在的 classId 返回 404（实际 ${notFoundClassResp.status}）`);

    // 4e. 0 成绩空考试导出 → 仍有合法「总表」单 Sheet
    const emptyExam = await db.run(
      "INSERT INTO exams (name, subject, status, grade_id, card_id) VALUES (?, ?, ?, ?, ?)",
      "空考试", "数学", "closed", g1.lastInsertRowid, "card_kp_verify_01"
    );
    const emptyResp = await fetch(`${base}/api/export/exams/${emptyExam.lastInsertRowid}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId: Number(emptyExam.lastInsertRowid), columns: ["studentName", "totalScore"], sideTableN: 5, gapCols: 1 }),
    });
    const emptyWb = XLSX.read(Buffer.from(await emptyResp.arrayBuffer()), { type: "buffer" });
    ok(emptyResp.status === 200 && emptyWb.SheetNames.length === 1 && emptyWb.SheetNames[0] === "总表", "0 成绩空考试仍产出合法的「总表」工作簿");

    // 4f. 各类非法 classId / columns / sideTableN / gapCols 参数 → 全部 400
    for (const badVal of ["abc", "   ", false, true, [], 1.5, -5, 1e20]) {
      const r = await fetch(`${base}/api/export/exams/${examId}/scores`, {
        method: "POST", headers: adminHeaders,
        body: JSON.stringify({ examId, classId: badVal, columns: ["studentName"], sideTableN: 0, gapCols: 1 }),
      });
      ok(r.status === 400, `非法 classId=${JSON.stringify(badVal)} 返回 400（实际 ${r.status}）`);
    }
    const emptyClassStrResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId, classId: "", columns: ["studentName"], sideTableN: 0, gapCols: 1 }),
    });
    ok(emptyClassStrResp.status === 200, `classId="" 按全部班级导出返回 200（实际 ${emptyClassStrResp.status}）`);

    for (const badSide of ["", "   ", false, true, [], 1.5, -1, 1001]) {
      const r = await fetch(`${base}/api/export/exams/${examId}/scores`, {
        method: "POST", headers: adminHeaders,
        body: JSON.stringify({ examId, columns: ["studentName"], sideTableN: badSide, gapCols: 1 }),
      });
      ok(r.status === 400, `非法 sideTableN=${JSON.stringify(badSide)} 返回 400（实际 ${r.status}）`);
    }
    for (const badGap of ["", "   ", false, true, [], 1.5, -1, 21]) {
      const r = await fetch(`${base}/api/export/exams/${examId}/scores`, {
        method: "POST", headers: adminHeaders,
        body: JSON.stringify({ examId, columns: ["studentName"], sideTableN: 0, gapCols: badGap }),
      });
      ok(r.status === 400, `非法 gapCols=${JSON.stringify(badGap)} 返回 400（实际 ${r.status}）`);
    }

    const badColsResp = await fetch(`${base}/api/export/exams/${examId}/scores`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ examId, columns: "studentName", sideTableN: 0, gapCols: 1 }),
    });
    ok(badColsResp.status === 400, `非数组 columns 返回 400（实际 ${badColsResp.status}）`);

    // 4g. apply-suggestions 路由支持小数题号且对 KnowledgePointValidationError 返回 400
    const applyOkResp = await fetch(`${base}/api/analysis/knowledge-points/${examId}/apply-suggestions`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({
        points: [
          { question_number: 13.1, point_text: "Word" },
          { question_number: 13.1, point_text: "word" },
        ],
      }),
    });
    const applyOkBody = await applyOkResp.json() as { ok?: boolean; applied?: number };
    ok(applyOkResp.status === 200 && applyOkBody.applied === 1, `apply-suggestions 支持小数题号 13.1 并返回去重后条数 1（status=${applyOkResp.status}, applied=${applyOkBody.applied}）`);

    const applyBadResp = await fetch(`${base}/api/analysis/knowledge-points/${examId}/apply-suggestions`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({
        points: [{ question_number: 1, point_text: "字".repeat(51) }],
      }),
    });
    ok(applyBadResp.status === 400, `apply-suggestions 遇到超长知识点返回 400 而非 500（实际 ${applyBadResp.status}）`);
  }
} finally {
  if (appServer) {
    await new Promise<void>((resolve) => appServer!.close(() => resolve()));
  }
  if (dbInitialized) {
    if (useMariadb && resetAdapterFn) {
      try { await resetAdapterFn(); } catch { /* ignore */ }
    } else if (closeDbFn) {
      try { closeDbFn(); } catch { /* ignore */ }
    }
  }
  process.chdir(originalCwd);
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

console.log(`\n总计：通过 ${passed} 项，失败 ${failures} 项`);
if (failures > 0) process.exit(1);
