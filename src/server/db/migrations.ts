import { scanCorrectionSchema } from "./scanCorrectionSchema";
import type Database from "better-sqlite3";
import { scannerSubmissionSchema } from "./scannerSubmissionSchema";

type ColumnInfo = { name: string; notnull?: number; dflt_value?: unknown };
type Migration = {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
};

function hasTable(db: Database.Database, tableName: string): boolean {
  const row = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
  ).get(tableName);
  return Boolean(row);
}

function tableColumns(db: Database.Database, tableName: string): ColumnInfo[] {
  if (!hasTable(db, tableName)) return [];
  return db.prepare(`PRAGMA table_info(${tableName})`).all() as ColumnInfo[];
}

function hasColumn(db: Database.Database, tableName: string, columnName: string): boolean {
  return tableColumns(db, tableName).some((column) => column.name === columnName);
}

function addColumnIfMissing(
  db: Database.Database,
  tableName: string,
  columnName: string,
  definition: string
): void {
  if (!hasTable(db, tableName)) return;
  if (!hasColumn(db, tableName, columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

function ensureTeacherPermissionsTable(db: Database.Database): void {
  if (hasTable(db, "teacher_permissions")) return;
  db.exec(`
    CREATE TABLE teacher_permissions (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      teacher_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      grade_id           INTEGER REFERENCES grades(id),
      can_view_scores    INTEGER DEFAULT 1,
      can_view_charts    INTEGER DEFAULT 1,
      can_view_students  INTEGER DEFAULT 1,
      created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(teacher_id, grade_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tp_teacher ON teacher_permissions(teacher_id);
  `);
}

function createObjectiveQuestionsIfMissing(db: Database.Database): void {
  if (hasTable(db, "objective_questions")) return;
  db.exec(`
    CREATE TABLE objective_questions (
      block_id        TEXT NOT NULL REFERENCES objective_blocks(id) ON DELETE CASCADE,
      question_number INTEGER NOT NULL,
      sort_order      INTEGER DEFAULT 0,
      mode            TEXT NOT NULL,
      option_count    INTEGER NOT NULL,
      score           REAL NOT NULL,
      option_layout   TEXT,
      scoring_rule_json TEXT,
      PRIMARY KEY (block_id, question_number)
    );
    CREATE INDEX IF NOT EXISTS idx_objective_questions_block ON objective_questions(block_id);
  `);
}

function makeExamCardIdNullable(db: Database.Database): void {
  const examColumns = tableColumns(db, "exams");
  const examCardCol = examColumns.find((column) => column.name === "card_id");
  if (!examCardCol || examCardCol.notnull !== 1) return;
  const hasAssignedFormula = examColumns.some((column) => column.name === "assigned_formula");
  const assignedFormulaSelect = hasAssignedFormula ? "assigned_formula" : "NULL";

  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN;
    CREATE TABLE exams_new (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      card_id       TEXT REFERENCES answer_cards(id),
      grade_id      INTEGER REFERENCES grades(id),
      class_id      INTEGER REFERENCES classes(id),
      subject       TEXT,
      start_time    DATETIME,
      end_time      DATETIME,
      status        TEXT DEFAULT 'draft',
      assigned_formula TEXT,
      retention_policy_id INTEGER REFERENCES data_retention_policies(id),
      created_by    INTEGER REFERENCES users(id),
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO exams_new (
      id, name, card_id, grade_id, class_id, subject, start_time, end_time,
      status, assigned_formula, retention_policy_id, created_by, created_at, updated_at
    )
    SELECT
      id, name, card_id, grade_id, class_id, subject, start_time, end_time,
      status, ${assignedFormulaSelect},
      retention_policy_id, created_by, created_at, updated_at
    FROM exams;
    DROP TABLE exams;
    ALTER TABLE exams_new RENAME TO exams;
    CREATE INDEX IF NOT EXISTS idx_exams_status ON exams(status);
    CREATE INDEX IF NOT EXISTS idx_exams_grade ON exams(grade_id);
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

function createTeacherClassesIfMissing(db: Database.Database): void {
  if (hasTable(db, "teacher_classes")) return;
  db.exec(`
    CREATE TABLE teacher_classes (
      teacher_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      class_id    INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      subject     TEXT,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (teacher_id, class_id)
    );
    CREATE INDEX IF NOT EXISTS idx_teacher_classes_teacher ON teacher_classes(teacher_id);
    CREATE INDEX IF NOT EXISTS idx_teacher_classes_class ON teacher_classes(class_id);
  `);
}

function createExportTemplatesIfMissing(db: Database.Database): void {
  if (hasTable(db, "export_templates")) return;
  db.exec(`
    CREATE TABLE export_templates (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slot          INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 4),
      name          TEXT NOT NULL DEFAULT '未命名',
      columns       TEXT NOT NULL,
      side_table_n  INTEGER DEFAULT 0,
      gap_cols      INTEGER DEFAULT 3,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_export_templates_user ON export_templates(user_id, slot);
  `);
}

function createAiProvidersIfMissing(db: Database.Database): void {
  if (hasTable(db, "ai_providers")) return;
  db.exec(`
    CREATE TABLE ai_providers (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name            TEXT NOT NULL,
      provider_type   TEXT NOT NULL,
      base_url        TEXT NOT NULL,
      api_key         TEXT NOT NULL,
      models          TEXT,
      is_active       INTEGER DEFAULT 1,
      sort_order      INTEGER DEFAULT 0,
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ai_providers_user ON ai_providers(user_id, provider_type);
  `);
}


function createAnswerOverridesIfMissing(db: Database.Database): void {
  if (hasTable(db, "answer_overrides")) return;
  db.exec(`
    CREATE TABLE answer_overrides (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
      card_id         TEXT NOT NULL,
      question_number INTEGER,
      question_id     TEXT,
      block_id        TEXT,
      score_type      TEXT NOT NULL,
      override_type   TEXT NOT NULL,
      old_value       TEXT,
      new_value       TEXT,
      created_by      INTEGER REFERENCES users(id),
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_answer_overrides_exam ON answer_overrides(exam_id);
  `);
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "answer-card-metadata",
    up(db) {
      addColumnIfMissing(db, "answer_cards", "sided", "TEXT DEFAULT 'double'");
      addColumnIfMissing(db, "answer_cards", "subject", "TEXT");
      addColumnIfMissing(db, "answer_cards", "subject_label", "TEXT");
      addColumnIfMissing(db, "answer_cards", "exam_date", "TEXT");
    }
  },
  {
    version: 2,
    name: "nullable-exam-card",
    up: makeExamCardIdNullable
  },
  {
    version: 3,
    name: "card-question-detail",
    up(db) {
      createObjectiveQuestionsIfMissing(db);
      addColumnIfMissing(db, "objective_blocks", "option_layout", "TEXT DEFAULT 'horizontal'");
      addColumnIfMissing(db, "objective_questions", "option_layout", "TEXT");
      addColumnIfMissing(db, "subjective_blocks", "block_kind", "TEXT DEFAULT 'answer'");
      addColumnIfMissing(db, "subjective_questions", "blanks_label_style", "TEXT");
      addColumnIfMissing(db, "subjective_questions", "blanks_items_json", "TEXT");
    }
  },
  {
    version: 4,
    name: "teacher-classes",
    up(db) {
      addColumnIfMissing(db, "users", "teacher_role", "TEXT DEFAULT NULL");
      addColumnIfMissing(db, "users", "subject", "TEXT");
      addColumnIfMissing(db, "users", "initial_password", "TEXT");
      createTeacherClassesIfMissing(db);
    }
  },
  {
    version: 5,
    name: "assigned-score-and-ai",
    up(db) {
      addColumnIfMissing(db, "student_scores", "assigned_score", "REAL");
      addColumnIfMissing(db, "exams", "assigned_formula", "TEXT");
      addColumnIfMissing(db, "users", "score_display_mode", "TEXT DEFAULT 'zscore'");
      addColumnIfMissing(db, "users", "review_confidence_threshold", "REAL DEFAULT 0.12");
      addColumnIfMissing(db, "users", "ai_api_key", "TEXT");
      createExportTemplatesIfMissing(db);
      createAiProvidersIfMissing(db);
    }
  },
  {
    version: 6,
    name: "score-editing-audit",
    up(db) {
      addColumnIfMissing(db, "student_scores", "manually_modified", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "student_scores", "modified_by", "INTEGER REFERENCES users(id)");
      addColumnIfMissing(db, "student_scores", "modified_at", "DATETIME");
      addColumnIfMissing(db, "question_scores", "manually_modified", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "question_scores", "modified_by", "INTEGER REFERENCES users(id)");
      addColumnIfMissing(db, "question_scores", "modified_at", "DATETIME");
      createAnswerOverridesIfMissing(db);
    }
  },
  {
    version: 7,
    name: "background-opacity",
    up(db) {
      if (hasColumn(db, "users", "background_opacity")) return;
      db.exec("ALTER TABLE users ADD COLUMN background_opacity REAL DEFAULT 0");
      if (hasColumn(db, "users", "show_background")) {
        db.exec("UPDATE users SET background_opacity = CASE WHEN show_background = 1 THEN 0.12 ELSE 0 END");
      }
    }
  },
  {
    version: 8,
    name: "exam-groups",
    up(db) {
      if (!hasTable(db, "exam_groups")) {
        db.exec(`
          CREATE TABLE exam_groups (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            name            TEXT NOT NULL,
            description     TEXT,
            source          TEXT DEFAULT 'manual',
            start_date      TEXT,
            end_date        TEXT,
            grade_id        INTEGER REFERENCES grades(id),
            tag             TEXT,
            status          TEXT DEFAULT 'active',
            is_official     INTEGER DEFAULT 0,
            total_score_mode TEXT DEFAULT 'raw',
            only_full_participants INTEGER DEFAULT 0,
            created_by      INTEGER REFERENCES users(id),
            created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `);
      } else {
        // Ensure all columns exist (compat with main's simpler version)
        addColumnIfMissing(db, "exam_groups", "description", "TEXT");
        addColumnIfMissing(db, "exam_groups", "source", "TEXT DEFAULT 'manual'");
        addColumnIfMissing(db, "exam_groups", "start_date", "TEXT");
        addColumnIfMissing(db, "exam_groups", "end_date", "TEXT");
        addColumnIfMissing(db, "exam_groups", "grade_id", "INTEGER REFERENCES grades(id)");
        addColumnIfMissing(db, "exam_groups", "tag", "TEXT");
        addColumnIfMissing(db, "exam_groups", "status", "TEXT DEFAULT 'active'");
        addColumnIfMissing(db, "exam_groups", "is_official", "INTEGER DEFAULT 0");
        addColumnIfMissing(db, "exam_groups", "total_score_mode", "TEXT DEFAULT 'raw'");
        addColumnIfMissing(db, "exam_groups", "only_full_participants", "INTEGER DEFAULT 0");
      }
      if (!hasTable(db, "exam_group_members")) {
        db.exec(`
          CREATE TABLE exam_group_members (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id        INTEGER NOT NULL REFERENCES exam_groups(id) ON DELETE CASCADE,
            exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
            sort_order      INTEGER DEFAULT 0,
            created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(group_id, exam_id)
          );
          CREATE INDEX IF NOT EXISTS idx_exam_group_members_group ON exam_group_members(group_id);
          CREATE INDEX IF NOT EXISTS idx_exam_group_members_exam ON exam_group_members(exam_id);
        `);
      }
    }
  },
  {
    version: 9,
    name: "original-paper-and-knowledge-points",
    up(db) {
      // answer_cards 新增原卷相关列
      addColumnIfMissing(db, "answer_cards", "has_original_paper", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "answer_cards", "original_paper_filename", "TEXT");
      addColumnIfMissing(db, "answer_cards", "original_paper_path", "TEXT");
      addColumnIfMissing(db, "answer_cards", "question_range", "TEXT");
      addColumnIfMissing(db, "answer_cards", "extra_notes", "TEXT");
      addColumnIfMissing(db, "answer_cards", "knowledge_points_text", "TEXT");

      // users 新增教师个人设置
      addColumnIfMissing(db, "users", "require_original_paper", "INTEGER DEFAULT 1");
      addColumnIfMissing(db, "users", "highlight_missing_paper", "INTEGER DEFAULT 1");

      // 新建知识点字典表（与成绩联动）
      if (!hasTable(db, "knowledge_points")) {
        db.exec(`
          CREATE TABLE knowledge_points (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            card_id         TEXT NOT NULL REFERENCES answer_cards(id) ON DELETE CASCADE,
            question_number INTEGER NOT NULL,
            point_text      TEXT NOT NULL,
            category        TEXT,
            sort_order      INTEGER DEFAULT 0,
            created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(card_id, question_number, point_text)
          );
          CREATE INDEX IF NOT EXISTS idx_kp_card ON knowledge_points(card_id);
          CREATE INDEX IF NOT EXISTS idx_kp_card_question ON knowledge_points(card_id, question_number);
        `);
      }
    }
  },
  {
    version: 10,
    name: "twain-scan-tables",
    up(db) {
      if (!hasTable(db, "twain_scan_sessions")) {
        db.exec(`
          CREATE TABLE twain_scan_sessions (
            id          TEXT PRIMARY KEY,
            card_id     TEXT NOT NULL,
            name        TEXT NOT NULL DEFAULT '',
            dpi         INTEGER NOT NULL DEFAULT 300,
            duplex      INTEGER NOT NULL DEFAULT 1,
            color_mode  TEXT NOT NULL DEFAULT 'gray',
            paper_size  TEXT NOT NULL DEFAULT 'A4',
            page_count  INTEGER NOT NULL DEFAULT 0,
            status      TEXT NOT NULL DEFAULT 'pending',
            error_msg   TEXT,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );

          CREATE TABLE twain_scan_records (
            id              TEXT PRIMARY KEY,
            session_id      TEXT NOT NULL REFERENCES twain_scan_sessions(id) ON DELETE CASCADE,
            card_id         TEXT NOT NULL,
            student_id      TEXT,
            student_conf    REAL,
            image_path      TEXT NOT NULL,
            page_num        INTEGER NOT NULL DEFAULT 1,
            side            TEXT NOT NULL DEFAULT 'front',
            ocr_status      TEXT NOT NULL DEFAULT 'pending',
            scan_quality    REAL,
            ocr_error       TEXT,
            created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
            recognized_at   DATETIME
          );

          CREATE TABLE twain_recognition_results (
            id              TEXT PRIMARY KEY,
            scan_record_id  TEXT UNIQUE NOT NULL REFERENCES twain_scan_records(id) ON DELETE CASCADE,
            objective_json  TEXT,
            subjective_json TEXT,
            total_score     REAL,
            max_score       REAL,
            grade_status    TEXT NOT NULL DEFAULT 'pending',
            created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
          );

          CREATE TABLE twain_student_grading_results (
            session_id    TEXT NOT NULL,
            student_id    TEXT NOT NULL,
            objective_json  TEXT,
            subjective_json TEXT,
            total_score   REAL,
            max_score     REAL,
            page_count    INTEGER NOT NULL DEFAULT 1,
            created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (session_id, student_id)
          );

          CREATE INDEX IF NOT EXISTS idx_twain_sessions_card ON twain_scan_sessions(card_id);
          CREATE INDEX IF NOT EXISTS idx_twain_records_session ON twain_scan_records(session_id);
          CREATE INDEX IF NOT EXISTS idx_twain_records_card ON twain_scan_records(card_id);
          CREATE INDEX IF NOT EXISTS idx_twain_records_student ON twain_scan_records(student_id);
          CREATE INDEX IF NOT EXISTS idx_twain_recognition_scan ON twain_recognition_results(scan_record_id);
          CREATE INDEX IF NOT EXISTS idx_twain_sgr_session ON twain_student_grading_results(session_id);
          CREATE INDEX IF NOT EXISTS idx_twain_sgr_student ON twain_student_grading_results(student_id);
        `);
      }
      // Migrate old scanner.db data if it exists (one-time)
      // Handled separately by migrate-to-mariadb.ts
    }
  },
  {
    version: 11,
    name: "api-keys",
    up(db) {
      if (!hasTable(db, "api_keys")) {
        db.exec(`
          CREATE TABLE api_keys (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            name         TEXT NOT NULL,
            api_key      TEXT NOT NULL UNIQUE,
            scope        TEXT NOT NULL DEFAULT 'scanner',
            is_active    INTEGER DEFAULT 1,
            created_by   INTEGER REFERENCES users(id),
            created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `);
      }
      // v1.6.0: 为 twain_scan_records 添加 uploaded 字段
      if (hasTable(db, "twain_scan_records") && !hasColumn(db, "twain_scan_records", "uploaded")) {
        db.exec("ALTER TABLE twain_scan_records ADD COLUMN uploaded INTEGER DEFAULT 0");
      }
    }
  },
  {
    // 性能优化：成绩分析高频查询复合索引 (CREATE INDEX IF NOT EXISTS 幂等)
    version: 12,
    name: "analysis-performance-indexes",
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_total
          ON student_scores(exam_id, total_score);
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_assigned
          ON student_scores(exam_id, assigned_score);
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_student
          ON student_scores(exam_id, student_id);
        CREATE INDEX IF NOT EXISTS idx_question_scores_exam_type
          ON question_scores(exam_id, score_type);
        CREATE INDEX IF NOT EXISTS idx_exams_grade_class
          ON exams(grade_id, class_id);
      `);
    }
  },
  {
    version: 13,
    name: "system-settings",
    up(db) {
      if (hasTable(db, "system_settings")) return;
      db.exec(`
        CREATE TABLE system_settings (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?)")
        .run("ladder_enabled", "1");
    }
  },
  {
    version: 14,
    name: "answer-block-crops",
    up(db) {
      if (!hasTable(db, "answer_block_crops")) {
        db.exec(`
          CREATE TABLE answer_block_crops (
            id               TEXT PRIMARY KEY,
            card_id          TEXT NOT NULL,
            exam_id          INTEGER REFERENCES exams(id) ON DELETE CASCADE,
            student_id       INTEGER REFERENCES users(id),
            student_number   TEXT,
            source_type      TEXT NOT NULL,
            source_record_id TEXT NOT NULL,
            block_id         TEXT NOT NULL,
            block_title      TEXT,
            block_type       TEXT NOT NULL,
            page_number      INTEGER NOT NULL,
            segment_index    INTEGER NOT NULL,
            question_numbers TEXT NOT NULL,
            rect_json        TEXT NOT NULL,
            image_path       TEXT NOT NULL,
            width_px         INTEGER NOT NULL,
            height_px        INTEGER NOT NULL,
            dpi              INTEGER NOT NULL,
            status           TEXT DEFAULT 'ready',
            created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(source_type, source_record_id, block_id, page_number, segment_index)
          );
        `);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_answer_block_crops_exam_student
          ON answer_block_crops(exam_id, student_id);
        CREATE INDEX IF NOT EXISTS idx_answer_block_crops_source
          ON answer_block_crops(source_type, source_record_id);
        CREATE INDEX IF NOT EXISTS idx_answer_block_crops_block
          ON answer_block_crops(card_id, block_id);
      `);
    }
  },
  {
    version: 15,
    name: "exam-groups-source-fix",
    up(db) {
      // 修复：老数据库 exam_groups 表缺少 source 等列（migration v8 早期版本未包含这些列）
      if (hasTable(db, "exam_groups")) {
        addColumnIfMissing(db, "exam_groups", "description", "TEXT");
        addColumnIfMissing(db, "exam_groups", "source", "TEXT DEFAULT 'manual'");
        addColumnIfMissing(db, "exam_groups", "start_date", "TEXT");
        addColumnIfMissing(db, "exam_groups", "end_date", "TEXT");
        addColumnIfMissing(db, "exam_groups", "grade_id", "INTEGER REFERENCES grades(id)");
        addColumnIfMissing(db, "exam_groups", "tag", "TEXT");
        addColumnIfMissing(db, "exam_groups", "status", "TEXT DEFAULT 'active'");
        addColumnIfMissing(db, "exam_groups", "is_official", "INTEGER DEFAULT 0");
        addColumnIfMissing(db, "exam_groups", "total_score_mode", "TEXT DEFAULT 'raw'");
        addColumnIfMissing(db, "exam_groups", "only_full_participants", "INTEGER DEFAULT 0");
      }
    }
  },
  {
    version: 16,
    name: "teacher-permissions",
    up(db) {
      if (!hasTable(db, "teacher_permissions")) {
        db.exec(`
          CREATE TABLE teacher_permissions (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            teacher_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            grade_id           INTEGER REFERENCES grades(id),
            can_view_scores    INTEGER DEFAULT 1,
            can_view_charts    INTEGER DEFAULT 1,
            can_view_students  INTEGER DEFAULT 1,
            created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(teacher_id, grade_id)
          );
          CREATE INDEX IF NOT EXISTS idx_tp_teacher ON teacher_permissions(teacher_id);
        `);
      }
    }
  },
  {
    version: 18,
    name: "system-ai-provider",
    up(db) {
      // ai_providers 新增 is_system 标记（v1.8.0 系统级 AI 配置）
      addColumnIfMissing(db, "ai_providers", "is_system", "INTEGER DEFAULT 0");
    }
  },
  {
    version: 19,
    name: "online-review-v2",
    up(db) {
      // 1. review_assignments — 阅卷任务分配
      if (!hasTable(db, "review_assignments")) {
        db.exec(`
          CREATE TABLE review_assignments (
            id                   INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id              INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
            block_id             TEXT NOT NULL,
            teacher_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            student_count        INTEGER DEFAULT 0,
            assigned_student_ids TEXT,
            created_at           DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(exam_id, block_id, teacher_id)
          );
          CREATE INDEX IF NOT EXISTS idx_ra_exam_block ON review_assignments(exam_id, block_id);
          CREATE INDEX IF NOT EXISTS idx_ra_teacher ON review_assignments(teacher_id);
        `);
      }

      // 2. review_sessions — 断点续批
      if (!hasTable(db, "review_sessions")) {
        db.exec(`
          CREATE TABLE review_sessions (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            teacher_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            exam_id       INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
            block_id      TEXT NOT NULL,
            current_index INTEGER DEFAULT 0,
            position_json TEXT,
            draft_scores  TEXT,
            updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(teacher_id, exam_id, block_id)
          );
          CREATE INDEX IF NOT EXISTS idx_rs_teacher ON review_sessions(teacher_id);
        `);
      }

      // 3. review_annotations — 批注
      if (!hasTable(db, "review_annotations")) {
        db.exec(`
          CREATE TABLE review_annotations (
            id          TEXT PRIMARY KEY,
            crop_id     TEXT NOT NULL REFERENCES answer_block_crops(id) ON DELETE CASCADE,
            reviewer_id INTEGER NOT NULL REFERENCES users(id),
            type        TEXT NOT NULL CHECK(type IN ('text', 'drawing')),
            data_json   TEXT NOT NULL,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_rannot_crop ON review_annotations(crop_id);
        `);
      }

      // 4. block_grading_config — 逐题块网阅设置
      if (!hasTable(db, "block_grading_config")) {
        db.exec(`
          CREATE TABLE block_grading_config (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id            INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
            block_id           TEXT NOT NULL,
            dispute_threshold  REAL DEFAULT 2,
            rounding           TEXT DEFAULT 'ceil',
            arbitrator_id      INTEGER REFERENCES users(id),
            review_mode        INTEGER DEFAULT 1,
            created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(exam_id, block_id)
          );
          CREATE INDEX IF NOT EXISTS idx_bgc_exam ON block_grading_config(exam_id);
        `);
      }

      // 5. answer_block_crops — 加阅卷溯源字段
      addColumnIfMissing(db, "answer_block_crops", "reviewer_id",     "INTEGER REFERENCES users(id)");
      addColumnIfMissing(db, "answer_block_crops", "reviewed_at",     "DATETIME");
      addColumnIfMissing(db, "answer_block_crops", "review_round",    "INTEGER DEFAULT 1");
      addColumnIfMissing(db, "answer_block_crops", "final_score",     "REAL");
      addColumnIfMissing(db, "answer_block_crops", "final_score_by",  "INTEGER REFERENCES users(id)");
      addColumnIfMissing(db, "answer_block_crops", "score_breakdown", "TEXT");

      // 6. users — Tab 栏开关
      addColumnIfMissing(db, "users", "show_tab_bar", "INTEGER DEFAULT 0");

      // 7. exams — 阅卷模式
      addColumnIfMissing(db, "exams", "review_mode",    "INTEGER DEFAULT 1");
      addColumnIfMissing(db, "exams", "review_enabled", "INTEGER DEFAULT 0");
    }
  },
  {
    version: 20,
    name: "subjective-grid-json",
    up(db) {
      addColumnIfMissing(db, "subjective_questions", "line_grid_json", "TEXT");
      addColumnIfMissing(db, "subjective_questions", "essay_grid_json", "TEXT");
    }
  },
  {
    version: 21,
    name: "subjective-score-grid-json",
    up(db) {
      addColumnIfMissing(db, "subjective_questions", "score_grid_json", "TEXT");
    }
  },
  // v22: 性能复合索引对齐 — 幂等空操作 (SQLite v12 已创建,这里保持与 MariaDB v22 版本号一致)
  // 注: SQLite v17 被跳过是 PR133 合并时的有意设计 — v9 已等价覆盖 "original-paper-and-knowledge-points"
  {
    version: 22,
    name: "analysis-performance-indexes-parity",
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_total
          ON student_scores(exam_id, total_score);
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_assigned
          ON student_scores(exam_id, assigned_score);
        CREATE INDEX IF NOT EXISTS idx_student_scores_exam_student
          ON student_scores(exam_id, student_id);
        CREATE INDEX IF NOT EXISTS idx_question_scores_exam_type
          ON question_scores(exam_id, score_type);
        CREATE INDEX IF NOT EXISTS idx_exams_grade_class
          ON exams(grade_id, class_id);
      `);
    }
  },
  // v23 (origin/main, #184): 安全引导 + 扫描批次状态
  {
    version: 23,
    name: "security-bootstrap-and-grading-status",
    up(db) {
      addColumnIfMissing(db, "users", "password_change_required", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "success_count", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "failure_count", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "error_summary", "TEXT");
    }
  },
  // v24 (v1.9.4 分支): 网阅打分与分配增强
  {
    version: 24,
    name: "online-review-grading-enhancements-1.9.4",
    up(db) {
      // 1. block_grading_config 新列
      addColumnIfMissing(db, "block_grading_config", "has_half_point", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "block_grading_config", "auto_reassign_no_arb", "INTEGER NOT NULL DEFAULT 1");
      addColumnIfMissing(db, "block_grading_config", "workload_balance_threshold", "INTEGER NOT NULL DEFAULT 4");

      // 2. review_assignments 新列
      addColumnIfMissing(db, "review_assignments", "auto_assigned", "INTEGER NOT NULL DEFAULT 0");

      // 3. system_settings 补齐 updated_at（与 MariaDB 表结构 parity）
      addColumnIfMissing(db, "system_settings", "updated_at", "TEXT");

      // 4. system_settings 默认键（可重复执行）
      const ensureSetting = db.prepare(
        "INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, ?)"
      );
      const defaults: Array<[string, string]> = [
        ["allow_half_point", "1"],
        ["default_dispute_threshold", "2"],
        ["default_rounding", "ceil"],
        ["auto_reassign_policy", "1"],
        ["workload_balance_threshold", "4"],
      ];
      for (const [key, value] of defaults) {
        ensureSetting.run(key, value);
      }
    }
  },
  // v25 (v1.9.4 修复): 补齐 security-bootstrap(v23) 因迁移重编号被跳过而缺失的列
  // 背景：合并前 online-review-grading-enhancements 曾占用 v23 并已被记入 schema_migrations；
  // 合并后把它重编号为 v24、把 security-bootstrap 放到 v23，导致执行器按版本号判重而跳过了
  // v23，password_change_required 等列永久缺失，ensureDefaultAdmin() 启动即崩。本迁移幂等补回。
  {
    version: 25,
    name: "backfill-security-bootstrap-columns",
    up(db) {
      addColumnIfMissing(db, "users", "password_change_required", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "success_count", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "failure_count", "INTEGER DEFAULT 0");
      addColumnIfMissing(db, "scan_batches", "error_summary", "TEXT");
    }
  },
  // v26 (v1.9.4 设置重构): 原卷两开关提升为纯全局 + 清理误放全局的网阅死键
  // - users.require_original_paper / highlight_missing_paper 个人列标记废弃（保留数据，不再读取）；
  //   改由 system_settings 统一控制，管理员在全局设置页设定，全平台遵从。
  // - 清理 v1.9.4 误放在全局设置页的 5 个网阅键（后端从未消费），改归各考试「网阅设置」默认模板。
  {
    version: 26,
    name: "global-original-paper-and-cleanup-review-defaults",
    up(db) {
      const ensureSetting = db.prepare(
        "INSERT OR IGNORE INTO system_settings (`key`, value) VALUES (?, ?)"
      );
      ensureSetting.run("require_original_paper", "1");
      ensureSetting.run("highlight_missing_paper", "1");

      const dropDead = db.prepare(
        "DELETE FROM system_settings WHERE `key` IN (?, ?, ?, ?, ?)"
      );
      dropDead.run(
        "allow_half_point",
        "default_dispute_threshold",
        "default_rounding",
        "auto_reassign_policy",
        "workload_balance_threshold"
      );
    }
  },
  // v27 (1.9.5): 题块总分评分模式 — 新增评分模式与拆分策略字段
  {
    version: 27,
    name: "block-grading-scoring-mode",
    up(db) {
      addColumnIfMissing(db, "block_grading_config", "scoring_mode", "TEXT NOT NULL DEFAULT 'block_total'");
      addColumnIfMissing(db, "block_grading_config", "score_distribution", "TEXT NOT NULL DEFAULT 'proportional'");
    }
  },
  // v28 (1.9.6): 演示数据归属标记 — 给 users/answer_cards/classes/grades 增加 is_demo 列，
  // 使 clearDemoData() 不再依赖硬编码学号/用户名/班级名/答题卡 ID 判断，避免误删真实数据。
  {
    version: 28,
    name: "demo-data-source-flag",
    up(db) {
      addColumnIfMissing(db, "users", "is_demo", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "answer_cards", "is_demo", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "classes", "is_demo", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "grades", "is_demo", "INTEGER NOT NULL DEFAULT 0");
    }
  },
  // v29: 成绩分析增强 — question_scores 记录学生所选选项（JSON 数组），
  // 使逐题选项分析/跨班选项对比可用；同时写入成绩分析阈值全局默认配置。
  {
    version: 29,
    name: "selected-options-and-analysis-thresholds",
    up(db) {
      addColumnIfMissing(db, "question_scores", "selected_options", "TEXT");
      if (hasTable(db, "system_settings")) {
        const ensureSetting = db.prepare(
          "INSERT OR IGNORE INTO system_settings (`key`, value) VALUES (?, ?)"
        );
        ensureSetting.run("analysis_pass_rate", "0.6");
        ensureSetting.run("analysis_excellent_rate", "0.9");
        ensureSetting.run("analysis_segment_size", "10");
        ensureSetting.run("analysis_error_tiers", "70,50,30");
      }
    }
  },
  // v30: 填空题升级 — 主观题新增 annotation（文字注释/题干说明），
  // 与逐空 blanks_items_json 的自定义横线、subjective_question_images 的插图配合使用。
  {
    version: 30,
    name: "subjective-question-annotation",
    up(db) {
      addColumnIfMissing(db, "subjective_questions", "annotation", "TEXT");
    }
  },
  // v31 (Issue #177): 大考合集文理分科 —— 升 v31 以避让 main 已占用的 v30 (subjective-question-annotation)
  // - users.track：学生文/理属性（'arts' 文科 / 'science' 理科）
  // - exam_group_members.track_type：考试组内科目归属（common 共同 / arts 文科 / science 理科）
  {
    version: 31,
    name: "exam-group-arts-science-track",
    up(db) {
      addColumnIfMissing(db, "users", "track", "TEXT");
      addColumnIfMissing(db, "exam_group_members", "track_type", "TEXT NOT NULL DEFAULT 'common'");
    }
  },
  // v32 (Issue #174): 网阅试卷池 — answer_block_crops 增加领取锁定字段。
  // claimed_by/claimed_at 标记当前领取人；claim_count 记录累计领取次数（复核轮次参考）。
  {
    version: 32,
    name: "online-review-paper-pool",
    up(db) {
      addColumnIfMissing(db, "answer_block_crops", "claimed_by", "INTEGER REFERENCES users(id)");
      addColumnIfMissing(db, "answer_block_crops", "claimed_at", "DATETIME");
      addColumnIfMissing(db, "answer_block_crops", "claim_count", "INTEGER NOT NULL DEFAULT 0");
      db.exec("CREATE INDEX IF NOT EXISTS idx_answer_block_crops_pool ON answer_block_crops(exam_id, block_id, status, claimed_by)");
    }
  },
  // v33: 前端皮肤偏好 — users.theme_skin 存储皮肤 ID（'flat'=明澈 Flat 2.0 默认，
  // 未来新增皮肤在此登记）。账号级持久化，前端登录后下发同步（见 readus/SKIN-THEME.md）。
  {
    version: 33,
    name: "user-theme-skin",
    up(db) {
      addColumnIfMissing(db, "users", "theme_skin", "TEXT DEFAULT 'flat'");
    }
  },
  // v34 (Issue #178): 考试模式切换 — quiz=晨测(全量权限) / formal=大考(精细权限)。
  // 注：v33 已由皮肤主题 PR 占用，这里从 v34 起号，避免迁移版本冲突。
  {
    version: 34,
    name: "exam-mode-dual-permission",
    up(db) {
      addColumnIfMissing(db, "exams", "exam_mode", "TEXT NOT NULL DEFAULT 'formal'");
    }
  },
  // v35: 首页「最新出分」— exams.closed_at 记录结考/出分时间；历史 closed 考试用 updated_at 回填
  {
    version: 35,
    name: "exam-closed-at",
    up(db) {
      addColumnIfMissing(db, "exams", "closed_at", "DATETIME");
      db.exec("UPDATE exams SET closed_at = updated_at WHERE status = 'closed' AND closed_at IS NULL");
    }
  },
  // v36: review_round 语义是「已完成轮数」，新切块应为 0（历史默认 1 导致首评即报
  // 「已达到评分上限」）。仅重置尚无任何评分历史的切块，已评/争议卷保留原值。
  {
    version: 36,
    name: "review-round-fresh-crops-zero",
    up(db) {
      db.exec(
        "UPDATE answer_block_crops SET review_round = 0 WHERE score_breakdown IS NULL OR score_breakdown = '' OR score_breakdown = '[]'"
      );
    }
  },
  // v37: 逐题分析/下钻复合索引（computeQuestionAnalysis / getQuestionStudentScores / getOptionAnalysis
  // 均按 exam_id (+ question_number) (+ score_type) 过滤）；CREATE INDEX IF NOT EXISTS 幂等。
  {
    version: 37,
    name: "question-scores-exam-question-type-index",
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_question_scores_exam_question_type
          ON question_scores(exam_id, question_number, score_type);
      `);
    }
  },
  // v38: AI 学情分析异步任务表（建议 5）——结果落库顺便作为 AI 分析持久缓存
  {
    version: 38,
    name: "ai-analysis-jobs",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_analysis_jobs (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          exam_id    INTEGER,
          group_id   INTEGER,
          class_id   INTEGER,
          status     TEXT NOT NULL DEFAULT 'queued',
          result     TEXT,
          error      TEXT,
          model      TEXT,
          created_by INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_ai_jobs_status ON ai_analysis_jobs(status);
      `);
    }
  },
  // ── 迁移编号台账（多分支合并后，作废编号请勿复用）────────────────────
  // v39/v40 作废：main 血统库把 v39 记为 knowledge_points.track_type 回补，本分支
  // 早期版本（5db2a2d 及之前）把 v39/v40 记为控制台地基/权限唯一约束——任一侧已
  // 初始化的库都会因版本号已记录而跳过另一侧内容。
  // main（#253 BUG-1/2）的 v39/v40 内容已并入本分支最终编号：v39 → v43（track_type 回补）、
  // v40 → v44 前置 ensureTeacherPermissionsTable（存量库 teacher_permissions 缺失补建，BUG-1）。
  // v41/v42 属成绩公布管理（PR #256「成绩公布更新」，分支已推送、血统已存在，保留原号）。
  // v43–v45 为本分支三个迁移的最终编号，内容全部幂等（重复列/表自动跳过），
  // 对 main 血统 / 本分支旧编号血统 / PR #256 血统 / 全新库均安全。
  // v41 (PR #256): 成绩公布开关 —— 批改完成后默认未公布，教师手动公布后学生方可查看。
  // 存量兼容：历史已结考（status='closed'）的考试回填为已公布，避免升级后历史成绩对学生消失。
  {
    version: 41,
    name: "exam-score-published",
    up(db) {
      addColumnIfMissing(db, "exams", "score_published", "INTEGER DEFAULT 0");
      db.exec(`UPDATE exams SET score_published = 1 WHERE status = 'closed' AND score_published = 0`);
    }
  },
  // v42 (PR #256): 成绩公布操作日志表（审计追踪）。
  // 记录每次公布/撤回的执行人、时间与撤回原因；score_published 扩展三态：
  // 0=未公布 1=已公布 2=已撤回（撤回后学生不可见，可再次公布重新公开）。
  {
    version: 42,
    name: "exam-publish-events",
    up(db) {
      if (!hasTable(db, "exam_publish_events")) {
        db.exec(`
          CREATE TABLE exam_publish_events (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            exam_id     INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
            action      TEXT NOT NULL,           -- publish / unpublish
            actor_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
            reason      TEXT,                     -- 撤回原因（unpublish 时记录）
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_epe_exam ON exam_publish_events(exam_id);
        `);
      }
    }
  },
  // v43 (main): 修复 schema 漂移 —— knowledge_points.track_type 仅存在于 schema.sql（全新建库），
  // 旧库升级从未补齐（#177 的 v31 只补了 users.track 与 exam_group_members.track_type）。
  // v2.3.x 演示数据 seed（周报晨测）会写入该列，缺列会导致导入在插入知识点时中断。
  {
    version: 43,
    name: "knowledge-points-track-type-backfill",
    up(db) {
      addColumnIfMissing(db, "knowledge_points", "track_type", "TEXT NOT NULL DEFAULT 'common'");
    }
  },
  // v44 (控制台可观测性 + 教师权限细粒度地基):
  // - users: ui_style(clarity/paper_edge) / color_scheme(light/dark) 主题拆分（账号级持久化）
  // - teacher_permissions: 扩展 subject/class_id/block_id/can_grade/can_assign 维度
  // - 新增 theme_change_events / ai_analysis_runs / ai_provider_calls / entity_lifecycle_events
  {
    version: 44,
    name: "console-observability-and-permission-foundation",
    up(db) {
      // 0. 存量库 teacher_permissions 缺失补建（main #253 BUG-1，原 v40 内容并入本迁移，
      //    否则历史版本错乱跳过了 v16 的库在下方扩列时会 no such table）
      ensureTeacherPermissionsTable(db);
      // 1. users 主题字段拆分
      addColumnIfMissing(db, "users", "ui_style", "TEXT DEFAULT 'paper_edge'");
      addColumnIfMissing(db, "users", "color_scheme", "TEXT DEFAULT 'light'");

      // 2. teacher_permissions 维度扩展
      addColumnIfMissing(db, "teacher_permissions", "subject", "TEXT");
      addColumnIfMissing(db, "teacher_permissions", "class_id", "INTEGER");
      addColumnIfMissing(db, "teacher_permissions", "block_id", "TEXT");
      addColumnIfMissing(db, "teacher_permissions", "can_grade", "INTEGER DEFAULT 1");
      addColumnIfMissing(db, "teacher_permissions", "can_assign", "INTEGER DEFAULT 1");

      // 3. 主题切换审计
      if (!hasTable(db, "theme_change_events")) {
        db.exec(`
          CREATE TABLE theme_change_events (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
            from_style  TEXT,
            to_style    TEXT,
            from_scheme TEXT,
            to_scheme   TEXT,
            changed_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_tce_user ON theme_change_events(user_id);
        `);
      }

      // 4. AI 调用观测（逻辑任务层）
      if (!hasTable(db, "ai_analysis_runs")) {
        db.exec(`
          CREATE TABLE ai_analysis_runs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
            feature     TEXT NOT NULL,
            model       TEXT,
            stage       TEXT,
            success     INTEGER,
            latency_ms  INTEGER,
            tokens_in   INTEGER,
            tokens_out  INTEGER,
            error_code  TEXT,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_aar_feature ON ai_analysis_runs(feature);
          CREATE INDEX IF NOT EXISTS idx_aar_created ON ai_analysis_runs(created_at);
        `);
      }

      // 5. AI 调用观测（实际模型调用层）
      if (!hasTable(db, "ai_provider_calls")) {
        db.exec(`
          CREATE TABLE ai_provider_calls (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id      INTEGER REFERENCES ai_analysis_runs(id) ON DELETE CASCADE,
            provider    TEXT,
            model       TEXT,
            stage       TEXT,
            success     INTEGER,
            latency_ms  INTEGER,
            tokens      INTEGER,
            error_code  TEXT,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_apc_run ON ai_provider_calls(run_id);
        `);
      }

      // 6. 实体生命周期事件（历史累计）
      if (!hasTable(db, "entity_lifecycle_events")) {
        db.exec(`
          CREATE TABLE entity_lifecycle_events (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_type TEXT NOT NULL,
            entity_id   TEXT NOT NULL,
            action      TEXT NOT NULL,
            actor_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_ele_type ON entity_lifecycle_events(entity_type, action);
        `);
      }
    }
  },
  // v45: teacher_permissions 唯一约束升级为五维（teacher_id, grade_id, subject, class_id, block_id）。
  // SQLite 无法 ALTER 表级 UNIQUE 约束，采用"去重 + 重建表"：
  //   - 旧 UNIQUE(teacher_id, grade_id) 在 NULL grade 下允许多行，先按五维组合保留最小 id 去重；
  //   - 重建表时把 UNIQUE 扩展为五维，解除同教师多维度授权（多班级/多题块）的阻塞。
  {
    version: 45,
    name: "teacher-permissions-multidim-unique",
    up(db) {
      if (!hasTable(db, "teacher_permissions")) return;
      // 1) 去重：同五维组合仅保留最小 id（旧约束下 NULL 维度行可重复）
      db.exec(`
        DELETE FROM teacher_permissions
        WHERE id NOT IN (
          SELECT MIN(id) FROM teacher_permissions
          GROUP BY teacher_id, COALESCE(grade_id, 0), COALESCE(subject, ''), COALESCE(class_id, 0), COALESCE(block_id, '')
        )
      `);
      // 2) 重建表（含 v44 全部新列），UNIQUE 升级为五维
      db.exec(`
        CREATE TABLE teacher_permissions_v40 (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          teacher_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          grade_id           INTEGER REFERENCES grades(id),
          can_view_scores    INTEGER DEFAULT 1,
          can_view_charts    INTEGER DEFAULT 1,
          can_view_students  INTEGER DEFAULT 1,
          subject            TEXT,
          class_id           INTEGER,
          block_id           TEXT,
          can_grade          INTEGER DEFAULT 1,
          can_assign         INTEGER DEFAULT 1,
          created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(teacher_id, grade_id, subject, class_id, block_id)
        );
        INSERT INTO teacher_permissions_v40
          (id, teacher_id, grade_id, can_view_scores, can_view_charts, can_view_students,
           subject, class_id, block_id, can_grade, can_assign, created_at, updated_at)
        SELECT id, teacher_id, grade_id, can_view_scores, can_view_charts, can_view_students,
               subject, class_id, block_id, can_grade, can_assign, created_at, updated_at
        FROM teacher_permissions;
        DROP TABLE teacher_permissions;
        ALTER TABLE teacher_permissions_v40 RENAME TO teacher_permissions;
        CREATE INDEX IF NOT EXISTS idx_tp_teacher ON teacher_permissions(teacher_id);
      `);
    }
  },
  // v46: 评审修复 —— 数据保留策略按考试类型分配。
  // 旧 createExam（v37-v45）对所有考试固定回退绑定 retention_policy_id=1（周测），
  // 且创建接口不接受策略字段、无任何分配/切换入口：formal（月考/期中期末等大考）
  // 全部误挂"周测"策略，管理员一旦开启该策略自动删除将波及全部考试，策略 2/3
  // 无消费者。修复后 createExam 按类型分配（quiz→周测、formal→不绑定），本迁移
  // 解除既有非 quiz 考试对策略 1 的默认绑定（quiz 晨测与周测策略的绑定符合按类型
  // 分配语义，保留；显式绑定其它策略的考试不受影响）。
  {
    version: 46,
    name: "retention-policy-by-exam-mode",
    up(db) {
      db.prepare(
        `UPDATE exams SET retention_policy_id = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE retention_policy_id = 1 AND (exam_mode IS NULL OR exam_mode != 'quiz')`
      ).run();
    }
  },
  // v47: 评审 P1-1 —— 考试参与者快照（应考名单固化，避免发布完整性被外班/误识别凑数绕过）。
  // 原校验只比人数（COUNT scored vs COUNT roster），名册 A/B + 成绩 A/C（外班）以 2/2 绕过。
  // 改为集合校验：应考集合 ⊆ 已评分集合；并在首次入库/公布时固化名册，之后调班不改历史判断。
  {
    version: 47,
    name: "exam-participants-snapshot",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS exam_participants (
          exam_id    INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
          student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (exam_id, student_id)
        );
        CREATE INDEX IF NOT EXISTS idx_ep_student ON exam_participants(student_id);
      `);
    }
  },
  // v48: 评审 P1-2 —— exam_participants 增加来源标记。
  // source='roster'：按班级/年级名册自动快照（默认）；source='explicit'：管理员显式指定的应考名单
  // （跨班/跨年级联考或补救用）。无范围（class_id/grade_id 皆空）考试不再退化为「仅校验非空」，
  // 必须通过显式名单（PUT /participants）确定应考集合；否则公布一律 409。
  {
    version: 48,
    name: "exam-participants-source",
    up(db) {
      addColumnIfMissing(db, "exam_participants", "source", "TEXT NOT NULL DEFAULT 'roster'");
    }
  }
];

MIGRATIONS.push({ version: 49, name: "scanner-submission-receipts", up(db) {
  db.exec(scannerSubmissionSchema("sqlite"));
  db.exec("CREATE INDEX IF NOT EXISTS idx_scanner_submission_student ON scanner_submissions(exam_id, student_number)");
} });

MIGRATIONS.push({ version: 50, name: "archive-class-and-grade", up(db) {
  addColumnIfMissing(db, "classes", "archived_at", "DATETIME DEFAULT NULL");
  addColumnIfMissing(db, "grades", "archived_at", "DATETIME DEFAULT NULL");
} });

MIGRATIONS.push({ version: 51, name: "scanner-card-identity", up(db) {
  addColumnIfMissing(db, "twain_scan_sessions", "identity_mode", "TEXT NOT NULL DEFAULT 'strict'");
  addColumnIfMissing(db, "twain_scan_records", "identity_json", "TEXT");
} });

MIGRATIONS.push({ version: 52, name: "class-head-teacher", up(db) {
  addColumnIfMissing(db, "teacher_classes", "is_head_teacher", "INTEGER NOT NULL DEFAULT 0");
} });

MIGRATIONS.push({ version: 53, name: "wechat-grade-release-notifications", up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wechat_subscription_bindings (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      openid      TEXT NOT NULL,
      template_id TEXT NOT NULL,
      accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(student_id, template_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wsb_student ON wechat_subscription_bindings(student_id);
    -- 一个 openid 可绑定多个学生（共用设备/同一家长多孩），故 openid 仅普通索引
    CREATE INDEX IF NOT EXISTS idx_wsb_openid ON wechat_subscription_bindings(openid);

    CREATE TABLE IF NOT EXISTS wechat_grade_release_notifications (
      exam_id       INTEGER PRIMARY KEY REFERENCES exams(id) ON DELETE CASCADE,
      status        TEXT NOT NULL DEFAULT 'sending',
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
} });

MIGRATIONS.push({ version: 54, name: "exam-original-paper-and-answer-keys", up(db) {
  addColumnIfMissing(db, "exams", "show_original_paper", "INTEGER DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS exam_answer_keys (
      exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
      question_number INTEGER NOT NULL,
      answer_text     TEXT NOT NULL,
      page_index      INTEGER,
      updated_by      INTEGER REFERENCES users(id),
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (exam_id, question_number)
    );
    CREATE TABLE IF NOT EXISTS exam_answer_key_pages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      exam_id     INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
      page_index  INTEGER NOT NULL,
      filename    TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(exam_id, page_index)
    );
  `);
} });

