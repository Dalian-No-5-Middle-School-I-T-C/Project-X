/**
 * 第三批「权限边界」整改回归（安全 R03/R06/R08/R09/R13/R15/R18/R21/R29/R47）
 *
 * 隔离 SQLite 库 + 真实 HTTP，逐条验证「谁能读/写谁的数据」：
 *  R21 花名册按教师可访问班级收敛
 *  #347 调班：可访问范围为 null 也不绕过教师角色门与源班 can_view_students
 *  R29 应考名单读取（学生 403）与整体替换（范围外学生 403）
 *  R18 创建/变更考试不得越出本人任教范围
 *  R09 整卷成绩与答案写不再继承「可见即可写」（晨测放大旁路）
 *  R08 成绩详情读取按题块范围收敛
 *  R03 网阅读取（题块/切块/溯源）与批注按题块与所有者收敛
 *  R15 试卷池领取按逐生分配 + 持有量闸门
 *  R13 学生不得读取未参与的已公布天梯
 *  R47 争议复评按评阅人去重，不叠加票数
 *  R06 删除/解绑答题卡只作用于与考试有组织归属关系的行
 *  PR #312 CR1/CR6/CR9 复核轮次跨切片可承接、清单与切块原图按题块+逐生收敛、领取锁预算
 *
 * 用法: npm run verify:permission-scope
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";

const tmpDir = mkdtempSync(path.join(tmpdir(), "projectx-perm-scope-"));
/** scan-image 只允许读数据目录内的文件，夹具图片也必须放进去，才能验证「授权教师真能取到图」。 */
let scanImageDir = "";
process.env.PROJECTX_DB_PATH = path.join(tmpDir, "verify.db");
process.env.PROJECTX_TOKEN_DIR = path.join(tmpDir, "tokens");
process.env.ANSWER_CARD_DATA_DIR = path.join(tmpDir, "answer-card-data");
for (const key of [
  "PROJECTX_MARIADB_HOST", "PROJECTX_MARIADB_PORT", "PROJECTX_MARIADB_USER",
  "PROJECTX_MARIADB_PASSWORD", "PROJECTX_MARIADB_DATABASE", "PROJECTX_MYSQL_HOST",
  // R01 逃生阀：宿主机设置后会改变引导口令语义，本脚本不依赖它
  "PROJECTX_ADMIN_PASSWORD",
  // 上传与试卷池配额：宿主机任一档位都会让「按默认值断言」失真，统一清掉
  "PROJECTX_UPLOAD_MAX_SCAN_IMAGE_MIB", "PROJECTX_UPLOAD_MAX_SESSION_PAGES",
  "PROJECTX_UPLOAD_MAX_CROPS_PER_REQUEST", "PROJECTX_UPLOAD_MAX_CROP_IMAGE_MIB",
  "PROJECTX_UPLOAD_MAX_CROPS_TOTAL_MIB", "PROJECTX_UPLOAD_MAX_PAGE_REQUEST_TOTAL_MIB",
  "PROJECTX_UPLOAD_MAX_BATCH_FILES", "PROJECTX_UPLOAD_MAX_BATCH_TOTAL_MIB",
  "PROJECTX_REVIEW_MAX_HELD_PER_BLOCK", "PROJECTX_REVIEW_MAX_HELD_TOTAL", "PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS",
  // 原卷请求预算用 1 MiB 夹具验证「最后一个 chunk 越过预算」的拒绝路径，其余档位清掉避免宿主机污染
  "PROJECTX_PAPER_MAX_FILE_MIB", "PROJECTX_PAPER_MAX_FILES_PER_REQUEST",
  "PROJECTX_PAPER_MAX_PAGES_PER_CARD", "PROJECTX_PAPER_MAX_BYTES_PER_CARD_MIB", "PROJECTX_PAPER_MAX_TOTAL_MIB"
]) delete process.env[key];
process.env.PROJECTX_PAPER_MAX_REQUEST_MIB = "1";

