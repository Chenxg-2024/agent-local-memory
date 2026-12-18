// 跨宿主 skill 管理：列出、安装、优先级、停用/启用、两级索引。
// 只做文件操作；不执行 skill 内容。
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  copyFileSync,
  cpSync,
  rmSync,
} from "node:fs";
import { join, basename, dirname, relative, sep, resolve } from "node:path";
import { homedir } from "node:os";

// 1.4.3 GUI：按名称/描述做一次轻量分类；可被 frontmatter 的 category 覆盖。
export function guessCategory(name, description) {
  const t = String(name || "") + " " + String(description || "");
  const has = (...ws) => ws.some((w) => t.toLowerCase().includes(String(w).toLowerCase()));
  if (has("browser", "浏览器", "网页", "playwright", "crawl", "爬虫", "selenium", "抓取")) return "网页操作";
  if (has("memory", "记忆", "蒸馏", "distill", "compress", "压缩", "journal", "日志", "recap", "总结")) return "记忆与蒸馏";
  if (has("skill", "技能", "自进化", "提示词", "prompt", "caveman", "brainstorm", "复盘")) return "自进化";
  if (has("ppt", "幻灯", "文档", "写作", "公文", "图文", "docx", "excel", "表格", "报告", "海报")) return "内容生成";
  if (has("分析", "咨询", "调研", "research", "股票", "财经", "医药", "数据", "report")) return "咨询分析";
  if (has("guard", "安全", "审计", "review", "debug", "调试", "test", "测试", "部署", "deploy")) return "工程安全";
  return "通用";
}

// 优先级分层：P0 铁律/底层规则，P1 流程准则，P2 通用工具，P3-P8 领域，P9 长尾。
// 实际优先级还会结合“使用次数”和宿主覆盖数上调（见 gui-server 的 effectivePriority）。
export function basePriority(name, description, category) {
  const n = String(name || "").toLowerCase();
  const blob = n + " " + String(description || "").toLowerCase();
  const hit = (list) => list.some((k) => n === k || n.startsWith(k + "-") || n.endsWith("-" + k));
  if (hit(["guard-safe", "local-memory", "agent-local-memory-journal", "using-superpowers", "iron-rule"]) || /铁律|底线|安全策略/.test(blob)) return 0;
  if (
    hit([
      "brainstorming",
      "systematic-debugging",
      "test-driven-development",
      "verification-before-completion",
      "writing-plans",
      "executing-plans",
      "requesting-code-review",
      "receiving-code-review",
      "subagent-driven-development",
      "dispatching-parallel-agents",
      "finishing-a-development-branch",
      "using-git-worktrees",
      "writing-skills",
      "diagnosing-superpowers",
    ])
  ) {
    return 1;
  }
  if (hit(["cavecrew", "caveman", "opencode"])) return 2;
  if (category === "记忆与蒸馏" || category === "自进化") return 3;
  if (category === "工程安全") return 1;
  if (category === "内容生成") return 4;
  if (category === "咨询分析") return 5;
  if (category === "网页操作") return 6;
  if (category === "通用") return 7;
  return 8;
}

function projectSkillDirs(projects = []) {
  const out = [];
  const subs = [
    [".opencode", "skills", "opencode"],
    [".claude", "skills", "claude"],
    [".codex", "skills", "codex"],
    [".pi", "skills", "pi"],
    [".workbuddy", "skills", "workbuddy"],
  ];
  for (const item of projects) {
    const path = typeof item === "string" ? item : item && item.path;
    if (!path) continue;
    const project = (item && item.name) || basename(path);
    for (const [d, s, host] of subs) {
      const root = join(path, d, s);
      if (existsSync(root)) out.push({ host, root, scope: "project", project, projectPath: path });
    }
  }
  return out;
}

const MAX_SCAN = 800;