/**
 * 迁移 55：把「全局 head_teacher 角色」表达的历史班主任回填成按班标记。
 *
 * 迁移 52 只加列、默认 0，历史数据全部落在「有班主任教师、但班里没有任何班主任标记」的
 * 状态：配置面板显示「未设置班主任」，换班主任时旧关联也清不掉，而旧教师仍凭
 * users.teacher_role='head_teacher' 对其关联班级全科可见（评审 P1）。此处一次性补齐标记。
 *
 * 一班至多一名班主任：同班有多名历史班主任时保留 teacher_id 最小者，其余交由管理员在
 * 班级页显式重设（不做猜测，避免把权限分配给非预期的教师）。权限读取侧同步只在「该班
 * 尚无按班标记」时才把不带科目的遗留关联视同班主任（见 middleware.ts），保证被替换流程
 * 撤下来的旧班主任不会凭遗留关联继续全科可见。
 * 已经有班主任标记的班级不动，保证幂等且不覆盖新版界面的显式设置。
 *
 * 版本号取 55：53 / 54 已被并行分支 #301（wechat-grade-release-notifications /
 * exam-original-paper-and-answer-keys）占用。迁移执行器把「已记录的 version」视为已完成，
 * 同号会让其中一套 DDL 永久跳过（不是文本冲突问题），因此合并前后都必须唯一。
 */
