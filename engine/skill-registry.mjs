// 1.5.6 C1：插件自有 Skill 库（registry + 正文 + 原子写/锁/CRUD/builtin/损坏重建）。
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
  cpSync,
  readdirSync,
  statSync,
  openSync,
  closeSync,
} from "node:fs";
import { join, dirname, resolve, sep, basename } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { runTar } from "./tar.mjs";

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
  // 1.6.0-fixed-r2：默认预装 9 Skill（6 P0 + 3 P1；移除重叠的旧记忆 Skill）
  "mermaid-flowchart-standard": 1,
  "project-blueprint": 1,
  "start-work-constraint": 1,
};
// 1.5.6 C3：builtin 召回触发词（SKILL.md frontmatter 未声明 triggers，随包内置）。
const BUILTIN_TRIGGERS = {
  "agent-local-memory-journal": ["记忆", "记忆写入", "记忆检索", "蒸馏", "归档"],
  "decision-briefing-seven-elements": ["拍板", "决策简报", "七要素", "选择", "批准", "定范围", "接受风险", "决策"],
  "glm-five-whys-three-checks": ["GLM 五问三查", "五问三查"],
  "project-governance": ["项目治理", "台账", "归位", "交付检查"],
  "project-file-governance": ["文件治理", "日志归位", "临时文件", "命名规范"],
  "grill-me": ["grill-me", "七要素", "决策咨询", "方案评审", "反方挑刺", "重大决策"],
  "mermaid-flowchart-standard": ["流程图", "flow.json", "mermaid", "可执行流程", "先图后码"],
  "project-blueprint": ["项目蓝图", "蓝图", "范围", "验收标准"],
  "start-work-constraint": ["开工约束", "动工", "开工许可", "闸门", "动工前"],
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
  if (reg.hostState && typeof reg.hostState === "object" && !Array.isArray(reg.hostState) && Object.keys(reg.hostState).length) {
    next.hostState = reg.hostState;
  }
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
        enabled: item.enabled !== false,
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
      enabled: true,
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
      enabled: true,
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

/** 1.6.0-fixed-r4：ALM 库内开关。enabled=false → ALM 内所有查询/召回/索引/get 均查不到（不删文件、不动宿主副本），可再开启。 */
export function setSkillEnabled(dataDir, idOrName, enabled, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, includeRetired: false, forWrite: true });
    if (!item) throw new Error("找不到 skill（或已归档/删除）");
    if (item.status === "retired") throw new Error("已归档/退役 skill 不能开关");
    const next = { ...item, enabled: enabled === true, updatedAt: new Date().toISOString() };
    writeMeta(dataDir, next);
    reg.items = reg.items.map((s) => (s.id === item.id ? next : s));
    writeRegistry(dataDir, reg);
    return next;
  } finally {
    release();
  }
}

