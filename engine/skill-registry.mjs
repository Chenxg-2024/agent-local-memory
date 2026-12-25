// 1.5.6 C1：插件自有 Skill 库（registry + 正文 + 原子写/锁/CRUD/builtin/损坏重建）。
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
  readdirSync,
  openSync,
  closeSync,
} from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";

export const REGISTRY_VERSION = 1;
export const LEVELS = Object.freeze({ p0: 0, p1: 1, p2: 2, p9: 9 });
const LEVEL_NAMES = { 0: "p0", 1: "p1", 2: "p2", 9: "p9" };
// 1.5.7：拦截键值形态与常见真实凭证前缀，避免正文普通 token/secret 误报，也覆盖驼峰/JSON/Bearer/平台 token。
const SECRET_RE =
  /((api[_-]?key|access[_-]?token|secret|token|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9_.\-]{3,}|-----BEGIN|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._\-]{20,})/i;
const SAFE_PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BUILTIN_LEVEL = {
  "agent-local-memory-journal": 0,
  "decision-briefing-seven-elements": 0,
  "glm-five-whys-three-checks": 0,
  "project-governance": 0,
  "project-file-governance": 0,
  "grill-me": 0,
  "local-memory": 1,
  "yumeng-work-context": 1,
};
// 1.5.6 C3：builtin 召回触发词（SKILL.md frontmatter 未声明 triggers，随包内置）。
const BUILTIN_TRIGGERS = {
  "agent-local-memory-journal": ["记忆", "记忆写入", "记忆检索", "蒸馏", "归档"],
  "decision-briefing-seven-elements": ["拍板", "决策简报", "七要素", "选择", "批准", "定范围", "接受风险", "决策"],
  "glm-five-whys-three-checks": ["GLM 五问三查", "五问三查"],
  "project-governance": ["项目治理", "台账", "归位", "交付检查"],
  "project-file-governance": ["文件治理", "日志归位", "临时文件", "命名规范"],
  "grill-me": ["grill-me", "七要素", "决策咨询", "方案评审", "反方挑刺", "重大决策"],
  "local-memory": ["记忆插件", "记忆安装", "向量模型", "local-memory"],
  "yumeng-work-context": ["与梦", "与梦同行", "999", "O2O", "代运营", "零售客户", "厂牌客户", "玖宫格", "数据边界", "口径"],
};

export function skillPaths(dataDir) {
  const root = join(dataDir, "skills");
  return {
    root,
    registry: join(root, "registry.json"),
    corrupt: join(root, "registry.corrupt.json"),
    lock: join(root, ".lock"),
    global: join(root, "global"),
    projects: join(root, "projects"),
    candidates: join(root, "candidates"),
    archive: join(root, "_archive"),
  };
}

function hashText(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

function safeId(value) {
  return String(value || "")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\.\./g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 64);
}

function assertInside(root, file) {
  const r = resolve(root).toLowerCase();
  const f = resolve(file).toLowerCase();
  if (f !== r && !f.startsWith(r + sep)) throw new Error("路径越界");
}

function readRegistry(dataDir) {
  const p = skillPaths(dataDir);
  if (!existsSync(p.registry) && existsSync(p.corrupt)) {
    return { v: REGISTRY_VERSION, updatedAt: new Date(0).toISOString(), items: [], corrupt: true, corruptBackup: "" };
  }
  try {
    const raw = JSON.parse(readFileSync(p.registry, "utf8"));
    if (raw && typeof raw === "object" && Array.isArray(raw.items)) return raw;
    throw new Error("invalid registry shape");
  } catch (err) {
    if (err && err.code === "ENOENT") return { v: REGISTRY_VERSION, updatedAt: new Date(0).toISOString(), items: [] };
    let backup = "";
    try {
      backup = p.registry + ".corrupt-" + Date.now();
      renameSync(p.registry, backup);
      writeFileSync(p.corrupt, JSON.stringify({ backup, ts: Date.now() }) + "\n", "utf8");
    } catch {}
    return { v: REGISTRY_VERSION, updatedAt: new Date(0).toISOString(), items: [], corrupt: true, corruptBackup: backup };
  }
}