MIGRATIONS.push({ version: 55, name: "backfill-class-head-teacher", up(db) {
  const rows = db.prepare(`
    SELECT tc.class_id AS classId, MIN(tc.teacher_id) AS teacherId
      FROM teacher_classes tc
      JOIN users u ON u.id = tc.teacher_id
     WHERE u.teacher_role = 'head_teacher'
       AND NOT EXISTS (
         SELECT 1 FROM teacher_classes h
          WHERE h.class_id = tc.class_id AND h.is_head_teacher = 1
       )
     GROUP BY tc.class_id
  `).all() as Array<{ classId: number; teacherId: number }>;
  if (rows.length === 0) return;
  const mark = db.prepare(
    "UPDATE teacher_classes SET is_head_teacher = 1 WHERE teacher_id = ? AND class_id = ?"
  );
  for (const row of rows) mark.run(row.teacherId, row.classId);
} });
// v56: 题组标题锁定。autoNameBlocks 每次改卡都会按「序号+类型+题数分值」重写 block.title，
// 导致用户手改的题组名称被覆盖回自动串（表现为「题组名称改不了」）。
// 加 title_locked 标记：用户手改后置 1，自动命名跳过该块。
// 与 #299 的 isAutoBlockTitle 启发式互补：启发式兜住存量数据，显式标记保证后续手改必不被覆盖。
MIGRATIONS.push({ version: 56, name: "block-title-locked", up(db) {
  addColumnIfMissing(db, "objective_blocks", "title_locked", "INTEGER DEFAULT 0");
  addColumnIfMissing(db, "subjective_blocks", "title_locked", "INTEGER DEFAULT 0");
} });