/** 1.6.0-fixed-r4：删除 = 从 ALM 库目录与 registry 移除（不改宿主副本）；删除后 ALM 内查不到、不可恢复。 */
export function deleteSkill(dataDir, idOrName, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, includeRetired: true, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    const p = skillPaths(dataDir);
    const root = p.root;
    const nroot = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
    const removed = [];
    const removeInside = (abs) => {
      const r = resolve(abs);
      const nr = process.platform === "win32" ? r.toLowerCase() : r;
      if (nr === nroot || !nr.startsWith(nroot + sep)) return;
      if (!existsSync(r)) return;
      rmSync(r, { recursive: true, force: true });
      removed.push(r.slice(resolve(root).length).replace(/^[\\/]+/, "").replace(/\\/g, "/"));
    };
    // 1) 归档索引（archiveSkill 的 tar.gz）
    const idx = readArchiveIndex(dataDir);
    const keep = [];
    let idxChanged = false;
    for (const e of idx.entries || []) {
      const same =
        String(e.host) === "global" &&
        (String(e.id) === String(item.id) || String(e.name) === String(item.name) || String(e.name) === String(item.id));
      if (!same) {
        keep.push(e);
        continue;
      }
      idxChanged = true;
      const rel = String(e.archive || "");
      if (rel) removeInside(join(root, rel));
    }
    if (idxChanged) writeArchiveIndex(dataDir, { entries: keep });
    // 2) 正文/技能目录（global/<id>、projects/<pid>/<id>、candidates/<id>、bodyPath 所在目录）
    const dirs = new Set();
    dirs.add(join(root, "global", item.id));
    dirs.add(join(root, "candidates", item.id));
    if (item.scope === "project" && item.projectId) dirs.add(join(root, "projects", String(item.projectId), item.id));
    const bp = String(item.bodyPath || "").replace(/\\/g, "/");
    if (bp && !bp.startsWith("_archive/")) {
      const d = dirname(join(root, bp));
      if (resolve(d) !== resolve(root)) dirs.add(d);
    }
    // 3) 旧式退役目录 _archive/<id>
    dirs.add(join(p.archive, item.id));
    for (const d of dirs) removeInside(d);
    // 4) registry 移除条目
    reg.items = reg.items.filter((s) => s.id !== item.id);
    writeRegistry(dataDir, reg);
    return { ok: true, deleted: true, id: item.id, name: item.name, level: item.level, source: item.source, removed, hostCopiesKept: true };
  } finally {
    release();
  }
}

const ATTACH_TOP_DIRS = new Set(["scripts", "bin", "references", "assets", "templates"]);
const ATTACH_TOP_FILES = new Set(["requirements.txt", "package.json", "README.md", "pyproject.toml"]);
const ATTACH_SKIP = new Set(["__pycache__", "node_modules", ".git", ".DS_Store", ".alm-managed.json", ".skill-meta.json"]);
const ATTACH_MAX_FILES = 200;
const ATTACH_MAX_BYTES = 8 * 1024 * 1024;

/** 1.6.0-fixed-r4：列出技能目录可随库保存的附件（白名单：scripts|bin|references|assets|templates + 根级 requirements.txt 等）。 */
export function listSkillAttachments(srcDir) {
  const dir = String(srcDir || "");
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  let total = 0;
  const push = (abs, rel) => {
    const size = statSync(abs).size;
    out.push({ rel, bytes: size });
    total += size;
  };
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (ATTACH_SKIP.has(e.name) || e.name.startsWith(".")) continue;
      const a = join(abs, e.name);
      const r = rel + "/" + e.name;
      if (e.isDirectory()) walk(a, r);
      else if (e.isFile()) push(a, r);
    }
  };
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (ATTACH_SKIP.has(e.name) || e.name.startsWith(".")) continue;
    if (e.isDirectory() && ATTACH_TOP_DIRS.has(e.name)) walk(join(dir, e.name), e.name);
    else if (e.isFile() && ATTACH_TOP_FILES.has(e.name)) push(join(dir, e.name), e.name);
  }
  if (out.length > ATTACH_MAX_FILES) throw new Error("附件文件过多（>" + ATTACH_MAX_FILES + "）");
  if (total > ATTACH_MAX_BYTES) throw new Error("附件总大小超限（>" + Math.round(ATTACH_MAX_BYTES / 1024 / 1024) + "MB）");
  return out;
}