let passed = 0;
let failed = 0;
function ok(cond: boolean, label: string): void {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${label}`); }
}

async function main(): Promise<void> {
  const { initializeDatabase, ensureDefaultAdmin, getDatabase, closeDatabase } = await import("../src/server/db/index");
  initializeDatabase();
  const bootstrap = await ensureDefaultAdmin();
  const db = getDatabase();
  const { createApp } = await import("../src/apps/answer-card/server/index");
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { authService } = await import("../src/server/services/AuthService");
  const limits = await import("../src/shared/reviewPoolLimits");

  const users = new UserRepository();
  const teacherA = await users.createUser({ username: "t-math", password: "pass-1234", name: "数学任教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学" });
  const teacherB = await users.createUser({ username: "t-cn", password: "pass-1234", name: "语文任教师", role_id: 2, teacher_role: "subject_teacher", subject: "语文" });
  const adminRow = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number } | undefined;
  const adminId = adminRow?.id ?? 1;

  const gradeId = Number(db.prepare("INSERT INTO grades (name, sort_order) VALUES ('权限年级', 1)").run().lastInsertRowid);
  const classA = Number(db.prepare("INSERT INTO classes (grade_id, name) VALUES (?, 'A班')").run(gradeId).lastInsertRowid);
  const classB = Number(db.prepare("INSERT INTO classes (grade_id, name) VALUES (?, 'B班')").run(gradeId).lastInsertRowid);
  const sids: Record<string, number> = {};
  for (const [num, cls] of [["9001", classA], ["9002", classA], ["9003", classB], ["9004", classB]] as Array<[string, number]>) {
    const u = await users.createUser({ username: `s-${num}`, password: "pass-1234", name: `学生${num}`, role_id: 3, student_number: num });
    sids[num] = u.id;
    db.prepare("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)").run(cls, u.id);
  }
  const cardId = "PERMCARD001";
  db.prepare(
    `INSERT INTO answer_cards (id, title, subject, subject_label, exam_date, paper_size, orientation, student_fields, student_number_digits, sided, layout_version, created_by)
     VALUES (?, '权限卡', 'math', '数学', '2026-09-01', 'A4', 'portrait', '{}', 4, 'single', 1, ?)`
  ).run(cardId, adminId);
  db.prepare(
    "INSERT INTO subjective_blocks (id, card_id, sort_order, block_kind, title) VALUES ('PERM-BLOCK', ?, 1, 'answer', '权限测试题块')"
  ).run(cardId);
  function makeExam(name: string, opts: { classId: number | null; subject: string; mode?: string; createdBy: number; published?: boolean; card?: string }): number {
    return Number(db.prepare(
      `INSERT INTO exams (name, card_id, grade_id, class_id, subject, start_time, status, score_published, exam_mode, created_by)
       VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'closed', ?, ?, ?)`
    ).run(name, opts.card ?? cardId, gradeId, opts.classId, opts.subject, opts.published ? 1 : 0, opts.mode ?? "formal", opts.createdBy).lastInsertRowid);
  }
  const examA = makeExam("A班数学考", { classId: classA, subject: "数学", createdBy: adminId, published: true });
  const examQuiz = makeExam("A班晨测", { classId: classA, subject: "数学", mode: "quiz", createdBy: adminId, published: true });
  for (const num of ["9001", "9002"]) {
    db.prepare("INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?,?,0,60,60)").run(examA, sids[num]);
    db.prepare("INSERT INTO question_scores (exam_id, student_id, question_number, score, max_score, score_type, block_id) VALUES (?,?,?,?,?,'subjective','B1')")
      .run(examA, sids[num], 21, 20, 20);
    db.prepare("INSERT INTO question_scores (exam_id, student_id, question_number, score, max_score, score_type, block_id) VALUES (?,?,?,?,?,'subjective','B2')")
      .run(examA, sids[num], 22, 15, 15);
  }
  db.prepare("INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?,?,0,55,55)").run(examA, sids["9003"]);
  for (const [cropId, block, qn, sid] of [
    ["pc-b1-9001", "B1", 21, sids["9001"]], ["pc-b2-9001", "B2", 22, sids["9001"]], ["pc-b1-9003", "B1", 21, sids["9003"]]
  ] as Array<[string, string, number, number]>) {
    db.prepare(
      `INSERT INTO answer_block_crops (id, card_id, exam_id, student_id, student_number, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, status, review_round)
       VALUES (?, ?, ?, ?, ?, 'test', ?, ?, 'subjective', 1, 0, ?, '{}', '', 0, 0, 300, 'ready', 0)`
    ).run(cropId, cardId, examA, sid, `S${sid}`, `rec-${cropId}`, block, `[${qn}]`);
  }
  db.prepare("INSERT INTO review_annotations (id, crop_id, reviewer_id, type, data_json) VALUES ('ann-b1-9001', 'pc-b1-9001', ?, 'text', '{}')").run(teacherA.id);

  const app = await createApp();
  const server: Server = await new Promise((resolve) => {
    const s = createServer(app);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const tokenA = (await authService.login(teacherA.username, "pass-1234")).token!;
  const tokenB = (await authService.login(teacherB.username, "pass-1234")).token!;
  const tokenS1 = (await authService.login("s-9001", "pass-1234")).token!;
  const adminPassword = readFileSync(bootstrap.passwordFile, "utf8").trim();
  const adminChangedPassword = "PermScopeAdmin-2026!";
  const changed = await authService.changePassword(adminId, adminPassword, adminChangedPassword);
  assert.equal(changed.success, true, "测试管理员必须完成首次改密");
  const adminToken = (await authService.login("admin", adminChangedPassword)).token!;
  const json = async (urlPath: string, init?: RequestInit): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${base}${urlPath}`, init);
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const get = (urlPath: string, token: string) => json(urlPath, { headers: { Authorization: `Bearer ${token}` } });
  const send = (urlPath: string, method: string, token: string, body?: unknown) =>
    json(urlPath, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const matrix = (teacherId: number, extra: { block_id?: string | null; class_id?: number | null; can_grade?: number; can_view_scores?: number; can_view_students?: number }) =>
    db.prepare(
      `INSERT INTO teacher_permissions (teacher_id, grade_id, subject, class_id, block_id, can_view_scores, can_view_charts, can_view_students, can_grade, can_assign)
       VALUES (?, NULL, NULL, ?, ?, ?, 0, ?, ?, 0)`
    ).run(teacherId, extra.class_id ?? null, extra.block_id ?? null, extra.can_view_scores ?? 1, extra.can_view_students ?? 1, extra.can_grade ?? 1);
  const clearMatrix = (teacherId: number) => db.prepare("DELETE FROM teacher_permissions WHERE teacher_id = ?").run(teacherId);

  console.log("\n== 权限管理可视化选项与原子批量删除 ==");
  const activeSubjectExam = Number(db.prepare(
    "INSERT INTO exams (name, subject, created_by) VALUES (?, ?, ?)"
  ).run("权限活跃考试", "权限活跃考试科目", adminId).lastInsertRowid);
  const deletedSubjectExam = Number(db.prepare(
    "INSERT INTO exams (name, subject, created_by) VALUES (?, ?, ?)"
  ).run("权限软删除考试", "权限软删除考试科目", adminId).lastInsertRowid);
  db.prepare(
    "INSERT INTO exam_archives (exam_id, is_deleted, deleted_at) VALUES (?, 1, CURRENT_TIMESTAMP)"
  ).run(deletedSubjectExam);
  const permissionOptions = await get("/api/admin/permissions/options", adminToken);
  ok(permissionOptions.status === 200
    && permissionOptions.body.classes?.some((item: any) => item.id === classA && item.name === "A班" && item.grade_name === "权限年级")
    && permissionOptions.body.subjects?.includes("数学")
    && permissionOptions.body.subjects?.includes("权限活跃考试科目")
    && !permissionOptions.body.subjects?.includes("权限软删除考试科目")
    && permissionOptions.body.blocks?.some((item: any) => item.id === "PERM-BLOCK" && item.title === "权限测试题块" && item.cardTitle === "权限卡"),
  "权限表单直接返回年级、班级、科目、题块的可读名称，并排除软删除考试科目");
  db.prepare("DELETE FROM exam_archives WHERE exam_id = ?").run(deletedSubjectExam);
  db.prepare("DELETE FROM exams WHERE id IN (?, ?)").run(activeSubjectExam, deletedSubjectExam);
  const firstPermission = Number(db.prepare(
    `INSERT INTO teacher_permissions
     (teacher_id, subject, class_id, block_id, can_view_scores, can_view_charts, can_view_students, can_grade, can_assign)
     VALUES (?, '数学', ?, 'PERM-BLOCK', 1, 1, 1, 1, 1)`
  ).run(teacherA.id, classA).lastInsertRowid);
  const secondPermission = Number(db.prepare(
    `INSERT INTO teacher_permissions
     (teacher_id, subject, block_id, can_view_scores, can_view_charts, can_view_students, can_grade, can_assign)
     VALUES (?, '语文', 'PERM-DELETED', 1, 1, 1, 0, 1)`
  ).run(teacherB.id).lastInsertRowid);
  const permissionList = await get("/api/admin/permissions", adminToken);
  ok(permissionList.status === 200
    && permissionList.body.some((item: any) => item.id === firstPermission
      && item.class_name === "A班" && item.class_grade_name === "权限年级" && item.block_title === "权限测试题块")
    && permissionList.body.some((item: any) => item.id === secondPermission
      && item.block_id === "PERM-DELETED" && item.block_title === null),
  "权限列表展示班级和题块名称，不再只暴露内部 ID");
  const deniedBulkDelete = await send("/api/admin/permissions/batch", "DELETE", tokenA, { ids: [firstPermission] });
  ok(deniedBulkDelete.status === 403 && db.prepare("SELECT 1 FROM teacher_permissions WHERE id=?").get(firstPermission),
    "普通教师不能调用权限批量删除");
  const invalidTypeBulkDelete = await send(
    "/api/admin/permissions/batch", "DELETE", adminToken, { ids: [firstPermission, true] },
  );
  ok(invalidTypeBulkDelete.status === 400
    && db.prepare("SELECT 1 FROM teacher_permissions WHERE id=?").get(firstPermission),
  "批量删除拒绝布尔值等隐式数字类型，不误删权限记录");
  const invalidBulkDelete = await send(
    "/api/admin/permissions/batch", "DELETE", adminToken, { ids: [firstPermission, 2147483647] },
  );
  ok(invalidBulkDelete.status === 409
    && db.prepare("SELECT 1 FROM teacher_permissions WHERE id=?").get(firstPermission)
    && db.prepare("SELECT 1 FROM teacher_permissions WHERE id=?").get(secondPermission),
  "批量删除包含已消失记录时整批回滚，不删除任何一条");
  const bulkDelete = await send(
    "/api/admin/permissions/batch", "DELETE", adminToken, { ids: [firstPermission, secondPermission] },
  );
  ok(bulkDelete.status === 200 && bulkDelete.body.deleted === 2
    && !db.prepare("SELECT 1 FROM teacher_permissions WHERE id IN (?, ?)").get(firstPermission, secondPermission),
  "管理员批量删除所选权限记录");

  console.log("\n== 数据目录上传与备份 / 恢复共享锁 ==");
  const { withAnswerCardDataMutationLock } = await import("../src/server/lib/answerCardDataLock");
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
    "base64",
  );
  async function assertUploadWaitsForDataLock(urlPath: string, label: string): Promise<void> {
    let release!: () => void;
    const held = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { release = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(typeof release, "function", `${label}应排在上一笔数据变更之后取得锁`);
    const form = new FormData();
    form.append("file", new Blob([tinyPng], { type: "image/png" }), "locked.png");
    let settled = false;
    const pending = fetch(`${base}${urlPath}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: form,
    });
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!settled, `${label}在数据锁释放前不能完成`);
    release();
    await held;
    const response = await pending;
    ok(response.ok, `${label}取得数据锁后正常完成（实际 ${response.status}）`);
  }
  await assertUploadWaitsForDataLock(`/api/cards/${cardId}/assets`, "答题卡资源上传");
  await assertUploadWaitsForDataLock("/api/users/me/background", "自定义背景上传");
  {
    const { dataDir } = await import("../src/apps/answer-card/server/storage");
    const teacherBackground = path.join(dataDir, "backgrounds", `${teacherA.id}.jpg`);
    assert.equal(existsSync(teacherBackground), false, "降权测试前教师背景文件不应存在");
    let release!: () => void;
    const held = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { release = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const form = new FormData();
    form.append("file", new Blob([tinyPng], { type: "image/png" }), "demoted.png");
    const pending = fetch(`${base}/api/users/me/background`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: form,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    db.prepare("UPDATE users SET role_id = ? WHERE id = ?").run(3, teacherA.id);
    release();
    await held;
    const response = await pending;
    ok(response.status === 403, `等锁期间账号被降权后，背景上传按新角色拒绝（实际 ${response.status}）`);
    ok(!existsSync(teacherBackground), "降权后的背景上传不得落盘");
    db.prepare("UPDATE users SET role_id = ? WHERE id = ?").run(2, teacherA.id);
  }

  console.log("\n== 答题卡写入、背景删除与恢复串行 ==");
  {
    // POST /api/cards：等锁期间管理员被恢复替换为其它角色，必须按新角色拒绝且不落库。
    let releasePost!: () => void;
    const postHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releasePost = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let postSettled = false;
    const pendingPost = fetch(`${base}/api/cards`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ subject: "math", title: "锁内新建卡", examDate: "2026-09-01" }),
    }).then((response) => { postSettled = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!postSettled, "新建答题卡在数据锁释放前不能完成");
    db.prepare("UPDATE users SET role_id = 3 WHERE id = ?").run(adminId);
    releasePost();
    await postHeld;
    const postResponse = await pendingPost;
    ok(postResponse.status === 403, `等锁期间管理员被降级后，新建答题卡按新角色拒绝（实际 ${postResponse.status}）`);
    ok(db.prepare("SELECT 1 FROM answer_cards WHERE title = '锁内新建卡'").get() === undefined,
      "降级后的新建答题卡不得落库");
    db.prepare("UPDATE users SET role_id = 1 WHERE id = ?").run(adminId);

    // PUT /api/cards/:cardId：同一把锁 + 锁内重校验，避免把旧身份下的保存写进恢复后的库。
    const originalCard = await get(`/api/cards/${cardId}`, adminToken);
    let releasePut!: () => void;
    const putHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releasePut = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let putSettled = false;
    const pendingPut = fetch(`${base}/api/cards/${cardId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...originalCard.body, title: "锁内改名" }),
    }).then((response) => { putSettled = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!putSettled, "保存答题卡在数据锁释放前不能完成");
    db.prepare("UPDATE users SET role_id = 3 WHERE id = ?").run(adminId);
    releasePut();
    await putHeld;
    const putResponse = await pendingPut;
    ok(putResponse.status === 403, `等锁期间管理员被降级后，保存答题卡按新角色拒绝（实际 ${putResponse.status}）`);
    ok((db.prepare("SELECT title FROM answer_cards WHERE id = ?").get(cardId) as { title?: string } | undefined)?.title === "权限卡",
      "降级后的保存不得改写答题卡");
    db.prepare("UPDATE users SET role_id = 1 WHERE id = ?").run(adminId);

    // GET /api/cards/:cardId/layout 会写盘：同样要与备份 / 恢复串行。
    let releaseLayout!: () => void;
    const layoutHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releaseLayout = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let layoutSettled = false;
    const pendingLayout = get(`/api/cards/${cardId}/layout`, adminToken).then((result) => {
      layoutSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!layoutSettled, "读取并写盘 layout 在数据锁释放前不能完成");
    releaseLayout();
    await layoutHeld;
    ok((await pendingLayout).status === 200, "layout 取得数据锁后正常返回");

    const { layoutPath } = await import("../src/apps/answer-card/server/storage");
    const layoutFile = layoutPath(cardId);
    const layoutText = (): string => existsSync(layoutFile) ? readFileSync(layoutFile, "utf8") : "";
    ok(layoutText().includes("权限卡"), "layout 首次读取已把当前标题写盘");

    db.prepare("UPDATE answer_cards SET title = ? WHERE id = ?").run("锁内改过的标题", cardId);
    let releaseDowngrade!: () => void;
    const downgradeHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releaseDowngrade = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let downgradeSettled = false;
    const pendingDowngrade = get(`/api/cards/${cardId}/layout`, adminToken).then((result) => {
      downgradeSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!downgradeSettled, "降权场景的 layout 请求在锁释放前不能完成");
    db.prepare("UPDATE users SET role_id = 3 WHERE id = ?").run(adminId);
    releaseDowngrade();
    await downgradeHeld;
    const downgradeResponse = await pendingDowngrade;
    ok(downgradeResponse.status === 403, `等锁期间管理员被降为学生后，layout 按新角色拒绝（实际 ${downgradeResponse.status}）`);
    ok(!layoutText().includes("锁内改过的标题"), "降权后的 layout 请求不得把新标题写进布局文件");
    db.prepare("UPDATE users SET role_id = 1 WHERE id = ?").run(adminId);

    const layoutTeacher = await users.createUser({
      username: "t-layout", password: "pass-1234", name: "布局教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学",
    });
    const tokenLayout = (await authService.login("t-layout", "pass-1234")).token!;
    let releaseRevoke!: () => void;
    const revokeHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releaseRevoke = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let revokeSettled = false;
    const pendingRevoke = get(`/api/cards/${cardId}/layout`, tokenLayout).then((result) => {
      revokeSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!revokeSettled, "吊销场景的 layout 请求在锁释放前不能完成");
    authService.revokeUserTokens(layoutTeacher.id);
    releaseRevoke();
    await revokeHeld;
    const revokeResponse = await pendingRevoke;
    ok(revokeResponse.status === 401, `等锁期间令牌被吊销后，layout 拒绝旧请求（实际 ${revokeResponse.status}）`);
    ok(!layoutText().includes("锁内改过的标题"), "吊销后的 layout 请求不得写盘");

    db.prepare("UPDATE answer_cards SET title = ? WHERE id = ?").run("权限卡", cardId);
    const teacherRead = await get(`/api/cards/${cardId}/layout`, tokenA);
    ok(teacherRead.status === 200 && layoutText().includes("权限卡"), "教师取得数据锁并复核身份后仍可读取 layout");

    // 背景删除：文件删除与透明度归零都必须落在同一把锁内。
    const backgroundForm = new FormData();
    backgroundForm.append("file", new Blob([tinyPng], { type: "image/png" }), "teacher.png");
    const backgroundUpload = await fetch(`${base}/api/users/me/background`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: backgroundForm,
    });
    ok(backgroundUpload.ok, "教师上传背景图供删除锁测试");
    const { dataDir } = await import("../src/apps/answer-card/server/storage");
    const teacherBackground = path.join(dataDir, "backgrounds", `${teacherA.id}.jpg`);
    let releaseDelete!: () => void;
    const deleteHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releaseDelete = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let deleteSettled = false;
    const pendingDelete = fetch(`${base}/api/users/me/background`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` },
    }).then((response) => { deleteSettled = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!deleteSettled, "删除背景图在数据锁释放前不能完成");
    releaseDelete();
    await deleteHeld;
    const deleteResponse = await pendingDelete;
    ok(deleteResponse.status === 200 && !existsSync(teacherBackground), "背景删除取得数据锁后完成文件与透明度清理");

    // 管理员清退学生背景同样持有数据锁。
    let releasePurge!: () => void;
    const purgeHeld = withAnswerCardDataMutationLock(() => new Promise<void>((resolve) => { releasePurge = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    let purgeSettled = false;
    const pendingPurge = fetch(`${base}/api/admin/backgrounds/purge-students`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((response) => { purgeSettled = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(!purgeSettled, "清退学生背景在数据锁释放前不能完成");
    releasePurge();
    await purgeHeld;
    ok((await pendingPurge).status === 200, "清退学生背景取得数据锁后正常完成");

    // 资源上传在答题卡不存在时的 404 分支：Multer 已建目录并落盘，必须把无主文件与空目录一起回收。
    const missingCardId = "missing-card-404";
    const assetForm = new FormData();
    assetForm.append("file", new Blob([tinyPng], { type: "image/png" }), "orphan.png");
    const orphanAsset = await fetch(`${base}/api/cards/${missingCardId}/assets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: assetForm,
    });
    ok(orphanAsset.status === 404, `不存在的答题卡上传资源返回 404（实际 ${orphanAsset.status}）`);
    ok(!existsSync(path.join(dataDir, "assets", missingCardId)), "404 分支回收 Multer 已落盘的资源文件与空目录");

    // 原卷上传最后一个 chunk 越过请求预算：Multer 按成功回调，但业务 handler 不得继续落库 / 建目录。
    const paperCardDir = path.join(dataDir, "papers", cardId);
    const paperTmp = path.join(dataDir, "papers", "_tmp");
    const boundary = `----paperbudget${Date.now()}`;
    const partHead = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="over.png"\r\nContent-Type: image/png\r\n\r\n`
    );
    const partTail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const budgetResult = await new Promise<{ status: number; text: string }>((resolve) => {
      const outbound = httpRequest({
        hostname: "127.0.0.1",
        port: Number(new URL(base).port),
        path: `/api/cards/${cardId}/paper`,
        method: "POST",
        agent: false,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Transfer-Encoding": "chunked",
        },
      }, (incoming) => {
        let text = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk) => { text += chunk; });
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, text }));
      });
      outbound.on("error", (error) => resolve({ status: 0, text: String(error) }));
      // 先发一段接近预算上限的正文，最后一段小 chunk 才越过 1 MiB 并同时结束请求：
      // 这样服务端判负时请求体已经读完，才能复现「Multer 按成功回调」的时序。
      outbound.write(partHead);
      outbound.write(Buffer.alloc(1_020_000, 97), () => {
        setTimeout(() => {
          outbound.write(Buffer.alloc(30 * 1024, 98));
          outbound.end(partTail);
        }, 30);
      });
    });
    let budgetBody: { code?: string } = {};
    try { budgetBody = JSON.parse(budgetResult.text || "{}") as { code?: string }; } catch { /* 连接被断开时不是 JSON */ }
    ok(budgetResult.status === 413 && budgetBody.code === "UPLOAD_BUDGET_EXCEEDED",
      `最后一个 chunk 越过预算仍只返回一次 413（实际 ${budgetResult.status}/${budgetBody.code || budgetResult.text.slice(0, 60)}）`);
    ok(!existsSync(paperCardDir), "被 413 拒绝的原卷请求不得进入业务 handler 建立 papers/<cardId>");
    await new Promise((resolve) => setTimeout(resolve, 100));
    ok(!existsSync(paperTmp) || readdirSync(paperTmp).length === 0, "被 413 拒绝的原卷请求不在临时目录残留文件");
  }

  console.log("\n== R21 花名册按可访问班级收敛 ==");
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherA.id, classA);
  ok((await get(`/api/classes/${classA}/students`, tokenA)).status === 200, "任教教师可读自己班级花名册");
  const r21Other = await get(`/api/classes/${classB}/students`, tokenA);
  ok(r21Other.status === 403, `任教教师读其它班级花名册被 403（实际 ${r21Other.status}）`);
  ok((await get(`/api/classes/${classB}/students`, tokenA)).body?.message?.includes("花名册") === true, "越权花名册返回可读原因");
  matrix(teacherA.id, { class_id: classA, block_id: "assigned-question", can_view_students: 0 });
  ok((await get(`/api/classes/${classA}/students`, tokenA)).status === 403, "仅有题块授权的教师不能读取全班名单");
  clearMatrix(teacherA.id);
  matrix(teacherA.id, { class_id: classA, can_view_students: 0 });
  ok((await get(`/api/classes/${classA}/students`, tokenA)).status === 403, "矩阵关闭 can_view_students 后本人班级也 403");
  clearMatrix(teacherA.id);

  console.log("\n== #347 调班：范围为全校也不得绕过角色门与名单门 ==");
  const legacy = await users.createUser({ username: "t-legacy", password: "pass-1234", name: "旧数据教师", role_id: 2 });
  const tokenLegacy = (await authService.login("t-legacy", "pass-1234")).token!;
  const head = await users.createUser({ username: "t-head", password: "pass-1234", name: "一班班主任", role_id: 2, teacher_role: "head_teacher" });
  const tokenHead = (await authService.login("t-head", "pass-1234")).token!;
  for (const cls of [classA, classB]) db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject, is_head_teacher) VALUES (?, ?, NULL, 1)").run(head.id, cls);
  const snapshot = (studentId: number) => (
    db.prepare("SELECT class_id FROM exam_class_memberships WHERE exam_id = ? AND student_id = ? ORDER BY class_id").all(examA, studentId) as Array<{ class_id: number }>
  ).map(r => r.class_id).join(",");
  db.prepare("INSERT INTO exam_class_memberships (exam_id, student_id, class_id) VALUES (?,?,?)").run(examA, sids["9001"], classA);
  const legacyMove = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenLegacy, { targetClassId: classB });
  ok(legacyMove.status === 403 && String(legacyMove.body?.message).includes("调班"), `未配置细分角色的教师（可访问范围为 null）调班被 403（实际 ${legacyMove.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "调班被拒时不得重写该生历次考试归属");

  matrix(head.id, { class_id: classA, can_view_students: 0 });
  const headDenied = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenHead, { targetClassId: classB });
  ok(headDenied.status === 403 && String(headDenied.body?.message).includes("学生名单"), `班主任在源班名单被显式关闭时调班被 403（实际 ${headDenied.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "名单关闭时同样不触发历史归属重写");
  clearMatrix(head.id);

  const headOut = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenHead, { targetClassId: 9999 });
  ok(headOut.status === 403, `目标班超出本人范围被 403（实际 ${headOut.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "越界目标班被整条拒绝");

  const headMove = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenHead, { targetClassId: classB });
  ok(headMove.status === 200, `两端都在范围内且名单可看的班主任调班成功（实际 ${headMove.status}）`);
  ok(snapshot(sids["9001"]) === String(classB), "调班成功后历次考试归属跟随现班");
  await send(`/api/classes/${classB}/students/${sids["9001"]}/move`, "POST", tokenHead, { targetClassId: classA });
  ok(Number(db.prepare("SELECT COUNT(*) AS c FROM class_students WHERE class_id = ? AND student_id = ?").get(classA, sids["9001"])?.c) === 1, "调班回归用例已还原花名册");

  const leader = await users.createUser({ username: "t-grade", password: "pass-1234", name: "学年主任", role_id: 2, teacher_role: "grade_leader" });
  const tokenLeader = (await authService.login("t-grade", "pass-1234")).token!;
  matrix(leader.id, { class_id: classA, can_view_students: 0 });
  const leaderDenied = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenLeader, { targetClassId: classB });
  ok(leaderDenied.status === 403 && String(leaderDenied.body?.message).includes("学生名单"), `学年主任在源班名单被显式关闭时调班被 403（实际 ${leaderDenied.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "学年主任被名单门拒绝时不得重写历史归属");
  clearMatrix(leader.id);
  const leaderMove = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenLeader, { targetClassId: classB });
  ok(leaderMove.status === 200, `未关闭名单的学年主任仍可调班（实际 ${leaderMove.status}）`);
  ok(snapshot(sids["9001"]) === String(classB), "学年主任调班成功后历次考试归属跟随现班");
  await send(`/api/classes/${classB}/students/${sids["9001"]}/move`, "POST", tokenLeader, { targetClassId: classA });
  ok(snapshot(sids["9001"]) === String(classA), "学年主任用例已把考试归属还原");

  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '语文')").run(teacherB.id, classA);
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '语文')").run(teacherB.id, classB);
  const teachOnly = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenB, { targetClassId: classB });
  ok(teachOnly.status === 403 && String(teachOnly.body?.message).includes("班主任"), `只任课、不是源班班主任的教师调班被 403（实际 ${teachOnly.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "任课教师被拒时不得重写历史归属");
  db.prepare("DELETE FROM teacher_classes WHERE teacher_id = ?").run(teacherB.id);

  const subjectHeadDenied = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenA, { targetClassId: classB });
  ok(subjectHeadDenied.status === 403, `学科老师尚未被指定为班主任时调班被 403（实际 ${subjectHeadDenied.status}）`);
  const { ClassRepository } = await import("../src/server/repositories/ClassRepository");
  const classAdmin = new ClassRepository();
  await classAdmin.replaceClassHeadTeacher(classA, teacherA.id);
  await classAdmin.replaceClassHeadTeacher(classB, teacherA.id);
  ok(db.prepare("SELECT teacher_role FROM users WHERE id = ?").get(teacherA.id)?.teacher_role === "subject_teacher", "指定班主任不改全局角色");
  ok(Number(db.prepare("SELECT is_head_teacher FROM teacher_classes WHERE teacher_id = ? AND class_id = ?").get(teacherA.id, classA)?.is_head_teacher) === 1, "源班按班班主任标记已写上");
  const sourceOnly = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenA, { targetClassId: 9999 });
  ok(sourceOnly.status === 403, `按班班主任的目标班越界被 403（实际 ${sourceOnly.status}）`);
  ok(snapshot(sids["9001"]) === String(classA), "目标班越界时按班班主任也不改写历史归属");
  const subjectHeadMove = await send(`/api/classes/${classA}/students/${sids["9001"]}/move`, "POST", tokenA, { targetClassId: classB });
  ok(subjectHeadMove.status === 200, `全局角色仍是学科老师、但两班都是班主任时调班成功（实际 ${subjectHeadMove.status}）`);
  ok(snapshot(sids["9001"]) === String(classB), "按班班主任调班后历次考试归属跟随现班");
  await send(`/api/classes/${classB}/students/${sids["9001"]}/move`, "POST", tokenA, { targetClassId: classA });
  await classAdmin.replaceClassHeadTeacher(classA, head.id);
  await classAdmin.replaceClassHeadTeacher(classB, head.id);
  ok(Number(db.prepare("SELECT is_head_teacher FROM teacher_classes WHERE teacher_id = ? AND class_id = ?").get(teacherA.id, classA)?.is_head_teacher) === 0, "学科老师的班主任标记已还原");
  ok(db.prepare("SELECT 1 FROM teacher_classes WHERE teacher_id = ? AND class_id = ?").get(teacherA.id, classB) === undefined, "临时加上的目标班关联已移除");
  ok(Number(db.prepare("SELECT is_head_teacher FROM teacher_classes WHERE teacher_id = ? AND class_id = ?").get(head.id, classA)?.is_head_teacher) === 1, "原班主任标记已恢复");
  // 仅通过按班关系成为班主任、但没有全局 teacher_role 的账号，也能批量调班/移出。
  const batchHead = await users.createUser({
    username: "t-batch-head", password: "pass-1234", name: "按班班主任", role_id: 2,
  });
  const batchHeadToken = (await authService.login("t-batch-head", "pass-1234")).token!;
  const batchStudentNumber = "8901";
  const batchStudent = await users.createUser({
    username: "s-8901", password: "pass-1234", name: "批量调班学生", role_id: 3, student_number: batchStudentNumber,
  });
  db.prepare("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)").run(classA, batchStudent.id);
  await classAdmin.replaceClassHeadTeacher(classA, batchHead.id);
  await classAdmin.replaceClassHeadTeacher(classB, batchHead.id);
  matrix(batchHead.id, { class_id: classA, can_view_students: 0 });
  const batchHeadDenied = await send(
    `/api/users/classes/${classA}/students/batch-remove`, "POST", batchHeadToken, { studentIds: [batchStudent.id] },
  );
  ok(batchHeadDenied.status === 403 && String(batchHeadDenied.body?.message).includes("学生名单")
    && db.prepare("SELECT 1 FROM class_students WHERE class_id=? AND student_id=?").get(classA, batchStudent.id),
  "无全局细分角色的按班班主任仍必须通过源班名单权限");
  clearMatrix(batchHead.id);
  const batchMove = await send(
    `/api/users/classes/${classA}/students/batch-move`, "POST", batchHeadToken,
    { targetClassId: classB, studentIds: [batchStudent.id] },
  );
  ok(batchMove.status === 200
    && db.prepare("SELECT 1 FROM class_students WHERE class_id=? AND student_id=?").get(classB, batchStudent.id),
  "仅按 class.is_head_teacher 认定的班主任可批量调班");
  const batchRemove = await send(
    `/api/users/classes/${classB}/students/batch-remove`, "POST", batchHeadToken, { studentIds: [batchStudent.id] },
  );
  ok(batchRemove.status === 200
    && !db.prepare("SELECT 1 FROM class_students WHERE class_id=? AND student_id=?").get(classB, batchStudent.id),
  "仅按 class.is_head_teacher 认定的班主任可批量移出");
  await classAdmin.replaceClassHeadTeacher(classA, head.id);
  await classAdmin.replaceClassHeadTeacher(classB, head.id);

  console.log("\n== R29 应考名单读取与整体替换 ==");
  ok((await get(`/api/exams/${examA}/participants`, tokenS1)).status === 403, "学生读取应考名单被 403");
  ok((await get(`/api/exams/${examA}/participants`, tokenA)).status === 200, "任教教师读取应考名单成功");
  const putOwn = await send(`/api/exams/${examA}/participants`, "PUT", tokenA, { studentIds: [sids["9001"]] });
  ok(putOwn.status === 200, `教师设置本班学生为显式名单成功（实际 ${putOwn.status}）`);
  const putOutsider = await send(`/api/exams/${examA}/participants`, "PUT", tokenA, { studentIds: [sids["9001"], sids["9003"]] });
  ok(putOutsider.status === 403 && putOutsider.body?.code === "PARTICIPANT_OUT_OF_SCOPE", `把范围外学生写入名单被 403（实际 ${putOutsider.status}）`);
  ok((await get(`/api/exams/${examA}/participants`, tokenA)).body?.students?.length === 1, "越权写入被整批拒绝，原名单未被改写");
  await send(`/api/exams/${examA}/participants`, "DELETE", tokenA);

  console.log("\n== R18 创建/变更考试不得越出任教范围 ==");
  const createOut = await send("/api/exams", "POST", tokenA, { name: "越权建考", cardId, classId: classB, subject: "语文" });
  ok(createOut.status === 403 && createOut.body?.code === "ORG_OUT_OF_SCOPE", `教师把考试落到非任教班级被 403（实际 ${createOut.status}）`);
  const createOwn = await send("/api/exams", "POST", tokenA, { name: "本班建考", cardId, classId: classA, subject: "数学" });
  ok(createOwn.status === 201 || createOwn.status === 200, `教师在任教班级建考成功（实际 ${createOwn.status}）`);
  const patchOut = await send(`/api/exams/${examA}`, "PATCH", tokenA, { classId: classB });
  ok(patchOut.status === 403 && patchOut.body?.code === "ORG_OUT_OF_SCOPE", `把考试改到非任教班级被 403（实际 ${patchOut.status}）`);
  const patchRename = await send(`/api/exams/${examA}`, "PATCH", tokenA, { name: "A班数学考·改名" });
  ok(patchRename.status === 200, `不动范围的普通编辑仍成功（实际 ${patchRename.status}）`);
  // 晨测全量可见：整份表单回写但学科/模式与库里一致时只改名称应成功；真正改学科仍被范围门拦下。
  const quizRename = await send(`/api/exams/${examQuiz}`, "PATCH", tokenB, { name: "A班晨测·改名", subject: "数学", mode: "quiz" });
  ok(quizRename.status === 200, `学科与模式原样回写时只改名称不再被范围门误拦（实际 ${quizRename.status}）`);
  const quizSubjectChange = await send(`/api/exams/${examQuiz}`, "PATCH", tokenB, { subject: "语文" });
  ok(quizSubjectChange.status === 403 && quizSubjectChange.body?.code === "ORG_OUT_OF_SCOPE",
    `学科真的变化时仍被 403（实际 ${quizSubjectChange.status}）`);

  console.log("\n== R09 整卷成绩/答案写不再继承「可见即可写」 ==");
  const quizPut = await send(`/api/exams/${examQuiz}/student/${sids["9001"]}/scores`, "PUT", tokenB, { scores: [{ questionNumber: 21, scoreType: "subjective", score: 1 }] });
  ok(quizPut.status === 403, `非本场教师借晨测全量可见改整卷成绩被 403（实际 ${quizPut.status}）`);
  const quizAnswers = await send(`/api/exams/${examQuiz}/answers`, "PUT", tokenB, { answers: { "1": ["A"] } });
  ok(quizAnswers.status === 403, `非本场教师改晨测答案键被 403（实际 ${quizAnswers.status}）`);
  const ownPut = await send(`/api/exams/${examA}/student/${sids["9001"]}/scores`, "PUT", tokenA, { scores: [{ questionNumber: 21, scoreType: "subjective", score: 18 }] });
  ok(ownPut.status === 200, `本班教师改学生成绩仍成功（实际 ${ownPut.status}）`);
  matrix(teacherA.id, { class_id: classA, block_id: "B1" });
  const blockScopedPut = await send(`/api/exams/${examA}/student/${sids["9001"]}/scores`, "PUT", tokenA, { scores: [{ questionNumber: 21, scoreType: "subjective", score: 19 }] });
  ok(blockScopedPut.status === 403, "仅有题块级授权者走整卷改分被 403（改分请走题块网阅）");
  const formulaBlocked = await send(`/api/exams/${examA}/assigned-formula`, "PUT", tokenA, { formula: { type: "proportional", enabled: true, params: { minIn: 0, maxIn: 20, minOut: 10, maxOut: 20 } }, recalculate: true });
  ok(formulaBlocked.status === 403, "仅有题块级授权者重算赋分被 403");
  clearMatrix(teacherA.id);

  console.log("\n== R08 成绩详情按题块范围收敛 ==");
  const detailAll = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenA);
  ok(detailAll.status === 200 && Array.isArray(detailAll.body?.questionScores), `整卷授权可读成绩详情（实际 ${detailAll.status}）`);
  matrix(teacherA.id, { class_id: classA, block_id: "B1" });
  const detailScoped = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenA);
  ok(detailScoped.status === 403, `仅有题块授权读整卷成绩详情被 403（实际 ${detailScoped.status}）`);
  const detailOther = await get(`/api/exams/${examA}/student/${sids["9003"]}/scores`, tokenB);
  ok(detailOther.status === 403, "非任教班级学生成绩详情被 403");
  clearMatrix(teacherA.id);

  console.log("\n== R03 网阅读取与批注的题块/所有者范围 ==");
  matrix(teacherA.id, { class_id: classA, block_id: "B1" });
  const blocks = await get(`/api/review/exams/${examA}/blocks`, tokenA);
  const listed = (blocks.body?.blocks ?? []).map((b: { blockId: string }) => b.blockId);
  ok(blocks.status === 200 && listed.length === 1 && listed[0] === "B1", `题块列表只含本人题块（实际 ${JSON.stringify(listed)}）`);
  // 满分汇总SQL 改写为「独立聚合 + 内存合并」后，两方言都要给出与旧语义一致的值
  const listedB1 = (blocks.body?.blocks ?? [])[0] as { maxScore?: number } | undefined;
  ok(Number(listedB1?.maxScore) === 20, `题块满分按各小题满分汇总（实际 ${listedB1?.maxScore}）`);
  ok((await get(`/api/review/exams/${examA}/block-crops?blockId=B2`, tokenA)).status === 403, "读取未分配题块的切块清单被 403");
  const cropsB1 = await get(`/api/review/exams/${examA}/block-crops?blockId=B1`, tokenA);
  ok(cropsB1.status === 200 && cropsB1.body?.rows?.length === 2, `本人题块切块清单只含该块（实际 ${cropsB1.body?.rows?.length}）`);
  const trace = await get(`/api/review/exams/${examA}/trace`, tokenA);
  const traceCrops = (trace.body?.data ?? []).map((t: { cropId: string }) => String(t.cropId));
  ok(trace.status === 200 && traceCrops.length > 0 && traceCrops.every((c: string) => c.startsWith("pc-b1-")), `溯源只覆盖本人题块（实际 ${JSON.stringify(traceCrops)}）`);
  ok((await get(`/api/review-annotations?cropId=pc-b1-9001`, tokenA)).status === 200, "本人题块的批注可读");
  // teacherB 配一行「只授权 B2」的矩阵：既证明越权写入被拦，也避免落到「无任何配置」的兼容放行
  matrix(teacherB.id, { class_id: classB, block_id: "B2" });
  const annForeignBlock = await json(`/api/review-annotations?cropId=pc-b1-9001`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
    body: JSON.stringify({ cropId: "pc-b1-9001", type: "text", dataJson: { x: 1 } })
  });
  ok(annForeignBlock.status === 403, `向他人题块写批注被 403（实际 ${annForeignBlock.status}）`);
  const annDeleteOther = await json(`/api/review-annotations/ann-b1-9001`, { method: "DELETE", headers: { Authorization: `Bearer ${tokenB}` } });
  ok(annDeleteOther.status === 403, "删除他人批注被 403");
  const annMine = await json(`/api/review-annotations/ann-b1-9001`, { method: "DELETE", headers: { Authorization: `Bearer ${tokenA}` } });
  ok(annMine.status === 200, "删除本人批注成功");
  clearMatrix(teacherA.id);

  console.log("\n== R15 试卷池逐生分配与持有量闸门 ==");
  const { claimSpecificPaper, claimNextPaper, getAssignedStudentIdSet, countHeldPapers, ReviewPoolScopeError, ReviewPoolError } =
    await import("../src/server/services/ReviewPoolService");
  ok(limits.MAX_HELD_PAPERS_PER_BLOCK === 20 && limits.MAX_HELD_PAPERS_TOTAL === 60, "默认持有量配额：题块 20 份 / 全局 60 份");
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_MAX_HELD_TOTAL: "5" }).limits.maxHeldPapersTotal, 5);
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_MAX_HELD_TOTAL: "0" }).limits.maxHeldPapersTotal, 60);
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_MAX_HELD_PER_BLOCK: "99999" }).limits.maxHeldPapersPerBlock, 500);
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_MAX_HELD_TOTAL: "99999" }).limits.maxHeldPapersTotal, 2000);
  ok(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_MAX_HELD_TOTAL: "99999" }).notices[0].includes("天花板"), "超天花板时给出夹紧提示");
  ok((await getAssignedStudentIdSet(examA, "B1", teacherA.id)) === null, "无分配行 → 不受逐生约束（兼容旧部署）");
  db.prepare("INSERT INTO review_assignments (exam_id, block_id, teacher_id, student_count, assigned_student_ids) VALUES (?, 'B1', ?, 1, ?)")
    .run(examA, teacherA.id, JSON.stringify([sids["9001"]]));
  const assigned = await getAssignedStudentIdSet(examA, "B1", teacherA.id);
  ok(assigned?.has(sids["9001"]) === true && assigned?.has(sids["9003"]) === false, "逐生分配集合按 JSON 生效");
  await assert.rejects(
    () => claimSpecificPaper(examA, "B1", "pc-b1-9003", teacherA.id),
    (err: unknown) => err instanceof ReviewPoolScopeError,
    "领取分配范围外学生的卷子被拒"
  );
  ok((await claimSpecificPaper(examA, "B1", "pc-b1-9001", teacherA.id)).id === "pc-b1-9001", "领取分配范围内卷子成功");
  const held = await countHeldPapers(teacherA.id, { examId: examA, blockId: "B1" });
  ok(held.inBlock === 1 && held.total === 1, "持有量统计含题块内与全局两个口径");
  await assert.rejects(
    () => claimNextPaper(examA, "B1", teacherA.id),
    (err: unknown) => err instanceof ReviewPoolError,
    "范围内已领完时自动领取报「无卷可领」，而不是伸手去拿范围外的卷子"
  );
  ok(
    db.prepare("SELECT 1 FROM answer_block_crops WHERE exam_id = ? AND block_id = 'B1' AND student_id = ? AND claimed_by IS NOT NULL")
      .get(examA, sids["9003"]) === undefined,
    "分配范围外学生的卷子始终保持未领取"
  );
  db.prepare("UPDATE answer_block_crops SET claimed_by = NULL WHERE exam_id = ?").run(examA);
  const cropsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='answer_block_crops'").get();
  ok(Boolean(cropsTable), "题块表存在（夹具自校验）");

  console.log("\n== R13 学生不得读取未参与的天梯 ==");
  db.prepare("REPLACE INTO system_settings (`key`, value) VALUES ('ladder_enabled', '1')").run();
  // 上面的改分/建考步骤会触发「改分自动撤回公布」，这里显式恢复公布态再验证参与范围
  db.prepare("UPDATE exams SET score_published = 1, status = 'closed' WHERE id = ?").run(examA);
  const groupId = Number(db.prepare("INSERT INTO exam_groups (name, grade_id, total_score_mode, only_full_participants) VALUES ('权限组', ?, 'raw', 0)").run(gradeId).lastInsertRowid);
  db.prepare("INSERT INTO exam_group_members (group_id, exam_id, sort_order) VALUES (?, ?, 0)").run(groupId, examA);
  const ladderOwn = await get(`/api/ladder/cross-exam?mode=selected&examIds=${examA}`, tokenS1);
  ok(ladderOwn.status === 200, `学生读取自己参与的跨考天梯成功（实际 ${ladderOwn.status} ${ladderOwn.body?.message ?? ""}）`);
  // 9003 在 examA 有成绩记录（被 R15 的越权领卷夹具引用），真正未参考的是没有任何成绩行的 9004
  const tokenS4 = (await authService.login("s-9004", "pass-1234")).token!;
  const ladderForeign = await get(`/api/ladder/cross-exam?mode=selected&examIds=${examA}`, tokenS4);
  ok(ladderForeign.status === 403, `学生读取未参与考试的跨考天梯被 403（实际 ${ladderForeign.status} ${ladderForeign.body?.message ?? ""}）`);
  const groupForeign = await get(`/api/ladder/exam-groups/${groupId}`, tokenS4);
  ok(groupForeign.status === 403, `学生经组天梯读取未参与的大考被 403（实际 ${groupForeign.status} ${groupForeign.body?.message ?? ""}）`);
  const groupOwn = await get(`/api/ladder/exam-groups/${groupId}`, tokenS1);
  ok(groupOwn.status === 200, `学生读取本人参与的大考组天梯成功（实际 ${groupOwn.status} ${groupOwn.body?.message ?? ""}）`);
  const ownOptions = await get("/api/ladder/options", tokenS1);
  ok(ownOptions.status === 200 && ownOptions.body.exams.some((e: any) => e.id === examA)
    && ownOptions.body.groups.some((g: any) => g.id === groupId), "学生天梯选择器包含本人已公布考试与大考组");
  const foreignOptions = await get("/api/ladder/options", tokenS4);
  ok(foreignOptions.status === 200 && !foreignOptions.body.exams.some((e: any) => e.id === examA)
    && !foreignOptions.body.groups.some((g: any) => g.id === groupId), "学生天梯选择器不暴露未参与的考试和大考组");
  db.prepare("UPDATE exams SET score_published=0 WHERE id=?").run(examA);
  const unpublishedOptions = await get("/api/ladder/options", tokenS1);
  ok(unpublishedOptions.status === 200 && !unpublishedOptions.body.exams.some((e: any) => e.id === examA)
    && !unpublishedOptions.body.groups.some((g: any) => g.id === groupId), "撤回公布后考试及包含该场的大考组从学生选择器移除");
  db.prepare("UPDATE exams SET score_published=1 WHERE id=?").run(examA);
  ok((await get("/api/exams", tokenS1)).status === 403 && (await get("/api/exam-groups", tokenS1)).status === 403,
    "学生天梯入口可用后，教师管理列表仍禁止学生访问");

  console.log("\n== PR #312 CR7/CR10/CR11/CR12 天梯参与子集、冻结名单出路、只读教师与 403 脱敏 ==");
  // created_by 挂在 teacherA 名下：末尾 R06 的解绑步骤要求卡上每场考试都在调用者范围内，
  // 这场是新增的，若归 admin 会把那条断言变成 403（考试归属 ≠ 天梯可见范围，后者按班+学科判定）。
  const examL2 = makeExam("B班数学考（本人未参加）", { classId: classB, subject: "数学", createdBy: teacherA.id, published: true });
  db.prepare("INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?,?,0,77,77)")
    .run(examL2, sids["9004"]);
  db.prepare("INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?,?,0,66,66)")
    .run(examL2, sids["9003"]);
  const hasLadderNumber = (body: any, num: string) =>
    (body?.rows ?? []).some((r: { studentNumber?: string }) => String(r.studentNumber) === num);

  // CR7 ①：混合选择只要求「参加过其中一场」，未参加那场的整榜照读——现在按参与子集聚合
  const { AnalysisRepository: LadderRepo } = await import("../src/server/repositories/AnalysisRepository");
  const ladParticipated = await new LadderRepo().filterParticipatedExamIds([examA, examL2], sids["9001"]);
  ok(ladParticipated.length === 1 && Number(ladParticipated[0]) === examA,
    `参与子集只保留本人参加的那场、保持原顺序（实际 ${JSON.stringify(ladParticipated)}）`);
  const ladMixed = await get(`/api/ladder/cross-exam?mode=selected&examIds=${examA},${examL2}`, tokenS1);
  ok(ladMixed.status === 200, `混合选择含本人未参加场次时仍返回本人可读的子集（实际 ${ladMixed.status}）`);
  ok(hasLadderNumber(ladMixed.body, "9001"), "参与子集里本人仍在榜（空榜会让下面的断言白过）");
  ok(!hasLadderNumber(ladMixed.body, "9004"), "未参加场次的独有学生不出现在榜单（修复前其姓名/学号/分数整行泄露）");
  // 教师侧对照用的是「同时任教 A、B 两班」的账号：teacherA 只任教 A 班，
  // 请求含 examL2 会先在 validateExamIdsAccess 处 403，测不到参与收敛这条口径。
  const teacherBoth = await users.createUser({ username: "t-both", password: "pass-1234", name: "跨班教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学" });
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherBoth.id, classA);
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherBoth.id, classB);
  const tokenBoth = (await authService.login("t-both", "pass-1234")).token!;
  const ladMixedTeacher = await get(`/api/ladder/cross-exam?mode=selected&examIds=${examA},${examL2}`, tokenBoth);
  ok(ladMixedTeacher.status === 200 && hasLadderNumber(ladMixedTeacher.body, "9004"),
    `教师侧不受参与收敛影响，仍能读到完整榜单（实际 ${ladMixedTeacher.status} ${ladMixedTeacher.body?.message ?? ""}）`);

  // CR7 ②：日期模式（week）没有调用者给定的考试集合，原先直接放行
  const ladWeek = await get(`/api/ladder/cross-exam?mode=week&startDate=2026-08-25&endDate=2026-09-07`, tokenS1);
  ok(ladWeek.status === 200, `学生读取日期包天梯成功（实际 ${ladWeek.status} ${ladWeek.body?.message ?? ""}）`);
  ok(hasLadderNumber(ladWeek.body, "9001"), "日期包内本人参加的场次照常聚合");
  ok(!hasLadderNumber(ladWeek.body, "9004"), "日期包内本人未参加的场次不再进榜");

  // CR10：调班后，冻结名单里的历史应考者必须还能被保留（否则「剔除缺考者」这条唯一出路被拦死）
  db.prepare("INSERT OR IGNORE INTO exam_participants (exam_id, student_id, source) VALUES (?, ?, 'roster')").run(examA, sids["9001"]);
  db.prepare("INSERT OR IGNORE INTO exam_participants (exam_id, student_id, source) VALUES (?, ?, 'roster')").run(examA, sids["9002"]);
  db.prepare("DELETE FROM class_students WHERE student_id = ?").run(sids["9001"]);
  const cr10KeepFrozen = await send(`/api/exams/${examA}/participants`, "PUT", tokenA, { studentIds: [sids["9001"], sids["9002"]] });
  ok(cr10KeepFrozen.status === 200, `调班后仍可保留冻结名单里的历史应考者（实际 ${cr10KeepFrozen.status} ${cr10KeepFrozen.body?.message ?? ""}）`);
  const cr10RejectNew = await send(`/api/exams/${examA}/participants`, "PUT", tokenA, { studentIds: [sids["9001"], sids["9003"]] });
  ok(cr10RejectNew.status === 403 && cr10RejectNew.body?.code === "PARTICIPANT_OUT_OF_SCOPE",
    `冻结名单不放宽 R29：新塞入的范围外学生仍被 403（实际 ${cr10RejectNew.status}）`);
  db.prepare("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)").run(classA, sids["9001"]);
  await send(`/api/exams/${examA}/participants`, "DELETE", tokenA);

  // CR12：拒绝越权时只回显调用者自己给的标识，不得把范围外学生的姓名拼进消息
  const cr12Labels = String(cr10RejectNew.body?.message ?? "");
  ok(!cr12Labels.includes("学生9003"), `403 消息不含范围外学生姓名（实际 ${cr12Labels}）`);
  ok(cr12Labels.includes(String(sids["9003"])), "403 消息仍回显调用者提交过的学生 ID，够定位问题");
  const cr12ByNumber = await send(`/api/exams/${examA}/participants`, "PUT", tokenA, { studentNumbers: ["9001", "9003"] });
  ok(cr12ByNumber.status === 403 && !String(cr12ByNumber.body?.message ?? "").includes("学生9003")
    && String(cr12ByNumber.body?.message ?? "").includes("9003"),
    `学号入口同样只回显请求里的学号（实际 ${JSON.stringify(cr12ByNumber.body?.message ?? "")}）`);

  // CR11：只读教师（can_view_scores=1 / can_view_students=1 / can_grade=0）不是「题块级受限」
  const teacherView = await users.createUser({ username: "t-view", password: "pass-1234", name: "只读教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学" });
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherView.id, classA);
  const tokenV = (await authService.login("t-view", "pass-1234")).token!;
  matrix(teacherView.id, { class_id: classA, can_grade: 0 });
  const cr11ReadOnly = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenV);
  ok(cr11ReadOnly.status === 200, `只读教师读取整卷成绩详情成功（实际 ${cr11ReadOnly.status} ${cr11ReadOnly.body?.message ?? ""}）`);
  clearMatrix(teacherView.id);
  matrix(teacherView.id, { class_id: classA, can_grade: 0, can_view_scores: 0 });
  const cr11NoView = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenV);
  // 拒绝理由必须落在「查看权限」上：can_view_scores=0 先在 getVisibleExamIds 的矩阵过滤里
  // 把考试移出可见集合（requireExamAccess 报「无权访问此考试」），到不了路由上的查看门，
  // 两道门是同一条口径。反过来，若理由变成「题块」就说明 CR11 的放宽被写坏了。
  ok(cr11NoView.status === 403 && !String(cr11NoView.body?.message ?? "").includes("题块"),
    `关掉 can_view_scores 后仍被拒（读权限缺失才是 403 的理由，实际 ${cr11NoView.status} ${cr11NoView.body?.message ?? ""}）`);
  clearMatrix(teacherView.id);
  const cr11NoMatrix = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenV);
  ok(cr11NoMatrix.status === 200, `未配置矩阵的教师保持旧部署兼容放行（实际 ${cr11NoMatrix.status}）`);
  matrix(teacherA.id, { class_id: classA, block_id: "B1", can_grade: 1 });
  const cr11BlockScoped = await get(`/api/exams/${examA}/student/${sids["9001"]}/scores`, tokenA);
  ok(cr11BlockScoped.status === 403, `确实只有题块级阅卷授权的教师仍被拦在整卷详情外（实际 ${cr11BlockScoped.status}）`);
  clearMatrix(teacherA.id);

  console.log("\n== R47 争议复评按人去重，不叠加票数 ==");
  const { submitReviewCropScores } = await import("../src/server/services/ReviewService");
  db.prepare(
    `INSERT INTO block_grading_config (exam_id, block_id, dispute_threshold, rounding, review_mode, auto_reassign_no_arb, scoring_mode)
     VALUES (?, 'B2', 1, 'none', 2, 0, 'per_question')`
  ).run(examA);
  const cropB2 = await claimSpecificPaper(examA, "B2", "pc-b2-9001", teacherA.id);
  const firstRound = await submitReviewCropScores({
    examId: examA, cropId: cropB2.id, userId: teacherA.id,
    scores: [{ questionNumber: 22, scoreType: "subjective", score: 14 }]
  });
  ok(firstRound.ok === true && firstRound.status === "pending", `首评后等待二评（实际 ${firstRound.status}）`);
  await claimSpecificPaper(examA, "B2", "pc-b2-9001", teacherB.id);
  const secondRound = await submitReviewCropScores({
    examId: examA, cropId: cropB2.id, userId: teacherB.id,
    scores: [{ questionNumber: 22, scoreType: "subjective", score: 3 }]
  });
  ok(secondRound.disputed === true && secondRound.finalScore === null, "两评分差超阈值 → 判为争议，不落正式分");
  // 争议卷回退给原老师复评（此处以管理员通道提交，等价于自动回退后的原教师）：
  // 修复前 [14,3,14] 会被当成三票、按「取接近分平均」把争议判成 14 分。
  const reReview = await submitReviewCropScores({
    examId: examA, cropId: cropB2.id, userId: teacherA.id, isAdmin: true,
    scores: [{ questionNumber: 22, scoreType: "subjective", score: 14 }]
  });
  ok(reReview.disputed === true && reReview.finalScore === null,
    `原老师复评不把自己的票变成两票（实际 disputed=${reReview.disputed}, finalScore=${reReview.finalScore}）`);
  const disputedRow = db.prepare("SELECT final_score, status FROM answer_block_crops WHERE id = ?").get(cropB2.id) as { final_score: number | null; status: string };
  ok(disputedRow.final_score === null && disputedRow.status === "disputed", "争议卷仍留在争议池，未被重复计票改判为已阅");
  const authoritativeRow = db.prepare(
    "SELECT score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = 22 AND block_id = 'B2'"
  ).get(examA, sids["9001"]) as { score: number };
  ok(Number(authoritativeRow.score) === 15, "争议未决期间不写入逐题正式分");

  console.log("\n== PR #312 CR3/CR4/CR5 扫描接口的考试与题块范围 ==");
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const { buildLayout } = await import("../src/shared/layout");
  const scanCardId = "PERMSCAN001";
  db.prepare(
    `INSERT INTO answer_cards (id, title, subject, subject_label, exam_date, paper_size, orientation, student_fields, student_number_digits, sided, layout_version, created_by)
     VALUES (?, '扫描范围卡', 'math', '数学', '2026-09-01', 'A4', 'portrait', '{}', 4, 'single', 1, ?)`
  ).run(scanCardId, adminId);
  for (const [block, question, order] of [["B1", 21, 0], ["B2", 22, 1]] as Array<[string, number, number]>) {
    db.prepare("INSERT INTO subjective_blocks (id, card_id, sort_order, block_kind, title, title_locked) VALUES (?, ?, ?, 'answer', ?, 0)")
      .run(block, scanCardId, order, `${block} 题块`);
    db.prepare(
      `INSERT INTO subjective_questions (id, block_id, number, score, style, kind, min_height_mm, line_grid_enabled, line_spacing_mm, sort_order)
       VALUES (?, ?, ?, 20, 'manual_score_grid', 'plain_box', 200, 0, 8, 0)`
    ).run(`q-${block}`, block, question);
  }
  const scanCard = await new CardRepository().findById(scanCardId);
  ok(Boolean(scanCard), "夹具自校验：扫描范围卡可读（含两个题块）");
  const scanLayout = buildLayout(scanCard!);
  const pageOfBlock = new Map<string, number>();
  for (const page of scanLayout.pages) for (const b of page.blocks) pageOfBlock.set(b.blockId, page.pageNumber);
  const [pageB1, pageB2] = [pageOfBlock.get("B1") ?? 0, pageOfBlock.get("B2") ?? 0];
  ok(pageB1 > 0 && pageB2 > 0 && pageB1 !== pageB2,
    `夹具自校验：两个题块分处不同排版页（实际 ${pageB1} / ${pageB2}，共 ${scanLayout.pages.length} 页）`);

  const { dataDir: appDataDir } = await import("../src/apps/answer-card/server/storage");
  scanImageDir = path.join(appDataDir, "verify-permission-scope-images");
  mkdirSync(scanImageDir, { recursive: true });

  const examScan = makeExam("扫描范围考", { classId: classA, subject: "数学", createdBy: adminId, published: true, card: scanCardId });
  const scanSession = "perm-scan-session";
  db.prepare("INSERT INTO twain_scan_sessions (id, card_id, name, status, identity_mode, page_count) VALUES (?, ?, '范围验收', 'completed', 'strict', 2)")
    .run(scanSession, scanCardId);
  for (const [rec, page] of [["rec-p1", pageB1], ["rec-p2", pageB2]] as Array<[string, number]>) {
    db.prepare(
      `INSERT INTO twain_scan_records (id, session_id, card_id, student_id, image_path, page_num, side, ocr_status, identity_json)
       VALUES (?, ?, ?, '9001', ?, ?, 'front', 'uploaded', '{}')`
    ).run(rec, scanSession, scanCardId, path.join(scanImageDir, `${rec}.png`), page);
    writeFileSync(path.join(scanImageDir, `${rec}.png`), "fake-image-for-preview");
    // 两条识别结果都同时含 B1/B2：即使在同一排版页上，他人题块也不该外发。
    db.prepare(
      `INSERT INTO twain_recognition_results (id, scan_record_id, objective_json, subjective_json, total_score, max_score, grade_status)
       VALUES (?, ?, ?, '[]', 35, 35, 'recognized')`
    ).run(`rr-${rec}`, rec, JSON.stringify([
      { blockId: "B1", questionNumber: 21, score: 20 },
      { blockId: "B2", questionNumber: 22, score: 15 }
    ]));
  }
  // 原卷预览按本场考试的回执圈定页面，不能只凭 card_id + student_id。
  db.prepare(
    `INSERT INTO scanner_submissions (exam_id, session_id, group_id, student_number, state, pages_json)
     VALUES (?, ?, '0', '9001', 'saved', ?)`
  ).run(examScan, scanSession, JSON.stringify([{ recordId: "rec-p1" }, { recordId: "rec-p2" }]));

  // 同一张卡、同一名学生、另一场考试也扫过：预览必须只返回各自考试的回执页面。
  const examScanB = makeExam("扫描范围考B", { classId: classA, subject: "数学", createdBy: adminId, published: true, card: scanCardId });
  const scanSessionB = "perm-scan-session-b";
  db.prepare("INSERT INTO twain_scan_sessions (id, card_id, name, status, identity_mode, page_count) VALUES (?, ?, '范围验收B', 'completed', 'strict', 1)")
    .run(scanSessionB, scanCardId);
  db.prepare(
    `INSERT INTO twain_scan_records (id, session_id, card_id, student_id, image_path, page_num, side, ocr_status, identity_json)
     VALUES ('rec-p3', ?, ?, '9001', ?, 1, 'front', 'uploaded', '{}')`
  ).run(scanSessionB, scanCardId, path.join(scanImageDir, "rec-p3.png"));
  writeFileSync(path.join(scanImageDir, "rec-p3.png"), "fake-image-for-preview-b");
  db.prepare(
    `INSERT INTO scanner_submissions (exam_id, session_id, group_id, student_number, state, pages_json)
     VALUES (?, ?, '0', '9001', 'saved', ?)`
  ).run(examScanB, scanSessionB, JSON.stringify([{ recordId: "rec-p3" }]));

  // CR3：只带 cardId / sessionId 的列表与进度端点，此前完全绕开考试范围。
  const foreignSessions = await get(`/api/scanner/sessions/${scanCardId}`, tokenB);
  ok(foreignSessions.status === 403, `范围外教师按卡号读会话列表被 403（实际 ${foreignSessions.status}）`);
  const foreignScans = await get(`/api/scanner/card/${scanCardId}/scans`, tokenB);
  ok(foreignScans.status === 403 && !JSON.stringify(foreignScans.body).includes("9001"),
    `范围外教师按卡号读扫描列表被 403，学号与总分不落进响应体（实际 ${JSON.stringify(foreignScans.body).slice(0, 80)}）`);
  const foreignProgress = await get(`/api/scanner/progress/${scanSession}`, tokenB);
  ok(foreignProgress.status === 403, `范围外教师订阅扫描进度流被 403（实际 ${foreignProgress.status}）`);
  const foreignRecord = await get(`/api/scanner/record/rec-p1`, tokenB);
  ok(foreignRecord.status === 403, "同一记录在详情端点上同样被拒（列表与详情口径一致）");
  const foreignPreview = await get(`/api/scanner/exam/${examScan}/student/${sids["9001"]}/scans`, tokenB);
  ok(foreignPreview.status === 403, `范围外教师读评分表原卷预览被 403（实际 ${foreignPreview.status}）`);
  const foreignImage = await get(`/api/scanner/grading-image/${scanCardId}/x.png`, tokenB);
  ok(foreignImage.status === 403, `阅卷上传目录的图片读取按答题卡范围收口（实际 ${foreignImage.status}）`);
  const ownPreview = await get(`/api/scanner/exam/${examScan}/student/${sids["9001"]}/scans`, tokenA);
  ok(ownPreview.status === 200, "整卷授权的本场教师仍能正常预览");
  const ownPreviewPages = (ownPreview.body as { pages?: Array<{ recordId?: string; imageUrl?: string }> }).pages ?? [];
  ok(ownPreviewPages.length === 2 && ownPreviewPages.every(page => page.imageUrl?.startsWith("/api/scanner/scan-image/")),
    `评分表预览读取扫描端原卷（实际 ${JSON.stringify(ownPreviewPages).slice(0, 120)}）`);
  ok(!ownPreviewPages.some(page => page.recordId === "rec-p3"),
    "同卡另一场考试的扫描页不能混进本场预览");
  // 预览里给出的地址必须真的能取到图：讲师端 <img> 走 cookie 认证，接口 200 但图片 403 同样是白屏。
  const ownPreviewImage = await get(ownPreviewPages[0]?.imageUrl ?? "", tokenA);
  ok(ownPreviewImage.status === 200, `本场教师按预览返回的地址能读到原卷图片（实际 ${ownPreviewImage.status}）`);
  const foreignPreviewImage = await get(ownPreviewPages[0]?.imageUrl ?? "", tokenB);
  ok(foreignPreviewImage.status === 403, `范围外教师读同一张原卷图片被 403（实际 ${foreignPreviewImage.status}）`);
  const previewB = await get(`/api/scanner/exam/${examScanB}/student/${sids["9001"]}/scans`, tokenA);
  const previewBPages = (previewB.body as { pages?: Array<{ recordId?: string }> }).pages ?? [];
  ok(previewB.status === 200 && previewBPages.length === 1 && previewBPages[0]?.recordId === "rec-p3",
    `另一场考试只返回自己回执里的原卷（实际 ${JSON.stringify(previewBPages).slice(0, 120)}）`);
  // 清掉第二场考试，避免影响后面“卡只被归档考试引用”等范围断言。
  db.prepare("DELETE FROM scanner_submissions WHERE exam_id = ?").run(examScanB);
  db.prepare("DELETE FROM twain_scan_records WHERE id = 'rec-p3'").run();
  db.prepare("DELETE FROM twain_scan_sessions WHERE id = ?").run(scanSessionB);
  db.prepare("DELETE FROM exams WHERE id = ?").run(examScanB);

  // 评审 B1：`/api/cards/:cardId/grading/preview/:fileName` 与扫描端的 grading-image
  // 读的是同一个物理目录（`recognition/uploads/<cardId>/`），CR3 的收口却只挂在扫描端那一侧。
  const previewDir = path.join(appDataDir, "recognition", "uploads", scanCardId);
  mkdirSync(previewDir, { recursive: true });
  const previewFile = path.join(previewDir, "b1-page.png");
  writeFileSync(previewFile, "same-directory-as-scanner-grading-image");
  const ownCardsPreview = await get(`/api/cards/${scanCardId}/grading/preview/b1-page.png`, tokenA);
  ok(ownCardsPreview.status === 200, `整卷授权教师走 cards 路径读原卷预览正常（实际 ${ownCardsPreview.status}）`);
  const foreignCardsPreview = await get(`/api/cards/${scanCardId}/grading/preview/b1-page.png`, tokenB);
  ok(foreignCardsPreview.status === 403, `范围外教师走 cards 路径读同一张图同样 403（同级路由不再是收口的绕道，实际 ${foreignCardsPreview.status}）`);

  // PR #373：upload-payload 须带齐持久化切块；题块范围账号不得复用部分页缓存（404），GET /record 仍按块过滤。
  const { cardFingerprint } = await import("../src/shared/cardVersion");
  const { parseQuestionNumbersFromDb } = await import("../src/apps/answer-card/server/scanner/scan-upload-payload");
  ok(
    parseQuestionNumbersFromDb('["21","22"]')?.join(",") === "21,22",
    "upload-payload 切块题号：SQLite 文本 JSON 可解析",
  );
  ok(
    parseQuestionNumbersFromDb([21, 22])?.join(",") === "21,22",
    "upload-payload 切块题号：MariaDB 已解码数组可解析",
  );
  const scanCardFp = cardFingerprint(scanCard!);
  const { storeImportUploadPayload } = await import("../src/apps/answer-card/server/import-upload-payload");
  const importPayloadUrl = await storeImportUploadPayload(scanCardId, scanCardFp, previewFile,
    { status: "ok", questions: [], subjectiveQuestions: [], studentId: { status: "ok", value: "91001" } });
  ok((await get(importPayloadUrl, tokenA)).status === 200, "整卷教师可以读取导入上传缓存");
  ok((await get(importPayloadUrl, tokenB)).status === 403, "范围外教师不能读取导入上传缓存");

  const uploadGeom = {
    imageWidth: 100, imageHeight: 100,
    imageToLayout: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    layoutToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };
  const uploadLayoutJson = JSON.stringify(scanLayout.pages.find(p => p.pageNumber === pageB1));
  const uploadRecognitionJson = JSON.stringify({
    status: "ok",
    pageNumber: pageB1,
    geometry: uploadGeom,
    studentId: { status: "ok", value: "9001" },
    questions: [],
    subjectiveQuestions: [
      { blockId: "B1", questionId: "q-B1", questionNumber: 21, score: 20, maxScore: 20, status: "ok", confidence: 1, validCells: [], invalidCells: [] },
    ],
  });
  db.prepare(
    `INSERT OR REPLACE INTO scan_correction_pages (source_type, source_id, card_version, layout_json, recognition_json, revision)
     VALUES ('twain_scan_record', 'rec-p1', ?, ?, ?, 0)`
  ).run(scanCardFp, uploadLayoutJson, uploadRecognitionJson);
  const uploadCorrectionRevision = Number((db.prepare(
    "SELECT revision FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
  ).get() as { revision: number }).revision);
  const uploadCropDir = path.join(process.env.ANSWER_CARD_DATA_DIR!, "recognition", "crops");
  const uploadCropRectJson = JSON.stringify({ x: 0, y: 0, width: 10, height: 10 });
  mkdirSync(uploadCropDir, { recursive: true });
  const { expectedCropSegmentsForLayoutPage } = await import("../src/apps/answer-card/server/scanner/scan-upload-payload");
  const uploadSegmentMeta = new Map<string, { segmentIndex: number; questionKey: string; pageNumber: number }>();
  for (const page of scanLayout.pages) {
    for (const s of expectedCropSegmentsForLayoutPage(page)) {
      uploadSegmentMeta.set(s.blockId, { segmentIndex: s.segmentIndex, questionKey: s.questionKey, pageNumber: s.pageNumber });
    }
  }
  {
    const metaB1 = uploadSegmentMeta.get("B1");
    if (!metaB1) throw new Error("upload-payload 夹具：无法在布局页上解析 B1 切块元数据");
    const cropPathB1 = path.join(uploadCropDir, "rec-p1-B1.png");
    writeFileSync(cropPathB1, "crop-B1");
    db.prepare(
      `INSERT OR REPLACE INTO answer_block_crops
       (id, card_id, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, correction_revision)
       VALUES ('upload-crop-B1', ?, 'twain_scan_record', 'rec-p1', 'B1', 'subjective', ?, ?, ?, ?, ?, 10, 10, 300, ?)`
    ).run(scanCardId, metaB1.pageNumber, metaB1.segmentIndex, metaB1.questionKey, uploadCropRectJson, cropPathB1, uploadCorrectionRevision);
  }
  const wholeUploadPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  const wholeCrops = (wholeUploadPayload.body as { cropImages?: Array<{ blockId: string }> })?.cropImages ?? [];
  ok(wholeUploadPayload.status === 200 && wholeCrops.length === 1 && wholeCrops[0]?.blockId === "B1",
    `整卷授权教师 upload-payload 返回本页完整切块（实际 ${wholeUploadPayload.status} / ${wholeCrops.length}）`);
  db.prepare("DELETE FROM answer_block_crops WHERE id = 'upload-crop-B1'").run();
  rmSync(path.join(uploadCropDir, "rec-p1-B1.png"), { force: true });
  const missingCropPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  ok(missingCropPayload.status === 404,
    `切块不齐时 upload-payload 按缓存未命中返回 404（实际 ${missingCropPayload.status}）`);
  const metaB1Restore = uploadSegmentMeta.get("B1")!;
  writeFileSync(path.join(uploadCropDir, "rec-p1-B1.png"), "crop-B1");
  db.prepare(
    `INSERT OR REPLACE INTO answer_block_crops
     (id, card_id, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, correction_revision)
     VALUES ('upload-crop-B1', ?, 'twain_scan_record', 'rec-p1', 'B1', 'subjective', ?, ?, ?, ?, ?, 10, 10, 300, ?)`
  ).run(scanCardId, metaB1Restore.pageNumber, metaB1Restore.segmentIndex, metaB1Restore.questionKey, uploadCropRectJson, path.join(uploadCropDir, "rec-p1-B1.png"), uploadCorrectionRevision);

  {
    const dupPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(
      dupPayload.status === 200 && Array.isArray((dupPayload.body as { cropImages?: unknown }).cropImages)
        && (dupPayload.body as { cropImages: unknown[] }).cropImages.length === 1,
      `本页期望切段齐全时 upload-payload 命中缓存（实际 ${dupPayload.status}）`,
    );
    // 库表对 (source, record, block, page, segment_index) 有唯一约束，无法用第二行模拟「同段重复」；
    // 走错题号并集（一道切段写成两题题号）会偏离期望段落键 → 须未命中。
    db.prepare("UPDATE answer_block_crops SET question_numbers = ? WHERE id = 'upload-crop-B1'").run('["21","99"]');
    const wrongQuestionKeyPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(wrongQuestionKeyPayload.status === 404,
      `题号集合与版式切段不一致时 upload-payload 按整页未命中处理（实际 ${wrongQuestionKeyPayload.status}）`);
    db.prepare("UPDATE answer_block_crops SET question_numbers = ? WHERE id = 'upload-crop-B1'").run(metaB1Restore.questionKey);
    const afterRestoreKey = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(afterRestoreKey.status === 200, `恢复正确题号后缓存再次命中（实际 ${afterRestoreKey.status}）`);
  }
  {
    const mismatchedRecognition = JSON.parse(uploadRecognitionJson) as {
      studentId?: { status: string; value: string };
    };
    mismatchedRecognition.studentId = { status: "ok", value: "9999" };
    db.prepare(
      "UPDATE scan_correction_pages SET recognition_json=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
    ).run(JSON.stringify(mismatchedRecognition));
    const studentMismatchPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(
      studentMismatchPayload.status === 404,
      `扫描主行学号与订正快照学号不一致时 upload-payload 按未命中处理（实际 ${studentMismatchPayload.status}）`,
    );
    db.prepare(
      "UPDATE scan_correction_pages SET recognition_json=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
    ).run(uploadRecognitionJson);
    const studentAlignedPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(
      studentAlignedPayload.status === 200
        && (studentAlignedPayload.body as { studentId?: { value?: string } })?.studentId?.value === "9001",
      `学号与快照对齐后 upload-payload 恢复命中（实际 ${studentAlignedPayload.status}）`,
    );
  }
  {
    const bumpedRecognition = JSON.parse(uploadRecognitionJson) as {
      subjectiveQuestions: Array<{ blockId?: string; score?: number }>;
    };
    const b1 = bumpedRecognition.subjectiveQuestions.find(q => q.blockId === "B1");
    if (b1) b1.score = 18;
    db.prepare(
      "UPDATE scan_correction_pages SET recognition_json=?, revision=revision+1 WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
    ).run(JSON.stringify(bumpedRecognition));
    const splitSnapshotPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(
      splitSnapshotPayload.status === 404,
      `订正 revision 已升而切块仍绑旧 revision 时 upload-payload 不得命中（实际 ${splitSnapshotPayload.status}）`,
    );
    const alignedRevision = Number((db.prepare(
      "SELECT revision FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
    ).get() as { revision: number }).revision);
    db.prepare("UPDATE answer_block_crops SET correction_revision=? WHERE id='upload-crop-B1'").run(alignedRevision);
    const repairedPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
    ok(
      repairedPayload.status === 200
        && (repairedPayload.body as { subjectiveQuestions?: Array<{ score?: number }> })?.subjectiveQuestions?.[0]?.score === 18,
      `切块 revision 与快照对齐后 upload-payload 恢复命中（实际 ${repairedPayload.status}）`,
    );
    db.prepare(
      "UPDATE scan_correction_pages SET recognition_json=?, revision=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'"
    ).run(uploadRecognitionJson, uploadCorrectionRevision);
    db.prepare("UPDATE answer_block_crops SET correction_revision=? WHERE id='upload-crop-B1'").run(uploadCorrectionRevision);
  }

  // CR5：题块教师只能读到含本人题块的排版页，同页他人题块与整卷总分一并剔除。
  matrix(teacherA.id, { class_id: classA, block_id: "B1" });
  const scopedForeignPage = await get(`/api/scanner/record/rec-p2`, tokenA);
  ok(scopedForeignPage.status === 403, `题块教师读取他人题块所在页被 403（实际 ${scopedForeignPage.status}）`);
  const scopedOwnPage = await get(`/api/scanner/record/rec-p1`, tokenA);
  const ownObjective = String(scopedOwnPage.body?.recognition?.objective_json ?? "");
  ok(scopedOwnPage.status === 200 && ownObjective.includes("B1") && !ownObjective.includes("B2"),
    `本人页上他人题块的识别结果被剔除（实际 ${ownObjective.slice(0, 90)}）`);
  ok(scopedOwnPage.body?.recognition?.total_score === null && scopedOwnPage.body?.recognition?.max_score === null,
    "整卷总分不再随识别结果外发");
  const scopedUploadPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  ok(scopedUploadPayload.status === 404,
    `题块教师 upload-payload 不得返回部分页缓存（须 404 迫使本机整页重识别，实际 ${scopedUploadPayload.status}）`);
  clearMatrix(teacherA.id);
  // PR #373：复用的识别结果会直接变成正式成绩，只能读已提交的那一份。
  // SQLite 是一条连接，BEGIN..COMMIT 之间同连接的其它读看得到未提交行；本地模式必须
  // 把这份读排进扫描提交链，并在事务开着时按缓存未命中（404）退回扫描端重新识别。
  const uncommittedRecognition = (() => {
    const parsed = JSON.parse(uploadRecognitionJson) as { subjectiveQuestions: Array<{ blockId?: string; score?: number }> };
    const own = parsed.subjectiveQuestions.find(q => q.blockId === "B1");
    if (own) own.score = 19;
    return JSON.stringify(parsed);
  })();
  db.prepare("BEGIN").run();
  db.prepare("UPDATE scan_correction_pages SET recognition_json=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'").run(uncommittedRecognition);
  const duringTxPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  db.prepare("ROLLBACK").run();
  ok(duringTxPayload.status === 404,
    `订正事务尚未提交时 upload-payload 不外发未提交标记（实际 ${duringTxPayload.status}）`);
  const afterTxPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  ok(afterTxPayload.status === 200 && !JSON.stringify(afterTxPayload.body).includes('"score":19'),
    `回滚后同一请求只读回已提交结果（实际 ${afterTxPayload.status}）`);
  // 答题卡版本变了：快照里的坐标、题号与切块都属旧版卡，不能当现行版的识别结果外发。
  const storedPageVersion = (db.prepare(
    "SELECT card_version AS v FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id='rec-p1'").get() as { v: string | null }).v;
  db.prepare("UPDATE scan_correction_pages SET card_version=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'").run("f".repeat(24));
  const staleVersionPayload = await get(`/api/scanner/record/rec-p1/upload-payload`, tokenA);
  db.prepare("UPDATE scan_correction_pages SET card_version=? WHERE source_type='twain_scan_record' AND source_id='rec-p1'").run(storedPageVersion);
  ok(staleVersionPayload.status === 404,
    `答题卡版本与快照不一致时 upload-payload 按未命中处理（实际 ${staleVersionPayload.status}）`);

  matrix(teacherA.id, { class_id: classA, block_id: "B1" });
  const scopedSessionView = await get(`/api/scanner/scan/${scanSession}`, tokenA);
  const listedRecords = (scopedSessionView.body?.records ?? []).map((r: { id: string }) => r.id);
  ok(scopedSessionView.status === 200 && listedRecords.length === 1 && listedRecords[0] === "rec-p1",
    `会话详情只列出本人题块所在页（实际 ${JSON.stringify(listedRecords)}）`);
  const scopedCardList = await get(`/api/scanner/card/${scanCardId}/scans`, tokenA);
  ok(Array.isArray(scopedCardList.body) && scopedCardList.body.length === 1
    && scopedCardList.body[0]?.recognition?.totalScore === null,
    `扫描列表按排版页收口且不含整卷分（实际 ${JSON.stringify(scopedCardList.body).slice(0, 120)}）`);
  // 扫描端的整卷聚合入口（会话结果）：返回全卷识别结果与总分，题块级账号没有可读子集。
  const scopedSessionResults = await get(`/api/scanner/session/${scanSession}/results`, tokenA);
  ok(scopedSessionResults.status === 403,
    `题块教师读取整卷会话结果被 403（扫描端点是整卷操作面，实际 ${scopedSessionResults.status}）`);
  // 评审 B1：题块级教师改走 cards 那条同级路径也读不到整卷原图——两边同一口径
  const scopedCardsPreview = await get(`/api/cards/${scanCardId}/grading/preview/b1-page.png`, tokenA);
  ok(scopedCardsPreview.status === 403,
    `题块级教师走 cards 路径读整卷原图同样 403（grading-image 的收口不再有绕道，实际 ${scopedCardsPreview.status}）`);
  const blockedImport = await get(importPayloadUrl, tokenA);
  ok(blockedImport.status === 404 && !JSON.stringify(blockedImport.body).includes("91001"),
    `题块教师的导入缓存按未命中返回，上传才能退回本机识别（实际 ${blockedImport.status} ${JSON.stringify(blockedImport.body).slice(0, 80)}）`);
  rmSync(`${previewFile}.upload.json`, { force: true });
  rmSync(previewFile, { force: true });
  clearMatrix(teacherA.id);
  const wholePaperResults = await get(`/api/scanner/session/${scanSession}/results`, tokenA);
  ok(wholePaperResults.status !== 403,
    `整卷授权教师未被范围校验误拦（放行到业务层，实际 ${wholePaperResults.status}）`);

  // CR4：卡上唯一考试被软删除后，不得退化成「未绑定考试」而直接放行。
  db.prepare("INSERT INTO exam_archives (exam_id, is_deleted, deleted_at) VALUES (?, 1, CURRENT_TIMESTAMP)").run(examScan);
  const archivedCardList = await get(`/api/scanner/card/${scanCardId}/scans`, tokenA);
  ok(archivedCardList.status === 404, `考试归档后按卡号读扫描列表返回 404 而非放行（实际 ${archivedCardList.status}）`);
  const archivedRecord = await get(`/api/scanner/record/rec-p1`, tokenA);
  ok(archivedRecord.status === 404, `考试归档后按记录 ID 读原卷同样 404（实际 ${archivedRecord.status}）`);
  db.prepare("DELETE FROM exam_archives WHERE exam_id = ?").run(examScan);

  console.log("\n== PR #312 CR1/CR6/CR9 试卷池的复核轮次与读取范围 ==");
  const { isClaimableForAssignedSet } = await import("../src/server/services/ReviewPoolService");
  // 双评的第二评人：同一场、同一题块、同一班，但逐生切片与 teacherA 互不重叠（A=9001 / D=9003）。
  // 修复前复核轮次仍按切片过滤 → 首评人被评分历史挡住、其他人被切片挡住，第二评永远无人可领。
  const teacherD = await users.createUser({ username: "t-second", password: "pass-1234", name: "同题块二评教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学" });
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherD.id, classA);
  db.prepare("INSERT INTO review_assignments (exam_id, block_id, teacher_id, student_count, assigned_student_ids) VALUES (?, 'B1', ?, 1, ?)")
    .run(examA, teacherD.id, JSON.stringify([sids["9003"]]));
  // 无人被分配到的学生卷子：既不该被自动领取，也不该出现在任何人的清单与原图里
  db.prepare(
    `INSERT INTO answer_block_crops (id, card_id, exam_id, student_id, student_number, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, status, review_round)
     VALUES ('pc-b1-9002', ?, ?, ?, 'S5', 'test', 'rec-pc-b1-9002', 'B1', 'subjective', 1, 0, '[21]', '{}', '', 0, 0, 300, 'ready', 0)`
  ).run(cardId, examA, sids["9002"]);
  // 9003 的 B1 小题满分行：夹具只给它建过 student_scores，逐题判分范围按 question_scores 取值
  db.prepare("INSERT INTO question_scores (exam_id, student_id, question_number, score, max_score, score_type, block_id) VALUES (?,?,?,?,?,'subjective','B1')")
    .run(examA, sids["9003"], 21, 20, 20);
  const cropImageFile = path.join(tmpDir, "crop-image.png");
  writeFileSync(cropImageFile, "not-a-real-png");
  db.prepare("UPDATE answer_block_crops SET image_path = ? WHERE id LIKE 'pc-b1-%' OR id = 'pc-b2-9001'").run(cropImageFile);
  db.prepare(
    `INSERT INTO block_grading_config (exam_id, block_id, dispute_threshold, rounding, review_mode, auto_reassign_no_arb, scoring_mode)
     VALUES (?, 'B1', 1, 'none', 2, 0, 'per_question')`
  ).run(examA);

  const cropA1 = await claimSpecificPaper(examA, "B1", "pc-b1-9001", teacherA.id);
  ok(cropA1.id === "pc-b1-9001" && cropA1.claimedBy === teacherA.id, "首评教师领取自己切片内的卷子");
  const cr1First = await submitReviewCropScores({
    examId: examA, cropId: "pc-b1-9001", userId: teacherA.id,
    scores: [{ questionNumber: 21, scoreType: "subjective", score: 12 }]
  });
  ok(cr1First.ok === true && cr1First.status === "pending", `首评后卷子回到池中等待第二评（实际 ${cr1First.status}）`);
  await assert.rejects(
    () => claimSpecificPaper(examA, "B1", "pc-b1-9001", teacherA.id),
    (err: unknown) => err instanceof ReviewPoolError && err.message.includes("已批阅过"),
    "同一人不重复评同一份卷子（复核轮次也不例外）"
  );
  ok(
    isClaimableForAssignedSet({ studentId: sids["9001"], status: "ready", reviewRound: 0 }, new Set([sids["9003"]])) === false
    && isClaimableForAssignedSet({ studentId: sids["9001"], status: "pending", reviewRound: 1 }, new Set([sids["9003"]])) === true
    && isClaimableForAssignedSet({ studentId: sids["9001"], status: "ready", reviewRound: 0 }, null) === true,
    "放行只针对离开首评队列的卷子：切片外首评仍拒、待复核放行、整块可阅不受限"
  );
  // 切片内的首评优先：他人待复核的卷子按学号排在前头时，也不该挤掉本人未开评的首评工作量
  const autoOwnSlice = await claimNextPaper(examA, "B1", teacherD.id);
  ok(autoOwnSlice.id === "pc-b1-9003", `自动领取优先本人切片内的首评卷（实际 ${autoOwnSlice.id}）`);
  await assert.rejects(
    () => claimSpecificPaper(examA, "B1", "pc-b1-9002", teacherD.id),
    (err: unknown) => err instanceof ReviewPoolScopeError,
    "切片外且尚未首评的卷子依旧拒绝指定领取（放行不覆盖首评队列）"
  );

  // CR6：清单读取同样要过题块级正向授权
  const teacherC = await users.createUser({ username: "t-pe", password: "pass-1234", name: "同场非本题块教师", role_id: 2, teacher_role: "subject_teacher", subject: "数学" });
  db.prepare("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')").run(teacherC.id, classA);
  const tokenC = (await authService.login("t-pe", "pass-1234")).token!;
  const tokenD = (await authService.login("t-second", "pass-1234")).token!;
  const poolForeign = await get(`/api/review-pool/exams/${examA}/blocks/B1`, tokenC);
  ok(poolForeign.status === 403, `未分配本题块的教师读取试卷池清单被 403（实际 ${poolForeign.status}）`);
  ok(!JSON.stringify(poolForeign.body).includes(String(sids["9001"])), "越权清单不返回学生 ID");
  const poolIdsOf = async (token: string): Promise<string[]> =>
    ((await get(`/api/review-pool/exams/${examA}/blocks/B1`, token)).body?.data?.entries ?? [])
      .map((e: { id: string }) => e.id);
  const poolIds = await poolIdsOf(tokenA);
  ok(poolIds.includes("pc-b1-9001") && !poolIds.includes("pc-b1-9002") && !poolIds.includes("pc-b1-9003"),
    `首评人清单只含本人切片（实际 ${JSON.stringify(poolIds)}）`);
  const secondIds = await poolIdsOf(tokenD);
  ok(secondIds.includes("pc-b1-9003") && secondIds.includes("pc-b1-9001") && !secondIds.includes("pc-b1-9002"),
    `二评人清单同时含本人首评卷与跨切片待复核卷（实际 ${JSON.stringify(secondIds)}）`);

  // CR6：切块原图入口按 cropId 直连，此前只校验权限位，不校验考试与题块范围
  ok((await get(`/api/answer-block-crops/pc-b1-9001/image`, tokenA)).status === 200, "本人切片内的切块原图可读");
  const imgNoOwner = await get(`/api/answer-block-crops/pc-b1-9002/image`, tokenA);
  ok(imgNoOwner.status === 403, `无人被分配的首评切块原图不会被顺带读到（实际 ${imgNoOwner.status}）`);
  const imgForeignSlice = await get(`/api/answer-block-crops/pc-b1-9003/image`, tokenA);
  ok(imgForeignSlice.status === 403, `切片外仍待首评的切块原图被 403，即使已被他人领取（实际 ${imgForeignSlice.status}）`);
  ok((await get(`/api/answer-block-crops/pc-b1-9001/image`, tokenD)).status === 200,
    "跨切片但已离开首评队列的切块原图可读（与领取/清单同一谓词）");
  const imgForeignTeacher = await get(`/api/answer-block-crops/pc-b1-9001/image`, tokenC);
  ok(imgForeignTeacher.status === 403, `未分配本题块的教师按 cropId 直读原图被 403（实际 ${imgForeignTeacher.status}）`);
  ok((await get(`/api/answer-block-crops/pc-b1-9001/image`, tokenS1)).status === 200, "学生读取本人切块原图不受影响");
  ok((await get(`/api/answer-block-crops/pc-b2-9001/image`, tokenA)).status === 200,
    "该题块完全没有分配数据时按旧部署放行（兼容回退不误拦）");

  // 评审 B1：切块清单与阅卷溯源也要按逐生分配收口。
  // 两处此前只收到题块粒度（R03），于是同一题块被切成两半时，A 教师能从清单/溯源里
  // 读到 D 教师那半学生的姓名学号、每题得分与评审轨迹——只是点开原图才被 CR6 挡住。
  const cropListBody = async (token: string): Promise<string> =>
    JSON.stringify((await get(`/api/review/exams/${examA}/block-crops?blockId=B1`, token)).body ?? {});
  const aCropList = await cropListBody(tokenA);
  const dCropList = await cropListBody(tokenD);
  const cropIdsOf = (body: string): string[] => [...body.matchAll(/pc-b1-\d{4}/g)].map(m => String(m[0]));
  ok(cropIdsOf(aCropList).includes("pc-b1-9001") && !cropIdsOf(aCropList).includes("pc-b1-9003")
    && !cropIdsOf(aCropList).includes("pc-b1-9002"),
    `切块清单只列本人切片与已离开首评的卷子（实际 ${JSON.stringify([...new Set(cropIdsOf(aCropList))])}）`);
  ok(cropIdsOf(dCropList).includes("pc-b1-9003") && cropIdsOf(dCropList).includes("pc-b1-9001")
    && !cropIdsOf(dCropList).includes("pc-b1-9002"),
    `D 教师的清单含本人切片 + 跨切片待复核卷，不含无人开评的那份（实际 ${JSON.stringify([...new Set(cropIdsOf(dCropList))])}）`);
  // 按字段精确判定：响应体里新增的时间戳等数字会误伤裸子串匹配。
  const listRowsOf = (body: string): Array<{ studentId?: number; studentNumber?: string }> => {
    try { return (JSON.parse(body) as { rows?: Array<{ studentId?: number; studentNumber?: string }> }).rows ?? []; }
    catch { return []; }
  };
  ok(listRowsOf(aCropList).every((row) => Number(row.studentId) !== sids["9003"] && row.studentNumber !== `S${sids["9003"]}`),
    "A 教师的清单响应体里读不到 D 教师切片学生的学号与学生 ID（横向越权不再只是「看不见图」）");
  const traceA = await get(`/api/review/exams/${examA}/trace?blockId=B1`, tokenA);
  const traceAIds = [...new Set((traceA.body?.data ?? []).map((t: { cropId: string }) => String(t.cropId)))];
  ok(traceA.status === 200 && traceAIds.includes("pc-b1-9001") && !traceAIds.includes("pc-b1-9003")
    && !traceAIds.includes("pc-b1-9002"),
    `阅卷溯源同样按逐生切片收口（实际 ${JSON.stringify(traceAIds)}）`);
  ok((traceA.body?.data ?? []).every((row: { blockId?: string }) => row.blockId === "B1"),
    "溯源响应携带 blockId，前端按题块二次过滤不再把行全滤掉");
  const traceD = await get(`/api/review/exams/${examA}/trace?blockId=B1`, tokenD);
  const traceDIds = [...new Set((traceD.body?.data ?? []).map((t: { cropId: string }) => String(t.cropId)))];
  ok(traceDIds.includes("pc-b1-9003") && !traceDIds.includes("pc-b1-9002"),
    `D 教师看得到自己切片内的卷子，仍看不到无人开评的那份（实际 ${JSON.stringify(traceDIds)}）`);

  // CR1 全流程：跨切片承接第二评 → 首评人再承接另一份的第二评，双评走得完
  const crossClaim = await claimSpecificPaper(examA, "B1", "pc-b1-9001", teacherD.id);
  ok(crossClaim.claimedBy === teacherD.id && crossClaim.status === "pending",
    `切片外的教师领取待复核卷子成功（实际 claimedBy=${crossClaim.claimedBy}）`);
  const crossSubmit = await submitReviewCropScores({
    examId: examA, cropId: "pc-b1-9001", userId: teacherD.id,
    scores: [{ questionNumber: 21, scoreType: "subjective", score: 12 }]
  });
  ok(crossSubmit.ok === true && crossSubmit.status === "reviewed", `双评流程走通（实际 ${crossSubmit.status}）`);
  await submitReviewCropScores({
    examId: examA, cropId: "pc-b1-9003", userId: teacherD.id,
    scores: [{ questionNumber: 21, scoreType: "subjective", score: 15 }]
  });
  const autoCross = await claimNextPaper(examA, "B1", teacherA.id);
  ok(autoCross.id === "pc-b1-9003", `自动领取能拿到切片外的待复核卷（实际 ${autoCross.id}）`);
  const autoSubmit = await submitReviewCropScores({
    examId: examA, cropId: "pc-b1-9003", userId: teacherA.id,
    scores: [{ questionNumber: 21, scoreType: "subjective", score: 15 }]
  });
  ok(autoSubmit.ok === true && autoSubmit.status === "reviewed", `两份卷子都完成双评（实际 ${autoSubmit.status}）`);
  ok(
    db.prepare("SELECT 1 FROM answer_block_crops WHERE id = 'pc-b1-9002' AND claimed_by IS NOT NULL").get() === undefined,
    "无人被分配到的首评卷始终没有被切片外教师顺手领走"
  );

  // CR9：持有量预留的临界区预算与既有配额共用同一套三档设计
  ok(limits.CLAIM_LOCK_TIMEOUT_MS === 3000, "默认领取锁等待预算 3000 毫秒");
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS: "500" }).limits.claimLockTimeoutMs, 500);
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS: "0" }).limits.claimLockTimeoutMs, 3000);
  assert.equal(limits.resolveReviewPoolLimits({ PROJECTX_REVIEW_CLAIM_LOCK_TIMEOUT_MS: "999999" }).limits.claimLockTimeoutMs, 30000);
  ok(limits.describeReviewPoolLimits().includes("claimLockTimeoutMs=3000"), "锁预算进入启动摘要");

  console.log("\n== R06 删除答题卡不得改写/点名范围外考试（破坏性步骤，放在最后） ==");
  // P1 回归：原卷上传中途断连时，multer 错误分支会跳过响应；数据锁必须在清理后释放，
  // 否则下面第一个 DELETE 会永远排不到锁。
  const dropBoundary = `----lockdrop${Date.now()}`;
  await new Promise<void>((resolve) => {
    const drop = httpRequest({
      hostname: "127.0.0.1",
      port: Number(new URL(base).port),
      path: `/api/cards/${cardId}/paper`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": `multipart/form-data; boundary=${dropBoundary}`,
        "Content-Length": String(1024 * 1024),
      },
    }, (response) => { response.resume(); });
    drop.on("error", () => resolve());
    drop.write(`--${dropBoundary}\r\nContent-Disposition: form-data; name="files"; filename="drop.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    drop.write(Buffer.alloc(64 * 1024));
    setTimeout(() => { drop.destroy(); resolve(); }, 100);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  ok(true, "原卷上传中途断连后继续执行后续取锁请求");
  const referencedCount = (db.prepare("SELECT COUNT(*) AS n FROM exams WHERE card_id = ?").get(cardId) as { n: number }).n;
  ok(referencedCount >= 2, `夹具自校验：本卡被多场考试引用（实际 ${referencedCount}）`);
  const preflightOwn = await json(`/api/cards/${cardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
    body: JSON.stringify({ preflight: true })
  });
  ok(
    preflightOwn.status === 200
      && preflightOwn.body?.preflight === true
      && Number(preflightOwn.body?.referencedExamCount) === referencedCount
      && (preflightOwn.body?.referencedExamNames ?? []).length > 0,
    `预检返回本卡被引用的考试数量与可管理名称（实际 ${preflightOwn.status} ${JSON.stringify(preflightOwn.body).slice(0, 140)}）`
  );
  ok((db.prepare("SELECT COUNT(*) AS n FROM exams WHERE card_id = ?").get(cardId) as { n: number }).n === referencedCount,
    "只读预检不删除卡、也不解绑考试");
  const preflightForeign = await json(`/api/cards/${cardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
    body: JSON.stringify({ preflight: true })
  });
  ok(
    preflightForeign.status === 200
      && (preflightForeign.body?.referencedExamNames ?? []).length === 0
      && Number(preflightForeign.body?.outOfScopeExamCount) === referencedCount,
    `无归属关系的教师预检只得到范围外数量，拿不到考试名单（实际 ${JSON.stringify(preflightForeign.body).slice(0, 140)}）`
  );
  // 最危险的分支：没有任何考试引用的卡，预检必须命中只读分支返回，而不是直接删卡。
  const orphanCardId = "PERMORPHAN001";
  db.prepare(
    `INSERT INTO answer_cards (id, title, subject, subject_label, exam_date, paper_size, orientation, student_fields, student_number_digits, sided, layout_version, created_by)
     VALUES (?, '无引用卡', 'math', '数学', '2026-09-01', 'A4', 'portrait', '{}', 4, 'single', 1, ?)`
  ).run(orphanCardId, adminId);
  const orphanPreflight = await json(`/api/cards/${orphanCardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
    body: JSON.stringify({ preflight: true })
  });
  ok(orphanPreflight.status === 200 && orphanPreflight.body?.preflight === true
    && Number(orphanPreflight.body?.referencedExamCount) === 0,
  `无引用卡的预检也走只读分支（实际 ${orphanPreflight.status} ${JSON.stringify(orphanPreflight.body).slice(0, 120)}）`);
  ok(Boolean(await new CardRepository().findById(orphanCardId)), "预检请求不能把无引用卡直接删掉");
  await json(`/api/cards/${orphanCardId}`, { method: "DELETE", headers: { Authorization: `Bearer ${tokenA}` } });
  const blockedNames = await json(`/api/cards/${cardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  ok(
    blockedNames.status === 409 && (blockedNames.body?.referencedExamNames ?? []).length === 0,
    `无归属关系的教师只被告知引用数量，拿不到考试名单（实际 ${JSON.stringify(blockedNames.body?.referencedExamNames)}）`
  );
  const unlinkForeign = await json(`/api/cards/${cardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
    body: JSON.stringify({ unlinkExams: true })
  });
  ok(unlinkForeign.status === 403 && unlinkForeign.body?.code === "EXAM_OUT_OF_SCOPE", "解绑他人范围的考试被 403");
  ok((db.prepare("SELECT COUNT(*) AS n FROM exams WHERE card_id = ?").get(cardId) as { n: number }).n === referencedCount, "越权解绑未产生任何改写");
  const unlinkOwn = await json(`/api/cards/${cardId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
    body: JSON.stringify({ unlinkExams: true })
  });
  ok(
    unlinkOwn.status === 200 && unlinkOwn.body?.unlinkedExamCount === referencedCount,
    `有归属关系的教师可解绑并删除卡（实际 ${unlinkOwn.status} ${JSON.stringify(unlinkOwn.body).slice(0, 120)}）`
  );
  ok((db.prepare("SELECT COUNT(*) AS n FROM exams WHERE card_id = ?").get(cardId) as { n: number }).n === 0, "解绑后考试不再指向已删除的卡");

  // fetch 的 keep-alive 会让 close() 之后进程仍持有活动连接，显式断开后直接退出
  (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  server.close();
  closeDatabase();
  console.log(`\n权限边界验收：${passed} 通过，${failed} 失败`);
  removeTmpDir();
  process.exit(failed > 0 ? 1 : 0);
}

function removeTmpDir(): void {
  if (scanImageDir) {
    try { rmSync(scanImageDir, { recursive: true, force: true }); } catch { /* 句柄未释放时交给系统清理 */ }
  }
  // Windows 上句柄未释放时 rmSync 会 EPERM，临时目录由系统清理，不影响验收结论
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    console.log(`（临时目录 ${tmpDir} 未能即时删除，交由系统清理）`);
  }
}

main().catch((err) => {
  console.error(err);
  removeTmpDir();
  process.exit(1);
});
