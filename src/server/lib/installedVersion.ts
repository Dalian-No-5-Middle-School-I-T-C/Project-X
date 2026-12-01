/**
 * 本机运行版本（Issue #321 的比对基准）。
 *
 * 「这台实例是哪个版本」有两条来路，各有各自失效的场景：
 *  - `dist/server/build-info.json` 的 `version`：出包时写死，随安装包与服务端包一起走，
 *    打包部署读它最准。源码直跑时它落在 `src/server/lib/` 旁边（不存在），
 *    按 buildInfo 的既有口径判为「本次运行没有构建信息」，不会拿上一次构建的残留顶替。
 *  - `package.json` 的 `version`：源码直跑时就是当前检出的版本。打包后能不能读到要看目录层次，
 *    Electron 壳在启动时把 cwd 切到 userData（`electron/main.cjs` 的 `configureAppIdentity`），
 *    所以按 cwd 找会落空，必须留一条从模块自身目录往上走的候选。
 *
 * 取第一个读得到的，并说明来源：界面上「本机版本」旁边给出依据，管理员能判断这个数字是从哪来的。
 * 两条都拿不到时返回 `null`，调用方据此判「无法确定」，不得退回 `0.0.0` 假装是版本号。
 */
import path from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readBuildInfo } from "./buildInfo";
import { isVersionComparable } from "../../shared/updateCheck";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** package.json 只有几百字节；超出上限说明指针被指到别处，按不可信内容忽略。 */
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

export type InstalledVersion = {
  /** 可比较的版本号；判不出来为 null。 */
  version: string | null;
  /** 依据来源，界面据此说明这个数字从哪读来；没有依据为 null。 */
  source: "build-info" | "package.json" | null;
  /** 取不到版本时的原因，只带文件名与类别，不回传目录。 */
  reason: string | null;
};

/**
 * 从模块自身目录按**已知部署布局**取应用自己的 package.json。
 *
 * 这里刻意只列三层候选、不做无限向上遍历：向上走六级迟早会撞进 `node_modules`，
 * 读到某个依赖自己的 package.json，把依赖版本号当成「本机版本」拿去和最新发布比，
 * 结论会安静地错（扫描端显示「有新版本 v2.7.2」，而它本来就是 2.7.2）。
 * 三种布局各自命中的层数是固定的：
 *  - 源码直跑 `src/server/lib/` → 上三级是仓库根。
 *  - 打包 `dist/server/`（Ubuntu 包与 Electron asar 同理）→ 上两级是应用根。
 *  - `cwd`：`npm run dev` 与工作目录就是根目录的部署。Electron 壳启动时会 chdir 到 userData，
 *    那条路读不到就正常落到上面的 `dist/server` 候选。
 */
function fromPackageJson(startDir: string): string | null {
  const candidates = [
    path.resolve(startDir, "..", "..", "package.json"),
    path.resolve(startDir, "..", "..", "..", "package.json"),
    path.join(process.cwd(), "package.json"),
  ];
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      if (statSync(file).size > MAX_PACKAGE_JSON_BYTES) continue;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && isVersionComparable(parsed.version)) return parsed.version;
    } catch {
      // 这一处读不动就继续试下一个候选；最后统一说明「取不到」，不在这里猜原因。
    }
  }
  return null;
}

export function readInstalledVersion(options: { moduleDir?: string } = {}): InstalledVersion {
  const build = readBuildInfo();
  if (build.info && isVersionComparable(build.info.version)) {
    return { version: build.info.version, source: "build-info", reason: null };
  }
  const fromManifest = fromPackageJson(options.moduleDir ?? __dirname);
  if (fromManifest) return { version: fromManifest, source: "package.json", reason: null };
  return {
    version: null,
    source: null,
    reason: build.info ? "构建信息里的版本号格式不认识" : "取不到 package.json，且本次运行没有构建信息",
  };
}