function writeRegistry(dataDir, reg, { allowCorrupt = false } = {}) {
  const p = skillPaths(dataDir);
  if (reg.corrupt && !allowCorrupt) throw new Error("registry 损坏，已备份到 " + (reg.corruptBackup || "") + "；请运行 rebuild");
  mkdirSync(p.root, { recursive: true });
  const next = { v: REGISTRY_VERSION, updatedAt: new Date().toISOString(), items: reg.items };
  const tmp = p.registry + "." + process.pid + "." + randomBytes(3).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  renameSync(tmp, p.registry);
  try {
    rmSync(p.corrupt, { force: true });
  } catch {}
}

function acquire(dataDir) {
  const p = skillPaths(dataDir);
  mkdirSync(p.root, { recursive: true });
  const tryOnce = () => {
    try {
      const fd = openSync(p.lock, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      closeSync(fd);
      return true;
    } catch (err) {
      if (err && err.code === "EEXIST") return false;
      throw err;
    }
  };
  if (!tryOnce()) {
    try {
      const st = JSON.parse(readFileSync(p.lock, "utf8"));
      if (st && Number(st.ts) && Date.now() - Number(st.ts) > 10000) rmSync(p.lock, { force: true });
    } catch {}
    if (!tryOnce()) throw new Error("skill registry busy");
  }
  const own = { pid: process.pid, ts: Date.now() };
  try {
    writeFileSync(p.lock, JSON.stringify(own), "utf8");
  } catch {}
  return () => {
    try {
      const cur = JSON.parse(readFileSync(p.lock, "utf8"));
      if (cur && cur.pid === own.pid) rmSync(p.lock, { force: true });
    } catch {}
  };
}

function bodyRelPath(item) {
  if (item.level === 2) return join("candidates", item.id, "SKILL.md");
  if (item.scope === "project") return join("projects", item.projectId, item.id, "SKILL.md");
  return join("global", item.id, "SKILL.md");
}

function metaRel(item) {
  if (item.status === "retired" && item.bodyPath && String(item.bodyPath).startsWith("_archive/")) {
    return join(dirname(String(item.bodyPath)), ".skill-meta.json");
  }
  return join(dirname(bodyRelPath(item)), ".skill-meta.json");
}

function writeMeta(dataDir, item) {
  try {
    const file = join(skillPaths(dataDir).root, metaRel(item));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        name: item.name,
        level: item.level,
        scope: item.scope,
        projectId: item.projectId,
        source: item.source,
        status: item.status,
        triggers: item.triggers,
        whenToUse: item.whenToUse,
        relatedMemory: item.relatedMemory,
        evidence: item.evidence,
        useCount: item.useCount,
        createdAt: item.createdAt,
        approvedAt: item.approvedAt,
        approvedBy: item.approvedBy,
        version: item.version,
        sync: item.sync || {},
      }) + "\n",
      "utf8",
    );
  } catch {}
}

function writeBody(dataDir, item, body) {
  const p = skillPaths(dataDir);
  const rel = bodyRelPath(item);
  const file = join(p.root, rel);
  assertInside(p.root, file);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, file);
  return { bodyPath: rel.replace(/\\/g, "/"), bodySha: hashText(body) };
}