/** 1.6.0-fixed-r4：把源目录的附件复制进 ALM 库内技能目录（SKILL.md 同目录），返回已复制相对路径。 */
export function copySkillAttachments(dataDir, item, srcDir) {
  const list = listSkillAttachments(srcDir);
  if (!list.length) return { ok: true, copied: [], dir: "" };
  const root = skillPaths(dataDir).root;
  const bodyAbs = join(root, String(item.bodyPath || ""));
  assertInside(root, bodyAbs);
  const skillDir = dirname(bodyAbs);
  if (resolve(skillDir) === resolve(root)) throw new Error("技能正文路径异常，拒绝复制附件");
  for (const f of list) {
    const parts = f.rel.split("/");
    const from = join(srcDir, ...parts);
    const to = join(skillDir, ...parts);
    assertInside(skillDir, to);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
  return { ok: true, copied: list.map((x) => x.rel), dir: skillDir };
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

/** 注册包内 builtin（global；6 个 P0：journal/decision/glm/project-governance/project-file-governance/grill-me；3 个 P1：mermaid-flowchart-standard/project-blueprint/start-work-constraint）。 */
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
        enabled: true,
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
          enabled: meta && meta.enabled === false ? false : true,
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
            enabled: true,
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
      // 1.6.0 F3：三级归档条目（_archive/index.json）也纳入重建，registry 损坏不丢归档。
      const idx = readArchiveIndex(dataDir);
      for (const e of idx.entries || []) {
        if (!e || String(e.host) !== "global" || !e.id) continue;
        if (items.some((x) => x.id === e.id)) continue;
        items.push({
          id: String(e.id),
          name: String(e.name || e.id),
          level: Number.isFinite(Number(e.level)) ? Number(e.level) : 1,
          scope: e.scope === "project" ? "project" : "global",
          projectId: e.projectId ? String(e.projectId) : "",
          source: e.source ? String(e.source) : "user",
          status: "retired",
          enabled: true,
          description: String(e.description || ""),
          whenToUse: String(e.whenToUse || ""),
          triggers: Array.isArray(e.triggers) && e.triggers.length ? e.triggers : [String(e.name || e.id)],
          bodyPath: String(e.archive || ""),
          bodySha: "",
          version: Number(e.version) || 1,
          createdAt: e.at ? String(e.at) : new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          approvedAt: "",
          approvedBy: "",
          lastUsedAt: "",
          useCount: 0,
          relatedMemory: [],
          evidence: [],
          sync: {},
          archivedAt: e.at ? String(e.at) : "",
          archivedFrom: { status: e.statusBefore || "active", bodyPath: e.bodyPathBefore || "" },
        });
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
  let disabled = 0;
  for (const s of items) {
    const lv = LEVEL_NAMES[s.level] || String(s.level);
    byLevel[lv] = (byLevel[lv] || 0) + 1;
    byScope[s.scope] = (byScope[s.scope] || 0) + 1;
    byStatus[s.status] = (byStatus[s.status] || 0) + 1;
    if (s.enabled === false) disabled += 1;
  }
  return { total: items.length, byLevel, byScope, byStatus, disabled };
}

// ── 1.6.0 F3：三级目录归档（本机库）_archive/global/<category>/<name>.tar.gz + _archive/index.json ──

function archiveIndexFile(dataDir) {
  return join(skillPaths(dataDir).archive, "index.json");
}

export function readArchiveIndex(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(archiveIndexFile(dataDir), "utf8"));
    if (raw && typeof raw === "object" && Array.isArray(raw.entries)) return raw;
  } catch {}
  return { v: 1, updatedAt: new Date(0).toISOString(), entries: [] };
}

export function writeArchiveIndex(dataDir, idx) {
  const file = archiveIndexFile(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + randomBytes(3).toString("hex") + ".tmp";
  writeFileSync(
    tmp,
    JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), entries: idx.entries || [] }, null, 2) + "\n",
    "utf8",
  );
  renameSync(tmp, file);
}

function archiveSafeName(name) {
  return (
    String(name || "skill")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\.\./g, "-")
      .replace(/^[.\s-]+|[.\s-]+$/g, "")
      .slice(0, 80) || "skill"
  );
}

function normalizeCategory(cat) {
  const s = String(cat || "").trim();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(s)) return s;
  return "general";
}

export function listArchiveIndex(dataDir) {
  const idx = readArchiveIndex(dataDir);
  return { ok: true, entries: idx.entries.slice() };
}

