/**
 * 把本仓库打包成 tarball 并装进 DSH profile。
 *
 * 用法：
 *   node scripts/install-into-profile.mjs                 # 默认 desktop profile
 *   node scripts/install-into-profile.mjs --dry-run       # 只看打算改什么，不写文件
 *   node scripts/install-into-profile.mjs <profileDir>
 *
 * 为什么用 file:<tarball> 而不是 link:（沿用 dsh-workbuddy-connect 分支 2026-10-29 的踩坑结论）：
 *   link: 只是把 node_modules/<pkg> 指向本仓库，Node 解析包内裸导入时会从**真实路径**逐级上溯，
 *   命中不到 profile 的 @deepseek-ai 树，宿主会静默跳过该 bundle（路由 404、日志无报错）。
 *   本插件的 host 半边目前只 import node 内置模块，link: 侥幸可用；但为与另一分支保持同一套
 *   安装方式、且给将来引入宿主包留余地，这里统一走 tarball。
 *
 * 为什么用**外科式文本替换**而不是 JSON.parse / JSON.stringify 往返（2026-12-02，与
 * dsh-workbuddy-connect 同步）：往返对当前 profile 的键值/键序不构成破坏（实测逐字节相同），
 * 但 `//` 注释会被吃掉、人工排版会被整体重排。这里只碰两处：那一个依赖值的引号内文本、
 * bundles 缺包名时插一行。写盘前自检：除这两处外其余键值与 bundles 集合必须与原文一致，
 * 否则放弃写入。
 *
 * 做的事：
 *   1. 只把 dependencies[<PKG>] 的值改成 file:<tgz 绝对路径>（依赖必须已声明）
 *   2. dsh.profile.bundles 里**只**补一行包名（缺才补；不是 insert id `buddy-checkin`）
 *   3. 备份 <profile>/package.json 与 pnpm-lock.yaml（带时间戳）
 *   4. pnpm pack 出 tgz 到 dist/ —— 注意本仓库 `.gitignore` **忽略 dist/**（打包产物不入库），
 *      与 dsh-workbuddy-connect 分支相反：那边提交 dist/ 是因为 profile 长期指向 file: tarball。
 *      本仓库的 profile 现在走 npm 版本号，只有显式跑本脚本时才需要 dist/。
 *   5. 用宿主自带 pnpm 在 profile 目录 install
 *   6. 跑一遍静态体检
 *
 * 注意：本脚本装的是**本地 file: tarball**。若 profile 当前用的是 `github:<o>/<r>`
 * 云端源，跑完会切成本地安装；只想更新云端源请用
 * `pnpm update <PKG> --dir <profile>`，别跑本脚本。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const PKG = "dsh-buddy-checkin";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const explicit = args.find((value) => !value.startsWith("--"));

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const profileDir = path.resolve(explicit || path.join(dshHome, "profiles", "desktop"));
const pkgPath = path.join(profileDir, "package.json");
const lockPath = path.join(profileDir, "pnpm-lock.yaml");

if (!fs.existsSync(pkgPath)) {
  console.error(`✗ 找不到 ${pkgPath}`);
  process.exit(2);
}

// 宿主自带的 runtime 目录（不同 DSH 版本布局不同，按顺序探测；都没有再走 PATH）。
const harnessDir = process.env.DSH_HARNESS_DIR || "D:\\DeepSeek Harness";
const pnpmCandidates = [
  path.join(harnessDir, "resources", "runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.cjs"),
  path.join(harnessDir, "resources", "runtime", "pnpm", "bin", "pnpm.cjs"),
  path.join(process.env.APPDATA || "", "npm", "node_modules", "pnpm", "bin", "pnpm.cjs"),
];
const pnpm = pnpmCandidates.find((candidate) => candidate && fs.existsSync(candidate));

function runPnpm(argv, options = {}) {
  if (pnpm) return spawnSync(process.execPath, [pnpm, ...argv], { stdio: "inherit", ...options });
  return spawnSync("pnpm", argv, { stdio: "inherit", shell: true, ...options });
}

const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const distDir = path.join(repoRoot, "dist");
const tgzPath = path.join(distDir, `${PKG}-${manifest.version}.tgz`);
const fileSpec = "file:" + tgzPath.replace(/\\/g, "/");

console.log(`repo         : ${repoRoot}`);
console.log(`package      : ${PKG}@${manifest.version}`);
console.log(`profile      : ${profileDir}`);
console.log(`tarball      : ${tgzPath}`);
console.log(`pnpm         : ${pnpm ?? "(PATH 里的 pnpm)"}`);
console.log(`mode         : ${dryRun ? "dry-run" : "apply"}`);

/* ------------------------------------------------------------------ *
 * 外科式文本编辑：只替换那一个依赖的值 / 只插 bundles 一行
 * ------------------------------------------------------------------ */