function safeName(value, fallback = "skill") {
  const s = String(value || "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return s || fallback;
}

function loomySkillDirs(home) {
  const roots = [];
  // 1.5.7：临时 HomeRoot（测试/多实例）只查 home 下路径，不写真实公共 Loomy 目录。
  const isRealHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase();
  if (isRealHome) {
    const base = "C:\\Users\\Public\\Loomy";
    try {
      for (const e of readdirSync(base, { withFileTypes: true })) {
        if (e.isDirectory()) roots.push(join(base, e.name, "opencode", "skills"));
      }
    } catch {}
  }
  roots.push(join(home, ".local", "share", "loomy", "skills"));
  roots.push(join(home, ".config", "loomy-opencode", "skills"));
  return roots;
}

function safeDirs(home) {
  const list = [
    { host: "opencode", root: join(home, ".config", "opencode", "skills") },
    { host: "workbuddy", root: join(home, ".workbuddy", "skills") },
    { host: "codex", root: join(home, ".codex", "skills") },
    { host: "pi", root: join(home, ".pi", "agent", "skills") },
    { host: "hermes", root: join(home, ".hermes", "skills") },
    { host: "hermes", root: "/opt/data/skills" },
    ...loomySkillDirs(home).map((root) => ({ host: "loomy", root })),
  ];
  return list.filter((x) => existsSync(x.root));
}

function frontmatter(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { block: "", body: text, data: {} };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const v = kv[2].trim().replace(/^["']|["']$/g, "");
    if (v && v !== ">" && v !== "|") data[kv[1]] = v;
  }
  return { block: m[1], body: text.slice(m[0].length), data };
}

function walkSkillFiles(dir, depth = 4, out = []) {
  if (depth < 0 || out.length >= MAX_SCAN) return out;
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (n === "_index" || n === "node_modules") continue;
    const p = join(dir, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkSkillFiles(p, depth - 1, out);
    else if (n === "SKILL.md") out.push(p);
  }
  return out;
}

/** 全部 skill 根目录（全局 + 项目）。 */
export function skillRoots(options = {}) {
  const home = options.home || homedir();
  const globals = safeDirs(home).map((r) => ({ ...r, scope: r.scope || "global" }));
  const projects = projectSkillDirs(options.projects || []);
  const seen = new Set();
  return (options.roots || globals.concat(projects)).filter((r) => {
    const key = resolve(r.root).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 1.5.6 同步目标（只定位目录，不读取宿主已有 skill）。
 * scope=global：已存在的宿主全局目录；scope=project：指定项目下已存在的宿主目录。
 */
export function syncTargets({ home, projectPath, hosts, scope = "global" } = {}) {
  const roots =
    scope === "project"
      ? projectSkillDirs(projectPath ? [{ path: projectPath }] : [])
      : skillRoots({ home }).filter((r) => (r.scope || "global") === "global");
  const filtered = Array.isArray(hosts) && hosts.length ? roots.filter((r) => hosts.includes(r.host)) : roots;
  return filtered.map((r) => ({
    host: r.host,
    root: r.root,
    scope: r.scope || "global",
    project: r.project || "",
    projectPath: r.projectPath || "",
  }));
}

/** 列出所有宿主的 skill（全局 + 指定项目目录）。 */
export function listSkills(options = {}) {
  const roots = skillRoots(options);
  const out = [];
  for (const r of roots) {
    for (const file of walkSkillFiles(r.root)) {
      try {
        const text = readFileSync(file, "utf8");
        const fm = frontmatter(text);
        const dir = dirname(file);
        let parts = relative(r.root, dir).split(sep).filter(Boolean);
        if (parts[0] === "_archive") parts = parts.slice(1);
        const folderCategory = parts.length >= 2 ? parts[0] : "";
        const name = fm.data.name || basename(dir);
        // 分类取语义类型：frontmatter 的 category 优先，其次按名称/描述推断；
        // 目录名只当作组织方式（productivity/.system 等不算分类）。
        const declared = String(fm.data.category || "").trim();
        const nonSemantic = new Set(["default", ".system", "system", "productivity", "other", "uncategorized", "未分类", "skills"]);
        const category = declared && !nonSemantic.has(declared.toLowerCase()) ? declared : guessCategory(name, fm.data.description);
        out.push({
          host: r.host,
          name,
          description: fm.data.description || "",
          priority: Number(fm.data.priority) || 0,
          priorityLocked: String(fm.data.priority_locked || "") === "true",
          category,
          folderCategory: folderCategory || "未分类",
          scope: r.scope || "global",
          project: r.project || "",
          projectPath: r.projectPath || "",
          path: file,
          dir,
          root: r.root,
          archived: file.includes("_archive"),
        });
      } catch {
        // ignore unreadable skill
      }
    }
  }
  out.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
  // 默认只返回启用中的 skill（CLI 语义）；GUI 管理台需要看到停用项时传 includeArchived。
  return options.includeArchived ? out : out.filter((s) => !s.archived);
}

function pickSkill(s, sel) {
  if (!sel || typeof sel !== "object") return true;
  if (sel.scope && s.scope !== sel.scope) return false;
  if (sel.project !== undefined && String(s.project || "") !== String(sel.project || "")) return false;
  if (Array.isArray(sel.hosts) && sel.hosts.length && !sel.hosts.includes(s.host)) return false;
  return true;
}

/** 安装一个 skill 目录到指定宿主（默认全部已存在的宿主）。 */
export function installSkill(srcDir, options = {}) {
  const home = options.home || homedir();
  const roots = options.roots || safeDirs(home);
  const source = existsSync(join(srcDir, "SKILL.md")) ? join(srcDir, "SKILL.md") : "";
  if (!source) throw new Error("安装源缺少 SKILL.md: " + srcDir);
  const text = readFileSync(source, "utf8");
  const fm = frontmatter(text);
  const name = safeName(options.name || fm.data.name || basename(srcDir));
  const category = safeName(options.category || "productivity", "productivity");
  const targets = [];
  for (const r of roots) {
    if (Array.isArray(options.hosts) && options.hosts.indexOf(r.host) < 0) continue;
    const dir = join(r.root, category, name);
    mkdirSync(dir, { recursive: true });
    copyFileSync(source, join(dir, "SKILL.md"));
    targets.push(join(dir, "SKILL.md"));
  }
  return { name, category, targets };
}

/** 修改某 skill 的 priority（frontmatter）。 */
export function setPriority(name, value, options = {}) {
  const list = listSkills(options).filter((s) => s.name === name);
  if (!list.length) throw new Error("找不到 skill: " + name);
  const priority = Math.max(-100, Math.min(100, Math.round(Number(value) || 0)));
  for (const s of list) {
    let text = readFileSync(s.path, "utf8");
    if (/^priority:\s*.*$/m.test(text)) text = text.replace(/^priority:\s*.*$/m, "priority: " + priority);
    else text = text.replace(/^---\r?\n/, "---\npriority: " + priority + "\n");
    writeFileSync(s.path, text, "utf8");
  }
  return { name, priority, updated: list.length };
}

/** 停用 = 移出宿主扫描树（_archive），不是只改标记。 */
/** 评审 P2-10：参与 join 的分类/名称段统一清洗，防 `..` 逃出 skill 根目录。 */
function cleanSegment(value) {
  const s = String(value === undefined || value === null ? "" : value)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\.\./g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  return s.slice(0, 80);
}

export function disableSkill(name, options = {}) {
  const list = listSkills(options).filter(
    (s) => s.name === name && !s.archived && pickSkill(s, options.sel),
  );
  if (!list.length) throw new Error("找不到启用中的 skill: " + name);
  const moved = [];
  for (const s of list) {
    const archive = join(s.root, "_archive");
    const rawCat = s.category && s.category !== "未分类" ? s.category : basename(dirname(s.dir)) || "other";
    const cat = cleanSegment(rawCat) || "other";
    mkdirSync(join(archive, cat), { recursive: true });
    let dest = join(archive, cat, cleanSegment(basename(s.dir)) || "skill");
    if (existsSync(dest)) dest = dest + "-" + Date.now();
    renameSync(s.dir, dest);
    moved.push(dest);
  }
  return { name, moved };
}

/** 从 _archive 恢复。 */
export function enableSkill(name, options = {}) {
  const home = options.home || homedir();
  const globals = safeDirs(home).map((r) => ({ ...r, scope: r.scope || "global" }));
  const projects = projectSkillDirs(options.projects || []);
  const roots = options.roots || globals.concat(projects);
  const restored = [];
  for (const r of roots) {
    if (!pickSkill({ scope: r.scope || "global", project: r.project || "", host: r.host }, options.sel)) continue;
    const archive = join(r.root, "_archive");
    if (!existsSync(archive)) continue;
    for (const cat of readdirSync(archive)) {
      const catDir = join(archive, cat);
      let st;
      try {
        st = statSync(catDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      for (const n of readdirSync(catDir)) {
        const src = join(catDir, n);
        // 归档目录名可能与 frontmatter name 不同（例如 gov-docx-gongwen ↔ 公文写作），
        // 恢复时按 SKILL.md 里的 name 匹配，避免“停用后启不回来”。
        let archiveName = n.replace(/-\d{10,}$/, "");
        try {
          const fm = frontmatter(readFileSync(join(src, "SKILL.md"), "utf8"));
          if (fm.data.name) archiveName = String(fm.data.name);
        } catch {}
        if (archiveName !== name && n !== name && !n.startsWith(name + "-")) continue;
        const destDir = cat === basename(r.root) ? r.root : join(r.root, cat);
        const dest = join(destDir, n.replace(/-\d{10,}$/, ""));
        if (existsSync(dest)) continue;
        mkdirSync(destDir, { recursive: true });
        renameSync(src, dest);
        restored.push(dest);
      }
    }
  }
  if (!restored.length) throw new Error("_archive 里找不到 skill: " + name);
  return { name, restored };
}

/** 读取某个 skill 的完整 SKILL.md（预览用）。 */
export function readSkill(name, options = {}) {
  const list = listSkills(options).filter((s) => s.name === name && pickSkill(s, options.sel));
  const hit = list.find((s) => !s.archived) || list[0];
  if (!hit) throw new Error("找不到 skill: " + name);
  return { ...hit, text: readFileSync(hit.path, "utf8") };
}

/** 移动归属：全局 ↔ 项目（复制到目标后删除原位置）。 */
export function moveSkill(name, options = {}) {
  const home = options.home || homedir();
  const list = listSkills(options).filter(
    (s) => s.name === name && !s.archived && pickSkill(s, options.sel),
  );
  if (!list.length) throw new Error("找不到启用中的 skill: " + name);
  const rawCategory = String(options.category || list[0].category || "");
  const category = cleanSegment(rawCategory);
  const catDir = category && category !== "未分类" ? category : "";
  const toProject = options.to === "project";
  const homeRoots = safeDirs(home);
  const moved = [];
  const errors = [];
  for (const s of list) {
    let targets = [];
    if (toProject) {
      if (!options.projectPath) throw new Error("projectPath 不能为空");
      targets = [
        {
          root: join(options.projectPath, ".opencode", "skills"),
          scope: "project",
          project: options.project || basename(options.projectPath),
          projectPath: options.projectPath,
        },
      ];
    } else {
      const sameHost = homeRoots.find((r) => r.host === s.host);
      const hit = sameHost || homeRoots[0];
      if (hit) targets = [{ root: hit.root, scope: "global" }];
    }
    for (const t of targets) {
      const destDir = join(t.root, catDir, cleanSegment(basename(s.dir)) || "skill").replace(/\\+$/, "");
      if (join(destDir, "SKILL.md") === s.path) continue;
      try {
        mkdirSync(dirname(destDir), { recursive: true });
        cpSync(s.dir, destDir, { recursive: true, force: true });
        moved.push(join(destDir, "SKILL.md"));
      } catch (err) {
        errors.push(`${s.host}: ${String(err && err.message ? err.message : err)}`);
      }
    }
  }
  const keep = new Set(moved.map((p) => resolveDir(dirname(p))));
  if (!moved.length) return { name, to: toProject ? "project" : "global", moved, errors, skipped: true };
  for (const s of list) {
    if ([...keep].some((k) => resolveDir(s.dir) === k)) continue;
    try {
      rmSync(s.dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(`删除原位置失败 ${s.host}: ${String(err && err.message ? err.message : err)}`);
    }
  }
  return { name, to: toProject ? "project" : "global", moved, errors };
}

function resolveDir(p) {
  return String(p || "").replace(/[\\/]+$/, "").toLowerCase();
}

/** 生成两级索引：分类 → 优先级 → skill。 */
export function rebuildIndex(options = {}) {
  const home = options.home || homedir();
  const dataDir = options.dataDir || join(home, ".agent-memory");
  const list = listSkills(options).filter((s) => !s.archived);
  const byCat = new Map();
  for (const s of list) {
    const cat = basename(dirname(s.dir)) || "other";
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(s);
  }
  const lines = ["# Skill index", "", "Generated: " + new Date().toISOString(), ""];
  for (const [cat, items] of [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push("## " + cat, "");
    for (const s of items) {
      lines.push(`- ${s.name} (priority=${s.priority}) — ${s.host} — ${s.description.slice(0, 120)}`);
    }
    lines.push("");
  }
  mkdirSync(join(dataDir, "_index"), { recursive: true });
  const file = join(dataDir, "_index", "INDEX.md");
  writeFileSync(file, lines.join("\n"), "utf8");
  return { path: file, skills: list.length, categories: byCat.size };
}