/**
 * Admin-only route: manage teacher permissions.
 * GET  /api/admin/permissions — list all teacher permissions
 * PUT  /api/admin/permissions — upsert a teacher's permission (grade / subject / class / block dims)
 * DELETE /:id — remove a permission row
 *
 * v37+（教师权限细粒度）：支持按科目 subject / 班级 class_id / 题块 block_id / 操作
 * can_grade / can_assign 维度授权；NULL 表示该维度不限。与旧「年级级 3 查看标志」
 * 完全兼容（新维度缺省为 NULL / 1）。
 */
import { Router } from "express";
import { getMysqlDb, type DbAdapter } from "../db";
import { authMiddleware, requirePermission } from "../middleware/auth";
import { PERMISSIONS } from "../auth/permissions";
import { TEACHER_SUBJECTS } from "../../shared/subjects";

const router = Router();
router.use(authMiddleware);
router.use(requirePermission(PERMISSIONS.USER_MANAGE));

/** 按全维度精确 upsert：grade/subject/class/block 四维皆 NULL 用 IS NULL 匹配。 */
export async function upsertTeacherPermission(
  db: DbAdapter,
  params: {
    teacher_id: number;
    grade_id: number | null;
    subject: string | null;
    class_id: number | null;
    block_id: string | null;
    can_view_scores: boolean;
    can_view_charts: boolean;
    can_view_students: boolean;
    can_grade: boolean;
    can_assign: boolean;
  },
): Promise<void> {
  const { teacher_id, grade_id, subject, class_id, block_id } = params;
  const gradeClause = grade_id == null ? "grade_id IS NULL" : "grade_id = ?";
  const gradeVals = grade_id == null ? [] : [grade_id];
  const dims: Array<{ col: string; val: string | number | null }> = [
    { col: "subject", val: subject },
    { col: "class_id", val: class_id },
    { col: "block_id", val: block_id },
  ];
  const dimClauses = dims.map((d) => (d.val == null ? `${d.col} IS NULL` : `${d.col} = ?`));
  const dimVals = dims.filter((d) => d.val != null).map((d) => d.val);

  const existing = await db.get<{ id: number }>(
    `SELECT id FROM teacher_permissions
     WHERE teacher_id = ? AND ${gradeClause} AND ${dimClauses.join(" AND ")}
     LIMIT 1`,
    teacher_id, ...gradeVals, ...dimVals,
  );

  const flags = [
    params.can_view_scores ? 1 : 0,
    params.can_view_charts ? 1 : 0,
    params.can_view_students ? 1 : 0,
    params.can_grade ? 1 : 0,
    params.can_assign ? 1 : 0,
  ];

  if (existing) {
    await db.run(
      `UPDATE teacher_permissions
       SET can_view_scores = ?, can_view_charts = ?, can_view_students = ?, can_grade = ?, can_assign = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      ...flags, existing.id,
    );
    return;
  }

  try {
    await db.run(
      `INSERT INTO teacher_permissions
         (teacher_id, grade_id, subject, class_id, block_id,
          can_view_scores, can_view_charts, can_view_students, can_grade, can_assign, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      teacher_id, grade_id, subject, class_id, block_id, ...flags,
    );
  } catch (err: any) {
    // 撞唯一约束：同教师同一维度组合已存在授权记录（含旧 UNIQUE(teacher_id, grade_id) 升级场景）
    if (err?.code === "ER_DUP_ENTRY" || String(err?.message ?? "").includes("UNIQUE constraint")) {
      throw new Error("该教师在此维度组合下已存在授权记录；如需覆盖请直接修改原记录");
    }
    throw err;
  }
}

/**
 * 按记录 ID 更新（#246 评审 P1：编辑权限范围必须撤销旧授权）。
 * 管理员在界面上编辑一条权限并修改教师/年级/科目/班级/题块时，直接更新该行
 * 的全部维度与标志；若新维度组合撞上其他记录的唯一约束，返回明确错误
 * （由调用方转 409 提示），绝不静默新增第二条而保留旧授权。
 */
export async function updateTeacherPermissionById(
  db: DbAdapter,
  id: number,
  params: {
    teacher_id: number;
    grade_id: number | null;
    subject: string | null;
    class_id: number | null;
    block_id: string | null;
    can_view_scores: boolean;
    can_view_charts: boolean;
    can_view_students: boolean;
    can_grade: boolean;
    can_assign: boolean;
  },
): Promise<void> {
  const existing = await db.get<{ id: number }>("SELECT id FROM teacher_permissions WHERE id = ? LIMIT 1", id);
  if (!existing) {
    throw Object.assign(new Error("权限记录不存在（可能已被删除），请刷新后重试"), { status: 404 });
  }
  // 维度精确预检查（与 upsert 的 IS NULL 匹配口径一致）：SQLite/MariaDB 的 UNIQUE
  // 索引均视 NULL 为互异，纯 NULL 维度的逻辑重复不会触发数据库约束，须显式拦截。
  const { teacher_id, grade_id, subject, class_id, block_id } = params;
  const gradeClause = grade_id == null ? "grade_id IS NULL" : "grade_id = ?";
  const gradeVals = grade_id == null ? [] : [grade_id];
  const dims: Array<{ col: string; val: string | number | null }> = [
    { col: "subject", val: subject },
    { col: "class_id", val: class_id },
    { col: "block_id", val: block_id },
  ];
  const dimClauses = dims.map((d) => (d.val == null ? `${d.col} IS NULL` : `${d.col} = ?`));
  const dimVals = dims.filter((d) => d.val != null).map((d) => d.val);
  const dup = await db.get<{ id: number }>(
    `SELECT id FROM teacher_permissions
     WHERE teacher_id = ? AND ${gradeClause} AND ${dimClauses.join(" AND ")} AND id != ?
     LIMIT 1`,
    teacher_id, ...gradeVals, ...dimVals, id,
  );
  if (dup) {
    throw Object.assign(
      new Error("修改后的维度组合与现有授权记录冲突；如需合并请先删除或编辑那条记录"),
      { status: 409 },
    );
  }
  const flags = [
    params.can_view_scores ? 1 : 0,
    params.can_view_charts ? 1 : 0,
    params.can_view_students ? 1 : 0,
    params.can_grade ? 1 : 0,
    params.can_assign ? 1 : 0,
  ];
  try {
    const result = await db.run(
      `UPDATE teacher_permissions
       SET teacher_id = ?, grade_id = ?, subject = ?, class_id = ?, block_id = ?,
           can_view_scores = ?, can_view_charts = ?, can_view_students = ?, can_grade = ?, can_assign = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      params.teacher_id, params.grade_id, params.subject, params.class_id, params.block_id,
      ...flags, id,
    );
    if (Number(result.changes) === 0) {
      throw Object.assign(new Error("权限记录不存在（可能已被删除），请刷新后重试"), { status: 404 });
    }
  } catch (err: any) {
    if (err?.code === "ER_DUP_ENTRY" || String(err?.message ?? "").includes("UNIQUE constraint")) {
      throw Object.assign(
        new Error("修改后的维度组合与现有授权记录冲突；如需合并请先删除或编辑那条记录"),
        { status: 409 },
      );
    }
    throw err;
  }
}

// ── Human-readable form options ─────────────────────────
// 权限表存的是 class_id / block_id；管理页必须从同一事实源提供名称，避免要求管理员背数据库 ID。
router.get("/options", async (_req, res) => {
  try {
    const db = getMysqlDb();
    const [grades, classes, teacherSubjects, examSubjects, objectiveBlocks, subjectiveBlocks] = await Promise.all([
      db.all<{ id: number; name: string }>(
        "SELECT id, name FROM grades WHERE archived_at IS NULL ORDER BY sort_order, id",
      ),
      db.all<{ id: number; name: string; grade_id: number; grade_name: string }>(
        `SELECT c.id, c.name, c.grade_id, g.name AS grade_name
         FROM classes c JOIN grades g ON g.id = c.grade_id
         WHERE c.archived_at IS NULL AND g.archived_at IS NULL
         ORDER BY g.sort_order, c.sort_order, c.id`,
      ),
      db.all<{ subject: string }>(
        `SELECT DISTINCT subject FROM users
         WHERE role_id = 2 AND is_active = 1 AND subject IS NOT NULL AND TRIM(subject) <> ''`,
      ),
      db.all<{ subject: string }>(
        `SELECT DISTINCT e.subject FROM exams e
         WHERE e.subject IS NOT NULL AND TRIM(e.subject) <> ''
           AND NOT EXISTS (
             SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1
           )`,
      ),
      db.all<{ id: string; title: string | null; card_id: string; card_title: string | null }>(
        `SELECT b.id, b.title, b.card_id, c.title AS card_title
         FROM objective_blocks b JOIN answer_cards c ON c.id = b.card_id
         ORDER BY c.title, b.sort_order, b.id`,
      ),
      db.all<{ id: string; title: string | null; card_id: string; card_title: string | null }>(
        `SELECT b.id, b.title, b.card_id, c.title AS card_title
         FROM subjective_blocks b JOIN answer_cards c ON c.id = b.card_id
         ORDER BY c.title, b.sort_order, b.id`,
      ),
    ]);
    const subjects = Array.from(new Set([
      ...TEACHER_SUBJECTS,
      ...teacherSubjects.map((row) => row.subject.trim()),
      ...examSubjects.map((row) => row.subject.trim()),
    ].filter(Boolean))).sort((left, right) => left.localeCompare(right, "zh-CN"));
    const blocksById = new Map<string, { id: string; title: string; cardId: string; cardTitle: string }>();
    for (const block of [...objectiveBlocks, ...subjectiveBlocks]) {
      if (!blocksById.has(block.id)) {
        blocksById.set(block.id, {
          id: block.id,
          title: block.title?.trim() || block.id,
          cardId: block.card_id,
          cardTitle: block.card_title?.trim() || block.card_id,
        });
      }
    }
    res.json({
      grades,
      subjects,
      classes,
      blocks: Array.from(blocksById.values()),
    });
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "加载权限选项失败" });
  }
});

// ── List ────────────────────────────────────────────────
router.get("/", async (_req, res) => {
  try {
    const db = getMysqlDb();
    const rows = await db.all(`
      SELECT tp.*, u.name AS teacher_name, u.teacher_role, g.name AS grade_name,
             c.name AS class_name, cg.name AS class_grade_name,
             COALESCE(
               (SELECT ob.title FROM objective_blocks ob WHERE ob.id = tp.block_id LIMIT 1),
               (SELECT sb.title FROM subjective_blocks sb WHERE sb.id = tp.block_id LIMIT 1)
             ) AS block_title
      FROM teacher_permissions tp
      JOIN users u ON u.id = tp.teacher_id
      LEFT JOIN grades g ON g.id = tp.grade_id
      LEFT JOIN classes c ON c.id = tp.class_id
      LEFT JOIN grades cg ON cg.id = c.grade_id
      ORDER BY u.name, g.sort_order, tp.id
    `);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "加载失败" });
  }
});

// ── Upsert (create or update) ───────────────────────────
// body: { id?, teacher_id, grade_id?, subject?, class_id?, block_id?,
//         can_view_scores?, can_view_charts?, can_view_students?,
//         can_grade?, can_assign? }（维度缺省 null=不限；操作标志缺省 true）
// 携带 id = 编辑既有记录：按记录 ID 原地更新全部维度与标志（旧维度授权随之撤销）；
// 不带 id = 按维度组合 upsert（旧行为）。
router.put("/", async (req, res) => {
  try {
    const body = req.body ?? {};
    const teacher_id = Number(body.teacher_id);
    if (!Number.isInteger(teacher_id) || teacher_id <= 0) {
      res.status(400).json({ message: "缺少 teacher_id" });
      return;
    }
    const editingId = Number(body.id);
    const hasEditingId = body.id !== undefined && body.id !== null && Number.isInteger(editingId) && editingId > 0;
    const toIntOrNull = (v: unknown): number | null => {
      const n = Number(v);
      return v === undefined || v === null || v === "" || !Number.isInteger(n) || n <= 0 ? null : n;
    };
    const toStrOrNull = (v: unknown): string | null => {
      const s = typeof v === "string" ? v.trim() : "";
      return s === "" ? null : s;
    };
    const toFlag = (v: unknown, def = true): boolean => {
      if (v === undefined || v === null) return def;
      return v === true || v === 1 || v === "1" || v === "true";
    };

    const db = getMysqlDb();
    // 校验目标教师存在且为启用状态的教师角色（外键兜底之外给出明确错误）
    const teacherRow = await db.get(
      "SELECT id FROM users WHERE id = ? AND role_id = 2 AND is_active = 1",
      teacher_id
    );
    if (!teacherRow) {
      res.status(400).json({ message: "教师账号不存在或未启用。" });
      return;
    }
    const payload = {
      teacher_id,
      grade_id: toIntOrNull(body.grade_id),
      subject: toStrOrNull(body.subject),
      class_id: toIntOrNull(body.class_id),
      block_id: toStrOrNull(body.block_id),
      can_view_scores: toFlag(body.can_view_scores),
      can_view_charts: toFlag(body.can_view_charts),
      can_view_students: toFlag(body.can_view_students),
      can_grade: toFlag(body.can_grade),
      can_assign: toFlag(body.can_assign),
    };
    if (hasEditingId) {
      await updateTeacherPermissionById(db, editingId, payload);
    } else {
      await upsertTeacherPermission(db, payload);
    }
    res.json({ ok: true });
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : 500;
    res.status(status).json({ message: error instanceof Error ? error.message : "保存失败" });
  }
});

// ── Delete ──────────────────────────────────────────────
router.delete("/batch", async (req, res) => {
  try {
    const rawIds = req.body?.ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
      res.status(400).json({ message: "请提供 1–500 条要删除的权限记录" });
      return;
    }
    const ids: number[] = [];
    for (const rawId of rawIds) {
      const parsed = typeof rawId === "number"
        ? rawId
        : typeof rawId === "string" && /^\d+$/.test(rawId.trim())
          ? Number(rawId.trim())
          : NaN;
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        res.status(400).json({ message: "权限记录 ID 无效或重复" });
        return;
      }
      ids.push(parsed);
    }
    if (new Set(ids).size !== ids.length) {
      res.status(400).json({ message: "权限记录 ID 无效或重复" });
      return;
    }
    const db = getMysqlDb();
    await db.transaction(async (tx) => {
      const placeholders = ids.map(() => "?").join(",");
      const result = await tx.run(
        `DELETE FROM teacher_permissions WHERE id IN (${placeholders})`,
        ...ids,
      );
      if (Number(result.changes) !== ids.length) {
        throw Object.assign(new Error("部分权限记录已变化，请刷新后重试"), { status: 409 });
      }
    });
    res.json({ ok: true, deleted: ids.length });
  } catch (error: any) {
    res.status(typeof error?.status === "number" ? error.status : 500)
      .json({ message: error instanceof Error ? error.message : "批量删除失败" });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const db = getMysqlDb();
    await db.run("DELETE FROM teacher_permissions WHERE id = ?", Number(req.params.id));
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "删除失败" });
  }
});

export default router;