/** 归档：技能目录打 tar.gz 到 _archive/global/<category>/<name>.tar.gz，原目录移除，registry 置 retired，index 登记。 */
export function archiveSkill(dataDir, idOrName, { projectId, category } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const item = findSkill(reg, idOrName, { projectId, includeRetired: true, forWrite: true });
    if (!item) throw new Error("找不到 skill");
    if (item.status === "retired") throw new Error("该 skill 已归档/退役");
    const p = skillPaths(dataDir);
    const root = p.root;
    const prevBodyPath = String(item.bodyPath || "");
    const bodyFile = join(root, prevBodyPath);
    const skillDir = dirname(bodyFile);
    assertInside(root, skillDir);
    if (!existsSync(join(skillDir, "SKILL.md"))) throw new Error("找不到 skill 正文（无法归档）");
    const cat = normalizeCategory(category || item.category);
    const safeName = archiveSafeName(item.name);
    const idx = readArchiveIndex(dataDir);
    let rel = join("_archive", "global", cat, safeName + ".tar.gz").replace(/\\/g, "/");
    let archiveFile = join(root, rel);
    assertInside(root, archiveFile);
    if (existsSync(archiveFile)) {
      const prev = idx.entries.find((e) => e.archive === rel);
      if (!prev || prev.id !== item.id) {
        rel = join("_archive", "global", cat, safeName + "__" + safeId(item.id) + ".tar.gz").replace(/\\/g, "/");
        archiveFile = join(root, rel);
        assertInside(root, archiveFile);
      }
    }
    mkdirSync(dirname(archiveFile), { recursive: true });
    const tmpTar = archiveFile + "." + process.pid + ".tmp";
    // P2-1：tar 顶层目录统一为 <id>/（目录名与 id 不一致的旧布局也可按 <id> 唤出恢复）。
    const srcBase = basename(skillDir);
    const topId = String(item.id);
    let stageDir = "";
    let tarCwd = dirname(skillDir);
    let tarEntry = srcBase;
    if (srcBase !== topId) {
      stageDir = join(p.root, "_archive", ".stage-" + process.pid + "-" + randomBytes(3).toString("hex"));
      mkdirSync(join(stageDir, topId), { recursive: true });
      cpSync(skillDir, join(stageDir, topId), { recursive: true });
      tarCwd = stageDir;
      tarEntry = topId;
    }
    try {
      runTar(["-czf", tmpTar, "-C", tarCwd, tarEntry]);
      renameSync(tmpTar, archiveFile);
    } catch (err) {
      try {
        rmSync(tmpTar, { force: true });
      } catch {}
      throw new Error("归档 tar 失败，已中止：" + String((err && err.message) || err));
    } finally {
      if (stageDir) {
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {}
      }
    }
    let sha256 = "";
    let bytes = 0;
    try {
      const buf = readFileSync(archiveFile);
      sha256 = createHash("sha256").update(buf).digest("hex");
      bytes = buf.length;
    } catch {}
    const now = new Date().toISOString();
    const prevStatus = item.status;
    const entry = {
      host: "global",
      tier1: "global",
      category: cat,
      name: item.name,
      id: item.id,
      level: item.level,
      scope: item.scope,
      projectId: item.projectId || "",
      source: item.source || "user",
      triggers: Array.isArray(item.triggers) ? item.triggers.slice(0, 20) : [],
      description: String(item.description || ""),
      whenToUse: String(item.whenToUse || ""),
      version: Number(item.version) || 1,
      statusBefore: prevStatus,
      bodyPathBefore: prevBodyPath,
      archive: rel,
      sha256,
      bytes,
      at: now,
    };
    // P2-2：先写 tar + index 条目，再改 registry、最后删原目录（崩溃后 index 已有条目，可重复归档/唤出恢复）。
    idx.entries = idx.entries.filter((e) => !(String(e.host) === "global" && String(e.id) === String(item.id)));
    idx.entries.push(entry);
    writeArchiveIndex(dataDir, idx);
    item.status = "retired";
    item.bodyPath = rel;
    item.sync = {};
    item.archivedAt = now;
    item.archivedFrom = { status: prevStatus, bodyPath: prevBodyPath, level: item.level, scope: item.scope, projectId: item.projectId || "" };
    item.updatedAt = now;
    reg.items = reg.items.map((s) => (s.id === item.id ? item : s));
    writeRegistry(dataDir, reg);
    let cleanupPending = "";
    try {
      rmSync(skillDir, { recursive: true, force: true });
    } catch (err) {
      cleanupPending = prevBodyPath.replace(/\/[^/]*$/, "");
      item.archiveCleanupPending = cleanupPending;
      try {
        writeRegistry(dataDir, reg);
      } catch {}
    }
    return { ok: true, item, archive: rel, sha256, category: cat, bytes, ...(cleanupPending ? { cleanupPending } : {}) };
  } finally {
    release();
  }
}