// v57：**故意留空**。此号原先是「以 score_published 为准把 status 推回 closed」的存量修补，
// 但 `grading + score_published = 1` 是主线允许的正常状态——公布接口本身就是
// `WHERE ... status IN ('grading','closed')`（apps/answer-card/server/index.ts:2402、:2505），
// 阅卷期间可以先公布部分成绩。把这种行当成脏数据改写为 closed，会让该考试从此不再接受扫描入库
// （`答题卡未关联可阅卷的考试，成绩未入库`），并可能被按结考执行的保留策略提前处理。
// 「已公布仍显示阅卷中」属展示层口径，由 `toExamStatus()` 的发布标志优先已修复，无需改数据。
// 留此注释占号，避免后续复用同号造成判重歧义。

// v58：**故意留空（不执行任何删除）**。原方案是清理「一名学生在读班级上有多份关联」，
// 按「保留 joined_at 最新一行」收缩当前归属；但**多班在读成员本身是合法状态**——
// #308 的排名/导出口径明确按学生去重人数、同时保留各班完整成员，调班残留与有意
// 加入的第二个在读班在数据上不可区分，把后者当脏数据删除会破坏多班场景
// （评审实测：执行后同一学生的两条在读班级关联变成一条）。
// 多行关联的归班歧义改由**读取侧**统一消解：当前班级/展示班级按「在读优先
// （班级与年级均未归档）→ joined_at 最新 → class_id 最大」选取
// （repositories/AnalysisRepository.ts 的 CURRENT_CLASS_* 与 DISPLAY_CLASS_ORDER），
// 显式调班走 moveStudent 只移除原班关联。号位保留，避免复用造成判重歧义。

