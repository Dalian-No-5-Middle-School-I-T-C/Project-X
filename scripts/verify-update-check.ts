/**
 * 版本更新检查（Issue #321）回归。
 *
 * 钉住的是这条链路上真正会出错的地方，全部走真实执行：
 *  1. 版本号解析与先后：大写 V 的标签、两段式版本、`0.0.0` 兜底值这些形态不能被误判成「有新版本」。
 *  2. 发布响应归一化：来源给出非 https 的 html_url 时不能变成可点的危险链接。
 *  3. 结论判定与落库往返：本机版本判不出来时必须落到「无法确定」，库里存的半截 JSON 不能被读成结论。
 *  4. 真实 HTTP：假发布服务器 + 真 Express + 真 SQLite。权限矩阵、开关取值校验、结果落库、
 *     连点限流、响应脱敏都在这里验；把 requirePermissionCompat 摘掉或把校验删掉，测试要红。
 *  5. 定时闸门：开关关着时一次都不许联网，结论还新时不许重复联网，进程重启不该变成反复打外网。
 *  6. 界面挂载：四种状态各自的渲染结果、点「立即检查」真的发出 POST 并刷新、开关反映库里的值。
 *
 * 运行：npm run verify:update-check
 * 隔离：临时 SQLite 库、临时数据目录、临时 token 目录、只监听 127.0.0.1 的假发布服务器。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results: string[] = [];
let failures = 0;

function ok(condition: boolean, label: string): void {
  if (condition) {
    results.push(label);
    return;
  }
  failures += 1;
  console.error(`  ✗ ${label}`);
}

function section(title: string): void {
  console.log(`\n── ${title}`);
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "projectx-update-check-"));
process.env.PROJECTX_DB_PATH = path.join(tmpDir, "update-check.db");
process.env.PROJECTX_TOKEN_DIR = path.join(tmpDir, "tokens");
process.env.ANSWER_CARD_DATA_DIR = path.join(tmpDir, "data");
for (const key of Object.keys(process.env)) {
  if (key.startsWith("PROJECTX_MARIADB_") || key.startsWith("PROJECTX_MYSQL_")) delete process.env[key];
}
// 默认按「中心服务端」形态验证：扫描端放行由下面的专用用例单独打开。
delete process.env.PROJECTX_ENABLE_SCANNER;
// 构建信息指针保持未设置：本用例的「本机版本」应来自 package.json，而不是上一次构建的残留。
delete process.env.PROJECTX_BUILD_INFO_PATH;

const shared = await import("../src/shared/updateCheck");
const {
  LATEST_RELEASE_PAGE_URL,
  compareVersions,
  emptyUpdateStatus,
  isVersionComparable,
  normalizeLatestRelease,
  normalizeUpdateStatus,
  parseVersion,
  resolvedUpdateStatus,
  unavailableUpdateStatus,
} = shared;

// ── 1. 版本号解析与先后 ──────────────────────────────────
section("版本号解析与先后比较");
{
  ok(parseVersion("2.7.1")?.major === 2 && parseVersion("2.7.1")?.patch === 1, "2.7.1 解析为主/次/修订三段");
  // 仓库里真实存在过大写 V 的标签（Releases 曾停在 V1.9.6），漏掉它就等于把最新版本读成无法确定。
  ok(parseVersion("V1.9.6")?.minor === 9, "大写 V 前缀同样认得");
  ok(parseVersion(" v2.7.2 ")?.patch === 2, "前后空格不影响解析");
  ok(parseVersion("2.8.0-rc.1")?.prerelease === "rc.1", "预发布标记单独记下，参与先后比较");
  ok(parseVersion("2.7.1+build.5")?.patch === 1, "构建元数据后缀能解析");
  ok(parseVersion("2.7") === null, "只写两段不算一个可比对的版本（补齐成 2.7.0 是把没说清读成说清了）");
  ok(parseVersion("nightly") === null, "纯文字标签判为无法解析");
  ok(parseVersion("") === null && parseVersion(null) === null && parseVersion(undefined) === null, "空值判为无版本");
  ok(parseVersion("0.0.0") === null, "兜底值 0.0.0 不当作版本号，否则每个发布都会显示有新版本");
  ok(isVersionComparable("0.0.0") === false && isVersionComparable("2.7.1") === true, "可比对判据与解析同源");

  ok(compareVersions("2.7.1", "2.7.2") === -1, "修订号更小判为落后");
  ok(compareVersions("2.10.0", "2.9.9") === 1, "按数字比大小，不按字符串（2.9.9 不该大于 2.10.0）");
  ok(compareVersions("v3.0.0", "3.0.0") === 0, "带不带前缀 v 是同一个版本");
  ok(compareVersions("2.8.0", "2.8.0-rc.1") === 1, "正式版高于同号预发布");
  // 预发布标识按 SemVer 分段比较：数字段按数值，2 必须低于 10（按字符串会比反）。
  ok(compareVersions("2.8.0-rc.2", "2.8.0-rc.10") === -1, "预发布数字标识按数值比较（rc.2 < rc.10）");
  ok(compareVersions("2.8.0-rc.2", "2.8.0-rc.2.1") === -1, "前缀相同时标识段数少的更低（rc.2 < rc.2.1）");
  ok(compareVersions("2.8.0-1", "2.8.0-alpha") === -1, "纯数字预发布标识低于非数字标识");
  ok(compareVersions("2.8.0-alpha", "2.8.0-beta") === -1, "非数字预发布标识按 ASCII 顺序比较");
  ok(compareVersions("2.8.0-rc.2", "2.8.0-rc.2") === 0, "相同预发布标识判为同版本");
  ok(compareVersions("2.7.1", "0.0.0") === null, "任一侧不可解析时返回 null，调用方必须走「无法确定」");
  ok(compareVersions(null, "2.7.1") === null, "本机版本缺失时不给出先后");
}

// ── 2. 发布响应归一化 ────────────────────────────────────
section("发布响应归一化与链接收敛");
{
  const full = normalizeLatestRelease({
    tag_name: "v2.8.0",
    name: "Project-X v2.8.0",
    published_at: "2026-11-20T08:00:00Z",
    html_url: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.8.0",
    assets: [{ name: "答题卡扫描端-2.8.0-ia32.msi" }, { name: "" }, null, { name: "SHA256SUMS.txt" }],
  });
  ok(full?.version === "2.8.0", "tag 里的 v 前缀被去掉，留下可比对的版本号");
  ok(full?.assetNames.length === 2, "随包文件只收非空名字");
  ok(full?.publishedAt === "2026-11-20T08:00:00.000Z", "发布时间归一到 ISO");
  ok(normalizeLatestRelease({ tag_name: "v2.8.0", published_at: "不是时间" })?.publishedAt === null, "发布时间读不出来时留 null，界面显示「—」");
  ok(normalizeLatestRelease({ tag_name: "v2.8.0-rc.1", prerelease: true }) === null, "明确标记为预发布的记录不当作正式版升级");
  ok(normalizeLatestRelease({ tag_name: "v2.8.0", draft: true }) === null, "明确标记为草稿的记录不当作正式版升级");
  ok(normalizeLatestRelease({ tag_name: "v2.8.0-rc.1" }) === null, "带预发布后缀的 tag 同样不作为正式版");
  ok(normalizeLatestRelease(null) === null, "空响应判为没有可用发布");
  ok(normalizeLatestRelease({ name: "无标签" }) === null, "没有 tag_name 的响应不可用");
  ok(normalizeLatestRelease({ tag_name: "nightly-20261120" }) === null, "tag 里读不出可比对版本时整条判为不可用");

  // html_url 一路会被渲染成界面里的 href，来源被换掉时不能照单全收。
  const evil = normalizeLatestRelease({ tag_name: "v2.8.0", html_url: "javascript:alert(1)" });
  ok(evil?.url === LATEST_RELEASE_PAGE_URL, "javascript: 形式的发布链接被换成仓库发布页");
  const fileUrl = normalizeLatestRelease({ tag_name: "v2.8.0", html_url: "file:///C:/Windows/win.ini" });
  ok(fileUrl?.url === LATEST_RELEASE_PAGE_URL, "file: 形式的发布链接同样被换掉");
  const httpUrl = normalizeLatestRelease({ tag_name: "v2.8.0", html_url: "http://example.test/a" });
  ok(httpUrl?.url === LATEST_RELEASE_PAGE_URL, "非 https 的链接会被扫描端的 https-only 闸门挡掉，这里直接回落到发布页");
  ok(normalizeLatestRelease({ tag_name: "v2.8.0", html_url: "https://github.com/x/releases/tag/v2.8.0" })?.url.startsWith("https://github.com/x/"), "正常 https 链接原样保留");
}

// ── 3. 结论判定与落库往返 ────────────────────────────────
section("结论判定与落库往返");
{
  const checkedAt = "2026-11-20T09:00:00.000Z";
  const release = normalizeLatestRelease({ tag_name: "v2.8.0", html_url: "https://github.com/o/r/releases/tag/v2.8.0" })!;
  const available = resolvedUpdateStatus({ checkedAt, currentVersion: "2.7.1", release });
  ok(available.state === "available" && available.latestVersion === "2.8.0", "本机低于最新发布判为「发现新版本」");
  ok(available.reason === null, "有结论时不带原因文案");
  ok(resolvedUpdateStatus({ checkedAt, currentVersion: "2.8.0", release }).state === "current", "本机等于最新发布判为已是最新，不催升级");
  ok(resolvedUpdateStatus({ checkedAt, currentVersion: "2.9.0", release }).state === "current", "本机更新（主干超前）时也判为已是最新");
  const localPreRelease = resolvedUpdateStatus({ checkedAt, currentVersion: "2.8.0-rc.1", release });
  ok(localPreRelease.state === "available" && localPreRelease.latestVersion === "2.8.0",
    "本机预发布版本仍能与正式版比较，判为发现新版本");
  const releasePreRelease = resolvedUpdateStatus({ checkedAt, currentVersion: "2.7.1",
    release: { ...release, tag: "v2.8.0-rc.1", version: "2.8.0-rc.1" } });
  ok(releasePreRelease.state === "unavailable" && releasePreRelease.latestVersion === null,
    "绕过归一化的预发布发布记录不会算出「发现新版本」");
  const unknown = resolvedUpdateStatus({ checkedAt, currentVersion: null, release });
  ok(unknown.state === "unavailable" && unknown.latestVersion === null, "本机版本判不出来时不给「有新版本」，也不留下半截最新版本");
  const sentinel = resolvedUpdateStatus({ checkedAt, currentVersion: "0.0.0", release });
  ok(sentinel.state === "unavailable", "兜底值 0.0.0 参与比对时判为无法确定");
  const failed = unavailableUpdateStatus({ checkedAt, currentVersion: "2.7.1", reason: shared.UPDATE_REASON_NETWORK });
  ok(failed.state === "unavailable" && failed.checkedAt === checkedAt, "检查失败也要记下检查时刻与原因");
  ok(failed.latestVersion === null, "失败时不把上一次的最新版本留着冒充当前结论");
  ok(emptyUpdateStatus("尚未检查过新版本").state === "unchecked", "没有记录时是「尚未检查」，不是「已是最新」");

  // 库里存的值可被别的路径写坏，读取端只认结构版本与合法 state。
  const roundTrip = JSON.parse(JSON.stringify(available));
  ok(normalizeUpdateStatus(roundTrip)?.latestVersion === "2.8.0", "结论序列化后原样读回");
  ok(normalizeUpdateStatus({ ...roundTrip, schema: 99 }) === null, "结构版本不认识时整条判为没有记录");
  ok(normalizeUpdateStatus({ ...roundTrip, state: "yes" }) === null, "state 不认识时不猜");
  ok(normalizeUpdateStatus({ ...roundTrip, checkedAt: null }) === null, "有状态的结论缺检查时刻时判为脏数据");
  ok(normalizeUpdateStatus("不是对象") === null, "非对象内容判为没有记录");
  const drifted = normalizeUpdateStatus({ ...roundTrip, state: "current", latestVersion: "9.9.9" });
  ok(drifted?.state === "available", "记录里状态与两侧版本矛盾时按版本重算，界面不会出现「已是最新」却挂着更高版本号");
  const sameSide = normalizeUpdateStatus({ ...roundTrip, latestVersion: "2.7.1" });
  ok(sameSide?.state === "current", "两侧版本号相等时按版本判为已是最新，照抄记录里的 available");
  ok(normalizeUpdateStatus({ ...roundTrip, latestVersion: null }) === null, "声称发现新版本却没有最新版本号时判为没有可用记录");
  ok(normalizeUpdateStatus({ ...roundTrip, latestVersion: "2.8.0-rc.1" }) === null,
    "落库记录里的最新版本是预发布时整条判为不可用，不显示成正式版升级");
  ok(normalizeUpdateStatus({ ...roundTrip, currentVersion: "0.0.0" }) === null, "本机版本是兜底值时整条记录不可用，不显示成结论");

  // 装完新包重启：落库结论里的本机版本还是旧的，界面不能继续喊「有可用新版本 2.8.0」
  const afterUpgrade = shared.reconcileStatusWithInstalled(
    { ...roundTrip, state: "available", currentVersion: "2.7.1", latestVersion: "2.8.0" },
    "2.8.0"
  );
  ok(afterUpgrade.state === "current", "本机已升到发布版本时结论自动改口为已是最新");
  ok(afterUpgrade.currentVersion === "2.8.0", "重算时把本机版本换成运行期的真实值");
  const stillBehind = shared.reconcileStatusWithInstalled(
    { ...roundTrip, state: "available", currentVersion: "2.7.1", latestVersion: "2.8.0" },
    "2.7.5"
  );
  ok(stillBehind.state === "available" && stillBehind.latestVersion === "2.8.0", "仍落后于最新发布时保持「发现新版本」，不一律作废");
  const noVersion = shared.reconcileStatusWithInstalled(
    { ...roundTrip, state: "available", currentVersion: "2.7.1", latestVersion: "2.8.0" },
    null
  );
  ok(noVersion.state === "unavailable" && String(noVersion.reason).includes("本机版本已变化"), "运行期反而判不出版本时说结论作废，不拿旧结论接着展示");
  ok(shared.reconcileStatusWithInstalled({ ...roundTrip, state: "unchecked", checkedAt: null }, "2.8.0").state === "unchecked", "没有结论时重算不无中生有");

  // 随包文件名要落库，不封顶就会顶爆记录上限、让新鲜度闸门失效
  const manyAssets = normalizeLatestRelease({
    tag_name: "v2.8.0",
    assets: Array.from({ length: 60 }, (_unused, i) => ({ name: `pkg-${i}-${"y".repeat(400)}` })),
  });
  ok(manyAssets!.assetNames.length <= 12, `资产名数量被封顶（实际 ${manyAssets!.assetNames.length}）`);
  ok(manyAssets!.assetNames.every((n) => n.length <= 120), "单个资产名长度被截断");
  ok(JSON.stringify(manyAssets).length < 16 * 1024, "一条归一化后的发布记录远小于落库上限");
}

// ── 3b. 本机版本的取用布局 ───────────────────────────────
section("本机版本按部署布局取用");
{
  const installedLib = await import("../src/server/lib/installedVersion");
  const buildInfoLib = await import("../src/server/lib/buildInfo");
  const layout = path.join(tmpDir, "layout");
  // 模拟打包布局：应用根 / dist / server，旁边还摆着依赖包自己的清单。
  const moduleDir = path.join(layout, "app", "dist", "server");
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(path.join(layout, "app", "package.json"), JSON.stringify({ name: "answer-card-designer", version: "2.9.9" }));
  mkdirSync(path.join(layout, "app", "node_modules", "better-sqlite3"), { recursive: true });
  writeFileSync(path.join(layout, "app", "node_modules", "better-sqlite3", "package.json"), JSON.stringify({ name: "better-sqlite3", version: "12.11.1" }));

  const packaged = installedLib.readInstalledVersion({ moduleDir });
  ok(packaged.version === "2.9.9" && packaged.source === "package.json", `打包布局取到应用自己的版本（${packaged.version}）`);
  ok(packaged.version !== "12.11.1", "不会把依赖包的 package.json 当成本机版本");

  // 两处候选都没有清单时如实说没有版本。cwd 也在这一步的控制范围内：Electron 壳的 cwd 是
  // userData 目录，那里没有 package.json，所以这个空目录就是包内形态的真实样子。
  const emptyCwd = path.join(tmpDir, "no-manifest-cwd");
  mkdirSync(emptyCwd, { recursive: true });
  const cwdBefore = process.cwd();
  process.chdir(emptyCwd);
  const deep = installedLib.readInstalledVersion({ moduleDir: path.join(layout, "nowhere", "dist", "server") });
  process.chdir(cwdBefore);
  ok(deep.version === null && deep.source === null, "应用根与 cwd 都没有清单时如实说没有版本，不猜一个数字");

  // 构建信息优先：包内同时有 build-info.json 与 package.json 时，以随包的构建信息为准。
  const buildInfoFile = path.join(tmpDir, "layout-build-info.json");
  writeFileSync(buildInfoFile, JSON.stringify({ schema: 1, builtAt: "2026-11-01T00:00:00Z", version: "3.1.4" }));
  process.env.PROJECTX_BUILD_INFO_PATH = buildInfoFile;
  buildInfoLib.resetBuildInfoCache();
  const fromBuild = installedLib.readInstalledVersion({ moduleDir });
  ok(fromBuild.version === "3.1.4" && fromBuild.source === "build-info", `有构建信息时以它为准（${fromBuild.version} / ${fromBuild.source}）`);
  // 构建信息里的版本坏掉时退回 package.json，而不是报一个读不懂的版本。
  writeFileSync(buildInfoFile, JSON.stringify({ schema: 1, builtAt: "2026-11-01T00:00:00Z", version: "nightly" }));
  buildInfoLib.resetBuildInfoCache();
  const brokenBuild = installedLib.readInstalledVersion({ moduleDir });
  ok(brokenBuild.version === "2.9.9" && brokenBuild.source === "package.json", "构建信息版本不认识时退回 package.json");
  delete process.env.PROJECTX_BUILD_INFO_PATH;
  buildInfoLib.resetBuildInfoCache();
}

// ── 假发布服务器 ─────────────────────────────────────────
type FakeRelease = { status: number; body: string; delayMs: number; location?: string };
let releaseMode: FakeRelease = { status: 200, body: "{}", delayMs: 0 };
let releaseHits = 0;
let lastReleaseRequest: { method: string; url: string; headers: Record<string, string | string[]> } | null = null;

async function startReleaseServer(): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer((req, res) => {
    releaseHits += 1;
    lastReleaseRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers as Record<string, string | string[]> };
    const respond = () => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (releaseMode.location) headers.location = releaseMode.location;
      res.writeHead(releaseMode.status, headers);
      res.end(releaseMode.body);
    };
    if (releaseMode.delayMs > 0) setTimeout(respond, releaseMode.delayMs);
    else respond();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}/releases/latest`, port };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => resolve()); });
}

const releasePayload = (tag: string, extra?: Record<string, unknown>) => JSON.stringify({
  tag_name: tag,
  name: `Project-X ${tag}`,
  published_at: "2026-11-20T08:00:00Z",
  html_url: `https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/${tag}`,
  assets: [{ name: `答题卡扫描端-${tag}-ia32.msi` }],
  ...extra,
});

// ── 4. 真实接口 ──────────────────────────────────────────
section("真实 HTTP：权限、开关校验、落库、限流、脱敏");

const { server: releaseServer, url: releaseUrl, port: releasePort } = await startReleaseServer();
process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;

let appServer: Server | null = null;
try {
  const originalCwd = process.cwd();
  mkdirSync(path.join(tmpDir, "run"), { recursive: true });
  process.chdir(path.join(tmpDir, "run"));

  const { initializeDatabase, ensureDefaultAdmin, closeDatabase, getMysqlDb } = await import("../src/server/db/index");
  const { authService } = await import("../src/server/services/AuthService");
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { loadRolePermissions, ROLE_IDS } = await import("../src/server/auth/permissions");
  initializeDatabase();
  const bootstrap = await ensureDefaultAdmin();
  loadRolePermissions(true);
  const adminPassword = readFileSync(bootstrap.passwordFile, "utf8").trim();
  const adminRow = await getMysqlDb().get<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  assert.ok(adminRow, "默认管理员应存在");
  const changed = await authService.changePassword(adminRow.id, adminPassword, "UpdateCheck-Verify-2026");
  assert.ok(changed.success, "默认管理员应能改掉一次性口令");
  const adminLogin = await authService.login("admin", "UpdateCheck-Verify-2026");
  assert.ok(adminLogin.success && adminLogin.token, "管理员改密后应能登录");

  const userRepo = new UserRepository();
  await userRepo.createUser({ username: "uc_teacher", password: "uc-teacher-pw", name: "更新检查教师", role_id: ROLE_IDS.TEACHER });
  await userRepo.createUser({ username: "uc_student", password: "uc-student-pw", name: "更新检查学生", role_id: ROLE_IDS.STUDENT });
  const teacherLogin = await authService.login("uc_teacher", "uc-teacher-pw");
  assert.ok(teacherLogin.success && teacherLogin.token, "教师应能登录");
  const studentLogin = await authService.login("uc_student", "uc-student-pw");
  assert.ok(studentLogin.success && studentLogin.token, "学生应能登录");

  const installed = await import("../src/server/lib/installedVersion");
  const service = await import("../src/server/services/updateCheck");
  const { createApp } = await import("../src/apps/answer-card/server/index");
  appServer = createServer(await createApp());
  await new Promise<void>((resolve) => appServer!.listen(0, "127.0.0.1", resolve));
  const appPort = (appServer.address() as { port: number }).port;
  const base = `http://127.0.0.1:${appPort}`;
  const adminHeaders = { Authorization: `Bearer ${adminLogin.token}` };
  const teacherHeaders = { Authorization: `Bearer ${teacherLogin.token}` };
  const studentHeaders = { Authorization: `Bearer ${studentLogin.token}` };

  const installedVersion = installed.readInstalledVersion();
  ok(installedVersion.version !== null && installedVersion.source === "package.json", `本机版本取自 package.json（${installedVersion.version}）`);

  // 读取口：登录可读，未登录被拒；触发检查只给管理员。
  const anon = await fetch(`${base}/api/app/update/status`);
  ok(anon.status === 401, `未登录读取更新状态被拒（${anon.status}）`);
  const teacherStatus = await fetch(`${base}/api/app/update/status`, { headers: teacherHeaders });
  ok(teacherStatus.status === 403, `中心服务端教师读不到部署版本信息（${teacherStatus.status}）——与 /api/admin/console/build 同一口径`);
  const studentStatus = await fetch(`${base}/api/app/update/status`, { headers: studentHeaders });
  ok(studentStatus.status === 403, `学生读不到部署版本信息（${studentStatus.status}）`);

  // 扫描端的真实形态：免登录单机模式下没有登录身份，这条必须放行，否则卡片在扫描端是空的。
  const { setAuthEnforced } = await import("../src/apps/answer-card/server/middleware");
  setAuthEnforced(false);
  const standalone = await fetch(`${base}/api/app/update/status`);
  const standaloneBody = await standalone.json() as { ok: boolean; enabled: boolean; status: { state: string }; installed: { version: string | null } };
  ok(standalone.status === 200 && standaloneBody.ok === true, "免登录单机模式下扫描端读本机结论放行");
  ok(standaloneBody.enabled === false, "开关默认关闭：未经管理员同意不让生产实例主动连外网");
  ok(standaloneBody.status.state === "unchecked", "没有检查记录时状态是「尚未检查」");
  ok(standaloneBody.installed.version === installedVersion.version, "接口回的本机版本与运行期读到的同一个来源");
  setAuthEnforced(true);

  const teacherCheck = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: teacherHeaders });
  ok(teacherCheck.status === 403, `中心服务端教师触发检查被权限挡下（${teacherCheck.status}）`);
  const studentCheck = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: studentHeaders });
  ok(studentCheck.status === 403, `学生触发检查被权限挡下（${studentCheck.status}）`);
  const anonCheck = await fetch(`${base}/api/app/update/check`, { method: "POST" });
  ok(anonCheck.status === 401, `未登录触发检查被拒（${anonCheck.status}）`);

  // 开关取值校验：写坏一个值就会让检查逻辑读到非法开关。
  const badToggle = await fetch(`${base}/api/system-settings`, {
    method: "PUT",
    headers: { ...adminHeaders, "content-type": "application/json" },
    body: JSON.stringify({ settings: { update_check_enabled: "2" } }),
  });
  const badToggleBody = await badToggle.json() as { ok?: boolean; message?: string };
  ok(badToggle.status === 400 && badToggleBody.ok === false, `非法开关值被拒（${badToggle.status}）`);
  ok(String(badToggleBody.message).includes("自动检查新版本"), `错误文案点明是哪一项：${badToggleBody.message}`);
  const persistedBad = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_enabled");
  ok(!persistedBad, "被拒的写入没有落库");
  const legacyBad = await fetch(`${base}/api/system-settings`, {
    method: "PUT",
    headers: { ...adminHeaders, "content-type": "application/json" },
    body: JSON.stringify({ settings: { auto_unpublish_on_score_change: "yes" } }),
  });
  ok(legacyBad.status === 400, `原有的开关键仍然被校验（${legacyBad.status}）`);

  // 打开开关（走管理员实际保存的那条接口）
  const enable = await fetch(`${base}/api/system-settings`, {
    method: "PUT",
    headers: { ...adminHeaders, "content-type": "application/json" },
    body: JSON.stringify({ settings: { update_check_enabled: "1" } }),
  });
  ok(enable.status === 200, "管理员可打开自动检查");

  // 扫描端真实形态（评审 P1）：Electron 内嵌服务以 PROJECTX_ENABLE_SCANNER=1 运行，
  // 普通操作账号是教师而不是管理员。这三条入口必须对已登录教师可用，否则「扫描设置」
  // 里的卡片只能显示 403，开关和「立即检查」永远点不动。
  {
    process.env.PROJECTX_ENABLE_SCANNER = "1";
    try {
      const scannerStatus = await fetch(`${base}/api/app/update/status`, { headers: teacherHeaders });
      const scannerStatusBody = await scannerStatus.json() as { ok: boolean; enabled: boolean };
      ok(scannerStatus.status === 200 && scannerStatusBody.ok === true, `扫描端教师可读取更新状态（${scannerStatus.status}）`);

      service.resetUpdateCheckRuntime();
      releaseMode = { status: 200, body: releasePayload("v99.0.0"), delayMs: 0 };
      const scannerCheck = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: teacherHeaders });
      const scannerCheckBody = await scannerCheck.json() as { ok: boolean; checkedNow: boolean; status: { state: string; latestVersion: string | null } };
      ok(scannerCheck.status === 200 && scannerCheckBody.checkedNow === true, `扫描端教师可手动触发检查（${scannerCheck.status}）`);
      ok(scannerCheckBody.status.state === "available" && scannerCheckBody.status.latestVersion === "99.0.0", "扫描端教师拿到的结论与发布源一致");

      const scannerToggle = await fetch(`${base}/api/app/update/enabled`, {
        method: "PUT",
        headers: { ...teacherHeaders, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      const scannerToggleBody = await scannerToggle.json() as { ok: boolean; enabled: boolean };
      ok(scannerToggle.status === 200 && scannerToggleBody.enabled === true, `扫描端教师可打开自动检查（${scannerToggle.status}）`);
      const enabledRow = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_enabled");
      ok(enabledRow?.value === "1", "扫描端教师写入的开关落库");

      const invalidToggle = await fetch(`${base}/api/app/update/enabled`, {
        method: "PUT",
        headers: { ...teacherHeaders, "content-type": "application/json" },
        body: JSON.stringify({ enabled: "1" }),
      });
      ok(invalidToggle.status === 400, `开关取值必须是布尔值（${invalidToggle.status}）`);

      // 学生即便从扫描端登录也不能读部署信息或改开关。
      const scannerStudent = await fetch(`${base}/api/app/update/status`, { headers: studentHeaders });
      ok(scannerStudent.status === 403, `扫描端学生仍读不到更新状态（${scannerStudent.status}）`);
      const scannerStudentToggle = await fetch(`${base}/api/app/update/enabled`, {
        method: "PUT",
        headers: { ...studentHeaders, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      ok(scannerStudentToggle.status === 403, `扫描端学生不能改自动检查开关（${scannerStudentToggle.status}）`);
    } finally {
      delete process.env.PROJECTX_ENABLE_SCANNER;
    }
    // 回到中心服务端形态：同一教师不能借专用开关接口改系统配置。
    const centralToggle = await fetch(`${base}/api/app/update/enabled`, {
      method: "PUT",
      headers: { ...teacherHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    ok(centralToggle.status === 403, `中心服务端教师仍不能改自动检查开关（${centralToggle.status}）`);
    const stillEnabled = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_enabled");
    ok(stillEnabled?.value === "1", "被拒的开关写入没有落库");

    // 管理控制台的卡片也走这条专用接口，管理员在中心服务端必须能改。
    const adminDisable = await fetch(`${base}/api/app/update/enabled`, {
      method: "PUT",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    const adminDisableBody = await adminDisable.json() as { enabled: boolean };
    ok(adminDisable.status === 200 && adminDisableBody.enabled === false, `管理员可通过专用接口关闭自动检查（${adminDisable.status}）`);
    const disabledRow = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_enabled");
    ok(disabledRow?.value === "0", "管理员关闭开关已落库");
    const adminEnable = await fetch(`${base}/api/app/update/enabled`, {
      method: "PUT",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    ok(adminEnable.status === 200, "管理员重新打开自动检查");
  }

  // 检查一次：比本机新 → 发现新版本，并落库
  const nextVersion = bumpPatch(installedVersion.version!);
  releaseMode = { status: 200, body: releasePayload(`v${nextVersion}`), delayMs: 0 };
  const hitsBefore = releaseHits;
  service.resetUpdateCheckRuntime();
  const first = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const firstBody = await first.json() as { ok: boolean; enabled: boolean; status: { state: string; latestVersion: string | null; checkedAt: string | null }; installed: { version: string | null } };
  ok(first.status === 200 && firstBody.status.state === "available", `最新发布比本机新时判为发现新版本（${firstBody.status.state}）`);
  ok(firstBody.status.latestVersion === nextVersion, "返回的最新版本号与发布服务器一致");
  ok(firstBody.enabled === true, "开关状态随本次读取一起返回");
  ok(releaseHits === hitsBefore + 1, "一次请求只联网一次");
  ok(String(lastReleaseRequest?.method) === "GET", "对发布服务器只读");
  ok(String(lastReleaseRequest?.headers["user-agent"]).includes("Project-X-update-check"), "带 GitHub REST 要求的 User-Agent");
  ok(first.headers.get("cache-control") === "no-store", "更新状态响应不被缓存");

  const storedRow = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_last_result");
  ok(Boolean(storedRow?.value), "检查结论落库（重启后仍能看到上次结果）");
  ok(JSON.parse(storedRow!.value).latestVersion === nextVersion, "落库内容与接口返回同一结论");

  // 全局设置页保存时整份回写草稿：更新检查自有的键不能混进这份读取结果，
  // 否则页面打开期间别的标签页/定时检查改过的开关与结论会被旧快照盖回去。
  const settingsPage = await fetch(`${base}/api/system-settings`, { headers: adminHeaders });
  const settingsPageBody = await settingsPage.json() as { data: Record<string, string> };
  ok(!Object.hasOwn(settingsPageBody.data, "update_check_enabled")
    && !Object.hasOwn(settingsPageBody.data, "update_check_last_result"),
  "全局设置读取不返回更新检查自有的开关与结论");
  ok(settingsPageBody.data.auto_unpublish_on_score_change !== undefined, "全局设置读取仍返回页面自身的设置项");
  const firstJson = JSON.stringify(firstBody);
  ok(!firstJson.includes("127.0.0.1") && !firstJson.includes(String(releasePort)), "响应里不含检查目标的地址与端口（换成泄露真实主机名的字段这条就会红）");
  // 盘符写法只认 `X:\`：写成 [A-Za-z]:[\\/] 会把 https:// 里的 s:// 也算成路径，假红。
  ok(!firstJson.includes(tmpDir) && !/[A-Za-z]:\\/.test(firstJson), "响应不含本机目录与盘符路径");
  ok(!firstJson.includes(releaseUrl), "不回传配置的发布指针原值");

  // 连点限流：管理接口不该变成刷 GitHub 的按钮
  const hitsAfterFirst = releaseHits;
  const spam = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const spamBody = await spam.json() as { ok: boolean; throttled?: boolean; retryAfterSeconds?: number; message?: string };
  ok(spam.status === 429 && spamBody.throttled === true, `短时间重复触发被限流（${spam.status}）`);
  ok(Number(spamBody.retryAfterSeconds) > 0, "限流响应给出还需等待的秒数");
  ok(releaseHits === hitsAfterFirst, "被限流的那次没有联网");

  // 时钟被 NTP/手动校正往回拨：lastAttemptAt 落在未来时 elapsed 为负，不能继续按
  // 「刚查过」把管理员锁在限流里；负值应当视为节流已过期。
  {
    service.resetUpdateCheckRuntime();
    releaseMode = { status: 200, body: releasePayload(`v${nextVersion}`), delayMs: 0 };
    const beforeRollback = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    ok(beforeRollback.status === 200, "时钟回拨用例：先完成一次正常检查");
    const realNow = Date.now;
    try {
      Date.now = () => realNow() - 10 * 60 * 1000;
      const afterRollback = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
      const afterRollbackBody = await afterRollback.json() as { checkedNow?: boolean };
      ok(afterRollback.status === 200 && afterRollbackBody.checkedNow === true, `时钟回拨后不被误限流（${afterRollback.status}）`);
    } finally {
      Date.now = realNow;
    }
  }

  // 已是最新 / 主干超前
  service.resetUpdateCheckRuntime();
  releaseMode = { status: 200, body: releasePayload(`v${installedVersion.version}`), delayMs: 0 };
  const same = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const sameBody = await same.json() as { status: { state: string } };
  ok(sameBody.status.state === "current", "本机版本不小于最新发布时判为已是最新");
  service.resetUpdateCheckRuntime();
  releaseMode = { status: 200, body: releasePayload(`v0.1.0`), delayMs: 0 };
  const behindRelease = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const behindBody = await behindRelease.json() as { status: { state: string } };
  ok(behindBody.status.state === "current", "发布版本比本机旧时同样判为已是最新，不提示降级");

  // 来源不认识
  service.resetUpdateCheckRuntime();
  releaseMode = { status: 200, body: "<html>不是 JSON</html>", delayMs: 0 };
  const garbage = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const garbageBody = await garbage.json() as { status: { state: string; reason: string | null } };
  ok(garbageBody.status.state === "unavailable" && Boolean(garbageBody.status.reason), "返回不是认识的 JSON 时给出「无法确定」与原因");
  service.resetUpdateCheckRuntime();
  releaseMode = { status: 403, body: '{"message":"rate limited"}', delayMs: 0 };
  const rejected = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
  const rejectedBody = await rejected.json() as { status: { reason: string | null } };
  ok(String(rejectedBody.status.reason).includes("未被接受"), "被限流/拒绝时说明「发布页返回未被接受」");
  ok(rejected.status === 200, "联网失败本身不是接口失败：仍返回 200 + 带原因的结论");

  // ── 5. 定时闸门 ────────────────────────────────────────
  section("定时任务的联网闸门");
  {
    // 开关关闭：一次都不许联网
    const disableReal = await fetch(`${base}/api/system-settings`, {
      method: "PUT",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ settings: { update_check_enabled: "0" } }),
    });
    ok(disableReal.status === 200, "管理员可关闭自动检查");

    /**
     * 把落库结论的检查时刻改到间隔之外。
     * 不做这一步的话「没联网」可能只是被新鲜度闸门拦住的，测不到开关这道闸门本身。
     */
    async function makeResultStale(): Promise<void> {
      const stored = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_last_result");
      const record = JSON.parse(stored!.value);
      record.checkedAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
      await getMysqlDb().run("UPDATE system_settings SET value = ? WHERE `key` = ?", JSON.stringify(record), "update_check_last_result");
    }

    releaseMode = { status: 200, body: releasePayload(`v${nextVersion}`), delayMs: 0 };

    await makeResultStale();
    let hits = releaseHits;
    let gate = await service.runScheduledCheck();
    ok(gate.ran === false && releaseHits === hits, "开关关闭时定时任务一次网都不联（结论已过期也不联）");

    await fetch(`${base}/api/system-settings`, {
      method: "PUT",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ settings: { update_check_enabled: "1" } }),
    });
    hits = releaseHits;
    gate = await service.runScheduledCheck();
    ok(gate.ran === true && releaseHits === hits + 1, "开关打开且结论过期时定时任务真的联网重查");

    // 上一行刚查完，结论现在是新的：这道闸门拦住的是「进程一重启就打外网」
    hits = releaseHits;
    gate = await service.runScheduledCheck();
    ok(gate.ran === false && releaseHits === hits, "上一次结论还在有效期内时不重复联网（服务频繁重启不会变成反复打外网）");

    /** 覆写落库结论的状态与检查时刻，用来单独演失败退避窗口。 */
    async function overwriteStored(over: Record<string, unknown>): Promise<void> {
      const row = await getMysqlDb().get<{ value: string }>("SELECT value FROM system_settings WHERE `key` = ?", "update_check_last_result");
      await getMysqlDb().run("UPDATE system_settings SET value = ? WHERE `key` = ?", JSON.stringify({ ...JSON.parse(row!.value), ...over }), "update_check_last_result");
    }

    // 失败结论的退避窗口比正常节奏短：内网恢复后不该再白等 12 小时
    await overwriteStored({ state: "unavailable", reason: "无法连接发布页（网络不通或被拦截)", checkedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() });
    hits = releaseHits;
    gate = await service.runScheduledCheck();
    ok(gate.ran === true && releaseHits === hits + 1, "上次是失败结论且已过退避窗口时重查（网络恢复不用等满 12 小时）");
    hits = releaseHits;
    gate = await service.runScheduledCheck();
    ok(gate.ran === false && releaseHits === hits, "刚失败时仍受退避窗口保护，不会每 5 分钟重试一次");

    // 时钟被 NTP 往回调：结论时刻落在未来，年龄变负不能让它永久停在「有效期内」
    await overwriteStored({ checkedAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString() });
    hits = releaseHits;
    gate = await service.runScheduledCheck();
    ok(gate.ran === true && releaseHits === hits + 1, "检查时刻落在未来（时钟回拨）时按过期重查，不会永久免检");

    // 脏数据不能把心跳打死：读不懂就当没有结论，重查一次
    await getMysqlDb().run("UPDATE system_settings SET value = ? WHERE `key` = ?", "{不是JSON", "update_check_last_result");
    let threw = false;
    let dirtyGate: { ran: boolean } | null = null;
    try {
      dirtyGate = await service.runScheduledCheck();
    } catch {
      threw = true;
    }
    hits = releaseHits;
    ok(threw === false, "库里躺着脏 JSON 时定时任务不抛异常（服务不该因为一次脏写入而退出）");
    ok(dirtyGate?.ran === true, "脏记录按「没有结论」处理并重新查询，而不是让心跳从此停摆");
  }

  // 无响应与超时
  section("网络异常与超时");
  {
    // 指向一个没人监听的端口来模拟出不去，而不是关掉假发布服务器：
    // 后面的跳转、体积、并发用例还要用它。
    service.resetUpdateCheckRuntime();
    process.env.PROJECTX_LATEST_RELEASE_URL = "http://127.0.0.1:1/releases/latest";
    const dead = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const deadBody = await dead.json() as { status: { state: string; reason: string | null } };
    ok(deadBody.status.state === "unavailable", "发布服务器不可达时判为无法确定");
    ok(String(deadBody.status.reason).includes("网络") || String(deadBody.status.reason).includes("超时"), `给出可理解的失败原因：${deadBody.status.reason}`);
    ok(!String(deadBody.status.reason).includes(String(releasePort)), "失败原因里不带端口与地址");
    process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;

    // 超时：服务端挂起超过 8 秒，客户端必须自己收口，不能把检查请求吊死
    const slow = await startReleaseServerWithDelay();
    service.resetUpdateCheckRuntime();
    process.env.PROJECTX_LATEST_RELEASE_URL = slow.url;
    const startedAt = Date.now();
    const timedOut = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const timedBody = await timedOut.json() as { status: { state: string; reason: string | null } };
    const elapsed = Date.now() - startedAt;
    ok(timedBody.status.state === "unavailable" && String(timedBody.status.reason).includes("超时"), `挂起超时后落到「检查发布页超时」（用时 ${elapsed}ms）`);
    ok(elapsed < 30_000, "超时在有限时间内收口，不无限等待");
    await closeServer(slow.server);

    // 响应头先到、响应体卡住：流式读体阶段命中超时同样归为「检查发布页超时」，不是「网络不通」。
    const stalled = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"tag_name":');
    });
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
    const stalledPort = (stalled.address() as { port: number }).port;
    process.env.PROJECTX_LATEST_RELEASE_URL = `http://127.0.0.1:${stalledPort}/releases/latest`;
    service.resetUpdateCheckRuntime();
    const stalledStarted = Date.now();
    const stalledCheck = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const stalledBody = await stalledCheck.json() as { status: { state: string; reason: string | null } };
    ok(stalledBody.status.state === "unavailable" && String(stalledBody.status.reason).includes("超时"),
      `响应体读到一半超时也归类为「检查发布页超时」（用时 ${Date.now() - stalledStarted}ms）`);
    stalled.closeAllConnections?.();
    await closeServer(stalled);
    process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;
  }

  // 指针被指到不可用的地址：宁可说没配置，也不能拿 file:// 去读盘
  section("目标地址的约束");
  {
    service.resetUpdateCheckRuntime();
    process.env.PROJECTX_LATEST_RELEASE_URL = "file:///C:/Windows/win.ini";
    const fileUrlCheck = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const fileUrlBody = await fileUrlCheck.json() as { status: { state: string; reason: string | null } };
    ok(fileUrlBody.status.state === "unavailable" && String(fileUrlBody.status.reason).includes("http"), "非 http/https 的检查目标被拒，不去读本地文件");

    service.resetUpdateCheckRuntime();
    process.env.PROJECTX_LATEST_RELEASE_URL = "https://example.invalid/x";
    const unreachable = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const unreachableBody = await unreachable.json() as { status: { state: string } };
    ok(unreachableBody.status.state === "unavailable", "指向不存在的主机时同样落到「无法确定」而不是报错");
    delete process.env.PROJECTX_LATEST_RELEASE_URL;

    // 未配置指针时回到本仓库的发布页常量
    service.resetUpdateCheckRuntime();
    const defaultTarget = await fetch(`${base}/api/app/update/status`, { headers: adminHeaders });
    ok(defaultTarget.status === 200, "读取口在指针缺失时仍可用");

    // 这一组用例都要指回假发布服务器：上面刚把指针删掉，不指回来就会打到真实 GitHub。
    process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;
    // 跨源跳转：跟着走可以，但落在别的 origin 上的回答不能当成本仓库的发布
    let decoyHits = 0;
    const decoy = createServer((_req, res) => {
      decoyHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(releasePayload("v99.0.0"));
    });
    await new Promise<void>((resolve) => decoy.listen(0, "127.0.0.1", resolve));
    const decoyPort = (decoy.address() as { port: number }).port;
    releaseMode = { status: 302, body: "", delayMs: 0, location: `http://127.0.0.1:${decoyPort}/` };
    service.resetUpdateCheckRuntime();
    const redirected = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const redirectedBody = await redirected.json() as { status: { state: string; latestVersion: string | null; reason: string | null } };
    ok(redirectedBody.status.state === "unavailable", "配置来源把自己转到别处时判为「无法确定」");
    ok(redirectedBody.status.latestVersion !== "99.0.0", "别台服务给版本号不会被采信");
    ok(String(redirectedBody.status.reason).includes("未被接受"), `跳转给出的原因是「未被接受」而不是网络错：${redirectedBody.status.reason}`);

    // 同源跳转（例如补斜杠之类规范化）不该被误杀，否则真实部署会常年报「查不到」
    const sameOrigin = createServer((req, res) => {
      if (req.url === "/redirect-target") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(releasePayload(`v${nextVersion}`));
        return;
      }
      res.writeHead(302, { location: "/redirect-target" });
      res.end();
    });
    await new Promise<void>((resolve) => sameOrigin.listen(0, "127.0.0.1", resolve));
    const samePort = (sameOrigin.address() as { port: number }).port;
    process.env.PROJECTX_LATEST_RELEASE_URL = `http://127.0.0.1:${samePort}/from`;
    service.resetUpdateCheckRuntime();
    const viaSame = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const viaSameBody = await viaSame.json() as { status: { state: string; latestVersion: string | null } };
    ok(viaSameBody.status.state === "available" && viaSameBody.status.latestVersion === nextVersion, "同一个来源内部的跳转仍然采信");
    await closeServer(sameOrigin);
    ok(decoyHits === 0, "跨域目标在请求发出前就被拒绝，收到 0 次请求");

    // 跨域后再跳回原站：第一跳跨域即拒绝，同样不能先请求中转目标。
    process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;
    let roundTripHits = 0;
    const roundTripDecoy = createServer((_req, res) => {
      roundTripHits += 1;
      res.writeHead(302, { location: releaseUrl });
      res.end();
    });
    await new Promise<void>((resolve) => roundTripDecoy.listen(0, "127.0.0.1", resolve));
    const roundTripPort = (roundTripDecoy.address() as { port: number }).port;
    releaseMode = { status: 302, body: "", delayMs: 0, location: `http://127.0.0.1:${roundTripPort}/bounce` };
    service.resetUpdateCheckRuntime();
    const bounced = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const bouncedBody = await bounced.json() as { status: { state: string; reason: string | null } };
    ok(bouncedBody.status.state === "unavailable" && String(bouncedBody.status.reason).includes("未被接受"),
      "跨域后再跳回原站同样按未被接受处理");
    ok(roundTripHits === 0, "跨域中转目标收到 0 次请求");
    await closeServer(roundTripDecoy);
    await closeServer(decoy);
    process.env.PROJECTX_LATEST_RELEASE_URL = releaseUrl;
    releaseMode = { status: 200, body: "{}", delayMs: 0 };

    // 上限按解码后的实际字节算：gzip 时 content-length 是压缩后的大小，不能拿它当唯一依据
    service.resetUpdateCheckRuntime();
    releaseMode = { status: 200, body: JSON.stringify({ tag_name: `v${nextVersion}`, blob: "x".repeat(300 * 1024) }), delayMs: 0 };
    const huge = await fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders });
    const hugeBody = await huge.json() as { status: { state: string; reason: string | null } };
    ok(hugeBody.status.state === "unavailable" && String(hugeBody.status.reason).includes("过大"), `超出上限按实际内容判定：${hugeBody.status.reason}`);

    // 并发共用同一次联网
    service.resetUpdateCheckRuntime();
    releaseMode = { status: 200, body: releasePayload(`v${nextVersion}`), delayMs: 120 };
    const hitsBeforeBurst = releaseHits;
    const burst = await Promise.all([
      fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders }),
      fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders }),
      fetch(`${base}/api/app/update/check`, { method: "POST", headers: adminHeaders }),
    ]);
    const burstStatuses = await Promise.all(burst.map((r) => r.json() as Promise<{ status?: { state: string } }>));
    const burstHits = releaseHits - hitsBeforeBurst;
    ok(burstHits === 1, `同时到达的多次触发只联网一次（实际 ${burstHits} 次）`);
    ok(burstStatuses.every((b) => b.status?.state === "available"), "并发请求拿回的是同一个结论");
  }

  process.chdir(originalCwd);
  await closeDatabase();
} finally {
  if (appServer) await closeServer(appServer);
  try {
    await closeServer(releaseServer);
  } catch {
    // 已经关过一次
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    // Windows 上目录被占用时，清理失败不该顶掉真正的失败原因与汇总行。
    console.error("[cleanup] 临时目录未删除:", (error as Error).message, tmpDir);
  }
}

/** 本机版本 +1 个修订号；用例用它构造「比本机新」的发布，不写死具体版本。 */
function bumpPatch(version: string): string {
  const parts = parseVersion(version);
  if (!parts) throw new Error(`测试用的本机版本不可解析: ${version}`);
  return `${parts.major}.${parts.minor}.${parts.patch + 1}`;
}

async function startReleaseServerWithDelay(): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    releaseHits += 1;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(releasePayload("v99.0.0"));
    }, 20_000);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}/slow` };
}

console.log(`\n更新检查逻辑与接口: ${results.length} 通过 / ${failures} 失败`);
process.exit(failures > 0 ? 1 : 0);