/** 唤出：校验 tar sha256/条目路径 → 解包回原 bodyPath 位置 → 恢复原状态与 registry/index。 */
export function unarchiveSkill(dataDir, idOrName, { projectId } = {}) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const p = skillPaths(dataDir);
    const root = p.root;
    const idx = readArchiveIndex(dataDir);
    // 清理上次唤出中断留下的 .restore-* 临时目录（已持锁，串行安全）。
    try {
      for (const n of readdirSync(root)) {
        if (/^\.restore-\d+-/.test(n)) {
          try {
            rmSync(join(root, n), { recursive: true, force: true });
          } catch {}
        }
      }
    } catch {}
    const item = findSkill(reg, idOrName, { projectId, includeRetired: true, forWrite: true });
    const entries = idx.entries.filter(
      (e) => String(e.host) === "global" && ((item && String(e.id) === String(item.id)) || e.name === idOrName || e.id === idOrName),
    );
    if (!entries.length) {
      // P2-3：兼容旧 retireSkill（_archive/<id>/vN/SKILL.md，无 index 条目）：按旧路径恢复正文并移走旧版本目录。
      const oldRel = String((item && item.bodyPath) || "").replace(/\\/g, "/");
      if (item && item.status === "retired" && /^_archive\/[^/]+\/v\d+\/SKILL\.md$/i.test(oldRel)) {
        const oldFile = join(root, oldRel);
        assertInside(root, oldFile);
        if (!existsSync(oldFile)) throw new Error("旧式退役正文不存在：" + oldRel);
        const text = readFileSync(oldFile, "utf8");
        const statusBefore = Number(item.level) === 2 ? "candidate" : "active";
        const rel = bodyRelPath({
          level: Number(item.level) || 1,
          scope: item.scope === "project" ? "project" : "global",
          projectId: item.projectId || "",
          id: item.id,
          status: statusBefore,
        }).replace(/\\/g, "/");
        const targetFile = join(root, rel);
        assertInside(root, targetFile);
        const targetDir = dirname(targetFile);
        if (existsSync(targetDir)) {
          // 旧 retireSkill 只移动 SKILL.md，原目录可能残留 .skill-meta.json；仅此时允许复用，其它内容拒绝覆盖。
          const extra = readdirSync(targetDir).filter((n) => n !== ".skill-meta.json");
          if (extra.length) throw new Error("目标目录已存在，拒绝覆盖");
        } else {
          mkdirSync(dirname(targetDir), { recursive: true });
        }
        cpSync(dirname(oldFile), targetDir, { recursive: true });
        try {
          const legacyRoot = join(p.archive, "_legacy-restored");
          mkdirSync(legacyRoot, { recursive: true });
          renameSync(join(p.archive, item.id), join(legacyRoot, item.id + "-" + Date.now()));
        } catch {}
        item.status = statusBefore;
        item.bodyPath = rel;
        item.bodySha = hashText(text);
        item.archivedAt = "";
        try {
          delete item.archivedFrom;
        } catch {}
        item.legacyRestoredAt = new Date().toISOString();
        item.updatedAt = new Date().toISOString();
        writeMeta(dataDir, item);
        writeRegistry(dataDir, reg);
        return { ok: true, item, restoredFrom: oldRel, legacy: true };
      }
      throw new Error("未找到归档条目（无法唤出）");
    }
    entries.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    const entry = entries[0];
    if (item && item.status !== "retired") throw new Error("该 skill 未归档（无需唤出）");
    const archiveFile = join(root, String(entry.archive || ""));
    assertInside(root, archiveFile);
    if (!existsSync(archiveFile)) throw new Error("归档文件不存在：" + entry.archive);
    try {
      const buf = readFileSync(archiveFile);
      const sha = createHash("sha256").update(buf).digest("hex");
      if (entry.sha256 && sha !== entry.sha256) throw new Error("归档文件校验失败（sha256 不一致）");
    } catch (err) {
      if (/sha256/.test(String((err && err.message) || err))) throw err;
      throw new Error("归档文件不可读：" + entry.archive);
    }
    const list = String(runTar(["-tzf", archiveFile]) || "").split(/\r?\n/).filter(Boolean);
    for (const name of list) {
      if (!name || name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name) || name.split(/[\\/]+/).includes("..")) {
        throw new Error("归档条目含非法路径，拒绝解包");
      }
    }
    const tmpDir = join(root, ".restore-" + process.pid + "-" + randomBytes(3).toString("hex"));
    mkdirSync(tmpDir, { recursive: true });
    try {
      runTar(["-xzf", archiveFile, "-C", tmpDir]);
      const id = String(entry.id || (item && item.id) || "");
      const srcDir = join(tmpDir, id);
      if (!existsSync(join(srcDir, "SKILL.md"))) throw new Error("归档内容缺少 SKILL.md");
      const statusBefore = ["active", "candidate", "rejected"].includes(entry.statusBefore) ? entry.statusBefore : "active";
      const scope = entry.scope === "project" ? "project" : "global";
      const pid = scope === "project" ? String(entry.projectId || (item && item.projectId) || "") : "";
      let rel = String(entry.bodyPathBefore || "");
      if (!rel) {
        if (entry.level === 2 || (statusBefore === "candidate" && entry.level === 2)) rel = join("candidates", id, "SKILL.md").replace(/\\/g, "/");
        else if (scope === "project") rel = join("projects", pid, id, "SKILL.md").replace(/\\/g, "/");
        else rel = join("global", id, "SKILL.md").replace(/\\/g, "/");
      }
      if (String(rel).replace(/\\/g, "/").startsWith("_archive/")) throw new Error("归档条目原路径非法");
      const targetFile = join(root, rel);
      assertInside(root, targetFile);
      const targetDir = dirname(targetFile);
      if (existsSync(targetDir)) {
        // P2-2：崩溃/清理失败留下的同内容残留目录可替换；内容不同则拒绝覆盖。
        let same = false;
        try {
          const a = readFileSync(join(targetDir, "SKILL.md"), "utf8");
          const b = readFileSync(join(srcDir, "SKILL.md"), "utf8");
          const extra = readdirSync(targetDir).filter((n) => n !== "SKILL.md" && n !== ".skill-meta.json");
          same = a === b && extra.length === 0;
        } catch {
          same = false;
        }
        if (!same) throw new Error("目标目录已存在且内容不同，拒绝覆盖");
        rmSync(targetDir, { recursive: true, force: true });
      }
      mkdirSync(dirname(targetDir), { recursive: true });
      try {
        renameSync(srcDir, targetDir);
      } catch {
        cpSync(srcDir, targetDir, { recursive: true });
      }
      const text = readFileSync(targetFile, "utf8");
      let nextItem = item;
      if (!nextItem) {
        nextItem = {
          id,
          name: String(entry.name || id),
          level: Number.isFinite(Number(entry.level)) ? Number(entry.level) : 1,
          scope,
          projectId: pid,
          source: entry.source ? String(entry.source) : "user",
          status: statusBefore,
          description: String(entry.description || ""),
          whenToUse: String(entry.whenToUse || ""),
          triggers: Array.isArray(entry.triggers) && entry.triggers.length ? entry.triggers : [String(entry.name || id)],
          version: Number(entry.version) || 1,
          createdAt: entry.at || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          approvedAt: "",
          approvedBy: "",
          lastUsedAt: "",
          useCount: 0,
          relatedMemory: [],
          evidence: [],
          sync: {},
        };
        reg.items.push(nextItem);
      }
      nextItem.status = statusBefore;
      nextItem.bodyPath = rel;
      nextItem.bodySha = hashText(text);
      nextItem.archivedAt = "";
      try {
        delete nextItem.archivedFrom;
      } catch {}
      nextItem.updatedAt = new Date().toISOString();
      writeMeta(dataDir, nextItem);
      writeRegistry(dataDir, reg);
      idx.entries = idx.entries.filter((e) => e !== entry && !(String(e.host) === "global" && String(e.id) === String(nextItem.id)));
      writeArchiveIndex(dataDir, idx);
      try {
        rmSync(archiveFile, { force: true });
      } catch {}
      return { ok: true, item: nextItem, restoredFrom: entry.archive };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  } finally {
    release();
  }
}