function ensureExamClassMemberships(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS exam_class_memberships (
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    class_id INTEGER NOT NULL,
    joined_at DATETIME,
    PRIMARY KEY (exam_id, student_id, class_id)
  ); CREATE INDEX IF NOT EXISTS idx_ecm_student ON exam_class_memberships(student_id, exam_id);`);
}

// v59 preserves the migration identity from PR #311.
MIGRATIONS.push({ version: 59, name: "exam-class-memberships", up: ensureExamClassMemberships });

// v60: 答题卡保存计数器（安全 R45）。前端导出 PDF 时需要把「打印出来的这张卡」和「阅卷时用的坐标布局」
// 绑到同一个版本上，否则自动保存竞态会让老师拿到旧版式的纸、学生答的却是新版式的格子。
// 不能用 updated_at 当版本令牌：它由 CURRENT_TIMESTAMP 写入，只有秒级精度，
// 同一秒内的两次保存会取到同一个值；PUT 返回的 updatedAt 又是 normalizeCard 里 new Date() 生成的，
// 与库里的值本就不相等。单调递增的 revision 才能唯一标识一次保存。
MIGRATIONS.push({ version: 60, name: "answer-card-revision", up(db) {
  addColumnIfMissing(db, "answer_cards", "revision", "INTEGER NOT NULL DEFAULT 0");
  // Earlier PR #312 builds recorded answer-card-revision as v59.
  // Those databases skip v59 above, so also recover the missing snapshot table.
  ensureExamClassMemberships(db);
} });

// Preserve the distinction between pre-upgrade sessions and new uploads. A current
// fingerprint recovered later is never represented as the original scanner version.
MIGRATIONS.push({ version: 61, name: "scanner-session-card-version", up(db) {
  db.transaction(() => {
    addColumnIfMissing(db, "twain_scan_sessions", "card_version", "VARCHAR(24)");
    const historical = !hasColumn(db, "twain_scan_sessions", "version_source");
    addColumnIfMissing(db, "twain_scan_sessions", "version_source", "VARCHAR(24) NOT NULL DEFAULT 'upload'");
    if (historical && hasTable(db, "twain_scan_sessions")) {
      db.exec("UPDATE twain_scan_sessions SET version_source = 'legacy'");
    }
  })();
} });

MIGRATIONS.push({ version: 62, name: "scan-correction-pages", up(db) { db.exec(scanCorrectionSchema("sqlite")); } });

MIGRATIONS.push({ version: 63, name: "scan-session-warnings", up(db) {
  db.transaction(() => {
    addColumnIfMissing(db, "twain_scan_sessions", "warnings_json", "TEXT");
  })();
} });

MIGRATIONS.push({ version: 64, name: "scan-correction-provenance", up(db) {
  addColumnIfMissing(db, "scan_correction_pages", "recovery_fingerprint", "VARCHAR(64)");
} });

// SQLite 是动态类型，INTEGER 亲和列本来就能存 13.1；MariaDB 的 INT 会拒绝小题号。
// 这里只记录版本，保持两端迁移号对齐。
MIGRATIONS.push({ version: 65, name: "question-number-decimals", up() {} });

// v66: 问题反馈（#357）。教师和管理员都可提交，管理员在全局设置统一处理。
MIGRATIONS.push({ version: 66, name: "feedback-reports", up(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS feedback_reports (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    username     TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    role_name    TEXT NOT NULL DEFAULT '',
    category     TEXT NOT NULL DEFAULT 'problem',
    title        TEXT NOT NULL,
    content      TEXT NOT NULL,
    contact      TEXT,
    context_json TEXT,
    status       TEXT NOT NULL DEFAULT 'open',
    resolved_at  DATETIME,
    resolved_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
  ); CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_reports(status, created_at);`);
} });

