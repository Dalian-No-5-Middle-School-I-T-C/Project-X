/**
 * Admin-only: manage teacher permissions (which grades/data they can see).
 * Accessible via the Account menu when logged in as admin.
 */
import { useEffect, useState } from "react";
import { Check, Save, Shield, Trash2, X } from "lucide-react";
import { fetchJson } from "../auth/api";
import {
  Button,
  Checkbox,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  Card,
  CardContent,
  TableWrap,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "./ui/v2";

/** Radix Select 不允许空字符串 value，用哨兵值表达「未选择」 */
const NONE = "__none__";

interface Permission {
  id: number;
  teacher_id: number;
  teacher_name: string;
  teacher_role: string;
  grade_id: number | null;
  grade_name: string | null;
  subject: string | null;
  class_id: number | null;
  class_name: string | null;
  class_grade_name: string | null;
  block_id: string | null;
  block_title: string | null;
  can_view_scores: number;
  can_view_charts: number;
  can_view_students: number;
  can_grade: number;
  can_assign: number;
}

interface Teacher {
  id: number;
  name: string;
  role_name: string;
  teacher_role: string | null;
}

interface Grade {
  id: number;
  name: string;
}

interface PermissionOptions {
  grades: Grade[];
  subjects: string[];
  classes: Array<{ id: number; name: string; grade_id: number; grade_name: string }>;
  blocks: Array<{ id: string; title: string; cardId: string; cardTitle: string }>;
}

interface Props {
  onBack: () => void;
}

export function PermissionManager({ onBack }: Props) {
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [grades, setGrades] = useState<Grade[]>([]);
  const [options, setOptions] = useState<PermissionOptions>({ grades: [], subjects: [], classes: [], blocks: [] });
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // New/edit form state
  const [selectedTeacher, setSelectedTeacher] = useState<number>(0);
  const [selectedGrade, setSelectedGrade] = useState<number | null>(null);
  const [subject, setSubject] = useState("");
  const [classId, setClassId] = useState("");
  const [blockId, setBlockId] = useState("");
  const [canScores, setCanScores] = useState(true);
  const [canCharts, setCanCharts] = useState(true);
  const [canStudents, setCanStudents] = useState(true);
  const [canGrade, setCanGrade] = useState(true);
  const [canAssign, setCanAssign] = useState(true);
  const [editingId, setEditingId] = useState<number | null>(null);

  // 批量授权多选（仅新增模式）：教师集 × 班级集逐条 upsert，未选对象不触碰
  const [batchTeacherIds, setBatchTeacherIds] = useState<Set<number>>(() => new Set());
  const [batchClassIds, setBatchClassIds] = useState<Set<number>>(() => new Set());
  const [batchGranting, setBatchGranting] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [notice, setNotice] = useState("");

  async function loadData(): Promise<boolean> {
    setLoading(true);
    setError("");
    try {
      const [perms, teacherList, gradeList, permissionOptions] = await Promise.all([
        fetchJson<Permission[]>("/api/admin/permissions"),
        // /api/teachers 返回 { teachers, total, page, pageSize }；此前误读 users 导致教师下拉恒为空
        fetchJson<{ teachers: Teacher[] }>("/api/teachers?pageSize=500").then((r) => r.teachers || []),
        fetchJson<Grade[]>("/api/classes/grades"),
        fetchJson<PermissionOptions>("/api/admin/permissions/options"),
      ]);
      setPermissions(perms);
      setSelectedIds((current) => new Set([...current].filter((id) => perms.some((permission) => permission.id === id))));
      // 教师权限应覆盖全部教师账号（含班主任/年级主任等角色）
      setTeachers(teacherList);
      setGrades(gradeList);
      setOptions(permissionOptions);
      // 同步清理已停用教师或已归档班级的残留勾选，避免界面找不到对应复选框形成无法取消的幽灵勾选。
      setBatchTeacherIds((current) => new Set([...current].filter((id) => teacherList.some((t) => t.id === id))));
      setBatchClassIds((current) => new Set([...current].filter((id) => permissionOptions.classes.some((c) => c.id === id))));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败");
      return false;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadData(); }, []);

  function toggleBatchTeacher(id: number, checked: boolean) {
    setBatchTeacherIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }

  function toggleBatchClass(id: number, checked: boolean) {
    setBatchClassIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }

  async function handleBatchGrant() {
    if (editingId || batchGranting) return;
    const teacherIds = batchTeacherIds.size > 0 ? [...batchTeacherIds] : (selectedTeacher ? [selectedTeacher] : []);
    if (teacherIds.length === 0) {
      setError("请至少选择一名教师（上方下拉或下方多选）");
      return;
    }
    const classIds: Array<number | null> = batchClassIds.size > 0
      ? [...batchClassIds]
      : [classId.trim() ? Number(classId.trim()) : null];
    // 班级多选时年级按班级自身所属年级逐条生成，避免与上方单一选择拼出自相矛盾的维度组合；
    // 科目/题块/操作标志仍取上方表单值。写入前确认总量与维度口径（含不限班级情形）。
    const teacherName = (id: number) => teachers.find((t) => t.id === id)?.name ?? `教师#${id}`;
    const className = (id: number | null) => {
      if (id == null) return "不限班级";
      const found = options.classes.find((c) => c.id === id);
      if (!found) return `班级#${id}`;
      return found.grade_name ? `${found.grade_name}·${found.name}` : found.name;
    };
    const total = teacherIds.length * classIds.length;
    const gradeSummary = batchClassIds.size > 0
      ? "各班所属年级"
      : classIds[0] != null
        ? (options.classes.find((c) => c.id === classIds[0])?.grade_name ?? (selectedGrade == null ? "全部年级" : (grades.find((g) => g.id === selectedGrade)?.name ?? `年级#${selectedGrade}`)))
        : (selectedGrade == null ? "全部年级" : (grades.find((g) => g.id === selectedGrade)?.name ?? `年级#${selectedGrade}`));
    const scopeSummary = classIds.length === 1 && classIds[0] == null
      ? `${teacherIds.length} 名教师（不限班级）`
      : `${teacherIds.length} 名教师 × ${classIds.length} 个班级`;
    if (!confirm(`将写入 ${total} 条授权记录（${scopeSummary}）：年级=${gradeSummary}，科目=${subject.trim() || "不限"}，题块=${blockId.trim() || "不限"}，班级=${classIds.map(className).join("、")}。未勾选的对象不会被改动，确认执行？`)) return;
    const basePayload = {
      subject: subject.trim() || undefined,
      block_id: blockId.trim() || undefined,
      can_view_scores: canScores,
      can_view_charts: canCharts,
      can_view_students: canStudents,
      can_grade: canGrade,
      can_assign: canAssign,
    };
    setBatchGranting(true);
    setBatchProgress({ done: 0, total });
    setError("");
    setNotice("");
    let succeeded = 0;
    const failures: string[] = [];
    const failedCombos: Array<{ teacherId: number; classId: number | null }> = [];
    try {
      // 逐条串行 upsert：后端按维度组合幂等写入，单条失败不影响其余条目，失败明细带对象名汇总。
      for (const teacherId of teacherIds) {
        for (const targetClassId of classIds) {
          const gradeId = targetClassId != null
            ? (options.classes.find((c) => c.id === targetClassId)?.grade_id ?? selectedGrade)
            : selectedGrade;
          try {
            await fetchJson("/api/admin/permissions", {
              method: "PUT",
              body: JSON.stringify({ ...basePayload, grade_id: gradeId, teacher_id: teacherId, class_id: targetClassId ?? undefined }),
            });
            succeeded += 1;
          } catch (err) {
            failedCombos.push({ teacherId, classId: targetClassId });
            failures.push(`${teacherName(teacherId)} × ${className(targetClassId)}：${err instanceof Error ? err.message : "保存失败"}`);
          }
          setBatchProgress({ done: succeeded + failures.length, total });
        }
      }
      if (succeeded > 0) {
        // 按组合清理：全部组合成功的对象才移除勾选；含失败组合的对象保留勾选便于只重试失败项，
        // 本轮快照之外的勾选（运行期间新增）同样保留。
        const failedTeacherIds = new Set(failedCombos.map((c) => c.teacherId));
        const failedClassIds = new Set(failedCombos.map((c) => c.classId).filter((id): id is number => id != null));
        setBatchTeacherIds((prev) => new Set([...prev].filter((id) => failedTeacherIds.has(id) || !teacherIds.includes(id))));
        setBatchClassIds((prev) => new Set([...prev].filter((id) => failedClassIds.has(id) || !(classIds as Array<number | null>).includes(id))));
        if (!failures.length) resetForm();
      }
      const reloaded = await loadData();
      const failurePrefix = succeeded === 0 ? "批量授权失败" : "批量授权部分失败";
      const failureText = failures.length
        ? `${failurePrefix}：成功 ${succeeded} 条，失败 ${failures.length} 条（${failures.slice(0, 3).join("；")}${failures.length > 3 ? " 等" : ""}）。未选对象的权限未受影响。`
        : `已批量授权 ${succeeded} 条权限记录。未选对象的权限未受影响。`;
      if (!reloaded) {
        setError(`${failureText}（列表刷新失败，请手动刷新页面核对）`);
      } else if (failures.length > 0) {
        setError(failureText);
      } else {
        setNotice(failureText);
      }
    } finally {
      setBatchGranting(false);
      setBatchProgress(null);
    }
  }

  function resetForm() {
    setSelectedTeacher(0);
    setSelectedGrade(null);
    setSubject("");
    setClassId("");
    setBlockId("");
    setCanScores(true);
    setCanCharts(true);
    setCanStudents(true);
    setCanGrade(true);
    setCanAssign(true);
    setEditingId(null);
    setBatchTeacherIds(new Set());
    setBatchClassIds(new Set());
  }

  async function handleSave() {
    if (!selectedTeacher) return;
    setNotice("");
    try {
      await fetchJson("/api/admin/permissions", {
        method: "PUT",
        body: JSON.stringify({
          // 编辑模式必须携带记录 ID：后端按 ID 原地更新维度与标志，
          // 否则按新维度 upsert 会保留旧授权造成权限残留
          id: editingId ?? undefined,
          teacher_id: selectedTeacher,
          grade_id: selectedGrade,
          subject: subject.trim() || undefined,
          class_id: classId.trim() ? Number(classId.trim()) : undefined,
          block_id: blockId.trim() || undefined,
          can_view_scores: canScores,
          can_view_charts: canCharts,
          can_view_students: canStudents,
          can_grade: canGrade,
          can_assign: canAssign,
        }),
      });
      resetForm();
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    }
  }

  async function handleDelete(id: number) {
    if (!confirm("确定删除此权限设置？")) return;
    setNotice("");
    try {
      await fetchJson(`/api/admin/permissions/${id}`, { method: "DELETE" });
      if (editingId === id) resetForm();
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  }

  async function handleDeleteSelected() {
    if (bulkDeleting || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    if (!confirm(`确定删除选中的 ${ids.length} 条权限设置？此操作不可撤销。`)) return;
    setBulkDeleting(true);
    setNotice("");
    setError("");
    try {
      await fetchJson("/api/admin/permissions/batch", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (editingId != null && ids.includes(editingId)) resetForm();
      setSelectedIds(new Set());
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "批量删除失败");
    } finally {
      setBulkDeleting(false);
    }
  }

  function togglePermission(id: number, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleAllPermissions(checked: boolean) {
    setSelectedIds(checked ? new Set(permissions.map((permission) => permission.id)) : new Set());
  }

  function editPermission(p: Permission) {
    setSelectedTeacher(p.teacher_id);
    setSelectedGrade(p.grade_id ?? null);
    setSubject(p.subject ?? "");
    setClassId(p.class_id != null ? String(p.class_id) : "");
    setBlockId(p.block_id ?? "");
    setCanScores(p.can_view_scores === 1);
    setCanCharts(p.can_view_charts === 1);
    setCanStudents(p.can_view_students === 1);
    setCanGrade(p.can_grade === 1);
    setCanAssign(p.can_assign === 1);
    setEditingId(p.id);
  }

  const subjectOptions = subject && !options.subjects.includes(subject)
    ? [subject, ...options.subjects]
    : options.subjects;
  const classOptions = classId && !options.classes.some((item) => String(item.id) === classId)
    ? [{ id: Number(classId), name: `已删除班级 #${classId}`, grade_id: 0, grade_name: "" }, ...options.classes]
    : options.classes;
  const blockOptions = blockId && !options.blocks.some((item) => item.id === blockId)
    ? [{ id: blockId, title: `已删除题块 ${blockId}`, cardId: "", cardTitle: "" }, ...options.blocks]
    : options.blocks;
  const allSelected = permissions.length > 0 && permissions.every((permission) => selectedIds.has(permission.id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  return (
    <div className="flex flex-col gap-4 p-6">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Shield size={20} className="text-foreground" />
          <strong className="text-lg font-semibold text-foreground">教师权限管理</strong>
        </div>
        <Button variant="outline" size="sm" icon={<X size={16} />} onClick={onBack}>
          返回
        </Button>
      </header>

      {error && <p className="text-sm text-destructive-fg">{error}</p>}
      {notice && <p className="text-sm text-foreground">{notice}</p>}

      {/* Permission editor */}
      <Card>
        <CardContent className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-foreground">{editingId ? "编辑权限" : "新增权限"}</h3>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">教师</span>
              <Select
                value={selectedTeacher ? String(selectedTeacher) : NONE}
                onValueChange={(v) => setSelectedTeacher(v === NONE ? 0 : Number(v))}
                disabled={batchGranting}
              >
                <SelectTrigger className="min-w-[140px]">
                  <SelectValue placeholder="选择教师..." />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>选择教师...</SelectItem>
                  {teachers.map((t) => (
                    <SelectItem key={t.id} value={String(t.id)}>{t.name} ({t.teacher_role || "教师"})</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">年级 (空=全部)</span>
              <Select
                value={selectedGrade != null ? String(selectedGrade) : NONE}
                onValueChange={(v) => setSelectedGrade(v === NONE ? null : Number(v))}
                disabled={batchGranting}
              >
                <SelectTrigger className="min-w-[120px]">
                  <SelectValue placeholder="全部年级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>全部年级</SelectItem>
                  {grades.map((g) => (
                    <SelectItem key={g.id} value={String(g.id)}>{g.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">科目 (空=不限)</span>
              <Select value={subject || NONE} onValueChange={(value) => setSubject(value === NONE ? "" : value)} disabled={batchGranting}>
                <SelectTrigger className="min-w-[120px]">
                  <SelectValue placeholder="不限科目" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>不限科目</SelectItem>
                  {subjectOptions.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">班级 (空=不限)</span>
              <Select value={classId || NONE} onValueChange={(value) => setClassId(value === NONE ? "" : value)} disabled={batchGranting}>
                <SelectTrigger className="min-w-[170px]">
                  <SelectValue placeholder="不限班级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>不限班级</SelectItem>
                  {classOptions.map((item) => (
                    <SelectItem key={item.id} value={String(item.id)}>
                      {item.grade_name ? `${item.grade_name} · ${item.name}` : item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">题块 (空=不限)</span>
              <Select value={blockId || NONE} onValueChange={(value) => setBlockId(value === NONE ? "" : value)} disabled={batchGranting}>
                <SelectTrigger className="min-w-[210px]">
                  <SelectValue placeholder="不限题块" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>不限题块</SelectItem>
                  {blockOptions.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.cardTitle ? `${item.cardTitle} · ${item.title}` : item.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={canScores} onCheckedChange={(c) => setCanScores(c === true)} disabled={batchGranting} />
              查看成绩
            </label>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={canCharts} onCheckedChange={(c) => setCanCharts(c === true)} disabled={batchGranting} />
              查看图表
            </label>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={canStudents} onCheckedChange={(c) => setCanStudents(c === true)} disabled={batchGranting} />
              查看学生
            </label>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={canGrade} onCheckedChange={(c) => setCanGrade(c === true)} disabled={batchGranting} />
              可阅卷
            </label>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox checked={canAssign} onCheckedChange={(c) => setCanAssign(c === true)} disabled={batchGranting} />
              可分配
            </label>
            <Button variant="primary" size="sm" icon={<Save size={14} />} onClick={() => void handleSave()} disabled={!selectedTeacher || batchGranting}>
              {editingId ? "更新" : "添加"}
            </Button>
            {editingId && (
              <Button
                variant="ghost"
                size="sm"
                onClick={resetForm}
              >
                取消
              </Button>
            )}
          </div>
          {!editingId && (
            <div className="flex flex-col gap-2 rounded-md border border-border-subtle p-3">
              <span className="text-xs text-muted-foreground">
                批量授权：勾选多名教师与多个班级，科目/题块与操作标志对全部目标生效；班级已勾选时年级按各班所属年级生成，班级未勾选时用上方所选班级（两处皆空表示不限班级）。未勾选的对象不会被改动。
              </span>
              <div className="flex flex-wrap items-start gap-4">
                <div className="flex max-h-36 min-w-[180px] flex-1 flex-col gap-1 overflow-y-auto">
                  <span className="text-xs font-medium text-foreground">教师（多选，已选 {batchTeacherIds.size}）</span>
                  {teachers.map((t) => (
                    <label key={t.id} className="flex items-center gap-2 text-sm text-foreground">
                      <Checkbox checked={batchTeacherIds.has(t.id)} onCheckedChange={(c) => toggleBatchTeacher(t.id, c === true)} disabled={batchGranting} />
                      {t.name} ({t.teacher_role || "教师"})
                    </label>
                  ))}
                  {teachers.length === 0 && <span className="text-xs text-muted-foreground">暂无教师</span>}
                </div>
                <div className="flex max-h-36 min-w-[180px] flex-1 flex-col gap-1 overflow-y-auto">
                  <span className="text-xs font-medium text-foreground">班级（多选，已选 {batchClassIds.size}）</span>
                  {options.classes.map((c) => (
                    <label key={c.id} className="flex items-center gap-2 text-sm text-foreground">
                      <Checkbox checked={batchClassIds.has(c.id)} onCheckedChange={(checked) => toggleBatchClass(c.id, checked === true)} disabled={batchGranting} />
                      {c.grade_name ? `${c.grade_name} · ${c.name}` : c.name}
                    </label>
                  ))}
                  {options.classes.length === 0 && <span className="text-xs text-muted-foreground">暂无班级</span>}
                </div>
              </div>
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Save size={14} />}
                  onClick={() => void handleBatchGrant()}
                  disabled={batchGranting || (batchTeacherIds.size === 0 && !selectedTeacher)}
                  loading={batchGranting}
                >
                  {batchProgress ? `批量授权中 ${batchProgress.done}/${batchProgress.total}` : "批量授权"}
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Permissions list */}
      {loading ? (
        <p className="py-10 text-center text-sm text-muted-foreground">加载中...</p>
      ) : permissions.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">暂无权限设置。默认教师可见所教班级的全部数据。</p>
      ) : (
        <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-muted-foreground">
            已选 <strong className="tabular-nums text-foreground">{selectedIds.size}</strong> / {permissions.length} 条
          </span>
          <Button
            variant="destructive"
            size="sm"
            icon={<Trash2 size={14} />}
            disabled={selectedIds.size === 0 || bulkDeleting || batchGranting}
            loading={bulkDeleting}
            onClick={() => void handleDeleteSelected()}
          >
            删除选中（{selectedIds.size}）
          </Button>
        </div>
        <TableWrap className="rounded-lg border border-border-subtle">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox
                    aria-label="全选权限记录"
                    checked={allSelected ? true : someSelected ? "indeterminate" : false}
                    onCheckedChange={(checked) => toggleAllPermissions(checked === true)}
                    disabled={batchGranting}
                  />
                </TableHead>
                <TableHead>教师</TableHead>
                <TableHead>角色</TableHead>
                <TableHead>年级</TableHead>
                <TableHead>科目</TableHead>
                <TableHead>班级</TableHead>
                <TableHead>题块</TableHead>
                <TableHead className="text-center">成绩</TableHead>
                <TableHead className="text-center">图表</TableHead>
                <TableHead className="text-center">学生</TableHead>
                <TableHead className="text-center">阅卷</TableHead>
                <TableHead className="text-center">分配</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {permissions.map((p) => (
                <TableRow key={p.id} data-selected={selectedIds.has(p.id) ? "true" : undefined}>
                  <TableCell>
                    <Checkbox
                      aria-label={`选择 ${p.teacher_name} 的权限记录`}
                      checked={selectedIds.has(p.id)}
                      onCheckedChange={(checked) => togglePermission(p.id, checked === true)}
                      disabled={batchGranting}
                    />
                  </TableCell>
                  <TableCell className="font-medium">{p.teacher_name}</TableCell>
                  <TableCell className="text-muted-foreground">{p.teacher_role || "教师"}</TableCell>
                  <TableCell className="text-muted-foreground">{p.grade_name || "全部"}</TableCell>
                  <TableCell className="text-muted-foreground">{p.subject || "不限"}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {p.class_name
                      ? `${p.class_grade_name ? `${p.class_grade_name} · ` : ""}${p.class_name}`
                      : p.class_id != null ? `已删除班级 #${p.class_id}` : "不限"}
                  </TableCell>
                  <TableCell className="max-w-[180px] truncate text-muted-foreground" title={p.block_title ?? undefined}>
                    {p.block_title || (p.block_id ? `已删除题块 ${p.block_id}` : "不限")}
                  </TableCell>
                  <TableCell className="text-center">
                    {p.can_view_scores ? <Check size={14} className="mx-auto text-foreground" /> : <X size={14} className="mx-auto text-muted-foreground" />}
                  </TableCell>
                  <TableCell className="text-center">
                    {p.can_view_charts ? <Check size={14} className="mx-auto text-foreground" /> : <X size={14} className="mx-auto text-muted-foreground" />}
                  </TableCell>
                  <TableCell className="text-center">
                    {p.can_view_students ? <Check size={14} className="mx-auto text-foreground" /> : <X size={14} className="mx-auto text-muted-foreground" />}
                  </TableCell>
                  <TableCell className="text-center">
                    {p.can_grade ? <Check size={14} className="mx-auto text-foreground" /> : <X size={14} className="mx-auto text-muted-foreground" />}
                  </TableCell>
                  <TableCell className="text-center">
                    {p.can_assign ? <Check size={14} className="mx-auto text-foreground" /> : <X size={14} className="mx-auto text-muted-foreground" />}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => editPermission(p)} disabled={batchGranting}>编辑</Button>
                      <Button variant="ghost" size="sm" icon={<Trash2 size={14} />} onClick={() => void handleDelete(p.id)} disabled={batchGranting}>删除</Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableWrap>
        </>
      )}
    </div>
  );
}
