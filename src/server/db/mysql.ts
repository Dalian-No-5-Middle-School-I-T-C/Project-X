import { scanCorrectionSchema } from "./scanCorrectionSchema";
import mariadb from "mysql2/promise";
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabase, sqliteTransactionOpen } from "./index";
import { readDbConfig } from "./config";
import { scannerSubmissionSchema } from "./scannerSubmissionSchema";

// ── 模式检测 ───────────────────────────────────────────
// 优先级：环境变量 > config.yml > 默认 SQLite

// v1.6.0: 统一使用 config.ts 解析 config.yml（消除正则/缩进两套解析不一致）
function readConfigDbMode(): { mode: string; remote?: any } | null {
  const cfg = readDbConfig();
  if (cfg.mode === "remote" && cfg.remote?.host) {
    return {
      mode: "remote",
      remote: {
        host: cfg.remote.host,
        port: cfg.remote.port ?? 3306,
        database: cfg.remote.database ?? "projectx",
        user: cfg.remote.user ?? "projectx_app",
        password: cfg.remote.password ?? "",
      }
    };
  }
  return { mode: cfg.mode || "local" };
}

let _detectedDialect: "sqlite" | "mariadb" | null = null;

export function detectDialect(): "sqlite" | "mariadb" {
  if (_detectedDialect) return _detectedDialect;

  // 1. 环境变量优先（Docker / K8s / CI）
  if (process.env.PROJECTX_MARIADB_HOST || process.env.PROJECTX_MYSQL_HOST) {
    _detectedDialect = "mariadb";
    return "mariadb";
  }

  // 2. config.yml（用户设置界面写入）
  const dbConfig = readConfigDbMode();
  if (dbConfig?.mode === "remote" && dbConfig?.remote?.host) {
    _detectedDialect = "mariadb";
    return "mariadb";
  }

  // 3. 兜底：本地 SQLite
  _detectedDialect = "sqlite";
  return "sqlite";
}

/** 重置方言检测（测试用） */
export function resetDialect(): void {
  _detectedDialect = null;
}

// ── 统一异步接口 ───────────────────────────────────────
// 所有方法返回 Promise，适配 Express async handler

export interface DbAdapter {
  /** 数据库方言 */
  readonly dialect: "sqlite" | "mariadb";
  /** 查询单行 */
  get<T = any>(sql: string, ...params: any[]): Promise<T | null>;
  /** 查询多行 */
  all<T = any>(sql: string, ...params: any[]): Promise<T[]>;
  /** 执行写操作，返回 insertId 和 affectedRows */
  run(sql: string, ...params: any[]): Promise<{ lastInsertRowid: number; changes: number }>;
  /** 执行原始 SQL */
  exec(sql: string): Promise<void>;
  /**
   * 当前这条连接上是否有未提交的事务（true 时同连接的其它读会看到未提交数据）。
   *
   * 只给「读到的内容会喂给判分、入库或终态判断」的只读入口自查用：SQLite 是单连接，
   * `transaction()` 在 BEGIN/COMMIT 之间让出事件循环，链外的读能撞见随后回滚的行；
   * MariaDB 用连接池，其它连接只看得到已提交快照，恒为 false。可选实现——缺省时按
   * 「不需要这道闸」处理，避免为了这一项去改所有仓储里的适配器替身。
   */
  hasOpenTransaction?(): boolean;
  /** 事务 */
  transaction<T>(fn: (db: DbAdapter) => Promise<T>, mode?: "readSnapshot"): Promise<T>;
  /**
   * 持锁事务（PR #312 评审 B2）：在数据库命名锁的持有期内跑完整个事务，
   * 并且**一定在 COMMIT/ROLLBACK 之后**才释放锁。
   *
   * 为什么不能写成「`transaction(tx => withLock(tx, fn))`」：MariaDB 的 `RELEASE_LOCK`
   * 会在那一刻立刻执行，而 COMMIT 要等回调返回之后才发生。于是等待锁的第二个进程
   * 在拿到锁的一瞬间读到的仍是**上一笔尚未提交**的快照——跨进程的互斥形同没有加。
   * 把锁、事务、连接三者绑在同一条专用连接上，才能保证「放锁时结果已对外可见」。
   *
   * `NamedLockTimeoutError` 表示没能在 `waitMs` 内拿到锁（锁本身被别人持着）。
   * SQLite 侧没有命名锁：单连接 + 进程内串行链已经互斥，退化为普通事务。
   */
  transactionWithNamedLock<T>(lockName: string, waitMs: number, fn: (tx: DbAdapter) => Promise<T>): Promise<T>;
}

/** 没能在预算内取得数据库命名锁（调用方据此给出「可重试」的语义，而不是 500）。 */
export class NamedLockTimeoutError extends Error {
  readonly lockName: string;
  readonly waitMs: number;
  constructor(lockName: string, waitMs: number) {
    super(`等待数据库锁 ${lockName} 超过 ${waitMs} 毫秒`);
    this.name = "NamedLockTimeoutError";
    this.lockName = lockName;
    this.waitMs = waitMs;
  }
}

// ── 跨方言 SQL 工具函数 ──────────────────────────────

/**
 * 跨方言标识符引用：MariaDB 用反引号（key/value 等保留字必引），SQLite 用双引号。
 * 仅用于代码内拼写的列名（非用户输入），调用方不需要预转义。
 */
function quoteIdent(dialect: "sqlite" | "mariadb", col: string): string {
  return dialect === "mariadb" ? `\`${col}\`` : `"${col}"`;
}

/**
 * 构建跨方言 UPSERT 语句
 * SQLite:  INSERT INTO ... ON CONFLICT(...) DO UPDATE SET ...
 * MariaDB: INSERT INTO ... ON DUPLICATE KEY UPDATE ...（列名统一引用，防保留字 1064）
 *
 * 注意：简单的全行替换请直接用 REPLACE INTO（SQLite + MariaDB 都支持）
 * 此函数用于需要"仅更新部分列"或"COALESCE 保留旧值"的场景
 */
export function buildUpsertSQL(
  dialect: "sqlite" | "mariadb",
  table: string,
  insertCols: string[],
  conflictCols: string[],
  updateCols?: string[]
): string {
  const cols = insertCols.map((c) => quoteIdent(dialect, c)).join(", ");
  const placeholders = insertCols.map(() => "?").join(", ");
  const updCols = updateCols ?? insertCols.filter((c) => !conflictCols.includes(c));

  if (dialect === "sqlite") {
    const setClause = updCols.map((c) => `${quoteIdent(dialect, c)} = excluded.${quoteIdent(dialect, c)}`).join(", ");
    return `INSERT INTO ${table} (${cols}) VALUES (${placeholders}) ON CONFLICT(${conflictCols.map((c) => quoteIdent(dialect, c)).join(", ")}) DO UPDATE SET ${setClause}`;
  } else {
    const setClause = updCols.map((c) => `${quoteIdent(dialect, c)} = VALUES(${quoteIdent(dialect, c)})`).join(", ");
    return `INSERT INTO ${table} (${cols}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${setClause}`;
  }
}

/**
 * 跨方言 INSERT … ON CONFLICT 忽略（列名统一引用）
 * SQLite: INSERT OR IGNORE, MariaDB: INSERT IGNORE
 */
export function buildInsertIgnore(
  dialect: "sqlite" | "mariadb",
  table: string,
  cols: string[]
): string {
  const placeholders = cols.map(() => "?").join(", ");
  const quoted = cols.map((c) => quoteIdent(dialect, c)).join(", ");
  if (dialect === "sqlite") {
    return `INSERT OR IGNORE INTO ${table} (${quoted}) VALUES (${placeholders})`;
  }
  return `INSERT IGNORE INTO ${table} (${quoted}) VALUES (${placeholders})`;
}