/** 找到 `"<key>":` 在文本里的位置，返回冒号下标；找不到返回 -1。 */
function findProperty(text, key) {
  const re = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
  const m = re.exec(text);
  return m ? m.index + m[0].length - 1 : -1;
}

/** 从冒号位置往后读一个 JSON 字符串值，返回其内容与起止下标。 */
function readStringValue(text, colonIdx) {
  let i = colonIdx + 1;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '"') return null;
  const start = i;
  i++;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === '"') return { value: JSON.parse(text.slice(start, i + 1)), start, end: i + 1 };
    i++;
  }
  return null;
}

const original = fs.readFileSync(pkgPath, "utf8");
let next = original;
const report = [];

// 1) dependencies[PKG] 的值
if (findProperty(original, "dependencies") < 0) {
  console.error("✗ profile/package.json 里没有 dependencies");
  process.exit(2);
}
const pkgColon = findProperty(original, PKG);
const pkgVal = pkgColon < 0 ? null : readStringValue(original, pkgColon);
let declaredSpec;
if (!pkgVal) {
  console.error(`✗ 找不到 dependencies["${PKG}"]：本脚本只更新已声明的依赖，不负责首次添加。`);
  console.error(`  先手动加上 "${PKG}": "" 再跑。`);
  process.exit(2);
}
declaredSpec = pkgVal.value;
if (declaredSpec !== fileSpec) {
  next = next.slice(0, pkgVal.start) + JSON.stringify(fileSpec) + next.slice(pkgVal.end);
  report.push(`dependencies["${PKG}"]: ${JSON.stringify(declaredSpec)} -> ${JSON.stringify(fileSpec)}`);
} else {
  report.push(`dependencies["${PKG}"]: 已是 ${JSON.stringify(fileSpec)}（不变）`);
}

// 2) dsh.profile.bundles 里补一行包名（缺才补，不动其它行）
const originalBundles = JSON.parse(original)?.dsh?.profile?.bundles;
if (!Array.isArray(originalBundles)) {
  console.error("✗ profile/package.json 里没有 dsh.profile.bundles 数组");
  process.exit(2);
}
if (!originalBundles.includes(PKG)) {
  const bundlesIdx = findProperty(next, "bundles");
  const arrStart = next.indexOf("[", bundlesIdx);
  const arrEnd = next.indexOf("]", arrStart);
  if (arrStart < 0 || arrEnd < 0) {
    console.error("✗ 解析 bundles 数组失败");
    process.exit(2);
  }
  const body = next.slice(arrStart + 1, arrEnd);
  // 每一项本身已带引号（"a","b"），别再用 JSON.stringify 套一层
  const items = body.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.some((s) => !/^"[^"]*"$/.test(s))) {
    console.error("✗ bundles 里有非字符串项，拒绝自动插入，请手动补一项。");
    process.exit(2);
  }
  items.push(JSON.stringify(PKG));
  next = next.slice(0, arrStart + 1) + `\n        ${items.join(",\n        ")}\n      ` + next.slice(arrEnd);
  report.push(`dsh.profile.bundles: 补入 "${PKG}"`);
} else {
  report.push(`dsh.profile.bundles: 已含 "${PKG}"（不变）`);
}

