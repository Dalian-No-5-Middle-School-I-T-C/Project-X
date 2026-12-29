import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRightLeft, Download, Pencil, Plus, RefreshCw, Search, Trash2, Upload, UserMinus, UserPlus, X } from "lucide-react";
import { fetchJson, authFetch } from "../auth/api";
import type { ClassRecord, ClassStudent, CsvImportResult, GradeRecord, TeacherRecord, UserListItem, UsersListResponse } from "../auth/types";
import { TEACHER_SUBJECTS } from "../../../../shared/subjects";
import { cn } from "../lib/utils";
import { currentStage } from "../util/gradeStage";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Input,
  Field,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "./ui/v2";
import { ImportModal } from "./ImportModal";

/** Radix Select 不允许空字符串作为 value，用哨兵值表达「未选择」。 */
const NONE = "__none__";

/** GET /api/classes/:id/teachers 的响应：班主任 + 已设置的任课教师 */
type ClassTeacherConfig = {
  headTeacherId: number | null;
  headTeacherName: string | null;
  assignments: Array<{ teacherId: number; name: string; subject: string; teacherSubject: string | null; teacherRole: string | null }>;
};

// ── CSV / 制表符解析工具 ───────────────────────────────────
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    const sep = line.includes(",") ? "," : "\t";
    const cells: string[] = [];
    let cell = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === sep) {
          cells.push(cell.trim());
          cell = "";
        } else {
          cell += ch;
        }
      }
    }
    cells.push(cell.trim());
    rows.push(cells);
  }
  return rows;
}

function extractStudents(rows: string[][]): Array<{ name: string; student_number: string; username: string }> {
  if (rows.length === 0) return [];
  const first = rows[0];
  const isHeader = first.some((c) => /姓名|name|学号|student_number|用户名|username/i.test(c));
  const dataRows = isHeader ? rows.slice(1) : rows;

  let nameIdx = -1,
    numberIdx = -1,
    usernameIdx = -1;
  if (isHeader) {
    for (let i = 0; i < first.length; i++) {
      const c = first[i].toLowerCase();
      if (/姓名|name/.test(c)) nameIdx = i;
      if (/学号|student_number/.test(c)) numberIdx = i;
      if (/用户名|username/.test(c)) usernameIdx = i;
    }
  }
  if (nameIdx === -1) nameIdx = 0;
  if (numberIdx === -1) numberIdx = 1;
  if (usernameIdx === -1) usernameIdx = numberIdx;

  return dataRows
    .filter((r) => r[nameIdx]?.trim() && r[numberIdx]?.trim())
    .map((r) => ({
      name: r[nameIdx].trim(),
      student_number: r[numberIdx].trim(),
      username: r[usernameIdx]?.trim() || r[numberIdx].trim()
    }));
}