// v67: 反馈附件元数据（#357）。文件本体在 data/answer-card/feedback/<uuid>/，随数据目录备份。
MIGRATIONS.push({ version: 67, name: "feedback-attachments", up(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS feedback_attachments (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id  INTEGER NOT NULL REFERENCES feedback_reports(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL,
    stored_path  TEXT NOT NULL,
    mime         TEXT,
    size_bytes   INTEGER NOT NULL,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
  ); CREATE INDEX IF NOT EXISTS idx_feedback_attachments_feedback ON feedback_attachments(feedback_id);`);
} });

/**
 * 迁移 68：考试级「本次正确答案」展示模式。
 *
 * v54 只有一条下发通道：教师上传的答案文件留在服务端做 OCR/核对，学生永远只看到
 * exam_answer_keys 里的文字。教师想要「把答案 PDF/扫描图原样发给学生」时，
 * 只能指望 OCR 把内容识别得够准，识别失败就没有答案可看。
 * 此处新增 exams.answer_key_mode：'text'（沿用文字答案，默认，历史数据行为不变）
 * 与 'file'（把已上传的 exam_answer_key_pages 原样下发）。存量考试不迁移数据，
 * 老库升级后仍是 'text'，不会出现「升级完答案突然变成一堆文件」的意外。
 * 号位说明：本支最初写的是 64，合 main 时 64/65 已被占用。
 * v66/v67 留给 #358 的 feedback-reports / feedback-attachments，本迁移登记为 68，
 * 已跑过反馈版本的库仍会补上 answer_key_mode。
 */
MIGRATIONS.push({ version: 68, name: "exam-answer-key-mode", up(db) {
  addColumnIfMissing(db, "exams", "answer_key_mode", "TEXT NOT NULL DEFAULT 'text'");
} });

// v69 (PR #373 P1): 切块行绑定订正快照 revision，upload-payload 不得混搭新快照与旧切块。
MIGRATIONS.push({ version: 69, name: "answer-block-crops-correction-revision", up(db) {
  addColumnIfMissing(db, "answer_block_crops", "correction_revision", "INTEGER");
  db.exec(`
    UPDATE answer_block_crops
    SET correction_revision = (
      SELECT revision FROM scan_correction_pages
      WHERE scan_correction_pages.source_type = answer_block_crops.source_type
        AND scan_correction_pages.source_id = answer_block_crops.source_record_id
    )
    WHERE correction_revision IS NULL
      AND source_type IN ('twain_scan_record', 'scan_record')
  `);
} });

// Pre-release v69 also stamped legacy crops whose producing image was unknown.
MIGRATIONS.push({ version: 71, name: "invalidate-unverified-crop-revisions", up(db) {
  db.exec("UPDATE answer_block_crops SET correction_revision = NULL WHERE correction_revision IS NOT NULL");
} });

MIGRATIONS.push({ version: 72, name: "question-image-placement", up(db) {
  addColumnIfMissing(db, "subjective_question_images", "placement_json", "TEXT");
} });

// v73: 扫描会话显式绑定 exam_id 与 exam_origin（#392），支持扫描端按考试选择、消歧一卡多考并在服务端兜底隔离远端暂存会话。
MIGRATIONS.push({ version: 73, name: "scanner-session-exam-id", up(db) {
  addColumnIfMissing(db, "twain_scan_sessions", "exam_id", "INTEGER");
  addColumnIfMissing(db, "twain_scan_sessions", "exam_origin", "TEXT");
  if (hasTable(db, "twain_scan_sessions")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_twain_sessions_exam ON twain_scan_sessions(exam_id)");
  }
} });

MIGRATIONS.push({ version: 74, name: "student-mistake-progress", up(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS student_mistake_progress (
    student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_key   TEXT NOT NULL,
    version    TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'review',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (student_id, item_key)
  );
  CREATE INDEX IF NOT EXISTS idx_student_mistake_progress_status
    ON student_mistake_progress(student_id, status, updated_at);`);
} });