// 3) 自检：除了这两处，其余键值必须完全一致
let parsedNext;
try {
  parsedNext = JSON.parse(next);
} catch (e) {
  console.error(`✗ 改完的 package.json 不是合法 JSON：${e.message}`);
  process.exit(1);
}
const before = JSON.parse(original);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const key of Object.keys(before)) {
  if (key === "dependencies" || key === "dsh") continue;
  if (!same(before[key], parsedNext[key])) {
    console.error(`✗ 自检失败：键 "${key}" 被意外改动，放弃写入。`);
    process.exit(1);
  }
}
for (const [k, v] of Object.entries(before.dependencies || {})) {
  if (k === PKG) continue;
  if (!same(v, parsedNext.dependencies?.[k])) {
    console.error(`✗ 自检失败：其它依赖 "${k}" 被意外改动，放弃写入。`);
    process.exit(1);
  }
}
const expectedBundles = originalBundles.includes(PKG) ? [...originalBundles] : [...originalBundles, PKG];
if (!same([...expectedBundles].sort(), [...parsedNext.dsh.profile.bundles].sort())) {
  console.error("✗ 自检失败：bundles 除了新增一项外还发生了变化，放弃写入。");
  console.error(`  原: ${originalBundles.join(", ")}`);
  console.error(`  新: ${parsedNext.dsh.profile.bundles.join(", ")}`);
  process.exit(1);
}
console.log("✓ 自检通过：只改了目标依赖值与 bundles 一项");
for (const line of report) console.log(`  ${line}`);

if (dryRun) {
  console.log("--dry-run：不打包、不写文件、不 install。");
  process.exit(0);
}

// 4) 写回（有改动才写，写前备份）
if (next === original) {
  console.log("✓ package.json 无需改动");
} else {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.copyFileSync(pkgPath, path.join(profileDir, `package.json.bak-install-${stamp}`));
  if (fs.existsSync(lockPath)) fs.copyFileSync(lockPath, path.join(profileDir, `pnpm-lock.yaml.bak-install-${stamp}`));
  fs.writeFileSync(pkgPath, next, "utf8");
  console.log(`✓ package.json 已写入（备份 .bak-install-${stamp}）`);
}

// 5) 打包（dist/ 里同名旧 tgz 先清掉，避免 pack 出陈旧产物）
fs.mkdirSync(distDir, { recursive: true });
for (const f of fs.readdirSync(distDir)) if (f.endsWith(".tgz")) fs.rmSync(path.join(distDir, f));
const pack = runPnpm(["pack", "--pack-destination", distDir], { cwd: repoRoot, stdio: "inherit" });
if (pack.status !== 0 || !fs.existsSync(tgzPath)) {
  console.error(`✗ pnpm pack 失败或产物不在预期路径（exit=${pack.status}）`);
  console.error("  profile/package.json 已指向 file: tarball，现在缺文件，先修好打包再 install。");
  process.exit(1);
}
console.log(`✓ packed ${(fs.statSync(tgzPath).size / 1024).toFixed(0)} KiB`);

// 6) 安装 + 静态体检
const install = runPnpm(["install"], { cwd: profileDir, stdio: "inherit" });
if (install.status !== 0) {
  console.error(`✗ pnpm install 失败（exit=${install.status}）`);
  console.error(`  回滚：dependencies["${PKG}"] 改回 ${JSON.stringify(declaredSpec)}，再 pnpm install`);
  process.exit(1);
}

const verify = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "verify-import.mjs"), profileDir], {
  stdio: "inherit",
});
if (verify.status !== 0) {
  console.error("✗ 静态体检未通过，先别重启，按上面报错排查。");
  process.exit(1);
}

console.log("");
console.log("下一步：**重启 DSH 桌面端**。宿主按模块路径缓存已加载的插件，");
console.log("热重载只重组配置树，换不掉已经判 rejected 的那个插件行。重启后复查：");
console.log("  GET http://127.0.0.1:<web端口>/buddy-checkin/status  → 200 且有 status 字段");
