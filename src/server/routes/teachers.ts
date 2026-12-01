import express from "express";
import type { Request, Response } from "express";
import { UserRepository } from "../repositories/UserRepository";
import { ClassRepository } from "../repositories/ClassRepository";
import { authMiddleware, requirePermission } from "../middleware/auth";
import { PERMISSIONS, ROLE_IDS, TEACHER_ROLE_LABELS } from "../auth/permissions";

/**
 * 教师管理 API（仅管理员）
 * 挂载点：/api/teachers
 */
const router = express.Router();
const userRepo = new UserRepository();
const classRepo = new ClassRepository();

router.use(authMiddleware);
router.use(requirePermission(PERMISSIONS.USER_MANAGE));

function stripHash<T extends { password_hash?: string }>(user: T): Omit<T, "password_hash"> {
  const { password_hash, ...rest } = user;
  return rest;
}

/** GET /api/teachers — 教师列表：默认仅在职；isActive=all 返回全部（教师管理页显式请求），0/1/true/false 按状态筛选。 */
router.get("/", async (req: Request, res: Response) => {
  const page = req.query.page === undefined ? 1 : Number(req.query.page);
  const pageSize = req.query.pageSize === undefined ? 50 : Number(req.query.pageSize);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    res.status(400).json({ message: "分页参数不合法，page 从 1 开始，pageSize 为 1–500" });
    return;
  }
  const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim().slice(0, 100) : undefined;
  const rawStatus = typeof req.query.isActive === "string" ? req.query.isActive : undefined;
  if (rawStatus !== undefined && !["0", "1", "true", "false", "all"].includes(rawStatus)) {
    res.status(400).json({ message: "isActive 仅支持 0、1、true、false 或 all" });
    return;
  }
  // 共享默认只给在职教师：班级、权限等选择器不传该参数，停用账号不该出现在可分配列表里。
  const isActive: boolean | "all" | undefined = rawStatus === "all"
    ? "all"
    : rawStatus === undefined ? undefined : rawStatus === "1" || rawStatus === "true";

  const { teachers, total } = await userRepo.listTeachers({ keyword, page, pageSize, isActive });
  res.json({ teachers: teachers.map(stripHash), total, page, pageSize });
});

/** GET /api/teachers/:id — 教师详情（含关联班级） */
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const teacher = await userRepo.findTeacherById(id);
  if (!teacher) {
    res.status(404).json({ message: "教师不存在" });
    return;
  }
  res.json(stripHash(teacher));
});

/** PUT /api/teachers/:id — 更新教师（姓名/科目/教师角色） */
router.put("/:id", async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const existing = await userRepo.findByIdIncludingInactive(id);
    if (!existing || existing.role_id !== ROLE_IDS.TEACHER) {
      res.status(404).json({ message: "教师不存在" });
      return;
    }

    const { name, subject, teacher_role } = req.body ?? {};
    const params: { name?: string; subject?: string; password?: string; teacher_role?: string } = {};
    if (name !== undefined) params.name = String(name);
    if (subject !== undefined) params.subject = String(subject);
    if (teacher_role !== undefined) {
      if (![null, undefined, "subject_teacher", "head_teacher", "grade_leader"].includes(teacher_role)) {
        res.status(400).json({ message: "无效的教师角色" });
        return;
      }
      params.teacher_role = teacher_role || null;
    }

    await userRepo.updateTeacher(id, params);
    const updated = await userRepo.findTeacherById(id);
    res.json(updated ? stripHash(updated) : null);
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "更新失败" });
  }
});

/** POST /api/teachers/:id/classes — 关联班级 */
router.post("/:id/classes", async (req: Request, res: Response) => {
  try {
    const teacherId = Number(req.params.id);
    const existing = await userRepo.findByIdIncludingInactive(teacherId);
    if (!existing || existing.role_id !== ROLE_IDS.TEACHER) {
      res.status(404).json({ message: "教师不存在" });
      return;
    }

    const { classIds, subject } = req.body ?? {};
    const ids: number[] = Array.isArray(classIds) ? classIds.map(Number) : [];
    if (ids.length === 0) {
      res.status(400).json({ message: "请提供 classIds 数组" });
      return;
    }

    let added = 0;
    for (const classId of ids) {
      const cls = await classRepo.findClassById(classId);
      if (!cls) continue;
      await classRepo.addTeacherToClass(teacherId, classId, subject ? String(subject) : undefined);
      added++;
    }

    const teacher = await userRepo.findTeacherById(teacherId);
    res.json({ message: `已关联 ${added} 个班级`, teacher: teacher ? stripHash(teacher) : null });
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "关联失败" });
  }
});

/** DELETE /api/teachers/:id/classes/:classId — 解除关联 */
router.delete("/:id/classes/:classId", async (req: Request, res: Response) => {
  try {
    const teacherId = Number(req.params.id);
    const classId = Number(req.params.classId);
    await classRepo.removeTeacherFromClass(teacherId, classId);

    const teacher = await userRepo.findTeacherById(teacherId);
    res.json({ message: "已解除关联", teacher: teacher ? stripHash(teacher) : null });
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "解除失败" });
  }
});

/** GET /api/teachers/:id/classes — 教师关联班级列表 */
router.get("/:id/classes", async (req: Request, res: Response) => {
  const teacherId = Number(req.params.id);
  res.json(await classRepo.listTeacherClasses(teacherId));
});

export default router;