/**
 * `answer_key_mode` 是否精确等于 `'file'`。
 * MariaDB 的 VARCHAR 默认大小写不敏感，`'FILE'` 会等于 `'file'`；
 * `normalizeAnswerKeyMode` 只认精确的 `file`，列表入口必须同一口径。
 */
export function answerKeyModeIsFileSql(dialect: "sqlite" | "mariadb", column: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column)) {
    throw new Error(`invalid column: ${column}`);
  }
  return dialect === "mariadb" ? `BINARY ${column} = 'file'` : `${column} = 'file'`;
}

// ── SQLite Adapter ─────────────────────────────────────
// 内部用 better-sqlite3（同步），对外暴露 async 接口

class SqliteAdapter implements DbAdapter {
  readonly dialect = "sqlite" as const;
  private db: any; // better-sqlite3 Database, 懒加载避免循环引用
  /** 慢查询阈值 ms（建议 12：先测量再优化，>50ms 记日志定位） */
  private slowThresholdMs = 50;

  constructor() {
    this.db = getDatabase();
  }

  /** 统一耗时日志：只报 > threshold 的异常语句，正常路径零开销 */
  private logTiming(sql: string, elapsedMs: number): void {
    if (elapsedMs <= this.slowThresholdMs) return;
    const truncated = sql.replace(/\s+/g, " ").trim().slice(0, 200);
    console.warn(`[DB] slow query ${elapsedMs}ms: ${truncated}`);
  }

  async get<T>(sql: string, ...params: any[]): Promise<T | null> {
    const start = Date.now();
    const row = this.db.prepare(sql).get(...params) as T | undefined;
    this.logTiming(sql, Date.now() - start);
    return row ?? null;
  }
  async all<T>(sql: string, ...params: any[]): Promise<T[]> {
    const start = Date.now();
    const rows = this.db.prepare(sql).all(...params) as T[];
    this.logTiming(sql, Date.now() - start);
    return rows;
  }
  async run(sql: string, ...params: any[]): Promise<{ lastInsertRowid: number; changes: number }> {
    const start = Date.now();
    const r = this.db.prepare(sql).run(...params);
    this.logTiming(sql, Date.now() - start);
    return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.changes };
  }
  async exec(sql: string): Promise<void> {
    const start = Date.now();
    this.db.exec(sql);
    this.logTiming(sql, Date.now() - start);
  }
  /** SQLite 单连接：直接问 better-sqlite3 现在是否在事务里。见 `sqliteTransactionOpen`。 */
  hasOpenTransaction(): boolean {
    return sqliteTransactionOpen();
  }
  /**
   * 事务约束（建议 12）：
   * 禁止在 `fn` 内做任何真正的异步 I/O（如 await fetch / 外部服务）。
   * better-sqlite3 是单连接同步驱动，`await fn(this)` 会在 BEGIN/COMMIT 之间让出事件循环；
   * 若并发事务穿插或外部 await 穿插，会破坏本事务的原子性/隔离性。
   * 需要长任务的写请先收集 DB 只读数据，再一次性进事务提交。
   */
  async transaction<T>(fn: (db: DbAdapter) => Promise<T>): Promise<T> {
    const begin = this.db.prepare("BEGIN");
    const commit = this.db.prepare("COMMIT");
    const rollback = this.db.prepare("ROLLBACK");
    begin.run();
    try {
      const result = await fn(this);
      commit.run();
      return result;
    } catch (e) {
      rollback.run();
      throw e;
    }
  }

  /**
   * SQLite 没有 `GET_LOCK`：本适配器只有一条 better-sqlite3 连接，进程内互斥由调用方
   * 的串行链保证，跨进程互斥由文件锁保证，因此持锁事务就是普通事务（锁名被忽略）。
   */
  async transactionWithNamedLock<T>(_lockName: string, _waitMs: number, fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    return this.transaction(fn);
  }
}

// ── MariaDB Adapter ────────────────────────────────────

function getMariadbConfig() {
  // 环境变量优先
  const host = process.env.PROJECTX_MARIADB_HOST || process.env.PROJECTX_MYSQL_HOST;
  if (host) {
    return {
      host,
      port: Number(process.env.PROJECTX_MARIADB_PORT || process.env.PROJECTX_MYSQL_PORT || 3306),
      user: process.env.PROJECTX_MARIADB_USER || process.env.PROJECTX_MYSQL_USER || "projectx",
      password: process.env.PROJECTX_MARIADB_PASSWORD || process.env.PROJECTX_MYSQL_PASSWORD || "projectx",
      database: process.env.PROJECTX_MARIADB_DATABASE || process.env.PROJECTX_MYSQL_DATABASE || "projectx",
    };
  }

  // config.yml
  const dbConfig = readConfigDbMode();
  if (dbConfig?.remote?.host) {
    return {
      host: dbConfig.remote.host,
      port: dbConfig.remote.port ?? 3306,
      user: dbConfig.remote.user ?? "projectx",
      password: dbConfig.remote.password ?? "",
      database: dbConfig.remote.database ?? "projectx",
    };
  }

  return null;
}

let mariadbPool: Pool | null = null;

function createMariadbPool(): Pool {
  const cfg = getMariadbConfig();
  if (!cfg) throw new Error("MariaDB 连接配置缺失");

  const pool = mariadb.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    waitForConnections: true,
    connectionLimit: 20,
    queueLimit: 0,
    charset: "utf8mb4",
    // 生产级参数
    connectTimeout: 5000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    maxIdle: 10,
    idleTimeout: 60000,
    // 多个语句（建表用）
    multipleStatements: true,
    // 日期/时间列统一按字符串返回，与 SQLite（better-sqlite3）行为对齐。
    // 否则 mysql2 会把 DATETIME 反序列化为 JS Date 对象，而共享类型
    // （src/shared/types.ts 的 examTime: string）与仓储层的 .slice()/.localeCompare()
    // 都按字符串处理 —— 线上 MariaDB 会抛 "xxx.slice is not a function"，
    // 本地 SQLite 却因返回字符串而不复现（方言相关缺陷）。
    dateStrings: true,
  });

  pool.on("connection", () => {
    // 连接建立
  });
  (pool as any).on("error", (err: Error) => {
    console.error("[MariaDB] Pool error:", err.message);
  });

  console.log(`[MariaDB] Pool: ${cfg.host}:${cfg.port}/${cfg.database}`);
  return pool;
}

class MariadbAdapter implements DbAdapter {
  readonly dialect = "mariadb" as const;
  private executor: Pool | PoolConnection;

  constructor(source?: PoolConnection) {
    if (source) {
      this.executor = source;
    } else {
      if (!mariadbPool) {
        mariadbPool = createMariadbPool();
      }
      this.executor = mariadbPool;
    }
  }

