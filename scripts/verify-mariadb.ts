/** Real MariaDB integration checks. Requires an empty, disposable projectx_ci database. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

async function main(): Promise<void> {
  // Validate explicit configuration before importing application modules. Never use config.yml.
  assert.ok(process.env.PROJECTX_MARIADB_HOST, "Set PROJECTX_MARIADB_HOST explicitly");
  assert.equal(process.env.PROJECTX_MARIADB_DATABASE, "projectx_ci", "Only projectx_ci is allowed");
  assert.ok(process.env.PROJECTX_MARIADB_USER, "Set PROJECTX_MARIADB_USER explicitly");
  assert.ok(process.env.PROJECTX_MARIADB_PASSWORD, "Set PROJECTX_MARIADB_PASSWORD explicitly");
  // 试卷池配额在模块加载时定档，必须早于任何应用模块导入。CI 用 2 份/题块，
  // 让「5 个并发领取」能在几秒内把配额打满（见 CR9 并发领取回归）。
  process.env.PROJECTX_REVIEW_MAX_HELD_PER_BLOCK = "2";
  // 管理员引导文件写在「数据库路径」的同目录；MariaDB 模式下把该指针指向临时目录，
  // 避免测试往仓库 data/ 里落真实的 bootstrap-admin.txt。
  const bootstrapTmpDir = mkdtempSync(path.join(tmpdir(), "projectx-mariadb-bootstrap-"));
  process.env.PROJECTX_DB_PATH = path.join(bootstrapTmpDir, "projectx.db");
  const { getMysqlDb, initMariadbSchema, runMariadbMigrations, getMariadbConfig, resetAdapter, buildUpsertSQL, buildInsertIgnore, answerKeyModeIsFileSql } =
    await import("../src/server/db/mysql");
  const { ensureDefaultAdmin, getBootstrapAdminPath, hashPassword, verifyPassword } =
    await import("../src/server/db/index");
  const db = getMysqlDb();
  try {
    assert.equal(db.dialect, "mariadb");
    const server = await db.get<{ version: string; database_name: string }>(
      "SELECT VERSION() AS version, DATABASE() AS database_name",
    );
    assert.match(server!.version, /MariaDB/i);
    assert.equal(server!.database_name, "projectx_ci");
    assert.equal((await db.all("SHOW TABLES")).length, 0, "Test requires an empty database");
    console.log(`Testing ${server!.version}`);

    await initMariadbSchema();
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'identity_mode'"));
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'warnings_json'"),
      "含分数格告警必须能落到会话行");
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_records LIKE 'identity_json'"));
    assert.ok(await db.get("SHOW COLUMNS FROM scan_correction_pages LIKE 'recovery_fingerprint'"));
    assert.ok(await db.get("SHOW COLUMNS FROM subjective_question_images LIKE 'placement_json'"));
    await db.exec("ALTER TABLE subjective_question_images DROP COLUMN placement_json");
    await db.run("DELETE FROM schema_migrations WHERE version = 72");
    // Upgrade an existing v61 database without relying on fresh-schema CREATEs.
    await db.exec("DROP TABLE scan_correction_pages");
    // Dropping the table also removes the column added by v64; replay both migrations.
    await db.run("DELETE FROM schema_migrations WHERE version IN (62,64)");
    assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version=49"));
    const migrationConnection = await (await import("mysql2/promise")).createConnection(getMariadbConfig());
    try { await runMariadbMigrations(migrationConnection); } finally { await migrationConnection.end(); }
    assert.ok(await db.get("SHOW COLUMNS FROM scan_correction_pages LIKE 'recognition_json'"));
    assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version=62"));
    assert.ok(await db.get("SHOW COLUMNS FROM scan_correction_pages LIKE 'recovery_fingerprint'"));
    assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version=64"));
    // Simulate a pre-QR installation and exercise the incremental migration too.
    await db.exec("ALTER TABLE twain_scan_sessions DROP COLUMN identity_mode");
    await db.exec("ALTER TABLE twain_scan_sessions DROP COLUMN warnings_json");
    await db.exec("ALTER TABLE twain_scan_records DROP COLUMN identity_json");
    await db.exec("ALTER TABLE exams DROP COLUMN answer_key_mode");
    await db.run("DELETE FROM schema_migrations WHERE version = 51");
    await db.run("DELETE FROM schema_migrations WHERE version = 63");
    // answer_key_mode 由 v68 补列。v66/v67 留给反馈迁移，删的是自己那一号。
    await db.run("DELETE FROM schema_migrations WHERE version = 68");
    await initMariadbSchema();
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'identity_mode'"));
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'warnings_json'"),
      "已有库升级必须补上告警列，不能只靠新装建表");
    assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_records LIKE 'identity_json'"));
    assert.ok(await db.get("SHOW COLUMNS FROM exams LIKE 'answer_key_mode'"),
      "已有库升级必须补上答案展示模式列（v68），不能只靠新装建表");
    const migrations = await db.all<{ version: number; name: string }>(
      "SELECT version, name FROM schema_migrations ORDER BY version",
    );
    assert.ok(migrations.some((row) => row.version === 49), "Scanner receipts migration must be applied");
    assert.ok(migrations.some((row) => row.version === 53), "WeChat grade-release subscription migration must be applied");
    assert.ok(migrations.some((row) => row.version === 54), "Exam original-paper + answer-key migration must be applied");
    assert.ok(migrations.some((row) => row.version === 68 && row.name === "exam-answer-key-mode"), "Answer-key display mode migration must be applied as v68");
    assert.ok(await db.get("SHOW COLUMNS FROM scanner_submissions LIKE 'exam_id'"));
    assert.ok(await db.get("SHOW COLUMNS FROM answer_block_crops LIKE 'claimed_by'"));
    await initMariadbSchema();
    assert.deepEqual(await db.all("SELECT version, name FROM schema_migrations ORDER BY version"), migrations);
    console.log("PASS: fresh schema, migrations, repeated initialization");

    {
      await db.exec("ALTER TABLE twain_scan_sessions DROP COLUMN layout_fingerprint, DROP COLUMN grading_version");
      await db.exec("DROP TABLE scan_correction_pages");
      await db.run("DELETE FROM schema_migrations WHERE version IN (62, 64, 74)");
      const migrationConnection = await (await import("mysql2/promise")).createConnection(getMariadbConfig());
      try { await runMariadbMigrations(migrationConnection); } finally { await migrationConnection.end(); }
      assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'layout_fingerprint'"));
      assert.ok(await db.get("SHOW COLUMNS FROM twain_scan_sessions LIKE 'grading_version'"));
      assert.ok(await db.get("SHOW COLUMNS FROM scan_correction_pages LIKE 'layout_fingerprint'"));
      assert.ok(await db.get("SHOW COLUMNS FROM scan_correction_pages LIKE 'grading_version'"));
      assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version = 74"));
      console.log("PASS: v61 upgrade adds independent layout and grading versions exactly once");
    }

    // v69 backfill must not join text identifiers across mixed collations (PR #373 P1).
    {
      const recordId = "v69-mixed-collation-record";
      const expectedRevision = 1_730_000_000_999;
      await db.exec("ALTER TABLE answer_block_crops MODIFY source_record_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL");
      await db.exec("ALTER TABLE scan_correction_pages MODIFY source_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL");
      await db.run(
        `INSERT INTO scan_correction_pages (source_type, source_id, card_version, layout_json, recognition_json, revision)
         VALUES ('twain_scan_record', ?, 'v1', '{}', '{}', ?)
         ON DUPLICATE KEY UPDATE revision = VALUES(revision)`,
        recordId, expectedRevision,
      );
      await db.run(
        `INSERT INTO answer_block_crops (id, card_id, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi)
         VALUES ('v69-mixed-collation-crop', 'v69-card', 'twain_scan_record', ?, 'block-1', 'subjective', 1, 0, '[]', '{}', 'data/v69.png', 10, 10, 200)
         ON DUPLICATE KEY UPDATE correction_revision = NULL`,
        recordId,
      );
      await db.run("UPDATE answer_block_crops SET correction_revision = NULL WHERE id = 'v69-mixed-collation-crop'");
      await db.run("DELETE FROM schema_migrations WHERE version IN (69, 70, 71)");
      const migrationConnection = await (await import("mysql2/promise")).createConnection(getMariadbConfig());
      try { await runMariadbMigrations(migrationConnection); } finally { await migrationConnection.end(); }
      const backfilled = await db.get<{ correction_revision: number }>(
        "SELECT correction_revision FROM answer_block_crops WHERE id = 'v69-mixed-collation-crop'",
      );
      assert.equal(backfilled!.correction_revision, null, "matching record IDs alone cannot establish which original produced a crop");
      assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version = 69"));
      await db.run("DELETE FROM answer_block_crops WHERE id = 'v69-mixed-collation-crop'");
      await db.run("DELETE FROM scan_correction_pages WHERE source_id = ?", recordId);
      console.log("PASS: historical crops remain available without inferred revisions after upgrade across mixed collations");
    }

    // Recover an interrupted v69, then clear unverifiable stamps once during v71.
    {
      const recordId = "v69-midfail-int-record";
      const expectedRevision = 1_730_000_000_999;
      await db.exec("ALTER TABLE answer_block_crops MODIFY COLUMN correction_revision INT NULL");
      await db.run(
        `INSERT INTO scan_correction_pages (source_type, source_id, card_version, layout_json, recognition_json, revision)
         VALUES ('twain_scan_record', ?, 'v1', '{}', '{}', ?)
         ON DUPLICATE KEY UPDATE revision = VALUES(revision)`,
        recordId, expectedRevision,
      );
      await db.run(
        `INSERT INTO answer_block_crops (id, card_id, source_type, source_record_id, block_id, block_type, page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, correction_revision)
         VALUES ('v69-midfail-int-crop', 'v69-card', 'twain_scan_record', ?, 'block-1', 'subjective', 1, 0, '[]', '{}', 'data/v69-midfail.png', 10, 10, 200, NULL)
         ON DUPLICATE KEY UPDATE correction_revision = NULL`,
        recordId,
      );
      await db.run("DELETE FROM schema_migrations WHERE version IN (69, 70, 71)");
      const migrationConnection = await (await import("mysql2/promise")).createConnection(getMariadbConfig());
      try { await runMariadbMigrations(migrationConnection); } finally { await migrationConnection.end(); }
      const column = await db.get<{ Type: string }>(
        "SHOW COLUMNS FROM answer_block_crops LIKE 'correction_revision'",
      );
      assert.match(column!.Type, /bigint/i, "v69 retry must widen an existing INT correction_revision column");
      const backfilled = await db.get<{ correction_revision: number }>(
        "SELECT correction_revision FROM answer_block_crops WHERE id = 'v69-midfail-int-crop'",
      );
      assert.equal(backfilled!.correction_revision, null);
      await db.run("UPDATE answer_block_crops SET correction_revision=? WHERE id='v69-midfail-int-crop'", expectedRevision);
      await initMariadbSchema();
      assert.equal(Number((await db.get("SELECT correction_revision FROM answer_block_crops WHERE id='v69-midfail-int-crop'"))!.correction_revision),
        expectedRevision, "new paired crops retain the full revision after restart");
      assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version = 69"));
      assert.ok(await db.get("SELECT version FROM schema_migrations WHERE version = 70"));
      await db.run("DELETE FROM answer_block_crops WHERE id = 'v69-midfail-int-crop'");
      await db.run("DELETE FROM scan_correction_pages WHERE source_id = ?", recordId);
      console.log("PASS: v69 correction-revision backfill retries after INT column mid-fail");
    }

    // ===== v65：语文/数学模板的 13.1 这类小题号必须能落 MariaDB =====
    {
      const { CardRepository } = await import("../src/server/repositories/CardRepository");
      const { createDefaultCard } = await import("../src/shared/defaultCard");
      const { applySubjectTemplate } = await import("../src/shared/cardTemplates");
      const decimalCard = applySubjectTemplate(createDefaultCard("MARIA_DECIMAL_CI", "yuwen"), {});
      const decimalRepo = new CardRepository();
      const answer = decimalCard.bodyBlocks.find(block => block.type === "subjective");
      assert.ok(answer?.type === "subjective");
      answer.questions[0].images = [{
        assetId: "chart.png", originalName: "chart.png", widthMm: 34, heightMm: 17, align: "right",
        placement: { offsetXmm: 21.75, offsetYmm: 12, lockAspectRatio: true }
      }];
      await decimalRepo.createCard(decimalCard);
      await decimalRepo.updateCard(decimalCard);
      const saved = (await decimalRepo.findById(decimalCard.id))?.bodyBlocks.find(block => block.id === answer.id);
      assert.ok(saved?.type === "subjective");
      assert.deepEqual(saved.questions[0].images, answer.questions[0].images);
      const decimalNumbers = await db.all<{ number: number }>(
        `SELECT q.number FROM subjective_questions q
         JOIN subjective_blocks b ON b.id = q.block_id
         WHERE b.card_id = ? ORDER BY q.number`, decimalCard.id);
      assert.ok(decimalNumbers.some((row) => Number(row.number) === 13.1),
        "MariaDB 必须能保存 13.1 这类小题号（INT 会拒绝或截断）");
      const decimalUser = await db.run(
        "INSERT INTO users (username,password_hash,name,role_id,student_number) VALUES ('maria_decimal','disabled','小题号测试',3,'MARIA-DEC-1')");
      const decimalExam = await db.run("INSERT INTO exams (name,card_id,status) VALUES ('小题号测试',?,'grading')", decimalCard.id);
      await db.run("INSERT INTO question_scores (exam_id,student_id,question_number,score,max_score,score_type) VALUES (?,?,?,?,?,'subjective')",
        decimalExam.lastInsertRowid, decimalUser.lastInsertRowid, 13.1, 4, 4);
      await db.run("INSERT INTO knowledge_points (card_id,question_number,point_text) VALUES (?,?,?)",
        decimalCard.id, 13.1, "小数题号知识点");
      await db.run("INSERT INTO answer_overrides (exam_id,card_id,question_number,score_type,override_type) VALUES (?,?,?, 'subjective','score')",
        decimalExam.lastInsertRowid, decimalCard.id, 13.1);
      const decimalScore = await db.get<{ question_number: number }>(
        "SELECT question_number FROM question_scores WHERE exam_id = ?", decimalExam.lastInsertRowid);
      assert.equal(Number(decimalScore!.question_number), 13.1, "question_scores 也必须保留小数题号");
      await db.run("DELETE FROM question_scores WHERE exam_id=?", decimalExam.lastInsertRowid);
      await db.run("DELETE FROM answer_overrides WHERE exam_id=?", decimalExam.lastInsertRowid);
      await db.run("DELETE FROM knowledge_points WHERE card_id=?", decimalCard.id);
      await db.run("DELETE FROM exams WHERE id=?", decimalExam.lastInsertRowid);
      await db.run("DELETE FROM users WHERE id=?", decimalUser.lastInsertRowid);
      await db.run("DELETE FROM answer_cards WHERE id=?", decimalCard.id);
      console.log("PASS: decimal sub-question numbers persist on MariaDB");
    }

    // ===== R01 管理员引导口令（MariaDB 分支：buildInsertIgnore 新库路径 + 引导文件事实源）=====
    const adminFile = getBootstrapAdminPath();
    const readAdminRow = () => db.get<{ password_hash: string; password_change_required: number }>(
      "SELECT password_hash, password_change_required FROM users WHERE username = 'admin'",
    );
    await db.run("DELETE FROM users WHERE username = 'admin'");
    rmSync(adminFile, { force: true });

    const freshBootstrap = await ensureDefaultAdmin();
    const freshPassword = readFileSync(adminFile, "utf8").trim();
    assert.ok(freshBootstrap.rotated && freshBootstrap.adminId > 0, "MariaDB 新库应创建 admin 并标记轮换");
    assert.ok(freshPassword.length >= 16 && freshPassword !== "admin123", "MariaDB 新库口令为随机一次性值，不落公开常量");
    assert.equal(Number((await readAdminRow())!.password_change_required), 1, "MariaDB 新管理员被标记强制改密");
    assert.ok(await verifyPassword(freshPassword, (await readAdminRow())!.password_hash), "引导文件口令可通过 bcrypt 校验");

    const freshHash = (await readAdminRow())!.password_hash;
    const repeatBootstrap = await ensureDefaultAdmin();
    assert.equal(repeatBootstrap.rotated, false, "MariaDB 引导态库重复启动不得轮换口令");
    assert.equal((await readAdminRow())!.password_hash, freshHash, "哈希必须保持引导文件里那份，不恢复成固定值");
    assert.equal(readFileSync(adminFile, "utf8").trim(), freshPassword, "引导文件不得被重写");

    await db.run("UPDATE users SET password_hash = ?, password_change_required = 1 WHERE username = 'admin'", await hashPassword("admin123"));
    writeFileSync(adminFile, "admin123\n", { encoding: "utf8" });
    const upgradedBootstrap = await ensureDefaultAdmin();
    const upgradedPassword = readFileSync(adminFile, "utf8").trim();
    assert.equal(upgradedBootstrap.rotated, true, "残留历史公开口令的 MariaDB 库必须换发新口令");
    assert.notEqual(upgradedPassword, "admin123", "升级后引导文件不再是公开口令");
    assert.ok(await verifyPassword(upgradedPassword, (await readAdminRow())!.password_hash), "新随机口令生效");
    assert.equal(await verifyPassword("admin123", (await readAdminRow())!.password_hash), false, "admin123 在 MariaDB 侧同样失效");

    // 引导文件与库中哈希不匹配（跨机还原备份）：必须换发，否则管理员被锁死
    const stalePassword = freshPassword;
    await db.run("UPDATE users SET password_hash = ?, password_change_required = 1 WHERE username = 'admin'", await hashPassword("From-Other-Machine-Pw"));
    const mismatchBootstrap = await ensureDefaultAdmin();
    const mismatchPassword = readFileSync(adminFile, "utf8").trim();
    assert.equal(mismatchBootstrap.rotated, true, "文件与哈希不匹配时应换发口令");
    assert.notEqual(mismatchPassword, stalePassword, "旧的失配口令不得继续沿用");
    assert.ok(await verifyPassword(mismatchPassword, (await readAdminRow())!.password_hash), "失配场景下新口令生效");

    const changedHash = await hashPassword("Owner-Changed-2026!");
    await db.run("UPDATE users SET password_hash = ?, password_change_required = 0 WHERE username = 'admin'", changedHash);
    rmSync(adminFile, { force: true });
    const ownedBootstrap = await ensureDefaultAdmin();
    assert.equal(ownedBootstrap.rotated, false, "已改密的 MariaDB 账号不得被改写");
    assert.equal((await readAdminRow())!.password_hash, changedHash, "已改密哈希保持不变");
    assert.equal(existsSync(adminFile), false, "已改密后不得重新生成引导文件");

    process.env.PROJECTX_ADMIN_PASSWORD = "Hatch-Mariadb-2026!";
    try {
      await db.run("UPDATE users SET password_hash = ?, password_change_required = 1 WHERE username = 'admin'", await hashPassword("Pre-Hatch-Pw"));
      const hatchBootstrap = await ensureDefaultAdmin();
      assert.equal(hatchBootstrap.rotated, true, "逃生阀在引导态应接管口令");
      assert.equal(existsSync(adminFile), false, "逃生阀态不写引导文件");
      assert.ok(await verifyPassword("Hatch-Mariadb-2026!", (await readAdminRow())!.password_hash), "环境变量口令写入哈希");
      const hatchAgain = await ensureDefaultAdmin();
      assert.equal(hatchAgain.rotated, false, "环境变量口令与库一致时重复启动幂等");
    } finally {
      delete process.env.PROJECTX_ADMIN_PASSWORD;
    }
    console.log("PASS: mariadb admin bootstrap (fresh / stable source-of-truth / legacy invalidated / owned untouched / env hatch)");

    // v53 微信订阅：一个 openid 允许绑定多个学生，去重位是 exam_id 主键
    const wsbTables = await db.all<{ table_name: string }>(
      "SELECT TABLE_NAME AS table_name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('wechat_subscription_bindings','wechat_grade_release_notifications')",
    );
    assert.equal(wsbTables.length, 2, "wechat 订阅两张表必须存在");
    const wsbIndexes = await db.all<{ index_name: string; non_unique: number }>(
      "SELECT INDEX_NAME AS index_name, NON_UNIQUE AS non_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wechat_subscription_bindings'",
    );
    assert.ok(wsbIndexes.some((i) => i.index_name === "uk_wsb_student_template" && !Number(i.non_unique)),
      "UNIQUE(student_id, template_id) 必须保留");
    assert.ok(wsbIndexes.some((i) => i.index_name === "idx_wsb_openid" && Number(i.non_unique) === 1),
      "idx_wsb_openid 必须是普通索引");
    assert.ok(!wsbIndexes.some((i) => i.index_name.includes("openid") && !Number(i.non_unique)),
      "openid 不得再有唯一索引（一 openid 可绑多学生）");
    const wxA = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('wechat_ci_a', 'test-only', '微信订阅甲', 3, 'WX0000001')",
    );
    const wxB = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('wechat_ci_b', 'test-only', '微信订阅乙', 3, 'WX0000002')",
    );
    for (const id of [wxA.lastInsertRowid, wxB.lastInsertRowid]) {
      await db.run("INSERT INTO wechat_subscription_bindings (student_id, openid, template_id) VALUES (?, 'openid_shared_ci', 'TPL_CI')", id);
    }
    assert.equal((await db.all("SELECT id FROM wechat_subscription_bindings WHERE openid = 'openid_shared_ci'")).length, 2,
      "同一 openid 绑定两个学生应各存一行");
    await assert.rejects(
      db.run("INSERT INTO wechat_subscription_bindings (student_id, openid, template_id) VALUES (?, 'openid_dup_ci', 'TPL_CI')", wxA.lastInsertRowid),
      /Duplicate entry/,
    );
    console.log("PASS: wechat subscription bindings index semantics");

    // v54 原卷/答案：exams.show_original_paper 列 + 考试级答案表的复合主键与 UPSERT
    assert.ok(await db.get("SHOW COLUMNS FROM exams LIKE 'show_original_paper'"),
      "exams.show_original_paper 必须存在");
    // v68 答案展示模式：默认必须是 text，否则老库升级后学生答案会凭空从文字变成一堆文件
    const akModeColumn = await db.get<{ column_name: string; column_default: string | null }>(
      "SELECT COLUMN_NAME AS column_name, COLUMN_DEFAULT AS column_default FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'exams' AND COLUMN_NAME = 'answer_key_mode'",
    );
    assert.ok(akModeColumn, "exams.answer_key_mode 必须存在");
    assert.equal(String(akModeColumn!.column_default).replace(/^'|'$/g, ""), "text",
      "answer_key_mode 默认值必须是 text");
    const akTables = await db.all<{ table_name: string }>(
      "SELECT TABLE_NAME AS table_name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('exam_answer_keys','exam_answer_key_pages')",
    );
    assert.equal(akTables.length, 2, "exam_answer_keys / exam_answer_key_pages 必须存在");
    const akColumns = await db.all<{ column_name: string }>(
      "SELECT COLUMN_NAME AS column_name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'exam_answer_keys'",
    );
    for (const column of ["exam_id", "question_number", "answer_text", "page_index", "updated_by"]) {
      assert.ok(akColumns.some((c) => c.column_name === column), `exam_answer_keys.${column} 必须存在`);
    }
    const akIndexes = await db.all<{ index_name: string; seq: number; column_name: string }>(
      "SELECT INDEX_NAME AS index_name, SEQ_IN_INDEX AS seq, COLUMN_NAME AS column_name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'exam_answer_keys' AND INDEX_NAME = 'PRIMARY'",
    );
    assert.deepEqual(akIndexes.map((i) => `${i.seq}:${i.column_name}`).sort(), ["1:exam_id", "2:question_number"],
      "PRIMARY KEY(exam_id, question_number)：答案跟随考试而非答题卡");
    const akPageIndexes = await db.all<{ index_name: string; non_unique: number }>(
      "SELECT INDEX_NAME AS index_name, NON_UNIQUE AS non_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'exam_answer_key_pages' AND INDEX_NAME = 'uq_exam_answer_key_pages'",
    );
    assert.ok(akPageIndexes.length === 2 && akPageIndexes.every((i) => !Number(i.non_unique)),
      "UNIQUE(exam_id, page_index) 保证同场考试页码不重复");
    const akExam = await db.run("INSERT INTO exams (name, score_published, show_original_paper) VALUES ('原卷答案CI', 1, 1)");
    assert.equal((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM exams WHERE id = ? AND show_original_paper = 1", akExam.lastInsertRowid))?.c, 1);
    assert.equal((await db.get<{ m: string }>("SELECT answer_key_mode AS m FROM exams WHERE id = ?", akExam.lastInsertRowid))?.m, "text",
      "未显式赋值的新考试取默认 text（v54 行为）");
    // 入口条件 SQL 与 assertStudentPaperVisible 必须同口径：这里把「显示原卷」关掉、只开直发模式
    const entryCase = `SELECT CASE WHEN score_published = 1 AND (show_original_paper = 1 OR ${answerKeyModeIsFileSql("mariadb", "answer_key_mode")}) THEN 1 ELSE 0 END AS c FROM exams WHERE id = ?`;
    await db.run("UPDATE exams SET show_original_paper = 0, answer_key_mode = 'FILE' WHERE id = ?", akExam.lastInsertRowid);
    assert.equal((await db.get<{ c: number }>(entryCase, akExam.lastInsertRowid))?.c, 0,
      "MariaDB 脏值 FILE 不是直发，入口与 normalizeAnswerKeyMode 一致");
    await db.run("UPDATE exams SET show_original_paper = 0, answer_key_mode = 'file' WHERE id = ?", akExam.lastInsertRowid);
    assert.equal((await db.get<{ c: number }>(entryCase, akExam.lastInsertRowid))?.c, 1,
      "MariaDB 下「直发模式 + 原卷开关关闭」同样算作开放（精确比较，不走默认 collation）");
    await db.run("UPDATE exams SET answer_key_mode = 'text' WHERE id = ?", akExam.lastInsertRowid);
    assert.equal((await db.get<{ c: number }>(entryCase, akExam.lastInsertRowid))?.c, 0,
      "两闸都关时入口归 0");
    const akUpsert = buildUpsertSQL(db.dialect, "exam_answer_keys",
      ["exam_id", "question_number", "answer_text", "page_index", "updated_by"],
      ["exam_id", "question_number"],
      ["answer_text", "page_index", "updated_by"]);
    await db.run(akUpsert, akExam.lastInsertRowid, 1, "BACD 中文 🧪", 1, null);
    assert.equal((await db.get<{ answer_text: string }>("SELECT answer_text FROM exam_answer_keys WHERE exam_id = ? AND question_number = 1", akExam.lastInsertRowid))?.answer_text, "BACD 中文 🧪",
      "utf8mb4 答案文字原样存取");
    await db.run(akUpsert, akExam.lastInsertRowid, 1, "AB", 2, null);
    assert.equal((await db.all("SELECT question_number FROM exam_answer_keys WHERE exam_id = ?", akExam.lastInsertRowid)).length, 1,
      "UPSERT 命中复合主键而非追加重复题号");
    assert.equal((await db.get<{ page_index: number }>("SELECT page_index FROM exam_answer_keys WHERE exam_id = ? AND question_number = 1", akExam.lastInsertRowid))?.page_index, 2);
    await assert.rejects(
      db.run("INSERT INTO exam_answer_key_pages (exam_id, page_index, filename, stored_path) VALUES (?, 1, 'answerkey.jpg', 'x')", akExam.lastInsertRowid)
        .then(() => db.run("INSERT INTO exam_answer_key_pages (exam_id, page_index, filename, stored_path) VALUES (?, 1, 'answerkey.jpg', 'x')", akExam.lastInsertRowid)),
      /Duplicate entry/,
    );
    await db.run("DELETE FROM exam_answer_key_pages WHERE exam_id = ?", akExam.lastInsertRowid);
    await db.run("DELETE FROM exam_answer_keys WHERE exam_id = ?", akExam.lastInsertRowid);
    await db.run("DELETE FROM exams WHERE id = ?", akExam.lastInsertRowid);
    console.log("PASS: exam show_original_paper, exam-scoped answer keys, page uniqueness");

    const { searchStudentsForExam } = await import("../src/server/services/examParticipants");
    const student = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES (?, ?, ?, 3, ?)",
      "search_regression", "test-only", "搜索!_%\\测试", "09210001",
    );
    for (const keyword of ["0921", "搜索", "!", "_", "%", "\\"]) {
      const matches = await searchStudentsForExam(db, 1, keyword);
      assert.equal(matches.length, 1);
      assert.equal(matches[0].id, student.lastInsertRowid);
    }
    assert.equal((await searchStudentsForExam(db, 1, "不存在")).length, 0);
    const { findSavedScannerOwners } = await import("../src/server/services/scannerSubmissions");
    await db.exec("ALTER TABLE scanner_submissions MODIFY student_number VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL");
    await db.run("INSERT INTO answer_cards (id, title) VALUES ('receipt_ci', '回执测试')");
    const exam = await db.run("INSERT INTO exams (name, card_id) VALUES ('回执测试', 'receipt_ci')");
    await db.run("INSERT INTO student_scores (exam_id, student_id, total_score) VALUES (?, ?, 50)", exam.lastInsertRowid, student.lastInsertRowid);
    const { markScoreMutated } = await import("../src/server/services/examPublishEvents");
    await db.run("UPDATE exams SET score_published = 1 WHERE id = ?", exam.lastInsertRowid);
    assert.equal(await markScoreMutated(db, Number(exam.lastInsertRowid), null, "score_edit"), false);
    assert.equal(Number((await db.get<{ score_published: number }>("SELECT score_published FROM exams WHERE id = ?", exam.lastInsertRowid))!.score_published), 1);
    await db.run("INSERT INTO system_settings (`key`, value) VALUES ('auto_unpublish_on_score_change', '1')");
    await db.transaction(async tx => {
      assert.equal(await markScoreMutated(tx, Number(exam.lastInsertRowid), null, "score_edit"), true);
    });
    assert.equal(Number((await db.get<{ score_published: number }>("SELECT score_published FROM exams WHERE id = ?", exam.lastInsertRowid))!.score_published), 0);
    assert.equal((await db.all("SELECT id FROM exam_publish_events WHERE exam_id = ? AND action = 'unpublish'", exam.lastInsertRowid)).length, 1);
    await db.run("DELETE FROM system_settings WHERE `key` = 'auto_unpublish_on_score_change'");
    const { assertScoresPublishable } = await import("../src/server/services/examPublication");
    const { listMissingParticipants } = await import("../src/server/services/examParticipants");
    const publicationExam = { id: Number(exam.lastInsertRowid) };
    await assertScoresPublishable(db, publicationExam); // 无名单也可公布已有成绩
    const absent = await db.run("INSERT INTO users (username, password_hash, name, role_id) VALUES ('absent_publish', 'test-only', '尚未出分', 3)");
    await db.run("INSERT INTO exam_participants (exam_id, student_id, source) VALUES (?, ?, 'explicit'), (?, ?, 'explicit')",
      publicationExam.id, student.lastInsertRowid, publicationExam.id, absent.lastInsertRowid);
    await assertScoresPublishable(db, publicationExam); // 缺考不能阻塞已有成绩
    const missingRows = await listMissingParticipants(db, publicationExam.id);
    assert.equal(missingRows.length, 1);
    assert.equal(Number(missingRows[0].student_id), Number(absent.lastInsertRowid));
    // 显式名单变更同样不影响已有成绩公布
    await db.run("DELETE FROM exam_participants WHERE exam_id = ? AND student_id = ?", publicationExam.id, absent.lastInsertRowid);
    await assertScoresPublishable(db, publicationExam);
    // 无名单且无成绩仍应明确拒绝
    await db.run("DELETE FROM exam_participants WHERE exam_id = ?", publicationExam.id);
    await db.run("DELETE FROM student_scores WHERE exam_id = ?", publicationExam.id);
    await assert.rejects(assertScoresPublishable(db, publicationExam), /尚无成绩/);
    await db.run("INSERT INTO student_scores (exam_id, student_id, total_score) VALUES (?, ?, 50)", publicationExam.id, student.lastInsertRowid);
    console.log("PASS: partial publication (no scope, missing participant retained, empty-score rejection)");
    await db.run("INSERT INTO scanner_submissions (exam_id, session_id, group_id, student_number, state, pages_json) VALUES (?, 'session_ci', 'group_ci', '09210001', 'saved', '[]')", exam.lastInsertRowid);
    assert.deepEqual(await findSavedScannerOwners(db, "session_ci", "group_ci", "09210001", "receipt_ci"), [],
      "未绑定 student_id 的旧回执不得仅按当前学号推断归属");
    await db.run("UPDATE scanner_submissions SET student_id = ? WHERE exam_id = ? AND session_id = 'session_ci' AND group_id = 'group_ci'",
      student.lastInsertRowid, exam.lastInsertRowid);
    assert.deepEqual(await findSavedScannerOwners(db, "session_ci", "group_ci", "09210001", "receipt_ci", Number(student.lastInsertRowid)),
      [{ exam_id: exam.lastInsertRowid, student_id: student.lastInsertRowid }]);
    assert.equal((await findSavedScannerOwners(db, "session_ci", "group_ci", "09210002", "receipt_ci", Number(student.lastInsertRowid))).length, 0);
    assert.equal((await findSavedScannerOwners(db, "session_ci", "group_ci", "09210001", "other_card", Number(student.lastInsertRowid))).length, 0);
    // 复核 CR2/CR4：「按回执判定页面归属」与「归档考试不算未绑定」两条新谓词必须在真库可执行。
    const { savedReceiptOwnerOfPage } = await import("../src/server/services/scannerSubmissions");
    await db.run("UPDATE scanner_submissions SET pages_json = ? WHERE session_id = 'session_ci' AND group_id = 'group_ci'",
      JSON.stringify([{ recordId: "page_ci", pageNum: 1, side: "front", layoutPage: 1 }]));
    assert.deepEqual(await savedReceiptOwnerOfPage("session_ci", "page_ci"),
      {
        exam_id: Number(exam.lastInsertRowid), group_id: "group_ci", student_number: "09210001",
        student_id: Number(student.lastInsertRowid),
        pages_json: JSON.stringify([{ recordId: "page_ci", pageNum: 1, side: "front", layoutPage: 1 }]),
        result_json: null, state: "saved",
      });
    assert.equal(await savedReceiptOwnerOfPage("session_ci", "other_page"), null);
    // 已归档的相同重传不再作为已入库卷，但上传入口仍须保护其页面，避免重试把它重新激活。
    await db.run("UPDATE scanner_submissions SET state = 'discarded' WHERE session_id = 'session_ci' AND group_id = 'group_ci'");
    assert.equal(await savedReceiptOwnerOfPage("session_ci", "page_ci"), null);
    assert.deepEqual(await savedReceiptOwnerOfPage("session_ci", "page_ci", true),
      {
        exam_id: Number(exam.lastInsertRowid), group_id: "group_ci", student_number: "09210001",
        student_id: Number(student.lastInsertRowid),
        pages_json: JSON.stringify([{ recordId: "page_ci", pageNum: 1, side: "front", layoutPage: 1 }]),
        result_json: null, state: "discarded",
      });
    assert.equal(await savedReceiptOwnerOfPage("session_ci", "other_page", true), null);
    await db.run("UPDATE scanner_submissions SET state = 'saved' WHERE session_id = 'session_ci' AND group_id = 'group_ci'");
    const { resolveScannerExam } = await import("../src/server/services/scannerExam");
    const unarchived = await resolveScannerExam("receipt_ci", "session_ci");
    assert.deepEqual(unarchived.exams.map(row => Number(row.id)), [Number(exam.lastInsertRowid)]);
    await db.run("INSERT INTO exam_archives (exam_id, is_deleted, deleted_at) VALUES (?, 1, CURRENT_TIMESTAMP)", exam.lastInsertRowid);
    const archivedScan = await resolveScannerExam("receipt_ci", "session_ci");
    assert.equal(archivedScan.exams.length, 0, "归档考试不得进入候选范围");
    assert.deepEqual(archivedScan.allExamIds, [Number(exam.lastInsertRowid)],
      "归档考试仍要留下痕迹，供「软删除不等于未绑定」判定（CR4）");
    await db.run("DELETE FROM exam_archives WHERE exam_id = ?", exam.lastInsertRowid);
    console.log("PASS: saved-receipt page ownership and archive-aware scanner exam resolution (CR2/CR4)");
    // 使用真实成绩修改路由，防止另一条学生搜索路径重新引入反斜杠 ESCAPE。
    const { default: express } = await import("express");
    const { default: scoreEditingRouter } = await import("../src/server/routes/score-editing");
    const app = express();
    let resolveBatchArrival!: () => void;
    const batchArrived = new Promise<void>((resolve) => { resolveBatchArrival = resolve; });
    let resolveSecondBatchArrival!: () => void;
    const secondBatchArrived = new Promise<void>((resolve) => { resolveSecondBatchArrival = resolve; });
    let batchRequestCount = 0;
    app.use(express.json({ limit: "1mb" }));
    app.use((req, _res, next) => {
      req.user = { id: student.lastInsertRowid, role_id: 1, role_name: "admin" } as any;
      next();
    });
    app.use((req, _res, next) => {
      if (req.method === "POST" && req.path.endsWith("/scores/batch")) {
        batchRequestCount += 1;
        if (batchRequestCount === 1) resolveBatchArrival();
        if (batchRequestCount === 2) resolveSecondBatchArrival();
      }
      next();
    });
    app.use("/api/exams", scoreEditingRouter);
    const httpServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => httpServer.once("listening", resolve));
    try {
      const address = httpServer.address() as { port: number };
      for (const keyword of ["09210001", "搜索", "!", "_", "%", "\\"]) {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/exams/${exam.lastInsertRowid}/students/search?q=${encodeURIComponent(keyword)}`);
        assert.equal(response.status, 200);
        const matches = await response.json() as Array<{ id: number }>;
        assert.deepEqual(matches.map(row => row.id), [student.lastInsertRowid]);
      }

      // 批量送分/加分必须先拿 exams 行锁再读成绩。否则 MariaDB 的快照会停在另一个
      // 重判事务提交前，等它提交后再用旧分写回，形成丢失更新。
      const lockCardId = "score_batch_lock_ci";
      const lockBlockId = "score_batch_lock_obj";
      const lockStudentId = Number(student.lastInsertRowid);
      await db.run(
        "INSERT INTO answer_cards (id, title, subject, subject_label) VALUES (?, ?, ?, ?)",
        lockCardId, "批量送分行锁回归", "shuxue", "数学",
      );
      await db.run(
        `INSERT INTO objective_blocks
         (id, card_id, sort_order, title, question_start, question_count, option_count, mode, score_per_question)
         VALUES (?, ?, 0, '客观题', 1, 1, 4, 'single', 5)`,
        lockBlockId, lockCardId,
      );
      await db.run(
        `INSERT INTO objective_questions
         (block_id, question_number, sort_order, mode, option_count, score, scoring_rule_json)
         VALUES (?, 1, 0, 'single', 4, 5, NULL)`,
        lockBlockId,
      );
      await db.run(
        "INSERT INTO objective_answer_keys (block_id, question_number, correct_options) VALUES (?, 1, ?)",
        lockBlockId, JSON.stringify(["A"]),
      );
      const lockExam = await db.run("INSERT INTO exams (name, card_id) VALUES (?, ?)", "批量送分行锁回归", lockCardId);
      const lockExamId = Number(lockExam.lastInsertRowid);
      await db.run(
        "INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?, ?, 0, 0, 0)",
        lockExamId, lockStudentId,
      );
      await db.run(
        `INSERT INTO question_scores
         (exam_id, student_id, question_number, block_id, score, max_score, score_type, selected_options)
         VALUES (?, ?, 1, ?, 0, 5, 'objective', ?)`,
        lockExamId, lockStudentId, lockBlockId, JSON.stringify(["A"]),
      );

      const { createConnection } = await import("mysql2/promise");
      const holder = await createConnection(getMariadbConfig());
      let holderCommitted = false;
      try {
        await holder.beginTransaction();
        await holder.query("UPDATE exams SET id = id WHERE id = ?", [lockExamId]);
        await holder.query(
          "UPDATE question_scores SET score = 4 WHERE exam_id = ? AND student_id = ? AND question_number = 1 AND score_type = 'objective'",
          [lockExamId, lockStudentId],
        );
        const batchRequest = fetch(`http://127.0.0.1:${address.port}/api/exams/${lockExamId}/scores/batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            studentIds: [lockStudentId],
            scores: [{ questionNumber: 1, scoreType: "objective", operation: "add", amount: 1 }],
          }),
        });
        await batchArrived;
        await new Promise((resolve) => setTimeout(resolve, 250));
        await holder.commit();
        holderCommitted = true;
        const batchResponse = await batchRequest;
        const batchBody = await batchResponse.json() as { updatedCount?: number };
        assert.equal(batchResponse.status, 200, JSON.stringify(batchBody));
        assert.equal(batchBody.updatedCount, 1, "并发重判提交后，批量加分仍必须写入最新结果");
        const finalScore = await db.get<{ score: number }>(
          "SELECT score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = 1 AND score_type = 'objective'",
          lockExamId, lockStudentId,
        );
        const finalTotal = await db.get<{ total_score: number }>(
          "SELECT total_score FROM student_scores WHERE exam_id = ? AND student_id = ?",
          lockExamId, lockStudentId,
        );
        assert.equal(Number(finalScore?.score), 5, "批量加分应基于重判后的 4 分得到 5 分，而不是用旧快照覆盖成 1 分");
        assert.equal(Number(finalTotal?.total_score), 5, "总分必须与逐题分数同步为 5");
      } finally {
        if (!holderCommitted) await holder.rollback().catch(() => {});
        await holder.end();
        await db.run("DELETE FROM answer_overrides WHERE exam_id = ?", lockExamId);
        await db.run("DELETE FROM exam_publish_events WHERE exam_id = ?", lockExamId);
        await db.run("DELETE FROM student_scores WHERE exam_id = ?", lockExamId);
        await db.run("DELETE FROM question_scores WHERE exam_id = ?", lockExamId);
        await db.run("DELETE FROM exams WHERE id = ?", lockExamId);
        await db.run("DELETE FROM answer_cards WHERE id = ?", lockCardId);
      }

      // 批量改分在锁外读到旧答题卡后，若锁等待期间计分规则变化，锁内必须重读并拒绝旧规则结果。
      const ruleCardId = "score_batch_rule_lock_ci";
      const ruleBlockId = "score_batch_rule_obj";
      await db.run(
        "INSERT INTO answer_cards (id, title, subject, subject_label) VALUES (?, ?, ?, ?)",
        ruleCardId, "批量改分规则锁回归", "shuxue", "数学",
      );
      const ruleExam = await db.run("INSERT INTO exams (name, card_id) VALUES (?, ?)", "批量改分规则锁回归", ruleCardId);
      const ruleExamId = Number(ruleExam.lastInsertRowid);
      await db.run(
        `INSERT INTO objective_blocks
         (id, card_id, sort_order, title, question_start, question_count, option_count, mode, score_per_question)
         VALUES (?, ?, 0, '客观题', 1, 1, 4, 'multiple', 4)`,
        ruleBlockId, ruleCardId,
      );
      await db.run(
        `INSERT INTO objective_questions
         (block_id, question_number, sort_order, mode, option_count, score, scoring_rule_json)
         VALUES (?, 1, 0, 'multiple', 4, 4, ?)`,
        ruleBlockId, JSON.stringify({ type: "fixed_partial", partialScore: 1 }),
      );
      await db.run(
        "INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?, ?, 2, 0, 2)",
        ruleExamId, lockStudentId,
      );
      await db.run(
        `INSERT INTO question_scores
         (exam_id, student_id, question_number, block_id, score, max_score, score_type, selected_options)
         VALUES (?, ?, 1, ?, 2, 4, 'objective', ?)`,
        ruleExamId, lockStudentId, ruleBlockId, JSON.stringify(["A", "B"]),
      );
      const ruleHolder = await createConnection(getMariadbConfig());
      let ruleHolderCommitted = false;
      try {
        await ruleHolder.beginTransaction();
        await ruleHolder.query("UPDATE exams SET id = id WHERE id = ?", [ruleExamId]);
        const ruleBatchRequest = fetch(`http://127.0.0.1:${address.port}/api/exams/${ruleExamId}/scores/batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            studentIds: [lockStudentId],
            scores: [{ questionNumber: 1, scoreType: "objective", operation: "add", amount: 1 }],
          }),
        });
        await secondBatchArrived;
        await new Promise((resolve) => setTimeout(resolve, 250));
        // 持锁期间把合法步进从 1 分改为 2 分；旧规则会错误允许 3 分。
        await db.run(
          "UPDATE objective_questions SET scoring_rule_json = ? WHERE block_id = ? AND question_number = 1",
          JSON.stringify({ type: "fixed_partial", partialScore: 2 }), ruleBlockId,
        );
        await ruleHolder.commit();
        ruleHolderCommitted = true;
        const ruleBatchResponse = await ruleBatchRequest;
        const ruleBatchBody = await ruleBatchResponse.json() as { message?: string };
        assert.equal(ruleBatchResponse.status, 409, JSON.stringify(ruleBatchBody));
        assert.match(ruleBatchBody.message ?? "", /判分规则已变化/);
        const unchangedRuleScore = await db.get<{ score: number }>(
          "SELECT score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = 1 AND score_type = 'objective'",
          ruleExamId, lockStudentId,
        );
        assert.equal(Number(unchangedRuleScore?.score), 2, "锁内重载发现规则变化后不得按旧步长写入非法 3 分");
      } finally {
        if (!ruleHolderCommitted) await ruleHolder.rollback().catch(() => {});
        await ruleHolder.end();
        await db.run("DELETE FROM answer_overrides WHERE exam_id = ?", ruleExamId);
        await db.run("DELETE FROM exam_publish_events WHERE exam_id = ?", ruleExamId);
        await db.run("DELETE FROM student_scores WHERE exam_id = ?", ruleExamId);
        await db.run("DELETE FROM question_scores WHERE exam_id = ?", ruleExamId);
        await db.run("DELETE FROM exams WHERE id = ?", ruleExamId);
        await db.run("DELETE FROM answer_cards WHERE id = ?", ruleCardId);
      }
    } finally { await new Promise<void>((resolve, reject) => httpServer.close(error => error ? reject(error) : resolve())); }

    const { createAiAnalysisJob, getLatestAiAnalysisJob } = await import("../src/server/services/aiAnalysisJobs");
    const jobId = await createAiAnalysisJob({ examId: exam.lastInsertRowid, createdBy: student.lastInsertRowid });
    const savedReport = { model: "test", report: { overallJudgement: "持久化报告" } };
    await db.run("UPDATE ai_analysis_jobs SET status = 'done', result = ? WHERE id = ?", JSON.stringify(savedReport), jobId);
    const restored = await getLatestAiAnalysisJob({ examId: exam.lastInsertRowid }, student.lastInsertRowid);
    assert.equal(restored?.id, jobId);
    assert.deepEqual(restored?.result, savedReport);
    assert.equal(await getLatestAiAnalysisJob({ examId: exam.lastInsertRowid }, student.lastInsertRowid, 0), null);
    assert.equal(await getLatestAiAnalysisJob({ examId: exam.lastInsertRowid }, -1), null);
    await db.run("DELETE FROM ai_analysis_jobs WHERE id = ?", jobId);
    console.log("PASS: score-editing search route and persisted AI report recovery");
    await db.run("DELETE FROM exams WHERE id = ?", exam.lastInsertRowid);
    await db.run("DELETE FROM answer_cards WHERE id = 'receipt_ci'");
    await db.run("DELETE FROM users WHERE id = ?", student.lastInsertRowid);
    console.log("PASS: participant search, literal wildcard escaping, mixed-collation scanner receipts");

    // ===== 安全 R03 相关：题块列表 SQL 必须在真库可执行 =====
    // 历史实现把「各小题满分求和」写成「相关子查询里套派生表」，MariaDB 的派生表无法
    // 引用外层 abc.*（ERROR 1054 Unknown column），SQLite 又要求不同的别名规则，
    // 于是题块列表接口在 MariaDB 上整块 500。改为独立聚合查询后，这里做真库回归。
    const { listReviewBlocks } = await import("../src/server/services/ReviewService");
    await db.run("INSERT INTO answer_cards (id, title) VALUES ('blocks_ci', '题块列表回归')");
    const blocksExam = await db.run("INSERT INTO exams (name, card_id) VALUES ('题块列表回归', 'blocks_ci')");
    const blocksExamId = Number(blocksExam.lastInsertRowid);
    const blocksStudent = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('blocks_ci_student', 'test-only', '题块回归生', 3, '93010001')",
    );
    const blocksStudentId = Number(blocksStudent.lastInsertRowid);
    const otherStudent = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('blocks_ci_student2', 'test-only', '题块回归生2', 3, '93010002')",
    );
    const otherStudentId = Number(otherStudent.lastInsertRowid);
    const cropCols = `id, card_id, exam_id, student_id, source_type, source_record_id, block_id,
       block_title, block_type, page_number, segment_index, question_numbers, rect_json,
       image_path, width_px, height_px, dpi, status, review_round`;
    for (const [id, blockId, title, status, round] of [
      ["blocks_ci_1", "B1", "第 21-22 题", "ready", 0],
      ["blocks_ci_2", "B1", "第 21-22 题", "pending", 0],
      ["blocks_ci_3", "B2", "第 23 题", "reviewed", 1],
    ] as Array<[string, string, string, string, number]>) {
      await db.run(
        `INSERT INTO answer_block_crops (${cropCols})
         VALUES (?, 'blocks_ci', ?, ?, 'scan', ?, ?, ?, 'subjective', 1, 0, '[]', '{}', ?, 100, 200, 300, ?, ?)`,
        id, blocksExamId, status === "reviewed" ? otherStudentId : blocksStudentId,
        `blocks_ci_rec_${id}`, blockId, title, `data/blocks_ci/${id}.png`, status, round,
      );
    }
    await db.run(
      "INSERT INTO block_grading_config (exam_id, block_id, has_half_point) VALUES (?, 'B1', 1)",
      blocksExamId,
    );
    // 同一小题的多条落库分取 MAX(max_score) 后再累加；题块外的历史行不得串入
    for (const [studentId, blockId, questionNumber, maxScore] of [
      [blocksStudentId, "B1", 21, 10],
      [blocksStudentId, "B1", 22, 5],
      [otherStudentId, "B1", 21, 8],
      [otherStudentId, "B2", 23, 7],
      [blocksStudentId, null, 99, 100],
    ] as Array<[number, string | null, number, number]>) {
      await db.run(
        `INSERT INTO question_scores (exam_id, student_id, question_number, block_id, score, max_score, score_type)
         VALUES (?, ?, ?, ?, 0, ?, 'objective')`,
        blocksExamId, studentId, questionNumber, blockId, maxScore,
      );
    }
    const allBlocks = await listReviewBlocks(blocksExamId, db);
    assert.deepEqual(allBlocks.map((b) => b.blockId), ["B1", "B2"]);
    const [blockB1, blockB2] = allBlocks;
    assert.equal(Number(blockB1.totalCount), 2, "B1 应有两份切块");
    assert.equal(Number(blockB1.pendingCount), 2, "ready/pending 都计入待阅");
    assert.equal(Number(blockB1.reviewedCount), 0);
    assert.equal(Number(blockB1.hasHalfPoint), 1, "阅卷配置 HALF 位应带出");
    assert.equal(Number(blockB1.maxScore), 15, "B1 满分 = 21 题满分 10（跨生取 MAX）+ 22 题满分 5");
    assert.equal(Number(blockB2.maxScore), 7, "B2 满分只取本块小题");
    assert.equal(Number(blockB2.reviewedCount), 1);
    assert.equal((await listReviewBlocks(blocksExamId, db, ["B2"])).length, 1, "题块级授权只列出被分配的题块（R03）");
    assert.deepEqual(await listReviewBlocks(blocksExamId, db, []), [], "题块授权为空集时不返回任何题块（R03）");
    // MariaDB JSON columns can arrive as already-decoded arrays/objects. A
    // one-item array must stay an array when student score details load crops.
    const { listAnswerBlockCropsForStudent } = await import("../src/server/services/AnswerBlockCropService");
    const cropRect = { x: 17, y: 108, width: 176, height: 55 };
    await db.run("UPDATE answer_block_crops SET question_numbers=?,rect_json=? WHERE id='blocks_ci_1'",
      JSON.stringify([21]), JSON.stringify(cropRect));
    await db.run("UPDATE answer_block_crops SET question_numbers=?,rect_json=? WHERE id='blocks_ci_2'",
      JSON.stringify([21, 22]), JSON.stringify(cropRect));
    const studentCrops = await listAnswerBlockCropsForStudent(blocksExamId, blocksStudentId, db);
    assert.deepEqual(studentCrops.find(crop => crop.id === "blocks_ci_1")?.questionNumbers, [21]);
    assert.deepEqual(studentCrops.find(crop => crop.id === "blocks_ci_2")?.questionNumbers, [21, 22]);
    assert.deepEqual(studentCrops.find(crop => crop.id === "blocks_ci_1")?.rect, cropRect);
    assert.equal(studentCrops.find(crop => crop.id === "blocks_ci_1")?.maxScore, 10);
    assert.equal(studentCrops.find(crop => crop.id === "blocks_ci_2")?.maxScore, 15);
    console.log("PASS: MariaDB JSON crop arrays, coordinates and student-detail score aggregation");
    await db.run("DELETE FROM question_scores WHERE exam_id = ?", blocksExamId);
    await db.run("DELETE FROM block_grading_config WHERE exam_id = ?", blocksExamId);
    await db.run("DELETE FROM answer_block_crops WHERE exam_id = ?", blocksExamId);
    await db.run("DELETE FROM exams WHERE id = ?", blocksExamId);
    await db.run("DELETE FROM answer_cards WHERE id = 'blocks_ci'");
    await db.run("DELETE FROM users WHERE id IN (?, ?)", blocksStudentId, otherStudentId);
    console.log("PASS: review block listing (per-block max score, half-point, R03 block scope)");

    // ===== PR #312 CR7：参与子集过滤必须在真库跑通（SQL 报错 = 静默放行）=====
    // checkLadderParticipation 捕获异常后回退成「不过滤」（为的是没有 exam_participants 表的存量库），
    // 所以这条 SQL 一旦在 MariaDB 方言下语法不过（派生表缺别名、UNION 两侧列数不齐）
    // 就等于天梯参与收敛整条失效，而且没有任何错误日志可看见。SQLite 回归证不了这件事。
    const { AnalysisRepository: PartRepo } = await import("../src/server/repositories/AnalysisRepository");
    await db.run("INSERT INTO answer_cards (id, title) VALUES ('part_ci', '参与收敛回归')");
    const partExamIds: number[] = [];
    for (const [idx, name] of [["1-仅快照", "roster"], ["2-仅成绩", "score"], ["3-都没参加", "none"]] as Array<[string, string]>) {
      const r = await db.run("INSERT INTO exams (name, card_id) VALUES (?, 'part_ci')", `${name}${idx}`);
      partExamIds.push(Number(r.lastInsertRowid));
    }
    const [pSnap, pScore, pNone] = partExamIds;
    const partStudent = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('part_ci_student', 'test-only', '参与回归生', 3, '93010009')",
    );
    const partStudentId = Number(partStudent.lastInsertRowid);
    await db.run("INSERT INTO exam_participants (exam_id, student_id, source) VALUES (?, ?, 'roster')", pSnap, partStudentId);
    await db.run(
      "INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score) VALUES (?, ?, 0, 50, 50)",
      pScore, partStudentId,
    );
    const participated = await new PartRepo().filterParticipatedExamIds([...partExamIds].reverse(), partStudentId);
    assert.deepEqual(participated, [pScore, pSnap], "真库：快照与成绩两条出路都算参与，且保持调用方给的顺序");
    assert.deepEqual(await new PartRepo().filterParticipatedExamIds([pNone], partStudentId), [], "真库：未参与的场次被剔除");
    assert.deepEqual(await new PartRepo().filterParticipatedExamIds([], partStudentId), [], "真库：空集合不触发查询");
    await db.run("DELETE FROM exam_participants WHERE student_id = ?", partStudentId);
    await db.run("DELETE FROM student_scores WHERE student_id = ?", partStudentId);
    await db.run("DELETE FROM exams WHERE id IN (?, ?, ?)", pSnap, pScore, pNone);
    await db.run("DELETE FROM users WHERE id = ?", partStudentId);
    await db.run("DELETE FROM answer_cards WHERE id = 'part_ci'");
    console.log("PASS: ladder participation subset (exam_participants UNION student_scores)");

    // ===== PR #312 CR9：并发领取的「计数 + 占卷」必须落在同一个临界区 =====
    // 只做普通事务并不原子：MariaDB 下 5 个并发领取各自读到同一个旧持有量
    // （COUNT 走一致性快照，看不见对方未提交的 UPDATE），题块 2 份的配额能被领成 5 份。
    // 命名锁按教师加，且只在 MariaDB 侧需要（SQLite 单连接同步驱动，事务本身互斥）。
    const { claimNextPaper, ReviewPoolError, ReviewPoolScopeError, countHeldPapers } =
      await import("../src/server/services/ReviewPoolService");
    await db.run("INSERT INTO answer_cards (id, title) VALUES ('claim_ci', '并发领取回归')");
    const claimExam = await db.run("INSERT INTO exams (name, card_id) VALUES ('并发领取回归', 'claim_ci')");
    const claimExamId = Number(claimExam.lastInsertRowid);
    const claimTeacher = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id) VALUES ('claim_ci_teacher', 'test-only', '并发领取教师', 2)",
    );
    const claimTeacherId = Number(claimTeacher.lastInsertRowid);
    const claimStudent = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id, student_number) VALUES ('claim_ci_student', 'test-only', '并发领取生', 3, '93010003')",
    );
    const claimStudentId = Number(claimStudent.lastInsertRowid);
    for (let seq = 1; seq <= 5; seq++) {
      await db.run(
        `INSERT INTO answer_block_crops (${cropCols})
         VALUES (?, 'claim_ci', ?, ?, 'scan', ?, 'C1', '第 21 题', 'subjective', 1, 0, '[]', '{}', ?, 100, 200, 300, 'ready', 0)`,
        `claim_ci_${seq}`, claimExamId, claimStudentId,
        `claim_ci_rec_${seq}`, `data/claim_ci/claim_ci_${seq}.png`,
      );
    }
    const claimLockName = `px_review_claim_${claimTeacherId}`;
    // 前置体检：锁在突发前必须无人持有。命名锁是**连接级**状态，进程挂着不放锁时
    // 连接回池也不会释放它——本机就曾被一个「等 3000 秒」的旧会话占住同名锁，
    // 让后面每次领取都只看到「等待锁超时」，把配额回归误判成临界区失效。
    const holderBefore = await db.get<{ holder: number | null }>("SELECT IS_USED_LOCK(?) AS holder", claimLockName);
    assert.equal(holderBefore?.holder, null,
      `并发突发前该教师的领取锁无人持有（若失败：连接 ${holderBefore?.holder} 泄漏了锁，与本题无关）`);
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () => claimNextPaper(claimExamId, "C1", claimTeacherId, db)),
    );
    const succeeded = attempts.filter((a) => a.status === "fulfilled").length;
    const rejected = attempts.filter((a) => a.status === "rejected") as PromiseRejectedResult[];
    const heldAfter = await countHeldPapers(claimTeacherId, { examId: claimExamId, blockId: "C1" }, db);
    assert.equal(succeeded, 2,
      `并发领取的成功数不超过题块持有量配额（拒绝原因：${rejected.map((a) => (a.reason as Error).message).join(" | ")}）`);
    assert.equal(heldAfter.inBlock, 2, "并发下实际持有量与配额一致（修复前会超发）");
    assert.equal(
      attempts.filter((a) => a.status === "rejected" && a.reason instanceof ReviewPoolScopeError).length, 3,
      "其余领取以「持有量超限」明确拒绝，而不是静默少领",
    );
    const lockHolder = await db.get<{ holder: number | null }>("SELECT IS_USED_LOCK(?) AS holder", claimLockName);
    assert.equal(lockHolder?.holder, null, "领取结束后命名锁已释放（泄漏会让后续领取白等一个超时预算）");
    // 锁被占用时：等满预算后报错让客户端重试，绝不「拿不到锁就照常写」
    let claimLockWaitedMs = 0;
    await db.transaction(async (tx) => {
      const grabbed = await tx.get<{ locked: number }>("SELECT GET_LOCK(?, 0) AS locked", claimLockName);
      assert.equal(Number(grabbed?.locked), 1, "夹具可先占住该教师的领取锁");
      const startedAt = Date.now();
      await assert.rejects(
        () => claimNextPaper(claimExamId, "C1", claimTeacherId, db),
        (err: unknown) => err instanceof ReviewPoolError && err.message.includes("请重试"),
        "等锁超时返回可重试的错误，而不是绕过临界区继续领取",
      );
      // GET_LOCK 的等待参数单位是「秒」：曾把毫秒预算原样传入，3000 毫秒变成 3000 秒，
      // 一次并发挤兑就足以挂住请求并占满连接池。预算 3000 毫秒 → 判定必须落在几秒内。
      claimLockWaitedMs = Date.now() - startedAt;
      assert.ok(claimLockWaitedMs >= 2000 && claimLockWaitedMs < 6000,
        `等锁时长跟随毫秒预算（实际 ${claimLockWaitedMs} 毫秒）`);
      await tx.get("SELECT RELEASE_LOCK(?) AS released", claimLockName);
    });
    await db.run("DELETE FROM answer_block_crops WHERE exam_id = ?", claimExamId);
    await db.run("DELETE FROM exams WHERE id = ?", claimExamId);
    await db.run("DELETE FROM answer_cards WHERE id = 'claim_ci'");
    await db.run("DELETE FROM users WHERE id IN (?, ?)", claimTeacherId, claimStudentId);
    console.log(`PASS: review pool claim reservation (named lock, quota under concurrency, lock-timeout in ${claimLockWaitedMs}ms)`);

    // ===== PR #312 CR8/CR9：AI 名额的原子准入与在途占位（真库跨连接） =====
    // 进程内的串行链挡得住同进程突发，挡不住跨连接/跨进程：MariaDB 下两个请求各自读到
    // 同一份旧账本（COUNT 走一致性快照，看不见对方未提交的 INSERT），上限 8 能放进 11 个任务。
    // 命名锁 px_ai_admission 才是跨连接那一层保证，只有在真库里才测得到。
    const { reserveAiAnalysisJob } = await import("../src/server/services/aiAnalysisJobs");
    const { reserveAiCall, readAiQuotaSnapshot, AiQuotaError } = await import("../src/server/services/aiQuota");
    const { finalizeAiRun, markInterruptedAiRuns } = await import("../src/server/services/aiTelemetry");
    const { MAX_AI_ACTIVE_JOBS_PER_USER, MAX_AI_ACTIVE_JOBS_GLOBAL, AI_ACTIVE_RUN_STALE_MS, AI_ADMISSION_LOCK_TIMEOUT_MS } =
      await import("../src/shared/aiQuotaLimits");
    const aiTeacher = await db.run(
      "INSERT INTO users (username, password_hash, name, role_id) VALUES ('ai_ci_teacher', 'test-only', 'AI 并发准入教师', 2)"
    );
    const aiTeacherId = Number(aiTeacher.lastInsertRowid);
    const aiExam = await db.run("INSERT INTO exams (name) VALUES ('AI 并发准入回归')");
    const aiExamId = Number(aiExam.lastInsertRowid);
    const aiLockName = "px_ai_admission";
    // 前置体检与试卷池同款教训：命名锁是**连接级**状态，泄漏的旧会话会让每次准入只看到等锁超时，
    // 把名额回归误判成临界区失效。
    const aiHolderBefore = await db.get<{ holder: number | null }>("SELECT IS_USED_LOCK(?) AS holder", aiLockName);
    assert.equal(aiHolderBefore?.holder, null,
      `并发突发前 AI 准入锁无人持有（若失败：连接 ${aiHolderBefore?.holder} 泄漏了锁，与本题无关）`);
    const aiBurstSize = MAX_AI_ACTIVE_JOBS_PER_USER + 4;
    const aiAttempts = await Promise.allSettled(
      Array.from({ length: aiBurstSize }, () => reserveAiAnalysisJob({ examId: aiExamId, createdBy: aiTeacherId }))
    );
    const aiAdmitted = aiAttempts.filter((a) => a.status === "fulfilled").length;
    const aiRejected = aiAttempts.filter((a) => a.status === "rejected") as PromiseRejectedResult[];
    const aiQueued = Number((await db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM ai_analysis_jobs WHERE created_by = ? AND status = 'queued'", aiTeacherId))?.c ?? 0);
    assert.equal(aiAdmitted, MAX_AI_ACTIVE_JOBS_PER_USER,
      `并发提交 ${aiBurstSize} 次分析只放行名额内的 ${MAX_AI_ACTIVE_JOBS_PER_USER} 个（拒绝原因：${aiRejected.map((a) => (a.reason as Error).message).join(" | ")}）`);
    assert.equal(aiQueued, MAX_AI_ACTIVE_JOBS_PER_USER, "真库并发下排队任务数与名额一致（修复前会超发）");
    assert.equal(aiRejected.filter((a) => a.reason instanceof AiQuotaError).length, aiBurstSize - MAX_AI_ACTIVE_JOBS_PER_USER,
      "其余请求以配额错误明确拒绝（429 语义），而不是静默少建任务");
    // 锁被别的连接占住时：等满毫秒预算后给出可重试的拒绝，绝不「拿不到锁就照常写」
    let aiLockWaitedMs = 0;
    await db.transaction(async (tx) => {
      const grabbed = await tx.get<{ locked: number }>("SELECT GET_LOCK(?, 0) AS locked", aiLockName);
      assert.equal(Number(grabbed?.locked), 1, "夹具可先占住 AI 准入锁");
      const startedAt = Date.now();
      await assert.rejects(
        () => reserveAiAnalysisJob({ examId: aiExamId, createdBy: aiTeacherId }),
        (err: unknown) => err instanceof AiQuotaError && err.message.includes("请重试"),
        "等锁超时返回可重试的 429，而不是绕过临界区继续建任务"
      );
      // GET_LOCK 的等待参数单位是「秒」：把毫秒预算原样传入等于等 AI_ADMISSION_LOCK_TIMEOUT_MS 秒。
      aiLockWaitedMs = Date.now() - startedAt;
      assert.ok(aiLockWaitedMs >= Math.floor(AI_ADMISSION_LOCK_TIMEOUT_MS / 1000) * 1000
        && aiLockWaitedMs < AI_ADMISSION_LOCK_TIMEOUT_MS + 4000,
        `等锁时长跟随毫秒预算（预算 ${AI_ADMISSION_LOCK_TIMEOUT_MS} 毫秒，实际 ${aiLockWaitedMs} 毫秒）`);
      assert.equal(Number((await db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM ai_analysis_jobs WHERE created_by = ?", aiTeacherId))?.c ?? 0), aiQueued,
        "等锁失败期间没有写入任何任务行");
      await tx.get("SELECT RELEASE_LOCK(?) AS released", aiLockName);
    });
    const aiLockReleased = await db.get<{ holder: number | null }>("SELECT IS_USED_LOCK(?) AS holder", aiLockName);
    assert.equal(aiLockReleased?.holder, null, "准入结束后命名锁已释放（泄漏会让后续请求白等一个超时预算）");
    await db.run("DELETE FROM ai_analysis_jobs WHERE created_by = ?", aiTeacherId);
    // CR8：同步入口不建任务行，它以 success IS NULL 的运行行占位；回填即释放
    const aiReserved = await reserveAiCall(db, aiTeacherId, { feature: "knowledge_points" });
    assert.equal((await readAiQuotaSnapshot(db, aiTeacherId)).inFlightRuns?.user, 1,
      "同步调用的占位行计入在途名额（真库）");
    await finalizeAiRun(aiReserved, { success: true, latencyMs: 5 });
    assert.equal((await readAiQuotaSnapshot(db, aiTeacherId)).activeJobsForUser, 0,
      "回填后名额立即释放（真库）");
    // 崩溃残留：超过失效窗口的 success IS NULL 行不再压着名额，但仍留在计费账本里。
    // created_at 用 NOW()/DATE_SUB 写入——真库里直接绑带 `T` 的 ISO 会被 Incorrect datetime value 拒绝。
    const aiRunsBeforeZombie = (await readAiQuotaSnapshot(db, aiTeacherId)).runsLastHour;
    const aiZombieRow = await db.run(
      `INSERT INTO ai_analysis_runs (user_id, feature, stage, created_at)
       VALUES (?, 'knowledge_points', 'request', DATE_SUB(NOW(), INTERVAL ? SECOND))`,
      aiTeacherId, Math.ceil(AI_ACTIVE_RUN_STALE_MS / 1000) + 60
    );
    const aiZombieId = Number(aiZombieRow.lastInsertRowid);
    // 评审 B3：窗口内的那一行代表**别的实例正在真实执行**的调用（多实例部署、金丝雀/滚动更新）。
    // 清理若照旧无条件把 success IS NULL 全判中断，就是把别人的在途工作改成失败，
    // 还顺手把它的占位提前释放成可用名额——误杀与超发同时发生。
    const aiLiveRow = await db.run(
      `INSERT INTO ai_analysis_runs (user_id, feature, stage, created_at)
       VALUES (?, 'knowledge_points', 'request', NOW())`,
      aiTeacherId
    );
    const aiLiveId = Number(aiLiveRow.lastInsertRowid);
    const aiZombie = await readAiQuotaSnapshot(db, aiTeacherId);
    assert.equal(aiZombie.inFlightRuns?.user, 1,
      "失效窗口是名额判定的唯一口径：出窗的崩溃残留不占位，窗口内的在途行（含别的实例）仍占 1（真库）");
    assert.equal(aiZombie.runsLastHour, aiRunsBeforeZombie + 2, "两行都计入 1 小时调用次数（它们确实发起过）");
    const aiMarked = await markInterruptedAiRuns(db);
    assert.ok(aiMarked >= 1, `启动清理只标记超窗行并返回条数供启动日志核对（本次 ≥1，实际 ${aiMarked}）`);
    assert.equal((await db.get<{ error_code: string | null }>(
      "SELECT error_code FROM ai_analysis_runs WHERE id = ?", aiZombieId))?.error_code,
      "INTERRUPTED", "超窗残留被写明中断原因，控制台成功率不会把它算成成功");
    const aiLiveAfter = await db.get<{ success: number | null; error_code: string | null }>(
      "SELECT success, error_code FROM ai_analysis_runs WHERE id = ?", aiLiveId);
    assert.ok(aiLiveAfter?.success === null && !aiLiveAfter?.error_code,
      "窗口内的在途行在别的实例启动清理后仍是未回填状态（修复前会被改成 INTERRUPTED，实际 "
      + `${aiLiveAfter?.success}/${aiLiveAfter?.error_code}）`);
    assert.equal(Number((await db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM ai_analysis_runs WHERE user_id = ? AND success IS NOT NULL AND error_code = 'INTERRUPTED'",
      aiTeacherId))?.c ?? 0), 1, "清理结果与失效窗口严格一致：只有一行被判中断");
    await db.run("DELETE FROM ai_analysis_runs WHERE user_id = ?", aiTeacherId);
    const anonymousBaseline = await readAiQuotaSnapshot(db, null);
    const anonymousJob = await db.run("INSERT INTO ai_analysis_jobs (exam_id,status,created_by) VALUES (?, 'queued', ?)", aiExamId, aiTeacherId);
    const anonymousUserRun = await reserveAiCall(db, aiTeacherId, { feature: "knowledge_points" });
    const anonymousBefore = await readAiQuotaSnapshot(db, null);
    assert.equal(anonymousBefore.activeJobsGlobal, anonymousBaseline.activeJobsGlobal + 2);
    assert.equal(anonymousBefore.activeJobsForUser, 0);
    assert.equal(anonymousBefore.runsLastHour, 0);
    assert.equal(anonymousBefore.tokensLastDay, 0);
    const anonymousSlots = MAX_AI_ACTIVE_JOBS_GLOBAL - anonymousBefore.activeJobsGlobal;
    assert.ok(anonymousSlots > 0, "Anonymous burst requires free global capacity");
    const anonymousBurst = await Promise.allSettled(Array.from({ length: anonymousSlots + 3 },
      (_, index) => reserveAiCall(db, index % 2 === 0 ? null : undefined, { feature: "knowledge_points" })));
    const anonymousAdmitted = anonymousBurst.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    assert.equal(anonymousAdmitted.length, anonymousSlots, "Anonymous calls cannot exceed the remaining global capacity");
    assert.ok(anonymousBurst.every(result => result.status === "fulfilled"
      || (result.reason instanceof AiQuotaError && result.reason.retryAfterSeconds === 60)));
    assert.equal((await readAiQuotaSnapshot(db, null)).activeJobsGlobal, MAX_AI_ACTIVE_JOBS_GLOBAL);
    await assert.rejects(() => reserveAiCall(db, aiTeacherId, { feature: "exam_analysis" }), AiQuotaError,
      "Authenticated requests count anonymous reservations too");
    await finalizeAiRun(anonymousAdmitted[0], { success: true });
    const anonymousReplacement = await reserveAiCall(db, null, { feature: "knowledge_points" });
    assert.equal((await readAiQuotaSnapshot(db, undefined)).activeJobsGlobal, MAX_AI_ACTIVE_JOBS_GLOBAL);
    await db.run("DELETE FROM ai_analysis_jobs WHERE id = ?", anonymousJob.lastInsertRowid);
    for (const runId of [anonymousUserRun, ...anonymousAdmitted, anonymousReplacement]) {
      await db.run("DELETE FROM ai_analysis_runs WHERE id = ?", runId);
    }
    console.log("PASS: anonymous AI calls share global queued/in-flight capacity, atomic admission and release");
    await db.run("DELETE FROM exams WHERE id = ?", aiExamId);
    await db.run("DELETE FROM users WHERE id = ?", aiTeacherId);
    console.log(`PASS: ai admission reservation (named lock, quota under concurrency, in-flight placeholder, `
      + `stale-window-bounded startup sweep, lock-timeout in ${aiLockWaitedMs}ms)`);

    const upsert = buildUpsertSQL(db.dialect, "system_settings", ["key", "value"], ["key"]);
    const readValue = () => db.get<{ value: string }>("SELECT `value` FROM system_settings WHERE `key` = ?", "ci_test");
    const initial = "中文与 emoji 🧪 ' ?";
    await db.run(upsert, "ci_test", initial);
    assert.equal((await readValue())?.value, initial);
    await db.run(upsert, "ci_test", "updated");
    assert.equal((await readValue())?.value, "updated");
    await db.run(buildInsertIgnore(db.dialect, "system_settings", ["key", "value"]), "ci_test", "ignored");
    assert.equal((await readValue())?.value, "updated");
    console.log("PASS: parameter binding, utf8mb4, UPSERT, INSERT IGNORE");

    await db.transaction(async (tx) => {
      await tx.run(upsert, "ci_test", "committed");
    });
    assert.equal((await readValue())?.value, "committed");
    const rollback = new Error("intentional rollback");
    await assert.rejects(db.transaction(async (tx) => {
      await tx.run(upsert, "ci_test", "rolled back");
      await tx.run(upsert, "ci_rollback", "must not persist");
      throw rollback;
    }), (error: unknown) => error === rollback);
    assert.equal((await readValue())?.value, "committed");
    assert.equal(await db.get("SELECT `value` FROM system_settings WHERE `key` = ?", "ci_rollback"), null);
    assert.equal((await db.run("DELETE FROM system_settings WHERE `key` = ?", "ci_test")).changes, 1);
    assert.equal(await readValue(), null);
    console.log("PASS: transaction commit, rollback, delete");

    // ===== R22 扫描会话创建：会话行与其全部待上传页必须在同一事务内落库 =====
    // 路由用 `db.transaction(tx => …)` 写入 N 页；MariaDB 下若方言差异导致部分失败，
    // 会留下「会话存在但缺页」的半成品，客户端 complete 会因页数为 0 而卡死。
    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO twain_scan_sessions (id, card_id, name, dpi, duplex, color_mode, paper_size, page_count, identity_mode, status)
         VALUES ('r22_session', 'r22_card', 'r22_session', 300, 1, 'gray', 'A4', 3, 'qr', 'uploading')`);
      for (let page = 1; page <= 3; page++) {
        await tx.run(
          `INSERT INTO twain_scan_records (id, session_id, card_id, image_path, page_num, side, ocr_status)
           VALUES (?, 'r22_session', 'r22_card', ?, ?, ?, 'pending')`,
          `r22_token_${page}`, `pending:r22_token_${page}`, page, page === 1 ? "front" : "back");
      }
    });
    assert.equal(Number((await db.get<{ page_count: number }>("SELECT page_count FROM twain_scan_sessions WHERE id='r22_session'"))?.page_count), 3);
    assert.equal((await db.all("SELECT id FROM twain_scan_records WHERE session_id='r22_session'")).length, 3);
    await assert.rejects(db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO twain_scan_sessions (id, card_id, name, dpi, duplex, color_mode, paper_size, page_count, identity_mode, status)
         VALUES ('r22_rollback', 'r22_card', 'r22_rollback', 300, 1, 'gray', 'A4', 1, 'qr', 'uploading')`);
      await tx.run(
        `INSERT INTO twain_scan_records (id, session_id, card_id, image_path, page_num, side, ocr_status)
         VALUES ('r22_bad', 'r22_rollback', 'r22_card', 'pending:r22_bad', 1, 'front', 'pending')`);
      throw new Error("intentional session rollback");
    }));
    assert.equal(await db.get("SELECT id FROM twain_scan_sessions WHERE id='r22_rollback'"), null);
    assert.equal(await db.get("SELECT id FROM twain_scan_records WHERE id='r22_bad'"), null);
    await db.run("DELETE FROM twain_scan_records WHERE session_id='r22_session'");
    await db.run("DELETE FROM twain_scan_sessions WHERE id='r22_session'");
    console.log("PASS: scanner session + pending pages commit atomically, rollback leaves no half session (R22)");

    // Real MariaDB: replacing/clearing a head must also remove unmarked legacy links.
    const { ClassRepository } = await import("../src/server/repositories/ClassRepository");
    const classRepo = new ClassRepository();
    const headGrade = await db.run("INSERT INTO grades (name) VALUES ('head_cleanup_grade')");
    const headClass = await db.run("INSERT INTO classes (grade_id, name) VALUES (?, 'head_cleanup_class')", headGrade.lastInsertRowid);
    const otherHeadClass = await db.run("INSERT INTO classes (grade_id, name) VALUES (?, 'head_cleanup_other')", headGrade.lastInsertRowid);
    const headIds: number[] = [];
    for (let i = 0; i < 3; i++) {
      const teacher = await db.run("INSERT INTO users (username, password_hash, name, role_id, teacher_role, subject) VALUES (?, 'test-only', ?, 2, 'head_teacher', '数学')", `head_cleanup_${i}`, `head_cleanup_${i}`);
      headIds.push(Number(teacher.lastInsertRowid));
    }
    const headClassId = Number(headClass.lastInsertRowid);
    await db.run("INSERT INTO teacher_classes (teacher_id, class_id, subject, is_head_teacher) VALUES (?, ?, NULL, 1), (?, ?, NULL, 0), (?, ?, '数学', 0)", headIds[0], headClassId, headIds[1], headClassId, headIds[2], headClassId);
    await db.run("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, NULL)", headIds[1], otherHeadClass.lastInsertRowid);
    await classRepo.replaceClassHeadTeacher(headClassId, headIds[2]);
    assert.equal((await db.all("SELECT teacher_id FROM teacher_classes WHERE class_id = ?", headClassId)).length, 1);
    await classRepo.replaceClassHeadTeacher(headClassId, null);
    const retainedTeacher = await db.get<{ subject: string; is_head_teacher: number }>("SELECT subject, is_head_teacher FROM teacher_classes WHERE teacher_id = ? AND class_id = ?", headIds[2], headClassId);
    assert.equal(retainedTeacher?.subject, "数学");
    assert.equal(Number(retainedTeacher?.is_head_teacher), 0);
    assert.ok(await db.get("SELECT 1 FROM teacher_classes WHERE teacher_id = ? AND class_id = ?", headIds[1], otherHeadClass.lastInsertRowid));
    // A class with only unmarked old relationships can be cleared directly, too.
    await classRepo.replaceClassHeadTeacher(Number(otherHeadClass.lastInsertRowid), null);
    assert.equal((await db.all("SELECT teacher_id FROM teacher_classes WHERE class_id = ?", otherHeadClass.lastInsertRowid)).length, 0);
    console.log("PASS: head teacher cleanup preserves subject/other-class links and removes legacy links");
  } finally {
    resetAdapter();
    rmSync(bootstrapTmpDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