function frontmatterDescription(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return "";
  const line = m[1].split(/\r?\n/).find((l) => /^description:\s*/.test(l));
  if (!line) return "";
  return line.replace(/^description:\s*/, "").replace(/^["']|["']$/g, "").slice(0, 300);
}

function findSkill(reg, idOrName, { projectId, includeRetired = false, forWrite = false } = {}) {
  const matches = reg.items.filter(
    (s) => (s.id === idOrName || s.name === idOrName) && (includeRetired || s.status !== "retired"),
  );
  if (projectId !== undefined) {
    const proj = matches.filter((s) => s.scope === "project" && s.projectId === projectId);
    if (forWrite) {
      if (proj.length) {
        if (matches.some((s) => s.scope === "global")) throw new Error("同名 global/project skill 歧义，请用 id");
        return proj[0];
      }
      return null;
    }
    return proj[0] || matches.find((s) => s.scope === "global") || null;
  }
  return matches.find((s) => s.scope === "global") || null;
}

export function listSkills(
  dataDir,
  { scope, projectId, level, includeRetired = false, includeCandidates = false, includeRejected = false } = {},
) {
  return readRegistry(dataDir).items
    .filter((s) => {
      if (s.status === "rejected") return includeRejected === true;
      if (s.status === "retired") return includeRetired === true;
      if (s.status === "candidate") return includeCandidates === true;
      return true;
    })
    .filter((s) => (scope ? s.scope === scope : true))
    .filter((s) => (projectId === undefined ? true : s.projectId === projectId))
    .filter((s) => (level === undefined ? true : s.level === Number(level)))
    .sort((a, b) => a.level - b.level || String(a.name).localeCompare(String(b.name)));
}

export function getSkill(dataDir, nameOrId, { projectId, includeRetired = false } = {}) {
  const hit = findSkill(readRegistry(dataDir), nameOrId, { projectId, includeRetired });
  if (!hit) return null;
  let text = "";
  let bodyShaOk = false;
  try {
    text = readFileSync(join(skillPaths(dataDir).root, hit.bodyPath), "utf8");
    bodyShaOk = hashText(text) === hit.bodySha;
  } catch {}
  return { ...hit, text, bodyShaOk };
}

function validateInput({ name, level, scope, projectId, triggers, body, description, whenToUse }) {
  const lv = LEVELS[level];
  if (lv === undefined || lv === 9) throw new Error("level 必须是 p0/p1/p2");
  if (scope !== "global" && scope !== "project") throw new Error("scope 必须是 global/project");
  if (lv === 0 && scope !== "global") throw new Error("P0 skill 只能全局级");
  if (scope === "project" && !SAFE_PROJECT.test(String(projectId || ""))) throw new Error("projectId 非法");
  if (!String(name || "").trim()) throw new Error("name 不能为空");
  if (!Array.isArray(triggers) || !triggers.length || triggers.some((t) => typeof t !== "string")) {
    throw new Error("triggers 至少 1 个字符串");
  }
  if (typeof body !== "string" || !body.trim()) throw new Error("body 不能为空");
  if (Buffer.byteLength(body, "utf8") > 200 * 1024) throw new Error("body 超过 200KB");
  const allText = body + "\n" + String(description || "") + "\n" + String(whenToUse || "") + "\n" + triggers.join("\n");
  if (SECRET_RE.test(allText)) throw new Error("内容含疑似密钥/凭证，拒绝入库");
  return lv;
}

function uniqueId(reg, base) {
  let id = safeId(base) || "skill";
  if (!reg.items.some((s) => s.id === id)) return id;
  return id.slice(0, 56) + "-" + randomBytes(3).toString("hex");
}

/** 新增一律 candidate；active 只能经 approveSkill（用户显式批准）。 */
export function addSkill(dataDir, input) {
  const lv = validateInput(input);
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const name = String(input.name).trim().slice(0, 60);
    const scope = input.scope;
    const projectId = scope === "project" ? String(input.projectId) : "";
    if (reg.items.some((s) => s.name === name && s.scope === scope && (s.projectId || "") === projectId && s.status !== "retired")) {
      throw new Error("同名同域 skill 已存在");
    }
    const id = uniqueId(reg, name);
    const item = {
      id,
      name,
      level: lv,
      scope,
      projectId,
      source: "user",
      status: "candidate",
      description: String(input.description || "").slice(0, 300),
      whenToUse: String(input.whenToUse || "").slice(0, 300),
      triggers: input.triggers.slice(0, 20).map((t) => String(t).slice(0, 40)),
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      approvedAt: "",
      approvedBy: "",
      lastUsedAt: "",
      useCount: 0,
      relatedMemory: Array.isArray(input.relatedMemory) ? input.relatedMemory.slice(0, 20) : [],
      evidence: [],
      sync: {},
    };
    Object.assign(item, writeBody(dataDir, item, input.body));
    writeMeta(dataDir, item);
    reg.items.push(item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

/** 1.5.9：导入 MCP 插件 skill（P1 全局 active；不覆盖用户同名/用户改过的副本）。 */
export function importExternalSkill(dataDir, input = {}) {
  const name = String(input.name || "").trim().slice(0, 60);
  if (!name) throw new Error("skill name 不能为空");
  const body = String(input.body || "");
  if (!body.trim()) throw new Error("skill 正文为空");
  if (Buffer.byteLength(body, "utf8") > 200 * 1024) throw new Error("skill 正文超过 200KB");
  const source = String(input.source || "mcp:unknown").slice(0, 80);
  const active = input.active !== false;
  const description = String(input.description || "").slice(0, 300);
  const triggers = (Array.isArray(input.triggers) ? input.triggers : []).slice(0, 20).map((t) => String(t).slice(0, 40));
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const existing = reg.items.find((s) => s.name === name && s.scope === "global" && s.status !== "retired");
    if (existing) {
      if (existing.source !== source) {
        return { ok: false, conflict: true, error: "同名全局 skill 已存在且来源不同：" + existing.name, item: existing };
      }
      let currentBody = "";
      try {
        currentBody = readFileSync(join(skillPaths(dataDir).root, existing.bodyPath), "utf8");
      } catch {}
      if (existing.mcpHash && currentBody && hashText(currentBody) !== existing.mcpHash) {
        return { ok: true, skipped: "user-modified", item: existing };
      }
      const next = { ...existing, description: description || existing.description, triggers: triggers.length ? triggers : existing.triggers, level: 1, scope: "global", status: active ? "active" : "candidate" };
      Object.assign(next, writeBody(dataDir, next, body));
      next.version = Number(existing.version || 1) + 1;
      next.mcpHash = hashText(body);
      next.updatedAt = new Date().toISOString();
      writeMeta(dataDir, next);
      reg.items = reg.items.map((s) => (s.id === existing.id ? next : s));
      writeRegistry(dataDir, reg);
      return { ok: true, item: next, updated: true };
    }
    const id = uniqueId(reg, name);
    const item = {
      id,
      name,
      level: 1,
      scope: "global",
      projectId: "",
      source,
      status: active ? "active" : "candidate",
      description,
      whenToUse: String(input.whenToUse || "").slice(0, 300),
      triggers,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      approvedAt: active ? new Date().toISOString() : "",
      approvedBy: active ? "mcp" : "",
      lastUsedAt: "",
      useCount: 0,
      relatedMemory: [],
      evidence: [],
      sync: {},
      mcpHash: hashText(body),
    };
    Object.assign(item, writeBody(dataDir, item, body));
    writeMeta(dataDir, item);
    reg.items.push(item);
    writeRegistry(dataDir, reg);
    return { ok: true, item, created: true };
  } finally {
    release();
  }
}

const P0_MAX_LINES = 200;
const P0_MAX_BYTES = 20 * 1024;
// 只拦“具体绝对/用户项目路径”；便携写法（~/ 点目录、%USERPROFILE%、./、../）与模板变量不算。
const PROJECT_PATH_RE =
  /(?:^|[\s"'`(\[=])(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:Users|home|mnt|opt|srv|data|work|var|tmp)\/|~[\\/][A-Za-z0-9_-])/m;

function normalizeEvidence(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || "").trim();
    if (s.length < 3 || s.length > 80 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

function assertP0Text(text, item) {
  if (item.scope !== "global") throw new Error("P0 skill 只能全局级");
  if (item.source !== "builtin" && (!Array.isArray(item.triggers) || item.triggers.length < 3)) {
    throw new Error("P0 需要至少 3 个触发词");
  }
  const evidence = normalizeEvidence(item.evidence);
  if (item.source !== "builtin" && evidence.length < 3) {
    throw new Error("P0 需要至少 3 条有效验证证据（每条 ≥3 字，--evidence）");
  }
  const body = String(text || "");
  const all = body + "\n" + String(item.description || "") + "\n" + String(item.whenToUse || "");
  const lines = body.split(/\r?\n/).length;
  if (lines > P0_MAX_LINES) throw new Error("P0 正文超过 200 行");
  if (Buffer.byteLength(body, "utf8") > P0_MAX_BYTES) throw new Error("P0 正文超过 20KB");
  if (PROJECT_PATH_RE.test(all)) {
    const hit = all.match(PROJECT_PATH_RE);
    const i = hit ? all.indexOf(hit[0]) : -1;
    const ctx = i >= 0 ? all.slice(Math.max(0, i - 20), i + hit[0].length + 20).replace(/\r?\n/g, " ") : "";
    throw new Error("P0 正文含项目路径（" + ctx + "）；P0 不应绑定具体目录，请改成便携写法或删除");
  }
  if (SECRET_RE.test(all)) throw new Error("P0 正文含疑似密钥/凭证");
}

function assertP0Eligible(dataDir, item) {
  let text = "";
  try {
    text = readFileSync(join(skillPaths(dataDir).root, item.bodyPath), "utf8");
  } catch {
    throw new Error("读不到 P0 正文，拒绝批准");
  }
  assertP0Text(text, item);
}

/** 用户显式批准：candidate → active；P0 需通过硬准入。 */
export function approveSkill(dataDir, idOrName, { level, projectId, by = "user", evidence } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, includeRetired: true, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    if (item.status === "retired") throw new Error("已退役 skill 不能批准");
    if (item.status === "rejected") throw new Error("已拒绝 skill 不能批准，请重新添加");
    if (level === undefined && item.status === "active") return item;
    if (Array.isArray(evidence) && evidence.length) {
      item.evidence = normalizeEvidence(evidence);
    }
    const lv = level === undefined ? item.level : LEVELS[level];
    if (lv === undefined || lv === 9) throw new Error("level 必须是 p0/p1/p2");
    if (lv === 0) assertP0Eligible(dataDir, item);
    item.level = lv;
    item.status = "active";
    item.approvedAt = new Date().toISOString();
    item.approvedBy = String(by || "user").slice(0, 40);
    item.updatedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

/** 拒绝候选：candidate → rejected（保留正文可追溯，不参与展示/召回）。 */
export function rejectSkill(dataDir, idOrName, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, includeRetired: true, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    if (item.status === "retired") throw new Error("已退役 skill 不能拒绝");
    if (item.status === "active") throw new Error("已批准 skill 请用 retire");
    item.status = "rejected";
    item.updatedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

export function updateSkill(dataDir, idOrName, patch = {}, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    if (item.source === "builtin") throw new Error("builtin 不可直接改写，请另存为用户 skill");
    if (patch.body !== undefined) {
      if (typeof patch.body !== "string" || !patch.body.trim()) throw new Error("body 不能为空");
      if (Buffer.byteLength(patch.body, "utf8") > 200 * 1024) throw new Error("body 超过 200KB");
    }
    const next = { ...item };
    if (patch.description !== undefined) next.description = String(patch.description).slice(0, 300);
    if (patch.whenToUse !== undefined) next.whenToUse = String(patch.whenToUse).slice(0, 300);
    if (Array.isArray(patch.triggers)) next.triggers = patch.triggers.slice(0, 20).map((t) => String(t).slice(0, 40));
    const allText = [patch.body, next.description, next.whenToUse, (next.triggers || []).join("\n")]
      .filter((x) => typeof x === "string")
      .join("\n");
    if (SECRET_RE.test(allText)) throw new Error("内容含疑似密钥/凭证");
    const oldFile = join(skillPaths(dataDir).root, item.bodyPath);
    if (item.level === 0 && item.status === "active") {
      let text = "";
      try {
        text = patch.body !== undefined ? patch.body : readFileSync(oldFile, "utf8");
      } catch {
        throw new Error("读不到 P0 正文，拒绝更新");
      }
      assertP0Text(text, next);
    }
    if (patch.body !== undefined) {
      const archiveFile = join(skillPaths(dataDir).archive, item.id, "v" + item.version, "SKILL.md");
      assertInside(skillPaths(dataDir).archive, archiveFile);
      try {
        mkdirSync(dirname(archiveFile), { recursive: true });
        copyFileSync(oldFile, archiveFile);
      } catch (err) {
        throw new Error("旧版本归档失败，已中止：" + String((err && err.message) || err));
      }
      next.version = item.version + 1;
      Object.assign(next, writeBody(dataDir, next, patch.body));
    }
    next.updatedAt = new Date().toISOString();
    writeMeta(dataDir, next);
    reg.items = reg.items.map((s) => (s.id === item.id ? next : s));
    writeRegistry(dataDir, reg);
    return next;
  } finally {
    release();
  }
}

/** 1.5.7：调整作用域（全局 ↔ 项目）。正文不变，仅移动正文目录与同步状态。 */
export function moveSkill(dataDir, idOrName, { scope, projectId, fromProjectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId: fromProjectId, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    if (item.source === "builtin") throw new Error("builtin 不可移动，请另存为用户 skill");
    if (item.status === "retired") throw new Error("已退役 skill 不能移动");
    const nextScope = scope === "project" ? "project" : scope === "global" ? "global" : "";
    if (!nextScope) throw new Error("scope 只能是 global|project");
    if (nextScope === "project" && !projectId) throw new Error("项目级 skill 需要 projectId");
    if (item.level === 0 && nextScope !== "global") throw new Error("P0 skill 只能全局级");
    const nextPid = nextScope === "project" ? String(projectId) : "";
    if (item.scope === nextScope && String(item.projectId || "") === nextPid) return item;
    const root = skillPaths(dataDir).root;
    const oldFile = join(root, item.bodyPath);
    const next = { ...item, scope: nextScope, projectId: nextPid, sync: {} };
    const rel = bodyRelPath(next);
    const nextFile = join(root, rel);
    assertInside(root, nextFile);
    if (resolve(oldFile) !== resolve(nextFile)) {
      const text = readFileSync(oldFile, "utf8");
      mkdirSync(dirname(nextFile), { recursive: true });
      writeFileSync(nextFile, text, "utf8");
      try { rmSync(oldFile, { force: true }); } catch {}
      try { rmSync(join(root, metaRel(item)), { force: true }); } catch {}
      next.bodyPath = rel.replace(/\\/g, "/");
      next.bodySha = hashText(text);
    }
    next.updatedAt = new Date().toISOString();
    writeMeta(dataDir, next);
    reg.items = reg.items.map((s) => (s.id === item.id ? next : s));
    writeRegistry(dataDir, reg);
    return next;
  } finally {
    release();
  }
}

export function retireSkill(dataDir, idOrName, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    const oldFile = join(skillPaths(dataDir).root, item.bodyPath);
    const archiveFile = join(skillPaths(dataDir).archive, item.id, "v" + item.version, "SKILL.md");
    assertInside(skillPaths(dataDir).archive, archiveFile);
    mkdirSync(dirname(archiveFile), { recursive: true });
    try {
      renameSync(oldFile, archiveFile);
    } catch {
      try {
        copyFileSync(oldFile, archiveFile);
        rmSync(oldFile, { force: true });
      } catch (err) {
        throw new Error("退役归档失败，已中止：" + String((err && err.message) || err));
      }
    }
    item.status = "retired";
    item.bodyPath = join("_archive", item.id, "v" + item.version, "SKILL.md").replace(/\\/g, "/");
    item.updatedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

export function markUsed(dataDir, idOrName, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    const item = findSkill(reg, idOrName, { projectId, forWrite: true });
    if (!item || item.status !== "active") return null;
    item.useCount = (Number(item.useCount) || 0) + 1;
    item.lastUsedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

/** 注册包内 builtin（global；journal/project-governance/project-file-governance=P0，local-memory=P1）。 */
export function registerBuiltins(dataDir, builtinRoot) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const added = [];
    for (const name of readdirSync(builtinRoot)) {
      const file = join(builtinRoot, name, "SKILL.md");
      if (!existsSync(file)) continue;
      const body = readFileSync(file, "utf8");
      const lv = BUILTIN_LEVEL[name] === undefined ? 1 : BUILTIN_LEVEL[name];
      const existing = reg.items.find((s) => s.name === name && s.source === "builtin");
      if (existing) {
        const changed = existing.bodySha !== hashText(body);
        const desiredTriggers = BUILTIN_TRIGGERS[name] || [name];
        const triggersChanged = JSON.stringify(existing.triggers || []) !== JSON.stringify(desiredTriggers);
        if (existing.status === "retired") continue;
        if (changed) {
          const rel = bodyRelPath(existing);
          const dest = join(skillPaths(dataDir).root, rel);
          assertInside(skillPaths(dataDir).root, dest);
          mkdirSync(dirname(dest), { recursive: true });
          const tmp = dest + "." + process.pid + ".tmp";
          writeFileSync(tmp, body, "utf8");
          renameSync(tmp, dest);
          existing.bodyPath = rel.replace(/\\/g, "/");
          existing.bodySha = hashText(body);
          existing.level = lv;
          existing.version = (Number(existing.version) || 1) + 1;
          existing.triggers = desiredTriggers;
          existing.description = frontmatterDescription(body) || existing.description;
          existing.updatedAt = new Date().toISOString();
          writeMeta(dataDir, existing);
        } else if (existing.level !== lv || triggersChanged) {
          existing.level = lv;
          existing.triggers = desiredTriggers;
          existing.updatedAt = new Date().toISOString();
          writeMeta(dataDir, existing);
        }
        continue;
      }
      const id = uniqueId(reg, name);
      const item = {
        id,
        name,
        level: lv,
        scope: "global",
        projectId: "",
        source: "builtin",
        status: "active",
        description: frontmatterDescription(body),
        whenToUse: "",
        triggers: BUILTIN_TRIGGERS[name] || [name],
        bodyPath: join("global", id, "SKILL.md").replace(/\\/g, "/"),
        bodySha: hashText(body),
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        approvedAt: new Date().toISOString(),
        approvedBy: "system",
        lastUsedAt: "",
        useCount: 0,
        relatedMemory: [],
        evidence: [],
        sync: {},
      };
      const dir = join(skillPaths(dataDir).root, item.bodyPath);
      assertInside(skillPaths(dataDir).root, dir);
      mkdirSync(dirname(dir), { recursive: true });
      writeFileSync(dir, body, "utf8");
      writeMeta(dataDir, item);
      reg.items.push(item);
      added.push(item);
    }
    writeRegistry(dataDir, reg);
    return { ok: true, added: added.map((x) => x.name), total: reg.items.length };
  } finally {
    release();
  }
}

/** 损坏/丢失后重建：扫描 global/projects/candidates/_archive 正文反推条目。 */
export function rebuildRegistry(dataDir, { force = false } = {}) {
  const release = acquire(dataDir);
  try {
    const current = readRegistry(dataDir);
    if (!current.corrupt && !force) throw new Error("registry 正常，拒绝 rebuild（需 force）");
    const p = skillPaths(dataDir);
    const items = [];
    const readMeta = (dir) => {
      try {
        const m = JSON.parse(readFileSync(join(dir, ".skill-meta.json"), "utf8"));
        return m && typeof m === "object" ? m : null;
      } catch {
        return null;
      }
    };
    const scan = (base, kind, projectId = "") => {
      if (!existsSync(base)) return;
      for (const e of readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dir = kind === "projects" ? join(base, e.name) : join(base, e.name);
        const file = join(dir, "SKILL.md");
        if (!existsSync(file)) continue;
        const body = readFileSync(file, "utf8");
        const meta = readMeta(dir);
        const name = meta && meta.name ? String(meta.name) : e.name;
        const isBuiltin = BUILTIN_LEVEL[name] !== undefined && e.name === name;
        const claimedBuiltin = !!(meta && meta.source === "builtin");
        const source = claimedBuiltin && !isBuiltin ? "user" : meta && meta.source ? String(meta.source) : isBuiltin ? "builtin" : "user";
        const level = meta && Number.isFinite(Number(meta.level))
          ? Number(meta.level)
          : kind === "candidates"
            ? 2
            : isBuiltin
              ? BUILTIN_LEVEL[name]
              : 1;
        const status = meta && typeof meta.status === "string"
          ? meta.status
          : kind === "candidates"
            ? "candidate"
            : isBuiltin
              ? "active"
              : "candidate";
        const item = {
          id: e.name,
          name,
          level,
          scope: meta && meta.scope ? meta.scope : kind === "projects" ? "project" : "global",
          projectId: meta && meta.projectId ? meta.projectId : kind === "projects" ? projectId : "",
          source,
          status,
          description: frontmatterDescription(body),
          whenToUse: meta && meta.whenToUse ? meta.whenToUse : "",
          triggers: meta && Array.isArray(meta.triggers) && meta.triggers.length ? meta.triggers : [name],
          bodyPath: join(kind === "global" ? "global" : kind === "projects" ? "projects" : "candidates", kind === "projects" ? projectId : "", e.name, "SKILL.md").replace(/\\/g, "/"),
          bodySha: hashText(body),
          version: meta && Number(meta.version) ? Number(meta.version) : 1,
          createdAt: meta && meta.createdAt ? meta.createdAt : new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          approvedAt: meta && meta.approvedAt ? meta.approvedAt : "",
          approvedBy: meta && meta.approvedBy ? meta.approvedBy : "",
          lastUsedAt: "",
          useCount: meta && Number(meta.useCount) ? Number(meta.useCount) : 0,
          relatedMemory: meta && Array.isArray(meta.relatedMemory) ? meta.relatedMemory : [],
          evidence: meta && Array.isArray(meta.evidence) ? meta.evidence : [],
          sync: meta && meta.sync && typeof meta.sync === "object" ? meta.sync : {},
        };
        // 恢复不得绕过 P0 准入：meta 声称 active P0 的，必须重过硬条件；失败降为 P1 候选。
        if (item.status === "active" && item.level === 0) {
          try {
            assertP0Text(body, item);
          } catch {
            item.level = 1;
            item.status = "candidate";
            item.approvedAt = "";
            item.approvedBy = "";
          }
        }
        items.push(item);
      }
    };
    const scanArchive = () => {
      if (!existsSync(p.archive)) return;
      for (const idEntry of readdirSync(p.archive, { withFileTypes: true })) {
        if (!idEntry.isDirectory()) continue;
        if (items.some((x) => x.id === idEntry.name && x.status === "retired")) continue;
        const rootDir = join(p.archive, idEntry.name);
        let versions = [];
        try {
          versions = readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^v\d+$/.test(e.name));
        } catch {
          continue;
        }
        versions.sort((a, b) => Number(b.name.slice(1)) - Number(a.name.slice(1)));
        for (const v of versions) {
          const dir = join(rootDir, v.name);
          const file = join(dir, "SKILL.md");
          if (!existsSync(file)) continue;
          const meta = readMeta(dir);
          if (!meta || meta.status !== "retired") continue;
          const body = readFileSync(file, "utf8");
          const id = idEntry.name;
          const name = meta.name ? String(meta.name) : id;
          const archiveBuiltin = BUILTIN_LEVEL[name] !== undefined && id === name;
          const archiveSource = meta.source === "builtin" && !archiveBuiltin ? "user" : meta.source ? String(meta.source) : "user";
          items.push({
            id,
            name,
            level: Number.isFinite(Number(meta.level)) ? Number(meta.level) : 1,
            scope: meta.scope === "project" ? "project" : "global",
            projectId: meta.projectId ? String(meta.projectId) : "",
            source: archiveSource,
            status: "retired",
            description: frontmatterDescription(body),
            whenToUse: meta.whenToUse ? String(meta.whenToUse) : "",
            triggers: Array.isArray(meta.triggers) && meta.triggers.length ? meta.triggers : [name],
            bodyPath: `_archive/${id}/${v.name}/SKILL.md`,
            bodySha: hashText(body),
            version: Number(meta.version) || Number(v.name.slice(1)) || 1,
            createdAt: meta.createdAt ? String(meta.createdAt) : new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            approvedAt: meta.approvedAt ? String(meta.approvedAt) : "",
            approvedBy: meta.approvedBy ? String(meta.approvedBy) : "",
            lastUsedAt: "",
            useCount: Number(meta.useCount) || 0,
            relatedMemory: Array.isArray(meta.relatedMemory) ? meta.relatedMemory : [],
            evidence: Array.isArray(meta.evidence) ? meta.evidence : [],
            sync: meta.sync && typeof meta.sync === "object" ? meta.sync : {},
          });
          break;
        }
      }
    };
    scan(p.global, "global");
    scan(p.candidates, "candidates");
    if (existsSync(p.projects)) {
      for (const pid of readdirSync(p.projects, { withFileTypes: true })) {
        if (pid.isDirectory()) scan(join(p.projects, pid.name), "projects", pid.name);
      }
    }
    scanArchive();
    const reg = { v: REGISTRY_VERSION, items };
    writeRegistry(dataDir, reg, { allowCorrupt: true });
    return { ok: true, total: items.length };
  } finally {
    release();
  }
}

export function recordSync(dataDir, idOrName, { host, path } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    const item = reg.items.find((s) => s.id === idOrName || s.name === idOrName);
    if (!item) return null;
    item.sync = { ...(item.sync || {}), [String(host || "unknown")]: String(path || "") };
    item.updatedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

export function clearSync(dataDir, idOrName, host) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    const item = reg.items.find((s) => s.id === idOrName || s.name === idOrName);
    if (!item || !item.sync) return null;
    delete item.sync[String(host || "unknown")];
    item.updatedAt = new Date().toISOString();
    writeMeta(dataDir, item);
    writeRegistry(dataDir, reg);
    return item;
  } finally {
    release();
  }
}

export function skillRegistryStats(dataDir) {
  const items = readRegistry(dataDir).items;
  const byLevel = {};
  const byScope = {};
  const byStatus = {};
  for (const s of items) {
    const lv = LEVEL_NAMES[s.level] || String(s.level);
    byLevel[lv] = (byLevel[lv] || 0) + 1;
    byScope[s.scope] = (byScope[s.scope] || 0) + 1;
    byStatus[s.status] = (byStatus[s.status] || 0) + 1;
  }
  return { total: items.length, byLevel, byScope, byStatus };
}