export function ClassManagement() {
  const [grades, setGrades] = useState<GradeRecord[]>([]);
  const [classes, setClasses] = useState<ClassRecord[]>([]);
  const [selectedGradeId, setSelectedGradeId] = useState<number | null>(null);
  const selectedGradeIdRef = useRef<number | null>(null);
  selectedGradeIdRef.current = selectedGradeId;
  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);
  const selectedClassIdRef = useRef<number | null>(null);
  selectedClassIdRef.current = selectedClassId;
  const [roster, setRoster] = useState<ClassStudent[]>([]);
  const [newGradeName, setNewGradeName] = useState("");
  const [newClassName, setNewClassName] = useState("");
  const [studentSearch, setStudentSearch] = useState("");
  const [studentResults, setStudentResults] = useState<UserListItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // 导入弹窗状态
  const [showImportModal, setShowImportModal] = useState(false);
  const [importText, setImportText] = useState("");
  const [importPreview, setImportPreview] = useState<Array<{ name: string; student_number: string; username: string }>>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 快捷新建学生
  const [newStudentName, setNewStudentName] = useState("");
  const [newStudentNumber, setNewStudentNumber] = useState("");
  // 标题栏新建学生弹窗
  const [showNewStudentGlobal, setShowNewStudentGlobal] = useState(false);

  // v1.1: 批量导入（CSV/Excel）
  const [showCsvImport, setShowCsvImport] = useState(false);

  // 学生迁移弹窗（跨班级/跨年级）
  const [moveTarget, setMoveTarget] = useState<ClassStudent | null>(null);
  const [moveGradeId, setMoveGradeId] = useState<number | null>(null);
  const [moveClassId, setMoveClassId] = useState<number | null>(null);
  const [allClasses, setAllClasses] = useState<ClassRecord[]>([]);

  // 花名册批量勾选与批量调班/移出（后端为原子批量接口，整批校验失败不部分执行）
  const [selectedBatchStudentIds, setSelectedBatchStudentIds] = useState<number[]>([]);
  const [batchMoveOpen, setBatchMoveOpen] = useState(false);
  const [batchMoveGradeId, setBatchMoveGradeId] = useState<number | null>(null);
  const [batchMoveClassId, setBatchMoveClassId] = useState<number | null>(null);
  const [batchMoveError, setBatchMoveError] = useState("");
  const [batchRemoveConfirmOpen, setBatchRemoveConfirmOpen] = useState(false);
  useEffect(() => {
    setSelectedBatchStudentIds((prev) => prev.filter((id) => roster.some((s) => s.student_id === id)));
  }, [roster]);

  // 班级教师配置（班主任 + 分科任课教师）
  const [teachers, setTeachers] = useState<TeacherRecord[]>([]);
  const [classTeachers, setClassTeachers] = useState<ClassTeacherConfig>({ headTeacherId: null, headTeacherName: null, assignments: [] });
  // 待确认的班主任解除：解除关联会连带摘掉班主任标记，需显式确认
  const [pendingUnlink, setPendingUnlink] = useState<{ teacherId: number; name: string } | null>(null);

  const loadGrades = useCallback(async () => {
    const data = await fetchJson<GradeRecord[]>("/api/classes/grades");
    setGrades(data);
    setSelectedGradeId((current) => (current === null && data.length > 0 ? data[0].id : current));
  }, []);

  // 班级列表请求序号：与花名册加载同一守卫，旧年级响应不得把选择翻回旧值。
  const classesRequestRef = useRef(0);
  const loadClasses = useCallback(async (gradeId: number | null) => {
    const request = ++classesRequestRef.current;
    const url = gradeId ? `/api/classes?gradeId=${gradeId}` : "/api/classes";
    const data = await fetchJson<ClassRecord[]>(url);
    if (request !== classesRequestRef.current) return;
    setClasses(data);
    setSelectedClassId((current) => {
      if (data.length === 0) return null;
      if (current !== null && data.some((c) => c.id === current)) return current;
      return data[0].id;
    });
    if (data.length === 0) setRoster([]);
  }, []);

  // 花名册请求序号：快速切换班级时只有最后一次请求能写状态，旧响应不得覆盖新班级名册。
  const rosterRequestRef = useRef(0);
  const loadRoster = useCallback(async (classId: number) => {
    const request = ++rosterRequestRef.current;
    const data = await fetchJson<ClassStudent[]>(`/api/classes/${classId}/students`);
    if (request !== rosterRequestRef.current) return;
    setRoster(data);
  }, []);

  const loadClassTeachers = useCallback(async (classId: number) => {
    const data = await fetchJson<ClassTeacherConfig>(`/api/classes/${classId}/teachers`);
    setClassTeachers({
      headTeacherId: data.headTeacherId ?? null,
      headTeacherName: data.headTeacherName ?? null,
      assignments: data.assignments ?? []
    });
  }, []);

  // 班主任与任课教师都要「在全部教师中选择」，因此必须把全部在职教师取回，
  // 不能只取第一页：单页 500 条在教师规模较大的部署下会让靠后的教师无法被选中（评审 P2）。
  const loadTeachers = useCallback(async () => {
    const pageSize = 500;
    const all: TeacherRecord[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await fetchJson<{ teachers: TeacherRecord[]; total?: number }>(
        `/api/teachers?page=${page}&pageSize=${pageSize}`
      );
      const batch = data.teachers ?? [];
      all.push(...batch);
      const total = Number(data.total ?? all.length);
      if (batch.length === 0 || all.length >= total) break;
    }
    setTeachers(all);
  }, []);

  useEffect(() => {
    void (async () => {
      setBusy(true);
      try {
        await loadGrades();
        await loadTeachers();
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载年级失败");
      } finally {
        setBusy(false);
      }
    })();
  }, [loadGrades, loadTeachers]);

  useEffect(() => {
    if (selectedGradeId === null) return;
    void (async () => {
      setBusy(true);
      try {
        await loadClasses(selectedGradeId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载班级失败");
      } finally {
        setBusy(false);
      }
    })();
  }, [selectedGradeId, loadClasses]);

  useEffect(() => {
    // 切班同步清空批量勾选，不等新花名册返回，避免首帧沿用旧班勾选计数。
    setSelectedBatchStudentIds([]);
    if (selectedClassId === null) return;
    void (async () => {
      try {
        await loadRoster(selectedClassId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载花名册失败");
      }
    })();
  }, [selectedClassId, loadRoster]);

  useEffect(() => {
    if (selectedClassId === null) {
      setClassTeachers({ headTeacherId: null, headTeacherName: null, assignments: [] });
      return;
    }
    void (async () => {
      try {
        await loadClassTeachers(selectedClassId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载班级教师失败");
      }
    })();
  }, [selectedClassId, loadClassTeachers]);

  async function createGrade() {
    if (!newGradeName.trim()) {
      setError("请先填写年级名称");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await fetchJson("/api/classes/grades", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newGradeName.trim() })
      });
      setNewGradeName("");
      await loadGrades();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建年级失败");
    } finally {
      setBusy(false);
    }
  }

  async function deleteGrade(id: number, name: string) {
    if (!confirm(`从当前列表移除年级「${name}」及其下所有班级？历史考试、成绩及班级记录将保留。`)) return;
    setBusy(true);
    try {
      await fetchJson(`/api/classes/grades/${id}`, { method: "DELETE" });
      if (selectedGradeId === id) setSelectedGradeId(null);
      await loadGrades();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  async function renameGrade(id: number, name: string) {
    const next = prompt("修改年级名称：", name)?.trim();
    if (!next || next === name) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/grades/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: next })
      });
      await loadGrades();
    } catch (err) {
      setError(err instanceof Error ? err.message : "重命名失败");
    } finally {
      setBusy(false);
    }
  }

  async function renameClass(id: number, name: string) {
    const next = prompt("修改班级名称：", name)?.trim();
    if (!next || next === name) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: next })
      });
      await loadClasses(selectedGradeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "重命名失败");
    } finally {
      setBusy(false);
    }
  }

  /** 班主任：可在全部教师中选择，不限学科；复用教师角色「班主任」+ 班级关联。 */
  async function setHeadTeacher(teacherId: number | null) {
    if (!selectedClassId) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/${selectedClassId}/head-teacher`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ teacherId })
      });
      await Promise.all([loadClassTeachers(selectedClassId), loadTeachers()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置班主任失败");
    } finally {
      setBusy(false);
    }
  }

  /** 任课教师：按学科从该学科教师中选择。 */
  async function addSubjectTeacher(subject: string, teacherId: number) {
    if (!selectedClassId || !teacherId) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/${selectedClassId}/teachers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ teacherId, subject })
      });
      await loadClassTeachers(selectedClassId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置任课教师失败");
    } finally {
      setBusy(false);
    }
  }

  async function removeSubjectTeacher(teacherId: number) {
    if (!selectedClassId) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/${selectedClassId}/teachers/${teacherId}`, { method: "DELETE" });
      await loadClassTeachers(selectedClassId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "解除关联失败");
    } finally {
      setBusy(false);
    }
  }

  async function createClass() {
    if (!selectedGradeId) {
      setError("请先选择年级");
      return;
    }
    if (!newClassName.trim()) {
      setError("请先填写班级名称");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await fetchJson("/api/classes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gradeId: selectedGradeId, name: newClassName.trim() })
      });
      setNewClassName("");
      await loadClasses(selectedGradeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建班级失败");
    } finally {
      setBusy(false);
    }
  }

  async function deleteClass(id: number, name: string) {
    if (!confirm(`从当前列表移除班级「${name}」？历史考试、成绩及班级记录将保留。`)) return;
    setBusy(true);
    try {
      await fetchJson(`/api/classes/${id}`, { method: "DELETE" });
      if (selectedClassId === id) setSelectedClassId(null);
      if (selectedGradeId) await loadClasses(selectedGradeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  async function searchStudents() {
    if (!studentSearch.trim()) return;
    try {
      const result = await fetchJson<UsersListResponse>(
        `/api/users?role=student&keyword=${encodeURIComponent(studentSearch.trim())}&pageSize=10`
      );
      setStudentResults(result.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : "搜索失败");
    }
  }

  async function addStudent(studentId: number) {
    if (!selectedClassId) return;
    if (!confirm("将该生加入本班？加入后，该生历次考试按本班统计。")) return;
    setBusy(true);
    try {
      await fetchJson(`/api/classes/${selectedClassId}/students`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId })
      });
      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);
      setStudentResults([]);
      setStudentSearch("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加失败");
    } finally {
      setBusy(false);
    }
  }

  async function removeStudent(studentId: number, name: string) {
    if (!selectedClassId || !confirm(`将「${name}」移出班级？如有剩余在读班级，该生历次考试改按剩余班级统计。`)) return;
    setBusy(true);
    try {
      await fetchJson(`/api/classes/${selectedClassId}/students/${studentId}`, { method: "DELETE" });
      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "移除失败");
    } finally {
      setBusy(false);
    }
  }

  const [moveClassesError, setMoveClassesError] = useState("");

  async function openMoveDialog(student: ClassStudent) {
    setMoveTarget(student);
    setMoveGradeId(selectedGradeId);
    setMoveClassId(null);
    setMoveClassesError("");
    try {
      setAllClasses(await fetchJson<ClassRecord[]>("/api/classes"));
    } catch {
      setAllClasses(classes);
      setMoveClassesError("班级列表加载失败，已回退到当前年级班级；切换年级后如无班级，请关闭弹窗重试");
    }
  }

  async function confirmMove() {
    if (!moveTarget || !selectedClassId || !moveClassId) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/classes/${selectedClassId}/students/${moveTarget.student_id}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetClassId: moveClassId })
      });
      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);
      setMoveTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "迁移失败");
    } finally {
      setBusy(false);
    }
  }

  async function openBatchMoveDialog() {
    setBatchMoveGradeId(selectedGradeId);
    setBatchMoveClassId(null);
    setBatchMoveError("");
    setBatchMoveOpen(true);
    try {
      setAllClasses(await fetchJson<ClassRecord[]>("/api/classes"));
    } catch {
      setAllClasses(classes);
      setBatchMoveError("班级列表加载失败，已回退到当前年级班级；切换年级后如无班级，请关闭弹窗重试");
    }
  }

  async function confirmBatchMove() {
    if (!selectedClassId || !batchMoveClassId || selectedBatchStudentIds.length === 0) return;
    const sourceClassId = selectedClassId;
    const gradeAtStart = selectedGradeId;
    setBusy(true);
    setError("");
    setBatchMoveError("");
    try {
      await fetchJson(`/api/users/classes/${sourceClassId}/students/batch-move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetClassId: batchMoveClassId, studentIds: selectedBatchStudentIds })
      });
    } catch (err) {
      // 迁移失败原因写在弹窗内部：页面级错误在模态框打开时不可见。
      setBatchMoveError(err instanceof Error ? err.message : "批量迁移失败");
      setBusy(false);
      return;
    }
    setBatchMoveOpen(false);
    try {
      if (selectedClassIdRef.current === sourceClassId) {
        setSelectedBatchStudentIds([]);
        await loadRoster(sourceClassId);
      }
      if (gradeAtStart != null && selectedGradeIdRef.current === gradeAtStart) await loadClasses(gradeAtStart);
    } catch (err) {
      // 迁移已落库且弹窗已关闭：刷新失败必须展示在页面级错误区，不能写入已关闭的弹窗而静默丢失。
      setError(`批量迁移已完成，但列表刷新失败：${err instanceof Error ? err.message : "请手动刷新页面"}`);
    } finally {
      setBusy(false);
    }
  }

  async function confirmBatchRemove() {
    if (!selectedClassId || selectedBatchStudentIds.length === 0) return;
    const sourceClassId = selectedClassId;
    const gradeAtStart = selectedGradeId;
    setBusy(true);
    setError("");
    try {
      await fetchJson(`/api/users/classes/${sourceClassId}/students/batch-remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentIds: selectedBatchStudentIds })
      });
      // 请求期间已切班时不回写旧班名册、不清空新班勾选（名册序号守卫之外再加班级一致性校验）。
      if (selectedClassIdRef.current === sourceClassId) {
        setSelectedBatchStudentIds([]);
        await loadRoster(sourceClassId);
      }
      if (gradeAtStart != null && selectedGradeIdRef.current === gradeAtStart) await loadClasses(gradeAtStart);
    } catch (err) {
      setError(err instanceof Error ? err.message : "批量移出失败");
    } finally {
      setBusy(false);
    }
  }

  // ── 导入 ──────────────────────────────────────────────
  function previewImport(text: string) {
    const rows = parseCsv(text);
    const students = extractStudents(rows);
    setImportPreview(students);
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || "");
      setImportText(text);
      previewImport(text);
    };
    reader.readAsText(file);
  }

  async function handleImport() {
    if (!selectedClassId || importPreview.length === 0) return;
    setBusy(true);
    setError("");
    try {
      // 1) 批量创建学生
      const importResult = await fetchJson<{ created: number; skipped: number; errors: unknown[]; createdIds: number[] }>(
        "/api/users/import-students",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            students: importPreview.map((s) => ({
              username: s.username,
              name: s.name,
              student_number: s.student_number
            }))
          })
        }
      );

      // 2) 将创建成功的学生加入班级
      const ids = importResult.createdIds ?? [];
      if (ids.length > 0) {
        await fetchJson(`/api/classes/${selectedClassId}/students`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ studentIds: ids })
        });
      }

      // 3) 刷新
      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);

      setShowImportModal(false);
      setImportText("");
      setImportPreview([]);
      setError(
        `导入完成：新创建 ${importResult.created} 人并加入班级，跳过 ${importResult.skipped} 人（已存在），错误 ${importResult.errors.length} 条。`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入失败");
    } finally {
      setBusy(false);
    }
  }

  // ── v1.1 CSV 批量导入 ────────────────────────────────
  async function handleCsvImport(csvText: string): Promise<CsvImportResult> {
    setBusy(true);
    setError("");
    try {
      const result = await fetchJson<CsvImportResult>("/api/users/import-csv", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csvText })
      });
      await loadGrades();
      if (selectedGradeId) await loadClasses(selectedGradeId);
      if (selectedClassId) await loadRoster(selectedClassId);
      return result;
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入失败");
      throw err;
    } finally {
      setBusy(false);
    }
  }

  function handleExportStudents() {
    if (!confirm("导出文件将包含学生明文密码，请妥善保管！\n确定要下载吗？")) return;
    authFetch("/api/export/students")
      .then(async (res) => {
        if (!res.ok) throw new Error(await res.text());
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "student_accounts.xlsx";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "导出失败"));
  }

  // ── 快捷新建学生（输入+加号，与年级/班级交互一致） ──────
  async function handleQuickCreateStudent() {
    if (!selectedClassId || !newStudentName.trim() || !newStudentNumber.trim()) return;
    setBusy(true);
    setError("");
    try {
      const created = await fetchJson<{ id: number }>("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: newStudentNumber.trim(),
          name: newStudentName.trim(),
          role: "student",
          student_number: newStudentNumber.trim()
        })
      });

      await fetchJson(`/api/classes/${selectedClassId}/students`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId: created.id })
      });

      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);

      setNewStudentName("");
      setNewStudentNumber("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建学生失败");
    } finally {
      setBusy(false);
    }
  }

  // ── 新建学生（全局，无班级关联） ──────────────────────
  async function handleGlobalCreateStudent() {
    if (!newStudentName.trim() || !newStudentNumber.trim()) return;
    setBusy(true);
    setError("");
    try {
      await fetchJson("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: newStudentNumber.trim(),
          name: newStudentName.trim(),
          role: "student",
          student_number: newStudentNumber.trim()
        })
      });
      await loadGrades();
      if (selectedGradeId) await loadClasses(selectedGradeId);
      if (selectedClassId) await loadRoster(selectedClassId);
      setNewStudentName("");
      setNewStudentNumber("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建学生失败");
    } finally {
      setBusy(false);
    }
  }

  // ── 新建学生（旧弹窗兼容，保留逻辑供标题栏使用） ──────────
  async function handleCreateStudent() {
    if (!selectedClassId || !newStudentName.trim() || !newStudentNumber.trim()) return;
    setBusy(true);
    setError("");
    try {
      const created = await fetchJson<{ id: number }>("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: newStudentNumber.trim(),
          name: newStudentName.trim(),
          role: "student",
          student_number: newStudentNumber.trim()
        })
      });

      await fetchJson(`/api/classes/${selectedClassId}/students`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId: created.id })
      });

      await loadRoster(selectedClassId);
      if (selectedGradeId) await loadClasses(selectedGradeId);

      setNewStudentName("");
      setNewStudentNumber("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建学生失败");
    } finally {
      setBusy(false);
    }
  }

  const selectedClass = classes.find((item) => item.id === selectedClassId) ?? null;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-foreground">学生管理</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" icon={<RefreshCw size={16} />} onClick={() => void loadGrades()} disabled={busy}>
            刷新
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon={<UserPlus size={16} />}
            onClick={() => { setShowNewStudentGlobal(true); setNewStudentName(""); setNewStudentNumber(""); }}
            disabled={busy}
          >
            新建学生
          </Button>
          <Button variant="outline" size="sm" icon={<Download size={16} />} onClick={() => setShowCsvImport(true)} disabled={busy}>
            导入学生
          </Button>
          <Button variant="primary" size="sm" icon={<Upload size={16} />} onClick={handleExportStudents}>
            导出学生账密
          </Button>
        </div>
      </header>

      {error && <p className="text-sm text-destructive-fg">{error}</p>}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* 年级 */}
        <section className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-card p-3">
          <h3 className="text-sm font-semibold text-foreground">年级</h3>
          <div className="flex items-center gap-2">
            <Input placeholder="新年级名称" value={newGradeName} onChange={(e) => setNewGradeName(e.target.value)} />
            <Button variant="primary" size="icon-sm" onClick={() => void createGrade()}>
              <Plus size={14} />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            {grades.map((g) => (
              <div
                key={g.id}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-md border px-3 py-2",
                  selectedGradeId === g.id ? "border-primary bg-accent" : "border-transparent hover:bg-secondary"
                )}
              >
                <button type="button" onClick={() => setSelectedGradeId(g.id)} className="flex min-w-0 flex-1 items-center gap-1 text-left text-sm font-medium text-foreground">
                  <span className="truncate">{g.name}</span>
                  {currentStage(g.name) && (
                    <small className="shrink-0 text-xs text-muted-foreground">{currentStage(g.name)}</small>
                  )}
                </button>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="icon-sm" title="重命名年级" onClick={() => void renameGrade(g.id, g.name)} disabled={busy}>
                    <Pencil size={14} />
                  </Button>
                  <Button variant="ghost" size="icon-sm" title="删除年级" onClick={() => void deleteGrade(g.id, g.name)} disabled={busy}>
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
            ))}
            {grades.length === 0 && <p className="px-2 py-1 text-sm text-muted-foreground">暂无年级</p>}
          </div>
        </section>

        {/* 班级 */}
        <section className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-card p-3">
          <h3 className="text-sm font-semibold text-foreground">班级</h3>
          <div className="flex items-center gap-2">
            <Input
              placeholder="新班级名称"
              value={newClassName}
              onChange={(e) => setNewClassName(e.target.value)}
              disabled={!selectedGradeId}
            />
            <Button variant="primary" size="icon-sm" onClick={() => void createClass()} disabled={!selectedGradeId}>
              <Plus size={14} />
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            {classes.map((c) => (
              <div
                key={c.id}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-md border px-3 py-2",
                  selectedClassId === c.id ? "border-primary bg-accent" : "border-transparent hover:bg-secondary"
                )}
              >
                <button type="button" onClick={() => setSelectedClassId(c.id)} className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-sm font-medium text-foreground">
                  <span className="truncate">{c.name}</span>
                  <small className="shrink-0 text-xs text-muted-foreground">{c.student_count ?? 0} 人</small>
                </button>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="icon-sm" title="重命名班级" onClick={() => void renameClass(c.id, c.name)} disabled={busy}>
                    <Pencil size={14} />
                  </Button>
                  <Button variant="ghost" size="icon-sm" title="删除班级" onClick={() => void deleteClass(c.id, c.name)} disabled={busy}>
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
            ))}
            {classes.length === 0 && <p className="px-2 py-1 text-sm text-muted-foreground">该年级暂无班级</p>}
          </div>
        </section>

        {/* 花名册 */}
        <section className="flex min-h-0 flex-col gap-3 rounded-lg border border-border-subtle bg-card p-3">
          <h3 className="text-sm font-semibold text-foreground">花名册</h3>
          {selectedClassId ? (
            <>
              {/* 搜索已有学生 */}
              <div className="flex items-center gap-2">
                <Input
                  placeholder="搜索已有学生学号/姓名"
                  value={studentSearch}
                  onChange={(e) => setStudentSearch(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void searchStudents()}
                  disabled={busy}
                />
                <Button variant="outline" size="icon-sm" onClick={() => void searchStudents()} disabled={busy} aria-label="搜索">
                  <Search size={14} />
                </Button>
              </div>
              {studentResults.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {studentResults.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className="rounded-md border border-border-subtle px-3 py-2 text-left text-sm text-foreground hover:bg-secondary"
                      onClick={() => void addStudent(s.id)}
                      disabled={busy}
                    >
                      {s.name} ({s.student_number ?? s.username})
                    </button>
                  ))}
                </div>
              )}
              {/* 快捷新建学生 */}
              <div className="flex items-center gap-2">
                <Input
                  placeholder="学号"
                  value={newStudentNumber}
                  onChange={(e) => setNewStudentNumber(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void handleCreateStudent()}
                  disabled={busy}
                  className="flex-1"
                />
                <Input
                  placeholder="姓名"
                  value={newStudentName}
                  onChange={(e) => setNewStudentName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void handleCreateStudent()}
                  disabled={busy}
                  className="flex-1"
                />
                <Button variant="primary" size="icon-sm" onClick={() => void handleCreateStudent()} disabled={busy || !newStudentName.trim() || !newStudentNumber.trim()}>
                  <Plus size={14} />
                </Button>
              </div>
              {roster.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Checkbox
                    checked={selectedBatchStudentIds.length === roster.length ? true : selectedBatchStudentIds.length > 0 ? "indeterminate" : false}
                    onCheckedChange={(checked) => setSelectedBatchStudentIds(checked === true ? roster.map((s) => s.student_id) : [])}
                    disabled={busy}
                    aria-label="全选花名册学生"
                  />
                  <span className="text-xs text-muted-foreground">已选 {selectedBatchStudentIds.length} 人</span>
                  <Button variant="outline" size="sm" onClick={() => void openBatchMoveDialog()} disabled={busy || selectedBatchStudentIds.length === 0}>
                    <ArrowRightLeft size={14} /> 批量调班
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setBatchRemoveConfirmOpen(true)} disabled={busy || selectedBatchStudentIds.length === 0}>
                    <UserMinus size={14} /> 批量移出
                  </Button>
                </div>
              )}
              <div className="flex flex-col gap-1">
                {roster.map((s) => (
                  <div key={s.student_id} className="flex items-center justify-between gap-2 rounded-md border border-border-subtle px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={selectedBatchStudentIds.includes(s.student_id)}
                        onCheckedChange={(checked) => setSelectedBatchStudentIds((prev) =>
                          checked === true
                            ? (prev.includes(s.student_id) ? prev : [...prev, s.student_id])
                            : prev.filter((id) => id !== s.student_id))}
                        disabled={busy}
                        aria-label={`选择 ${s.name}`}
                      />
                      <div className="min-w-0">
                        <div className="text-sm text-foreground">{s.name}</div>
                        <small className="text-xs text-muted-foreground">{s.student_number ?? s.username}</small>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button variant="ghost" size="icon-sm" title="迁移到其他班级" onClick={() => void openMoveDialog(s)} disabled={busy}>
                        <ArrowRightLeft size={14} />
                      </Button>
                      <Button variant="ghost" size="icon-sm" title="移出班级" onClick={() => void removeStudent(s.student_id, s.name)} disabled={busy}>
                        <UserMinus size={14} />
                      </Button>
                    </div>
                  </div>
                ))}
                {roster.length === 0 && <p className="px-2 py-1 text-sm text-muted-foreground">班级暂无学生</p>}
              </div>
            </>
          ) : (
            <p className="px-2 py-1 text-sm text-muted-foreground">请先选择班级</p>
          )}
        </section>
      </div>

      {/* 教师配置：班主任（全部教师可选）+ 分科任课教师 */}
      <section className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            教师配置
            {selectedClass && <span className="ml-1 text-xs font-normal text-muted-foreground">
              {selectedClass.grade_name ? `${selectedClass.grade_name} · ` : ""}{selectedClass.name}
            </span>}
          </h3>
          {selectedClassId !== null && (
            <Button
              variant="ghost"
              size="icon-sm"
              title="刷新教师配置"
              onClick={() => void loadClassTeachers(selectedClassId).catch((err) => setError(err instanceof Error ? err.message : "刷新失败"))}
              disabled={busy}
            >
              <RefreshCw size={14} />
            </Button>
          )}
        </div>
        {selectedClassId !== null ? (
          <>
            <Field label="班主任（任意学科均可）">
              <Select
                value={classTeachers.headTeacherId !== null ? String(classTeachers.headTeacherId) : NONE}
                onValueChange={(value) => void setHeadTeacher(value === NONE ? null : Number(value))}
                disabled={busy}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择班主任" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>未设置</SelectItem>
                  {teachers.map((t) => (
                    <SelectItem key={t.id} value={String(t.id)}>
                      {t.name}{t.subject ? `（${t.subject}）` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <div className="flex flex-col gap-2">
              <span className="text-xs text-muted-foreground">任课教师（按学科选择；班主任已包含本人学科）</span>
              {TEACHER_SUBJECTS.map((subject) => {
                const assigned = classTeachers.assignments.filter((item) => item.subject === subject);
                const options = teachers.filter((t) => t.subject === subject && t.id !== classTeachers.headTeacherId && !assigned.some((item) => item.teacherId === t.id));
                return (
                  <div key={subject} className="flex flex-wrap items-center gap-2">
                    <span className="w-10 shrink-0 text-xs font-medium text-secondary-foreground">{subject}</span>
                    <Select value={NONE} onValueChange={(value) => void addSubjectTeacher(subject, Number(value))} disabled={busy || options.length === 0}>
                      <SelectTrigger className="w-44">
                        <SelectValue placeholder="选择教师" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>选择教师</SelectItem>
                        {options.map((t) => (
                          <SelectItem key={t.id} value={String(t.id)}>{t.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {assigned.map((item) => (
                      <span key={item.teacherId} className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-secondary px-2 py-1 text-xs text-secondary-foreground">
                        {item.name}
                        <button
                          type="button"
                          aria-label={`移除${item.name}`}
                          title="解除关联"
                          onClick={() => {
                            if (item.teacherId === classTeachers.headTeacherId) {
                              setPendingUnlink({ teacherId: item.teacherId, name: item.name });
                            } else {
                              void removeSubjectTeacher(item.teacherId);
                            }
                          }}
                          disabled={busy}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                    {options.length === 0 && assigned.length === 0 && (
                      <span className="text-xs text-muted-foreground">暂无该学科教师</span>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <p className="px-2 py-1 text-sm text-muted-foreground">请先选择班级</p>
        )}
      </section>

      {/* ── v1.1 CSV/Excel 批量导入弹窗 ─────────────────── */}
      {showCsvImport && (
        <ImportModal
          title="批量导入学生"
          csvType="student"
          onImport={handleCsvImport}
          onClose={() => setShowCsvImport(false)}
        />
      )}

      {/* ── 全局新建学生弹窗（标题栏入口） ────────────────── */}
      <Dialog
        open={showNewStudentGlobal}
        onOpenChange={(open) => { if (!open) setShowNewStudentGlobal(false); }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>新建学生</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <Field label="学号">
              <Input
                value={newStudentNumber}
                onChange={(e) => setNewStudentNumber(e.target.value)}
                placeholder="学号（账号为 P+学号，初始密码随机生成）"
                disabled={busy}
              />
            </Field>
            <Field label="姓名">
              <Input
                value={newStudentName}
                onChange={(e) => setNewStudentName(e.target.value)}
                placeholder="学生姓名"
                disabled={busy}
              />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowNewStudentGlobal(false)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => void handleGlobalCreateStudent()}
              disabled={busy || !newStudentName.trim() || !newStudentNumber.trim()}
            >
              创建学生
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── 学生迁移弹窗 ────────────────────────────────── */}
      <Dialog
        open={moveTarget !== null}
        onOpenChange={(open) => { if (!open) setMoveTarget(null); }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>迁移学生</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            {moveClassesError && <p role="alert" className="m-0 text-sm text-destructive-fg">{moveClassesError}</p>}
            <p className="text-sm text-muted-foreground">
              将 {moveTarget?.name}（{moveTarget?.student_number ?? moveTarget?.username}）迁移到：
            </p>
            <p className="text-sm text-muted-foreground">
              迁移后，该生历次考试的班级归属和统计按新班级计算，考号不变。
            </p>
            <Field label="年级">
              <Select
                value={moveGradeId != null ? String(moveGradeId) : NONE}
                onValueChange={(v) => { setMoveGradeId(v === NONE ? null : Number(v)); setMoveClassId(null); }}
                disabled={busy}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择年级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>选择年级</SelectItem>
                  {grades.map((g) => <SelectItem key={g.id} value={String(g.id)}>{g.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="班级">
              <Select
                value={moveClassId != null ? String(moveClassId) : NONE}
                onValueChange={(v) => setMoveClassId(v === NONE ? null : Number(v))}
                disabled={busy || moveGradeId == null}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择班级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>选择班级</SelectItem>
                  {allClasses
                    .filter((c) => c.grade_id === moveGradeId && c.id !== selectedClassId)
                    .map((c) => <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMoveTarget(null)}>取消</Button>
            <Button variant="primary" onClick={() => void confirmMove()} disabled={busy || moveClassId == null}>
              迁移
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── 批量调班弹窗 ────────────────────────────────── */}
      <Dialog
        open={batchMoveOpen}
        onOpenChange={(open) => { if (!open && !busy) setBatchMoveOpen(false); }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>批量调班</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            {batchMoveError && <p role="alert" className="m-0 text-sm text-destructive-fg">{batchMoveError}</p>}
            <p className="text-sm text-muted-foreground">
              将已选 {selectedBatchStudentIds.length} 名学生迁移到：
            </p>
            <p className="text-sm text-muted-foreground">
              迁移后，其历次考试的班级归属和统计按新班级计算，考号不变。任一学生不属于当前班级时整批拒绝，不会部分迁移。
            </p>
            <Field label="年级">
              <Select
                value={batchMoveGradeId != null ? String(batchMoveGradeId) : NONE}
                onValueChange={(v) => { setBatchMoveGradeId(v === NONE ? null : Number(v)); setBatchMoveClassId(null); }}
                disabled={busy}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择年级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>选择年级</SelectItem>
                  {grades.map((g) => <SelectItem key={g.id} value={String(g.id)}>{g.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="班级">
              <Select
                value={batchMoveClassId != null ? String(batchMoveClassId) : NONE}
                onValueChange={(v) => setBatchMoveClassId(v === NONE ? null : Number(v))}
                disabled={busy || batchMoveGradeId == null}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择班级" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>选择班级</SelectItem>
                  {allClasses
                    .filter((c) => c.grade_id === batchMoveGradeId && c.id !== selectedClassId)
                    .map((c) => <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBatchMoveOpen(false)} disabled={busy}>取消</Button>
            <Button variant="primary" onClick={() => void confirmBatchMove()} disabled={busy || batchMoveClassId == null || selectedBatchStudentIds.length === 0}>
              迁移 {selectedBatchStudentIds.length} 人
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={batchRemoveConfirmOpen}
        onOpenChange={(open) => { if (!open) setBatchRemoveConfirmOpen(false); }}
        title="批量移出班级"
        description={`将已选 ${selectedBatchStudentIds.length} 名学生移出当前班级？如有剩余在读班级，其历次考试改按剩余班级统计。`}
        confirmLabel="批量移出"
        tone="danger"
        onConfirm={() => {
          setBatchRemoveConfirmOpen(false);
          void confirmBatchRemove();
        }}
      />

      {/* ── 解除班主任关联确认（解除任课会连带摘掉按班班主任标记） ── */}
      <ConfirmDialog
        open={pendingUnlink !== null}
        onOpenChange={(open) => { if (!open) setPendingUnlink(null); }}
        title="解除班主任关联"
        description={`${pendingUnlink?.name ?? "该教师"} 是本班班主任，解除任课关联将同时移除其班主任身份。确定继续？`}
        confirmLabel="解除关联"
        tone="danger"
        onConfirm={() => {
          const target = pendingUnlink;
          setPendingUnlink(null);
          if (target) void removeSubjectTeacher(target.teacherId);
        }}
      />
    </div>
  );
}