  async get<T>(sql: string, ...params: any[]): Promise<T | null> {
    const [rows] = await this.executor.execute(sql, params) as [T[], any];
    return rows.length > 0 ? rows[0] : null;
  }
  async all<T>(sql: string, ...params: any[]): Promise<T[]> {
    const [rows] = await this.executor.execute(sql, params) as [T[], any];
    return rows as T[];
  }
  async run(sql: string, ...params: any[]): Promise<{ lastInsertRowid: number; changes: number }> {
    const [r] = await this.executor.execute(sql, params) as [ResultSetHeader, any];
    return { lastInsertRowid: r.insertId, changes: r.affectedRows };
  }
  async exec(sql: string): Promise<void> {
    await this.executor.execute(sql);
  }
  /**
   * MariaDB 的读走连接池：池里的另一条连接只看得到已提交快照（默认 REPEATABLE READ），
   * 撞不见别人 BEGIN..COMMIT 之间的中间态，所以这道闸恒关。
   */
  hasOpenTransaction(): boolean {
    return false;
  }
  async transaction<T>(fn: (db: DbAdapter) => Promise<T>, mode?: "readSnapshot"): Promise<T> {
    const conn = await (this.executor as Pool).getConnection();
    const txAdapter = new MariadbAdapter(conn);
    try {
      if (mode === "readSnapshot") {
        await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await conn.query("START TRANSACTION READ ONLY");
      } else {
        await conn.beginTransaction();
      }
      const result = await fn(txAdapter);
      await conn.commit();
      return result;
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  /**
   * 持锁事务：GET_LOCK → BEGIN → fn → COMMIT → **然后** RELEASE_LOCK，全程同一条连接。
   *
   * 与 `transaction()` 一样要求「在池级适配器上调用」（`this.executor` 是 Pool）。
   * 只借用**一条**连接而不是「锁连接 + 事务连接」两条：等锁期间就把连接占住，
   * 一旦并发请求数接近 connectionLimit，会出现「所有人都攥着等锁的连接、
   * 持锁者的事务连接取不到」这种自锁死锁。单连接下每个等待者最多占 1 条，
   * 与事务本身占用的条数相同，不引入新的池压力。
   */
  async transactionWithNamedLock<T>(lockName: string, waitMs: number, fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    const conn = await (this.executor as Pool).getConnection();
    const txAdapter = new MariadbAdapter(conn);
    let acquired = false;
    let inTx = false;
    try {
      // GET_LOCK 的等待参数单位是**秒**，档位按毫秒交付（与其它 PROJECTX_* 时间口径一致）。
      // 直接把 2000 传进去等于等 2000 秒：并发一挤就是几十分钟挂住请求并占满连接池。
      const waitSeconds = Math.max(1, Math.round(waitMs / 1000));
      const got = await txAdapter.get<{ locked: number | string | null }>(
        "SELECT GET_LOCK(?, ?) AS locked", lockName, waitSeconds
      );
      acquired = Number(got?.locked ?? 0) === 1;
      if (!acquired) throw new NamedLockTimeoutError(lockName, waitMs);
      await conn.beginTransaction();
      inTx = true;
      const result = await fn(txAdapter);
      await conn.commit();
      inTx = false;
      return result;
    } catch (e) {
      if (inTx) await conn.rollback();
      throw e;
    } finally {
      // 只有真正取到过锁才释放：`RELEASE_LOCK` 对不属于自己的锁是无声的 NULL，
      // 但更要紧的是别在超时路径上把别人的锁放掉。
      if (acquired) {
        try {
          await txAdapter.get("SELECT RELEASE_LOCK(?) AS released", lockName);
        } catch (err) {
          console.warn(`[MariaDB] RELEASE_LOCK(${lockName}) 失败（连接归还后由服务端自动释放）:`, (err as Error)?.message);
        }
      }
      conn.release();
    }
  }
}

// ── 单例 ───────────────────────────────────────────────
let adapter: DbAdapter | null = null;

export function getMysqlDb(): DbAdapter {
  if (!adapter) {
    const dialect = detectDialect();
    if (dialect === "mariadb") {
      adapter = new MariadbAdapter();
      console.log("[DB] Mode: MariaDB (remote)");
    } else {
      adapter = new SqliteAdapter();
      console.log("[DB] Mode: SQLite (local)");
    }
  }
  return adapter;
}

/** 重置适配器（测试/配置变更后用） */
export function resetAdapter(): void {
  if (mariadbPool) {
    mariadbPool.end().catch(() => {});
    mariadbPool = null;
  }
  adapter = null;
  resetDialect();
}

/** Restore waits for the previous pool to close before importing a replacement database. */
export async function closeAdapter(): Promise<void> {
  const pool = mariadbPool;
  mariadbPool = null;
  adapter = null;
  resetDialect();
  if (pool) await pool.end();
}

/** 健康检查：测试数据库连通性 */
export async function healthCheck(): Promise<{ ok: boolean; dialect: string; latencyMs?: number; error?: string }> {
  try {
    const db = getMysqlDb();
    const start = Date.now();
    await db.get("SELECT 1 as val");
    const latency = Date.now() - start;
    return { ok: true, dialect: db.dialect, latencyMs: latency };
  } catch (err: any) {
    return { ok: false, dialect: detectDialect(), error: err.message };
  }
}

// ── MariaDB Schema 初始化 ──────────────────────────────

export async function initMariadbSchema(): Promise<void> {
  const dialect = detectDialect();
  if (dialect !== "mariadb") return;

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.join(__dirname, "schema.mariadb.sql");

  let schema: string;
  try {
    schema = readFileSync(schemaPath, "utf8");
  } catch {
    console.warn("[MariaDB] schema.mariadb.sql not found, skipping schema init");
    return;
  }

  const pool = mariadbPool!;
  const conn = await pool.getConnection();
  try {
    const statements = schema
      .split("\n")
      .filter(line => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map(s => s.trim())
      .filter(s => s.length > 0 && !s.startsWith("USE ") && !s.startsWith("CREATE DATABASE"));
    for (const stmt of statements) {
      try { await conn.execute(stmt); }
      catch (err: any) {
        if (err.code !== "ER_DUP_KEYNAME" && !err.message?.includes("already exists")) throw err;
      }
    }
    console.log("[MariaDB] Schema initialized");
    // v1.6.0: 跑增量迁移（处理 v1.7+ 新增的列/表）
    await runMariadbMigrations(conn);
  } finally {
    conn.release();
  }
}

// 保持旧名称兼容
export { initMariadbSchema as initMysqlSchema };

/**
 * v1.6.0 — MariaDB 增量迁移
 * 对比 schema_migrations 表与 MIGRATION_VERSIONS，执行缺失的 ALTER TABLE
 * 确保生产库不会因新增列/表而需要整库重建
 */
export async function runMariadbMigrations(conn: mariadb.Connection | mariadb.Pool): Promise<void> {
  // 确保 schema_migrations 表存在
  await conn.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INT PRIMARY KEY,
    name       VARCHAR(100) NOT NULL,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  const [rows] = await conn.execute("SELECT version FROM schema_migrations") as [RowDataPacket[], any];
  const applied = new Set(rows.map((r: any) => r.version));

  // 迁移定义：version → { name, sql }
  // 只包含 ALTER TABLE 和 CREATE TABLE（不含完整 schema）
  // 新增迁移在此追加
  const mariadbMigrations: Array<{ version: number; name: string; sqls: string[] }> = [
    {
      version: 11,
      name: "api-keys",
      sqls: [
        `CREATE TABLE IF NOT EXISTS api_keys (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          api_key VARCHAR(64) NOT NULL UNIQUE,
          scope VARCHAR(20) NOT NULL DEFAULT 'scanner',
          is_active TINYINT DEFAULT 1,
          created_by INT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      ]
    },
    {
      version: 12,
      name: "system-settings",
      sqls: [
        `CREATE TABLE IF NOT EXISTS system_settings (
          \`key\` VARCHAR(100) PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `INSERT IGNORE INTO system_settings (\`key\`, value) VALUES ('ladder_enabled', '1')`,
      ]
    },
    // v1.7+ 在此追加新版本...
    {
      version: 15,
      name: "exam-groups-columns",
      sqls: [
        `ALTER TABLE exam_groups ADD COLUMN description TEXT`,
        `ALTER TABLE exam_groups ADD COLUMN source VARCHAR(50) DEFAULT 'manual'`,
        `ALTER TABLE exam_groups ADD COLUMN start_date VARCHAR(20)`,
        `ALTER TABLE exam_groups ADD COLUMN end_date VARCHAR(20)`,
        `ALTER TABLE exam_groups ADD COLUMN grade_id INT`,
        `ALTER TABLE exam_groups ADD COLUMN tag VARCHAR(50)`,
        `ALTER TABLE exam_groups ADD COLUMN status VARCHAR(20) DEFAULT 'active'`,
        `ALTER TABLE exam_groups ADD COLUMN is_official TINYINT DEFAULT 0`,
        `ALTER TABLE exam_groups ADD COLUMN total_score_mode VARCHAR(20) DEFAULT 'raw'`,
        `ALTER TABLE exam_groups ADD COLUMN only_full_participants TINYINT DEFAULT 0`,
      ]
    },
    {
      version: 16,
      name: "teacher-permissions",
      sqls: [
        `CREATE TABLE IF NOT EXISTS teacher_permissions (
          id INT AUTO_INCREMENT PRIMARY KEY,
          teacher_id INT NOT NULL,
          grade_id INT,
          can_view_scores TINYINT DEFAULT 1,
          can_view_charts TINYINT DEFAULT 1,
          can_view_students TINYINT DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (grade_id) REFERENCES grades(id) ON DELETE SET NULL,
          UNIQUE KEY uk_teacher_grade (teacher_id, grade_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_tp_teacher ON teacher_permissions(teacher_id)`,
      ]
    },
    {
      version: 17,
      name: "original-paper-and-knowledge-points",
      sqls: [
        `ALTER TABLE answer_cards ADD COLUMN has_original_paper TINYINT DEFAULT 0`,
        `ALTER TABLE answer_cards ADD COLUMN original_paper_filename VARCHAR(255)`,
        `ALTER TABLE answer_cards ADD COLUMN original_paper_path VARCHAR(500)`,
        `ALTER TABLE answer_cards ADD COLUMN question_range TEXT`,
        `ALTER TABLE answer_cards ADD COLUMN extra_notes TEXT`,
        `ALTER TABLE answer_cards ADD COLUMN knowledge_points_text TEXT`,
        `ALTER TABLE users ADD COLUMN require_original_paper TINYINT DEFAULT 1`,
        `ALTER TABLE users ADD COLUMN highlight_missing_paper TINYINT DEFAULT 1`,
        `CREATE TABLE IF NOT EXISTS knowledge_points (
          id INT AUTO_INCREMENT PRIMARY KEY,
          card_id VARCHAR(20) NOT NULL,
          question_number INT NOT NULL,
          point_text VARCHAR(50) NOT NULL,
          category VARCHAR(50),
          sort_order INT DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_card_question_point (card_id, question_number, point_text),
          FOREIGN KEY (card_id) REFERENCES answer_cards(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_kp_card ON knowledge_points(card_id)`,
        `CREATE INDEX IF NOT EXISTS idx_kp_card_question ON knowledge_points(card_id, question_number)`,
      ]
    },
    {
      version: 18,
      name: "system-ai-provider",
      sqls: [
        `ALTER TABLE ai_providers ADD COLUMN is_system TINYINT DEFAULT 0`,
      ]
    },
    {
      version: 19,
      name: "online-review-v2",
      sqls: [
        // 1. review_assignments
        `CREATE TABLE IF NOT EXISTS review_assignments (
          id                   INT AUTO_INCREMENT PRIMARY KEY,
          exam_id              INT NOT NULL,
          block_id             VARCHAR(36) NOT NULL,
          teacher_id           INT NOT NULL,
          student_count        INT DEFAULT 0,
          assigned_student_ids LONGTEXT,
          created_at           DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_ra_exam_block_teacher (exam_id, block_id, teacher_id),
          FOREIGN KEY (exam_id)    REFERENCES exams(id) ON DELETE CASCADE,
          FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_ra_exam_block ON review_assignments(exam_id, block_id)`,
        `CREATE INDEX IF NOT EXISTS idx_ra_teacher ON review_assignments(teacher_id)`,

        // 2. review_sessions
        `CREATE TABLE IF NOT EXISTS review_sessions (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          teacher_id    INT NOT NULL,
          exam_id       INT NOT NULL,
          block_id      VARCHAR(36) NOT NULL,
          current_index INT DEFAULT 0,
          position_json LONGTEXT,
          draft_scores  LONGTEXT,
          updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uk_rs_teacher_exam_block (teacher_id, exam_id, block_id),
          FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (exam_id)    REFERENCES exams(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_rs_teacher ON review_sessions(teacher_id)`,

        // 3. review_annotations
        `CREATE TABLE IF NOT EXISTS review_annotations (
          id          VARCHAR(64) PRIMARY KEY,
          crop_id     VARCHAR(64) NOT NULL,
          reviewer_id INT NOT NULL,
          type        VARCHAR(16) NOT NULL,
          data_json   LONGTEXT NOT NULL,
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (crop_id)     REFERENCES answer_block_crops(id) ON DELETE CASCADE,
          FOREIGN KEY (reviewer_id) REFERENCES users(id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_rannot_crop ON review_annotations(crop_id)`,

        // 4. block_grading_config
        `CREATE TABLE IF NOT EXISTS block_grading_config (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          exam_id            INT NOT NULL,
          block_id           VARCHAR(36) NOT NULL,
          dispute_threshold  DOUBLE DEFAULT 2,
          rounding           VARCHAR(16) DEFAULT 'ceil',
          arbitrator_id      INT,
          review_mode        INT DEFAULT 1,
          created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uk_bgc_exam_block (exam_id, block_id),
          FOREIGN KEY (exam_id)       REFERENCES exams(id) ON DELETE CASCADE,
          FOREIGN KEY (arbitrator_id) REFERENCES users(id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_bgc_exam ON block_grading_config(exam_id)`,

        // 5. answer_block_crops 加列
        `ALTER TABLE answer_block_crops ADD COLUMN reviewer_id     INT`,
        `ALTER TABLE answer_block_crops ADD COLUMN reviewed_at     DATETIME`,
        `ALTER TABLE answer_block_crops ADD COLUMN review_round    INT DEFAULT 0`,
        `ALTER TABLE answer_block_crops ADD COLUMN final_score     DOUBLE`,
        `ALTER TABLE answer_block_crops ADD COLUMN final_score_by  INT`,
        `ALTER TABLE answer_block_crops ADD COLUMN score_breakdown LONGTEXT`,
        `ALTER TABLE answer_block_crops ADD FOREIGN KEY fk_abc_reviewer  (reviewer_id)    REFERENCES users(id)`,
        `ALTER TABLE answer_block_crops ADD FOREIGN KEY fk_abc_final_by  (final_score_by) REFERENCES users(id)`,

        // 6. users 加列
        `ALTER TABLE users ADD COLUMN show_tab_bar TINYINT DEFAULT 0`,

        // 7. exams 加列
        `ALTER TABLE exams ADD COLUMN review_mode    INT DEFAULT 1`,
        `ALTER TABLE exams ADD COLUMN review_enabled TINYINT DEFAULT 0`,
      ]
    },
    {
      version: 20,
      name: "subjective-grid-json",
      sqls: [
        `ALTER TABLE subjective_questions ADD COLUMN line_grid_json TEXT`,
        `ALTER TABLE subjective_questions ADD COLUMN essay_grid_json TEXT`,
      ]
    },
    {
      version: 21,
      name: "subjective-score-grid-json",
      sqls: [
        `ALTER TABLE subjective_questions ADD COLUMN score_grid_json TEXT`,
      ]
    },
    {
      version: 22,
      name: "analysis-performance-indexes-parity",
      sqls: [
        `CREATE INDEX IF NOT EXISTS idx_student_scores_exam_total ON student_scores(exam_id, total_score)`,
        `CREATE INDEX IF NOT EXISTS idx_student_scores_exam_assigned ON student_scores(exam_id, assigned_score)`,
        `CREATE INDEX IF NOT EXISTS idx_student_scores_exam_student ON student_scores(exam_id, student_id)`,
        `CREATE INDEX IF NOT EXISTS idx_question_scores_exam_type ON question_scores(exam_id, score_type)`,
        `CREATE INDEX IF NOT EXISTS idx_exams_grade_class ON exams(grade_id, class_id)`,
      ]
    },
    {
      version: 23,
      name: "security-bootstrap-and-grading-status",
      sqls: [
        `ALTER TABLE users ADD COLUMN password_change_required TINYINT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN success_count INT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN failure_count INT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN error_summary LONGTEXT`,
      ]
    },
    {
      version: 24,
      name: "online-review-grading-enhancements-1.9.4",
      sqls: [
        `ALTER TABLE block_grading_config ADD COLUMN has_half_point TINYINT DEFAULT 0`,
        `ALTER TABLE block_grading_config ADD COLUMN auto_reassign_no_arb TINYINT DEFAULT 1`,
        `ALTER TABLE block_grading_config ADD COLUMN workload_balance_threshold INT DEFAULT 4`,
        `ALTER TABLE review_assignments ADD COLUMN auto_assigned TINYINT DEFAULT 0`,
        `INSERT IGNORE INTO system_settings (\`key\`, value) VALUES
          ('allow_half_point', '1'),
          ('default_dispute_threshold', '2'),
          ('default_rounding', 'ceil'),
          ('auto_reassign_policy', '1'),
          ('workload_balance_threshold', '4')`,
      ]
    },
    {
      version: 25,
      name: "backfill-security-bootstrap-columns",
      sqls: [
        `ALTER TABLE users ADD COLUMN password_change_required TINYINT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN success_count INT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN failure_count INT DEFAULT 0`,
        `ALTER TABLE scan_batches ADD COLUMN error_summary LONGTEXT`,
      ]
    },
    {
      version: 26,
      name: "global-original-paper-and-cleanup-review-defaults",
      sqls: [
        `INSERT IGNORE INTO system_settings (\`key\`, value) VALUES ('require_original_paper', '1'), ('highlight_missing_paper', '1')`,
        `DELETE FROM system_settings WHERE \`key\` IN ('allow_half_point', 'default_dispute_threshold', 'default_rounding', 'auto_reassign_policy', 'workload_balance_threshold')`,
      ]
    },
    {
      version: 27,
      name: "block-grading-scoring-mode",
      sqls: [
        `ALTER TABLE block_grading_config ADD COLUMN scoring_mode VARCHAR(16) NOT NULL DEFAULT 'block_total'`,
        `ALTER TABLE block_grading_config ADD COLUMN score_distribution VARCHAR(16) NOT NULL DEFAULT 'proportional'`,
      ]
    },
    {
      version: 28,
      name: "demo-data-source-flag",
      sqls: [
        `ALTER TABLE users ADD COLUMN is_demo TINYINT NOT NULL DEFAULT 0`,
        `ALTER TABLE answer_cards ADD COLUMN is_demo TINYINT NOT NULL DEFAULT 0`,
        `ALTER TABLE classes ADD COLUMN is_demo TINYINT NOT NULL DEFAULT 0`,
        `ALTER TABLE grades ADD COLUMN is_demo TINYINT NOT NULL DEFAULT 0`,
      ]
    },
    {
      version: 29,
      name: "selected-options-and-analysis-thresholds",
      sqls: [
        `ALTER TABLE question_scores ADD COLUMN selected_options TEXT`,
        `INSERT IGNORE INTO system_settings (\`key\`, value) VALUES
          ('analysis_pass_rate', '0.6'),
          ('analysis_excellent_rate', '0.9'),
          ('analysis_segment_size', '10'),
          ('analysis_error_tiers', '70,50,30')`,
      ]
    },
    {
      version: 30,
      name: "subjective-question-annotation",
      sqls: [
        `ALTER TABLE subjective_questions ADD COLUMN annotation TEXT`,
      ]
    },
    {
      version: 31,
      name: "exam-group-arts-science-track",
      sqls: [
        `ALTER TABLE users ADD COLUMN track TEXT`,
        `ALTER TABLE exam_group_members ADD COLUMN track_type VARCHAR(20) NOT NULL DEFAULT 'common'`,
      ]
    },
    {
      version: 32,
      name: "online-review-paper-pool",
      sqls: [
        `ALTER TABLE answer_block_crops ADD COLUMN claimed_by INT`,
        `ALTER TABLE answer_block_crops ADD COLUMN claimed_at DATETIME`,
        `ALTER TABLE answer_block_crops ADD COLUMN claim_count INT NOT NULL DEFAULT 0`,
        `CREATE INDEX idx_answer_block_crops_pool ON answer_block_crops(exam_id, block_id, status, claimed_by)`,
      ]
    },
    {
      version: 33,
      name: "user-theme-skin",
      sqls: [
        `ALTER TABLE users ADD COLUMN theme_skin VARCHAR(32) DEFAULT 'flat'`,
      ]
    },
    {
      version: 34,
      name: "exam-mode-dual-permission",
      sqls: [
        `ALTER TABLE exams ADD COLUMN exam_mode VARCHAR(20) NOT NULL DEFAULT 'formal'`,
      ]
    },
    {
      version: 35,
      name: "exam-closed-at",
      // 历史 closed 行用 updated_at 回填为近似出分时间（best-effort）
      sqls: [
        `ALTER TABLE exams ADD COLUMN closed_at DATETIME`,
        `UPDATE exams SET closed_at = updated_at WHERE status = 'closed' AND closed_at IS NULL`,
      ]
    },
    {
      version: 36,
      name: "review-round-fresh-crops-zero",
      sqls: [
        `UPDATE answer_block_crops SET review_round = 0 WHERE score_breakdown IS NULL OR score_breakdown = '' OR score_breakdown = '[]'`,
      ]
    },
    {
      version: 37,
      name: "question-scores-exam-question-type-index",
      sqls: [
        `CREATE INDEX IF NOT EXISTS idx_question_scores_exam_question_type ON question_scores(exam_id, question_number, score_type)`,
      ]
    },
    {
      version: 38,
      name: "ai-analysis-jobs",
      sqls: [
        `CREATE TABLE IF NOT EXISTS ai_analysis_jobs (
          id         INT AUTO_INCREMENT PRIMARY KEY,
          exam_id    INT,
          group_id   INT,
          class_id   INT,
          status     VARCHAR(16) NOT NULL DEFAULT 'queued',
          result     LONGTEXT,
          error      TEXT,
          model      VARCHAR(100),
          created_by INT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_ai_jobs_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      ]
    },
    // v41/v42 属成绩公布管理（PR #256「成绩公布更新」，分支已推送、血统已存在，保留原号）。
    // v39/v40 作废：main 侧 SQLite v39=track_type 回补、本侧旧版 v39/v40=控制台/权限唯一约束
    // （与 migrations.ts 编号台账一致）。本分支控制台地基/权限唯一约束最终编号为 v43/v44，
    // 重跑幂等：重复列/键被上方 catch 忽略。
    {
      // v41: 成绩公布开关 —— 批改完成后默认未公布（0），教师手动公布（1）后学生方可查看。
      // 存量兼容：历史已结考（status='closed'）的考试回填为已公布。
      version: 41,
      name: "exam-score-published",
      sqls: [
        `ALTER TABLE exams ADD COLUMN score_published TINYINT DEFAULT 0`,
        `UPDATE exams SET score_published = 1 WHERE status = 'closed' AND score_published = 0`,
      ]
    },
    {
      // v42: 成绩公布操作日志表（审计追踪）。
      // 记录每次公布/撤回的执行人、时间与撤回原因；score_published 扩展三态：
      // 0=未公布 1=已公布 2=已撤回（撤回后学生不可见，可再次公布重新公开）。
      version: 42,
      name: "exam-publish-events",
      sqls: [
        `CREATE TABLE IF NOT EXISTS exam_publish_events (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          exam_id     INT NOT NULL,
          action      VARCHAR(16) NOT NULL,
          actor_id    INT,
          reason      TEXT,
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
          FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_epe_exam ON exam_publish_events(exam_id)`,
      ]
    },
    {
      // v43 (控制台可观测性 + 教师权限细粒度地基):
      // users 主题偏好拆分 + teacher_permissions 五维扩展 + 观测四表。
      version: 43,
      name: "admin-console-observability-and-teacher-permission-dims",
      sqls: [
        // users：主题偏好拆分（ui_style=clarity/paper_edge；color_scheme=light/dark）
        `ALTER TABLE users ADD COLUMN ui_style VARCHAR(16) DEFAULT 'paper_edge'`,
        `ALTER TABLE users ADD COLUMN color_scheme VARCHAR(8) DEFAULT 'light'`,
        `UPDATE users SET ui_style = 'paper_edge' WHERE ui_style IS NULL`,
        `UPDATE users SET color_scheme = 'light' WHERE color_scheme IS NULL`,
        // teacher_permissions：科目/班级/题块/操作维度（NULL=该维度不限）
        `ALTER TABLE teacher_permissions ADD COLUMN subject VARCHAR(50)`,
        `ALTER TABLE teacher_permissions ADD COLUMN class_id INT`,
        `ALTER TABLE teacher_permissions ADD COLUMN block_id VARCHAR(64)`,
        `ALTER TABLE teacher_permissions ADD COLUMN can_grade TINYINT DEFAULT 1`,
        `ALTER TABLE teacher_permissions ADD COLUMN can_assign TINYINT DEFAULT 1`,
        // 主题切换审计
        `CREATE TABLE IF NOT EXISTS theme_change_events (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          user_id     INT,
          from_style  VARCHAR(32),
          to_style    VARCHAR(32),
          from_scheme VARCHAR(8),
          to_scheme   VARCHAR(8),
          changed_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_tce_user ON theme_change_events(user_id)`,
        // AI 调用观测：逻辑任务层
        `CREATE TABLE IF NOT EXISTS ai_analysis_runs (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          user_id     INT,
          feature     VARCHAR(50) NOT NULL,
          model       VARCHAR(50),
          stage       VARCHAR(30),
          success     TINYINT DEFAULT NULL,
          latency_ms  INT,
          tokens_in   INT,
          tokens_out  INT,
          error_code  VARCHAR(30),
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_aar_feature ON ai_analysis_runs(feature)`,
        `CREATE INDEX IF NOT EXISTS idx_aar_created ON ai_analysis_runs(created_at)`,
        // AI 调用观测：实际模型调用层
        `CREATE TABLE IF NOT EXISTS ai_provider_calls (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          run_id      INT,
          provider    VARCHAR(30),
          model       VARCHAR(50),
          stage       VARCHAR(30),
          success     TINYINT DEFAULT NULL,
          latency_ms  INT,
          tokens      INT,
          error_code  VARCHAR(30),
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (run_id) REFERENCES ai_analysis_runs(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_apc_run ON ai_provider_calls(run_id)`,
        // 实体生命周期事件：历史累计统计
        `CREATE TABLE IF NOT EXISTS entity_lifecycle_events (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          entity_type VARCHAR(30) NOT NULL,
          entity_id   VARCHAR(64) NOT NULL,
          action      VARCHAR(20) NOT NULL,
          actor_id    INT,
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      ]
    },
    {
      // v44: teacher_permissions 唯一约束升级为五维（teacher_id, grade_id, subject, class_id, block_id），
      // 解除旧 UNIQUE(teacher_id, grade_id) 对同教师多维度授权（多班级/多题块）的阻塞。
      // 先按五维组合去重（旧约束下 NULL grade 可存在多行），再换索引；DROP INDEX IF EXISTS 兼容 MariaDB/MySQL 8.0.19+。
      version: 44,
      name: "teacher-permissions-multidim-unique",
      sqls: [
        `DELETE t1 FROM teacher_permissions t1 INNER JOIN teacher_permissions t2
           ON t1.teacher_id = t2.teacher_id
          AND COALESCE(t1.grade_id, 0) = COALESCE(t2.grade_id, 0)
          AND COALESCE(t1.subject, '') = COALESCE(t2.subject, '')
          AND COALESCE(t1.class_id, 0) = COALESCE(t2.class_id, 0)
          AND COALESCE(t1.block_id, '') = COALESCE(t2.block_id, '')
          AND t1.id > t2.id`,
        `ALTER TABLE teacher_permissions DROP INDEX IF EXISTS uk_teacher_grade`,
        `ALTER TABLE teacher_permissions ADD UNIQUE KEY uk_teacher_multidim (teacher_id, grade_id, subject, class_id, block_id)`
      ]
    },
    {
      // v45: 评审修复 —— 数据保留策略按考试类型分配（与 SQLite v46 对齐，2026-08-22）。
      // 旧 createExam 对所有考试固定回退绑定 retention_policy_id=1（周测），formal
      // （月考/期中期末等大考）全部误挂"周测"策略；管理员一旦开启该策略自动删除将
      // 波及全部考试。修复后 createExam 按类型分配（quiz→周测、formal→不绑定），
      // 本迁移解除既有非 quiz 考试对策略 1 的默认绑定（quiz 晨测与周测策略的绑定
      // 符合按类型分配语义，保留；显式绑定其它策略的考试不受影响）。
      version: 45,
      name: "retention-policy-by-exam-mode",
      sqls: [
        `UPDATE exams SET retention_policy_id = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE retention_policy_id = 1 AND (exam_mode IS NULL OR exam_mode != 'quiz')`,
      ]
    },
    {
      // v46: 与 SQLite v43（knowledge_points.track_type 回补，main 血统）对齐 ——
      // schema.mariadb.sql 的全新建库语句含 track_type，但既有库从未经迁移补齐；
      // v2.3.x 演示数据 seed（周报晨测）会写入该列，缺列会导致导入在插入知识点时中断。
      // ALTER 幂等：重复列被上方 ER_DUP_FIELDNAME 忽略。
      version: 46,
      name: "knowledge-points-track-type-backfill",
      sqls: [
        `ALTER TABLE knowledge_points ADD COLUMN track_type VARCHAR(20) NOT NULL DEFAULT 'common'`,
      ]
    },
    {
      // v47: 评审 P1-1 —— 考试参与者快照（应考名单固化，避免发布完整性被外班/误识别凑数绕过）。
      // 原校验只比人数，名册 A/B + 成绩 A/C 以 2/2 绕过；改为集合校验 required ⊆ scored，并在首次入库/公布时固化名册。
      version: 47,
      name: "exam-participants-snapshot",
      sqls: [
        `CREATE TABLE IF NOT EXISTS exam_participants (
          exam_id     INT NOT NULL,
          student_id  INT NOT NULL,
          created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (exam_id, student_id),
          FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
          FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
        `CREATE INDEX IF NOT EXISTS idx_ep_student ON exam_participants(student_id)`,
      ]
    },
    {
      // v48: 评审 P1-2 —— exam_participants 增加来源标记（roster=名册快照 / explicit=管理员显式名单）。
      // 无范围考试不再退化为「仅校验非空」：必须通过显式名单确定应考集合，否则公布一律 409。
      version: 48,
      name: "exam-participants-source",
      sqls: [
        `ALTER TABLE exam_participants ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT 'roster'`,
      ]
    },
  ];

  mariadbMigrations.push({ version: 49, name: "scanner-submission-receipts", sqls: [
    scannerSubmissionSchema("mariadb"),
    "CREATE INDEX IF NOT EXISTS idx_scanner_submission_student ON scanner_submissions(exam_id, student_number)",
  ] });
  mariadbMigrations.push({ version: 50, name: "archive-class-and-grade", sqls: [
    "ALTER TABLE classes ADD COLUMN archived_at DATETIME DEFAULT NULL",
    "ALTER TABLE grades ADD COLUMN archived_at DATETIME DEFAULT NULL",
  ] });
  mariadbMigrations.push({ version: 51, name: "scanner-card-identity", sqls: [
    "ALTER TABLE twain_scan_sessions ADD COLUMN identity_mode VARCHAR(16) NOT NULL DEFAULT 'strict'",
    "ALTER TABLE twain_scan_records ADD COLUMN identity_json TEXT",
  ] });
  mariadbMigrations.push({ version: 52, name: "class-head-teacher", sqls: [
    "ALTER TABLE teacher_classes ADD COLUMN is_head_teacher TINYINT NOT NULL DEFAULT 0",
  ] });
  mariadbMigrations.push({ version: 53, name: "wechat-grade-release-notifications", sqls: [
    `CREATE TABLE IF NOT EXISTS wechat_subscription_bindings (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      student_id  INT NOT NULL,
      openid      VARCHAR(128) NOT NULL,
      template_id VARCHAR(128) NOT NULL,
      accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_wsb_student_template (student_id, template_id),
      INDEX idx_wsb_student (student_id),
      INDEX idx_wsb_openid (openid),
      FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS wechat_grade_release_notifications (
      exam_id       INT PRIMARY KEY,
      status        VARCHAR(32) NOT NULL DEFAULT 'sending',
      success_count INT NOT NULL DEFAULT 0,
      failure_count INT NOT NULL DEFAULT 0,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });
  mariadbMigrations.push({ version: 54, name: "exam-original-paper-and-answer-keys", sqls: [
    "ALTER TABLE exams ADD COLUMN show_original_paper TINYINT DEFAULT 0",
    `CREATE TABLE IF NOT EXISTS exam_answer_keys (
      exam_id         INT NOT NULL,
      question_number INT NOT NULL,
      answer_text     TEXT NOT NULL,
      page_index      INT,
      updated_by      INT,
      created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (exam_id, question_number),
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
      FOREIGN KEY (updated_by) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS exam_answer_key_pages (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      exam_id     INT NOT NULL,
      page_index  INT NOT NULL,
      filename    VARCHAR(255) NOT NULL,
      stored_path VARCHAR(500) NOT NULL,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_exam_answer_key_pages (exam_id, page_index),
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  // v56: 题组标题锁定（与 SQLite v56 对齐）
  mariadbMigrations.push({ version: 56, name: "block-title-locked", sqls: [
    "ALTER TABLE objective_blocks ADD COLUMN title_locked TINYINT DEFAULT 0",
    "ALTER TABLE subjective_blocks ADD COLUMN title_locked TINYINT DEFAULT 0",
  ] });

  // v57：**故意留空**（与 SQLite v57 同号注释对齐）。原「以 score_published 为准把 status 推回 closed」
  // 会把主线允许的正常状态当脏数据改写：公布接口本身是 `status IN ('grading','closed')`，
  // 阅卷期间可以先公布部分成绩。改成 closed 后该考试不再接受扫描入库，
  // 展示层口径已由 `toExamStatus()` 的发布标志优先解决，无需改数据。留注释占号避免复用歧义。

  // v58：**故意留空（不执行任何删除）**，与 SQLite v58 同号注释对齐。原方案按
  // 「保留 joined_at 最新一行」清理学生在读班级的多份关联，但多班在读成员本身是
  // 合法状态（#308 排名/导出按学生去重并保留各班完整成员），调班残留与有意的
  // 多班关联在数据上不可区分，删除会破坏多班场景（评审实测：执行后同一学生的
  // 两条在读关联变成一条）。归班歧义由读取侧「在读优先 → joined_at 最新 →
  // class_id 最大」口径消解（AnalysisRepository 的 CURRENT_CLASS_* 与
  // DISPLAY_CLASS_ORDER）；显式调班走 moveStudent 只移除原班关联。留注释占号。
  const examClassMembershipsSQL = `CREATE TABLE IF NOT EXISTS exam_class_memberships (
      exam_id INT NOT NULL, student_id INT NOT NULL, class_id INT NOT NULL,
      joined_at DATETIME,
      PRIMARY KEY (exam_id, student_id, class_id),
      INDEX idx_ecm_student (student_id, exam_id),
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
      FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
  mariadbMigrations.push({ version: 59, name: "exam-class-memberships", sqls: [examClassMembershipsSQL] });

  // v60: 答题卡保存计数器（与 SQLite v60 对齐，安全 R45）。导出 PDF 要把打印件与阅卷坐标布局
  // 绑到同一次保存上；updated_at 是秒级精度、且 PUT 返回的 updatedAt 来自 normalizeCard 的
  // new Date()（与库里 CURRENT_TIMESTAMP 写的值并不相等），两者都不能当版本令牌，故加单调递增列。
  mariadbMigrations.push({ version: 60, name: "answer-card-revision", sqls: [
    "ALTER TABLE answer_cards ADD COLUMN revision INT NOT NULL DEFAULT 0",
    // PR #312 previously used v59 for revision; recover its missing snapshot table too.
    examClassMembershipsSQL,
  ] });

  mariadbMigrations.push({ version: 61, name: "scanner-session-card-version", sqls: [
    "ALTER TABLE twain_scan_sessions ADD COLUMN card_version VARCHAR(24)",
    // A legacy default also makes an interrupted migration safe to rerun. Existing
    // rows retain it; only sessions created after the migration default to upload.
    "ALTER TABLE twain_scan_sessions ADD COLUMN version_source VARCHAR(24) NOT NULL DEFAULT 'legacy'",
    "ALTER TABLE twain_scan_sessions ALTER COLUMN version_source SET DEFAULT 'upload'",
  ] });

  mariadbMigrations.push({ version: 62, name: "scan-correction-pages", sqls: [scanCorrectionSchema("mariadb")] });

  mariadbMigrations.push({ version: 63, name: "scan-session-warnings", sqls: [
    "ALTER TABLE twain_scan_sessions ADD COLUMN warnings_json TEXT",
  ] });

  mariadbMigrations.push({ version: 64, name: "scan-correction-provenance", sqls: [
    "ALTER TABLE scan_correction_pages ADD COLUMN recovery_fingerprint VARCHAR(64)",
  ] });

  // 语文模板使用 13.1/17.1 这类小题号；INT 在 strict mode 会拒绝写入，
  // 非 strict 又会把 13.1/13.2 截成同一个 13。统一改成 DOUBLE，保留数值排序。
  mariadbMigrations.push({ version: 65, name: "question-number-decimals", sqls: [
    "ALTER TABLE subjective_questions MODIFY number DOUBLE NOT NULL",
    "ALTER TABLE knowledge_points MODIFY question_number DOUBLE NOT NULL",
    "ALTER TABLE question_scores MODIFY question_number DOUBLE",
    "ALTER TABLE answer_overrides MODIFY question_number DOUBLE",
  ] });

  // v66: 问题反馈（#357），与 SQLite v66 对齐。放在 v65 之后，保持版本号递增。
  mariadbMigrations.push({ version: 66, name: "feedback-reports", sqls: [
    `CREATE TABLE IF NOT EXISTS feedback_reports (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      user_id      INT NULL,
      username     VARCHAR(100) NOT NULL DEFAULT '',
      display_name VARCHAR(100) NOT NULL DEFAULT '',
      role_name    VARCHAR(32) NOT NULL DEFAULT '',
      category     VARCHAR(20) NOT NULL DEFAULT 'problem',
      title        VARCHAR(200) NOT NULL,
      content      TEXT NOT NULL,
      contact      VARCHAR(200),
      context_json LONGTEXT,
      status       VARCHAR(16) NOT NULL DEFAULT 'open',
      resolved_at  DATETIME,
      resolved_by  INT NULL,
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_feedback_status (status, created_at),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  // v67: 反馈附件元数据（#357），与 SQLite v67 对齐。
  mariadbMigrations.push({ version: 67, name: "feedback-attachments", sqls: [
    `CREATE TABLE IF NOT EXISTS feedback_attachments (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      feedback_id  INT NOT NULL,
      filename     VARCHAR(255) NOT NULL,
      stored_path  VARCHAR(500) NOT NULL,
      mime         VARCHAR(150),
      size_bytes   BIGINT NOT NULL,
      created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_feedback_attachments_feedback (feedback_id),
      FOREIGN KEY (feedback_id) REFERENCES feedback_reports(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  // v68: 「本次正确答案」展示模式（与 SQLite v68 对齐）。
  // v66/v67 留给反馈表（#358），避免两支合并后按版本号互相跳过。
  // text=学生看逐题文字答案（v54 行为），file=学生看教师上传的答案原文件。
  // 默认 'text'：已有库升级后行为不变，由教师在答案配置面板显式切换。
  mariadbMigrations.push({ version: 68, name: "exam-answer-key-mode", sqls: [
    "ALTER TABLE exams ADD COLUMN answer_key_mode VARCHAR(16) NOT NULL DEFAULT 'text'",
  ] });

  mariadbMigrations.push({ version: 69, name: "answer-block-crops-correction-revision", sqls: [
    "ALTER TABLE answer_block_crops ADD COLUMN correction_revision BIGINT",
    // Mid-run retry: an earlier v69 pass may have left INT before backfill failed and v69 was not recorded.
    "ALTER TABLE answer_block_crops MODIFY COLUMN correction_revision BIGINT",
    `UPDATE answer_block_crops abc
     INNER JOIN scan_correction_pages scp
       ON BINARY scp.source_type = BINARY abc.source_type
       AND BINARY scp.source_id = BINARY abc.source_record_id
     SET abc.correction_revision = scp.revision
     WHERE abc.correction_revision IS NULL
       AND BINARY abc.source_type IN ('twain_scan_record', 'scan_record')`,
  ] });

  // v70: early v69 builds used INT; scan_correction_pages.revision is BIGINT (Date.now() seeds).
  mariadbMigrations.push({ version: 70, name: "answer-block-crops-correction-revision-bigint", sqls: [
    "ALTER TABLE answer_block_crops MODIFY COLUMN correction_revision BIGINT",
  ] });

  // Pre-release v69 also stamped legacy crops whose producing image was unknown.
  mariadbMigrations.push({ version: 71, name: "invalidate-unverified-crop-revisions", sqls: [
    "UPDATE answer_block_crops SET correction_revision = NULL WHERE correction_revision IS NOT NULL",
  ] });

  mariadbMigrations.push({ version: 72, name: "question-image-placement", sqls: [
    "ALTER TABLE subjective_question_images ADD COLUMN IF NOT EXISTS placement_json TEXT",
  ] });

  mariadbMigrations.push({ version: 73, name: "scanner-session-exam-id", sqls: [
    "ALTER TABLE twain_scan_sessions ADD COLUMN IF NOT EXISTS exam_id INT NULL",
    "ALTER TABLE twain_scan_sessions ADD COLUMN IF NOT EXISTS exam_origin VARCHAR(16) NULL",
    "CREATE INDEX IF NOT EXISTS idx_twain_sessions_exam ON twain_scan_sessions(exam_id)",
  ] });

  mariadbMigrations.push({ version: 74, name: "student-mistake-progress", sqls: [
    `CREATE TABLE IF NOT EXISTS student_mistake_progress (
      student_id INT NOT NULL,
      item_key CHAR(64) NOT NULL,
      version CHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'review',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (student_id, item_key),
      INDEX idx_student_mistake_progress_status (student_id, status, updated_at),
      FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  mariadbMigrations.push({ version: 75, name: "student-mistake-explanations", sqls: [
    `CREATE TABLE IF NOT EXISTS student_mistake_explanations (
    job_id CHAR(36) PRIMARY KEY,
    student_id INT NOT NULL,
    exam_id INT NOT NULL,
    item_key CHAR(64) NOT NULL,
    item_version CHAR(64) NOT NULL,
    evidence_version CHAR(64) NOT NULL,
    cache_key CHAR(64) UNIQUE,
    model VARCHAR(255) NOT NULL,
    prompt_version VARCHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'running',
    result_json LONGTEXT,
    error_code VARCHAR(64),
    run_id INT,
    created_at_ms BIGINT NOT NULL,
    deadline_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    completed_at_ms BIGINT,
    feedback_reason VARCHAR(32),
    feedback_comment TEXT,
    feedback_at_ms BIGINT,
    INDEX idx_mistake_explanations_item (student_id, item_key, created_at_ms),
    INDEX idx_mistake_explanations_expiry (status, expires_at_ms),
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  mariadbMigrations.push({ version: 76, name: "exam-question-sources", sqls: [
    `CREATE TABLE IF NOT EXISTS exam_question_sources (
    exam_id INT NOT NULL,
    question_number DOUBLE NOT NULL,
    score_type VARCHAR(16) NOT NULL,
    question_id VARCHAR(128) NOT NULL DEFAULT '',
    card_id VARCHAR(128) NOT NULL,
    card_revision INT NOT NULL,
    paper_version CHAR(64) NOT NULL,
    segments_json LONGTEXT NOT NULL,
    source_version BIGINT NOT NULL DEFAULT 1,
    confirmed_by INT NOT NULL,
    confirmed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (exam_id, question_number, score_type, question_id),
    FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ] });

  mariadbMigrations.push({ version: 77, name: "decimal-exam-answer-question-numbers", sqls: [
    "ALTER TABLE exam_answer_keys MODIFY question_number DOUBLE NOT NULL",
  ] });

  for (const m of mariadbMigrations) {
    if (applied.has(m.version)) continue;
    for (const sql of m.sqls) {
      try { await conn.execute(sql); }
      catch (err: any) {
        // 忽略已存在的列/表
        if (err.code === "ER_DUP_FIELDNAME" || err.code === "ER_DUP_KEYNAME"
          || err.message?.includes("already exists")) continue;
        throw err;
      }
    }
    await conn.execute("INSERT INTO schema_migrations (version, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)", [m.version, m.name]);
    console.log(`[MariaDB] Migration ${m.version}: ${m.name}`);
  }

  // 迁移 55（与 SQLite 侧 backfill-class-head-teacher 同口径）：版本号取 55 而非 53/54，
  // 后者已被并行分支 #301 的 wechat / exam-original-paper 迁移占用——执行器按已记录版本判重，
  // 同号会让其中一套永久跳过。
  // 把历史「全局 head_teacher 角色」表达的班主任回填成按班标记 is_head_teacher。
  // 逐班只保留一名班主任需要先聚合再写，SQL 直写会踩 MySQL「不能在子查询中引用被更新的表」，
  // 故用一次 TS 步骤完成；版本号照常写入 schema_migrations 以保证幂等。
  const BACKFILL_HEAD_TEACHER_VERSION = 55;
  if (!applied.has(BACKFILL_HEAD_TEACHER_VERSION)) {
    const [headRows] = await conn.execute(
      `SELECT tc.class_id AS class_id, MIN(tc.teacher_id) AS teacher_id
         FROM teacher_classes tc
         JOIN users u ON u.id = tc.teacher_id
        WHERE u.teacher_role = 'head_teacher'
          AND NOT EXISTS (
            SELECT 1 FROM teacher_classes h
             WHERE h.class_id = tc.class_id AND h.is_head_teacher = 1
          )
        GROUP BY tc.class_id`
    ) as [RowDataPacket[], any];
    for (const row of headRows as Array<{ class_id: number; teacher_id: number }>) {
      await conn.execute(
        "UPDATE teacher_classes SET is_head_teacher = 1 WHERE teacher_id = ? AND class_id = ?",
        [row.teacher_id, row.class_id]
      );
    }
    await conn.execute(
      "INSERT INTO schema_migrations (version, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)",
      [BACKFILL_HEAD_TEACHER_VERSION, "backfill-class-head-teacher"]
    );
    console.log(`[MariaDB] Migration ${BACKFILL_HEAD_TEACHER_VERSION}: backfill-class-head-teacher（回填 ${headRows.length} 个班级）`);
  }
}
export { getMariadbConfig };