// ── 1.6.0 F6：宿主 Skill hostState（excluded/archived/restoredAt）与 host 归档 index 条目工具 ──
export const HOST_STATE_HOSTS = ["opencode", "codex", "workbuddy", "pi", "hermes", "loomy"];

function normalizeHostState(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const h of HOST_STATE_HOSTS) {
    const cur = src[h] && typeof src[h] === "object" && !Array.isArray(src[h]) ? src[h] : {};
    out[h] = {
      excluded: Array.isArray(cur.excluded) ? cur.excluded.filter((x) => typeof x === "string") : [],
      archived: cur.archived && typeof cur.archived === "object" && !Array.isArray(cur.archived) ? cur.archived : {},
      restoredAt: cur.restoredAt && typeof cur.restoredAt === "object" && !Array.isArray(cur.restoredAt) ? cur.restoredAt : {},
    };
  }
  // 保留非标准 host 键（如 loomy-<id>）原样，避免丢数据
  for (const k of Object.keys(src)) {
    if (!out[k]) out[k] = src[k];
  }
  return out;
}

export function getHostState(dataDir) {
  try {
    const reg = readRegistry(dataDir);
    return normalizeHostState(reg.hostState);
  } catch {
    return normalizeHostState({});
  }
}

export function updateHostState(dataDir, mutator) {
  const release = acquire(dataDir);
  try {
    const reg = readRegistry(dataDir);
    if (reg.corrupt) throw new Error("registry 损坏，请先运行 rebuild");
    const cur = normalizeHostState(reg.hostState);
    const next = (typeof mutator === "function" ? mutator(cur) : null) || cur;
    reg.hostState = normalizeHostState(next);
    writeRegistry(dataDir, reg);
    return reg.hostState;
  } finally {
    release();
  }
}

export function addHostArchiveEntry(dataDir, entry) {
  const idx = readArchiveIndex(dataDir);
  idx.entries = (idx.entries || []).filter(
    (e) => !(String(e.host) === String(entry.host) && String(e.name) === String(entry.name) && String(e.host) !== "global"),
  );
  idx.entries.push(entry);
  writeArchiveIndex(dataDir, idx);
  return entry;
}

export function removeHostArchiveEntry(dataDir, host, name) {
  const idx = readArchiveIndex(dataDir);
  const before = (idx.entries || []).length;
  idx.entries = (idx.entries || []).filter(
    (e) => !(String(e.host) === String(host) && String(e.name) === String(name) && String(e.host) !== "global"),
  );
  if (idx.entries.length !== before) writeArchiveIndex(dataDir, idx);
  return before - idx.entries.length;
}