MIGRATIONS.push({ version: 75, name: "student-mistake-explanations", up(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS student_mistake_explanations (
    job_id TEXT PRIMARY KEY,
    student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    item_version TEXT NOT NULL,
    evidence_version TEXT NOT NULL,
    cache_key TEXT UNIQUE,
    model TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    result_json TEXT,
    error_code TEXT,
    run_id INTEGER,
    created_at_ms INTEGER NOT NULL,
    deadline_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    completed_at_ms INTEGER,
    feedback_reason TEXT,
    feedback_comment TEXT,
    feedback_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mistake_explanations_item ON student_mistake_explanations(student_id, item_key, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_mistake_explanations_expiry ON student_mistake_explanations(status, expires_at_ms);`);
} });

MIGRATIONS.push({ version: 76, name: "exam-question-sources", up(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS exam_question_sources (
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    question_number REAL NOT NULL,
    score_type TEXT NOT NULL,
    question_id TEXT NOT NULL DEFAULT '',
    card_id TEXT NOT NULL,
    card_revision INTEGER NOT NULL,
    paper_version TEXT NOT NULL,
    segments_json TEXT NOT NULL,
    source_version INTEGER NOT NULL DEFAULT 1,
    confirmed_by INTEGER NOT NULL,
    confirmed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (exam_id, question_number, score_type, question_id)
);`);
} });

MIGRATIONS.push({ version: 77, name: "decimal-exam-answer-question-numbers", up() {
  // SQLite's existing non-primary INTEGER column affinity already preserves real numbers.
} });

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>)
      .map((row) => row.version)
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    migration.up(db);
    db.prepare("INSERT OR REPLACE INTO schema_migrations (version, name) VALUES (?, ?)")
      .run(migration.version, migration.name);
    console.log(`[DB] Migration ${migration.version}: ${migration.name}`);
  }
}
