// 1.5.0 资产台账：模板、解析、校验与查重。纯函数，不读写文件。
// 规范来源：docs/1.5.0-DESIGN.md 第 3 节。
import { createHash } from "node:crypto";

export const ASSET_COLUMNS = Object.freeze([
  "序号",
  "资产名称",
  "资产类型",
  "时间（定稿或创建）",
  "更新时间",
  "版本",
  "有效性",
  "内容说明",
  "功能作用",
  "关键词命中",
  "位置",
  "备注",
]);

export const CHANGE_COLUMNS = Object.freeze([
  "时间",
  "序号",
  "变更类型",
  "旧版本",
  "新版本",
  "原因",
  "操作者/会话",
]);

export const VALIDITY = Object.freeze(["生效", "待核", "已否决待处置", "历史归档", "已清理", "临时"]);

export const ARCHIVED_VALIDITY = Object.freeze(["已否决待处置", "历史归档", "已清理"]);

export const SELF_LEDGER_PATH = "docs/资产台账.md";
export const SELF_LEDGER_NAME = "资产台账";

const TEMPLATE_TIME = "2026-12-07T00:00:00+08:00";
const VALIDITY_TEXT = VALIDITY.join("/");
const SEQ_RE = /^A-\d{4}$/;

function isValidSeq(seq) {
  return SEQ_RE.test(seq) && Number(seq.slice(2)) >= 1;
}

// ── 模板 ──────────────────────────────────────────────────────────────

function escapeCell(value) {
  return String(value == null ? "" : value)
    .replace(/\|/g, "\\|")
    .replace(/\r\n|\r|\n/g, "<br>");
}

function renderTable(columns, rows) {
  const head = "| " + columns.join(" | ") + " |";
  const sep = "|" + columns.map(() => "---").join("|") + "|";
  const body = rows.map((row) => "| " + columns.map((col) => escapeCell(row[col])).join(" | ") + " |");
  return [head, sep, ...body].join("\n");
}

/**
 * 渲染资产台账初始模板。
 * 12 列资产表 + 变更记录 7 列表；自带台账自身一行，生成后即可通过校验。
 */
export function renderLedgerTemplate() {
  const self = {
    "序号": "A-0001",
    "资产名称": SELF_LEDGER_NAME,
    "资产类型": "台账",
    "时间（定稿或创建）": TEMPLATE_TIME,
    "更新时间": TEMPLATE_TIME,
    "版本": "v1.0.0",
    "有效性": "生效",
    "内容说明": "本项目全部资产的唯一登记与变更追溯台账",
    "功能作用": "统一登记、校验、查重与删除追溯",
    "关键词命中": "资产;台账;校验;唯一性",
    "位置": SELF_LEDGER_PATH,
    "备注": "台账自身；不写自身内容哈希，哈希记入变更记录或独立 manifest",
  };
  const selfChange = {
    "时间": TEMPLATE_TIME,
    "序号": "A-0001",
    "变更类型": "新增",
    "旧版本": "-",
    "新版本": "v1.0.0",
    "原因": "建立台账基线",
    "操作者/会话": "项目初始化",
  };
  // 新项目初始化即登记三件套自身，避免“建了空账、check 覆盖率立刻漏登”。
  const agentsRow = {
    "序号": "A-0002",
    "资产名称": "AGENTS.md",
    "资产类型": "文档",
    "时间（定稿或创建）": TEMPLATE_TIME,
    "更新时间": TEMPLATE_TIME,
    "版本": "v1.0.0",
    "有效性": "生效",
    "内容说明": "项目治理入口：四条 P0、六目录、禁止项",
    "功能作用": "唯一治理入口",
    "关键词命中": "AGENTS;治理;P0",
    "位置": "AGENTS.md",
    "备注": "项目初始化生成",
  };
  const progressRow = {
    "序号": "A-0003",
    "资产名称": "progress.md",
    "资产类型": "文档",
    "时间（定稿或创建）": TEMPLATE_TIME,
    "更新时间": TEMPLATE_TIME,
    "版本": "v1.0.0",
    "有效性": "生效",
    "内容说明": "任务进度总表：15 列、五维、独立复核",
    "功能作用": "唯一任务进度事实源",
    "关键词命中": "progress;进度;任务",
    "位置": "progress.md",
    "备注": "项目初始化生成",
  };
  const agentsChange = {
    "时间": TEMPLATE_TIME,
    "序号": "A-0002",
    "变更类型": "新增",
    "旧版本": "-",
    "新版本": "v1.0.0",
    "原因": "建立台账基线",
    "操作者/会话": "项目初始化",
  };
  const progressChange = {
    "时间": TEMPLATE_TIME,
    "序号": "A-0003",
    "变更类型": "新增",
    "旧版本": "-",
    "新版本": "v1.0.0",
    "原因": "建立台账基线",
    "操作者/会话": "项目初始化",
  };

  return [
    "# 资产台账",
    "",
    "> 规则：12 列固定；有效性只允许 " + VALIDITY_TEXT + "；序号 A-0001 起，永不复用。",
    "> 同资产一条：移动/重命名更新原行，不新建；删除保留原行并改有效性，同时在变更记录标「删除」。",
    "> 位置使用相对项目根的 POSIX 路径；台账自身也必须登记。",
    "",
    renderTable(ASSET_COLUMNS, [self, agentsRow, progressRow]),
    "",
    "## 变更记录",
    "",
    "> 删除：原行有效性改为「已否决待处置」或「历史归档」，此处登记「删除」；原行不得从台账移除。",
    "",
    renderTable(CHANGE_COLUMNS, [selfChange, agentsChange, progressChange]),
    "",
  ].join("\n");
}

// ── Markdown 表格解析 ────────────────────────────────────────────────

function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) {
    let slashes = 0;
    for (let i = s.length - 2; i >= 0 && s[i] === "\\"; i--) slashes++;
    if (slashes % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparator(cells) {
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")))
  );
}

function headerEquals(actual, expected) {
  return actual.length === expected.length && actual.every((cell, i) => cell === expected[i]);
}

function extractTables(markdown) {
  const lines = markdown.split(/\r\n|\r|\n/);
  const tables = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = "";
      continue;
    }
    if (fence) continue;
    if (!/^\s*\|/.test(line)) continue;
    if (i + 1 >= lines.length) continue;
    const header = splitRow(line);
    const sep = splitRow(lines[i + 1]);
    if (!isSeparator(sep)) continue;

    const rows = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const rowLine = lines[j];
      if (!/^\s*\|/.test(rowLine)) break;
      const cells = splitRow(rowLine);
      if (isSeparator(cells)) continue;
      rows.push({ cells, line: j + 1 });
    }
    tables.push({ header, headerLine: i + 1, rows });
    i = j - 1;
  }
  return tables;
}

function rowsFromTable(table, columns) {
  const rows = [];
  for (const item of table.rows) {
    if (item.cells.every((cell) => cell === "")) continue;
    if (item.cells.length !== columns.length) {
      rows.push({ error: `第 ${item.line} 行有 ${item.cells.length} 列，应为 ${columns.length} 列`, line: item.line });
      continue;
    }
    const row = {};
    columns.forEach((col, idx) => {
      row[col] = item.cells[idx];
    });
    rows.push({ row });
  }
  return rows;
}

function parseLedgerDetailed(markdown) {
  const text = String(markdown == null ? "" : markdown).replace(/^\uFEFF/, "");
  const errors = [];
  const tables = extractTables(text);

  const assetTables = tables.filter((table) => headerEquals(table.header, ASSET_COLUMNS));
  const changeTables = tables.filter((table) => headerEquals(table.header, CHANGE_COLUMNS));

  let assetTable = null;
  if (!assetTables.length) {
    const near = tables.find(
      (table) =>
        table.header.length === ASSET_COLUMNS.length &&
        table.header.includes("序号") &&
        table.header.includes("资产名称"),
    );
    if (near) {
      errors.push(
        "资产台账表头不匹配：实际 " +
          near.header.join(" | ") +
          "；应为 " +
          ASSET_COLUMNS.join(" | "),
      );
    } else {
      errors.push("缺少资产台账表/表头不是精确 12 列：" + ASSET_COLUMNS.join(" | "));
    }
  } else {
    assetTable = assetTables[0];
    if (assetTables.length > 1) {
      errors.push(`资产台账表重复：发现 ${assetTables.length} 个精确 ${ASSET_COLUMNS.length} 列表`);
    }
  }

  let changeTable = null;
  if (!changeTables.length) {
    const near = tables.find(
      (table) => table.header.length === CHANGE_COLUMNS.length && table.header.includes("变更类型"),
    );
    if (near) {
      errors.push(
        "变更记录表头不匹配：实际 " +
          near.header.join(" | ") +
          "；应为 " +
          CHANGE_COLUMNS.join(" | "),
      );
    } else {
      errors.push("缺少变更记录表/表头不是精确 7 列：" + CHANGE_COLUMNS.join(" | "));
    }
  } else {
    changeTable = changeTables[0];
    if (changeTables.length > 1) {
      errors.push(`变更记录表重复：发现 ${changeTables.length} 个精确 ${CHANGE_COLUMNS.length} 列表`);
    }
  }

  if (!/^#{1,6}\s+.*变更记录/m.test(text)) {
    errors.push("缺少变更记录章节标题：## 变更记录");
  }

  const rows = [];
  if (assetTable) {
    for (const item of rowsFromTable(assetTable, ASSET_COLUMNS)) {
      if (item.error) errors.push("资产行" + item.error.replace(/^第/, " 第"));
      else rows.push(item.row);
    }
  }

  const changes = [];
  if (changeTable) {
    for (const item of rowsFromTable(changeTable, CHANGE_COLUMNS)) {
      if (item.error) errors.push("变更记录行" + item.error.replace(/^第/, " 第"));
      else changes.push(item.row);
    }
  }

  return {
    rows,
    changes,
    errors,
    hasAssetTable: Boolean(assetTable),
    hasChangeTable: Boolean(changeTable),
  };
}

/**
 * 解析台账 Markdown。
 * @returns {{rows: object[], changes: object[], errors: string[]}}
 */
export function parseLedger(markdown) {
  const parsed = parseLedgerDetailed(markdown);
  return { rows: parsed.rows, changes: parsed.changes, errors: parsed.errors };
}

// ── 字段规范化 ──────────────────────────────────────────────────────

function normName(value) {
  return String(value == null ? "" : value).trim().replace(/\s+/g, " ").toLowerCase();
}

function normFunction(value) {
  return String(value == null ? "" : value)
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[。；;，,、.!！?？]+$/g, "")
    .toLowerCase();
}

function keywordSet(value) {
  const parts = Array.isArray(value)
    ? value.map((item) => String(item))
    : String(value == null ? "" : value).split(/<br\s*\/?>|[;；,，、|/\s]+/i);
  const set = new Set();
  for (const part of parts) {
    const key = part.trim().toLowerCase();
    if (key) set.add(key);
  }
  return set;
}

function normPath(value) {
  let path = String(value == null ? "" : value).trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/+/g, "/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path.toLowerCase();
}

function positionProblem(value, opts = {}) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return "位置为空";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "位置包含控制字符：" + raw;
  if (/(^|\/)[A-Za-z]:/.test(raw)) return "位置禁止盘符/绝对路径/用户名：" + raw;
  if (/^\\\\/.test(raw)) return "位置禁止绝对路径/网络路径/用户名：" + raw;
  if (raw.startsWith("/")) return "位置禁止绝对路径/用户名：" + raw;
  if (raw.startsWith("~")) return "位置禁止用户主目录/用户名：" + raw;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) return "位置禁止 URL：" + raw;
  if (raw.includes("\\")) return "位置必须使用 POSIX 斜杠 /（禁止反斜杠/绝对路径/用户名）：" + raw;
  if (raw.split("/").some((part) => part === "..")) return "位置禁止越出项目根目录（..）：" + raw;
  if (/(^|\/)(Users|Documents and Settings)\/[^/]+/i.test(raw)) {
    return "位置禁止包含用户名/用户主目录/绝对路径：" + raw;
  }
  if (/^(home)\/[^/]+/i.test(raw)) {
    return "位置禁止包含用户名/用户主目录：" + raw;
  }
  if (/(%USERPROFILE%|\$HOME|\$\{HOME\})/i.test(raw)) {
    return "位置禁止包含用户名/用户环境变量：" + raw;
  }

  const names = [];
  if (opts && opts.username) names.push(String(opts.username));
  if (opts && Array.isArray(opts.usernames)) names.push(...opts.usernames.map(String));
  const lowerParts = raw.toLowerCase().split("/");
  for (const name of names) {
    const user = name.trim().toLowerCase();
    if (user && lowerParts.includes(user)) return "位置禁止包含用户名：" + raw;
  }

  if (!normPath(raw) || normPath(raw) === ".") return "位置不能是项目根目录：" + raw;
  return "";
}

function pick(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return "";
}

function rowView(row) {
  return {
    seq: String(pick(row, ["序号", "seq", "id", "assetId"])).trim(),
    name: String(pick(row, ["资产名称", "name", "assetName", "title"])).trim(),
    keywords: pick(row, ["关键词命中", "keywords", "keyword"]),
    fn: String(pick(row, ["功能作用", "功能说明", "function", "purpose", "functionDesc"])).trim(),
    position: String(pick(row, ["位置", "position", "path", "location", "file"])).trim(),
    hash: String(pick(row, ["hash", "sha256", "sha", "contentHash", "内容哈希", "哈希"])).trim(),
    content: "",
  };
}

function candidateView(asset) {
  if (asset == null) return null;
  if (typeof asset === "string") {
    return { seq: "", name: "", keywords: "", fn: "", position: asset.trim(), hash: "", content: "" };
  }
  if (typeof asset !== "object") return null;
  const content = pick(asset, ["content", "text"]);
  return {
    seq: String(pick(asset, ["序号", "seq", "id", "assetId"])).trim(),
    name: String(pick(asset, ["资产名称", "name", "assetName", "title"])).trim(),
    keywords: pick(asset, ["关键词命中", "keywords", "keyword"]),
    fn: String(pick(asset, ["功能作用", "功能说明", "function", "purpose", "functionDesc"])).trim(),
    position: String(pick(asset, ["位置", "position", "path", "location", "file"])).trim(),
    hash: String(
      pick(asset, ["hash", "sha256", "sha", "contentHash", "内容哈希", "哈希"]),
    ).trim(),
    content: typeof content === "string" ? content : "",
  };
}

function normSeq(value) {
  return String(value == null ? "" : value).trim().toUpperCase();
}

function normHash(value) {
  let hash = String(value == null ? "" : value).trim().toLowerCase();
  if (hash.startsWith("sha256:")) hash = hash.slice(7).trim();
  if (!hash || hash === "-" || hash === "—") return "";
  return hash;
}

function sha256(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function normalizeFiles(input) {
  const map = new Map();
  const add = (position, hash, content) => {
    const pos = String(position == null ? "" : position).trim();
    if (!pos) return;
    let digest = normHash(hash);
    if (!digest && typeof content === "string") digest = sha256(content);
    const key = normPath(pos);
    const previous = map.get(key);
    map.set(key, {
      position: pos,
      hash: digest || (previous ? previous.hash : ""),
    });
  };

  if (input instanceof Map) {
    for (const [position, value] of input) {
      if (typeof value === "string") {
        add(position, value);
      } else if (value && typeof value === "object") {
        add(
          position,
          pick(value, ["hash", "sha256", "sha", "contentHash", "内容哈希", "哈希"]),
          pick(value, ["content", "text"]),
        );
      } else {
        add(position, "");
      }
    }
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        add(item, "");
        continue;
      }
      if (!item || typeof item !== "object") continue;
      add(
        pick(item, ["position", "path", "file", "location", "位置"]),
        pick(item, ["hash", "sha256", "sha", "contentHash", "内容哈希", "哈希"]),
        pick(item, ["content", "text"]),
      );
    }
  } else if (input && typeof input === "object") {
    for (const [position, value] of Object.entries(input)) {
      if (typeof value === "string") {
        add(position, value);
      } else if (value && typeof value === "object") {
        add(
          position,
          pick(value, ["hash", "sha256", "sha", "contentHash", "内容哈希", "哈希"]),
          pick(value, ["content", "text"]),
        );
      } else {
        add(position, "");
      }
    }
  }
  return map;
}

function assetHash(view, files) {
  const direct = normHash(view.hash);
  if (direct) return direct;
  if (typeof view.content === "string" && view.content) return sha256(view.content);
  const file = files.get(normPath(view.position));
  return file ? file.hash : "";
}

function duplicateReasons(a, b, files) {
  const reasons = [];
  const nameA = normName(a.name);
  const nameB = normName(b.name);
  if (nameA && nameA === nameB) reasons.push("名称相同");

  const fnA = normFunction(a.fn);
  const fnB = normFunction(b.fn);
  if (fnA && fnA === fnB) {
    const keysA = keywordSet(a.keywords);
    const keysB = keywordSet(b.keywords);
    let overlap = false;
    for (const key of keysA) {
      if (keysB.has(key)) {
        overlap = true;
        break;
      }
    }
    if (overlap) reasons.push("关键词重叠且功能说明相同");
  }

  if (a.position && b.position && normPath(a.position) === normPath(b.position)) {
    reasons.push("位置相同");
  }

  const hashA = assetHash(a, files);
  const hashB = assetHash(b, files);
  if (hashA && hashB && hashA === hashB) reasons.push("内容哈希相同");
  return reasons;
}

/**
 * 查重：名称相同、关键词重叠且功能说明相同、位置相同或内容哈希相同。
 * @param {object[]} rows 现有台账行
 * @param {object|string} asset 待登记资产（支持中文列名或 name/position/keywords 等别名）
 * @param {{files?: Array|object}} [opts]
 * @returns {{duplicate: boolean, matches: object[]}}
 */
export function checkDuplicateAsset(rows, asset, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const options = opts && typeof opts === "object" ? opts : {};
  const files = normalizeFiles(Array.isArray(options) ? options : options.files);
  const candidate = candidateView(asset);
  if (!candidate) return { duplicate: false, matches: [] };

  const matches = [];
  for (let index = 0; index < list.length; index++) {
    const row = list[index];
    if (!row || typeof row !== "object") continue;
    const view = rowView(row);
    if (candidate.seq && view.seq && normSeq(candidate.seq) === normSeq(view.seq)) continue;
    const reasons = duplicateReasons(candidate, view, files);
    if (!reasons.length) continue;
    // 命中项既可直接当台账行读取，也保留 index/reasons/row 只读元数据。
    const match = { ...row };
    Object.defineProperties(match, {
      index: { value: index, enumerable: false },
      reasons: { value: reasons, enumerable: false },
      row: { value: row, enumerable: false },
    });
    matches.push(match);
  }
  return { duplicate: matches.length > 0, matches };
}

// ── 校验 ────────────────────────────────────────────────────────────

function rowLabel(row, index) {
  const seq = String(row["序号"] == null ? "" : row["序号"]).trim();
  return seq || `第 ${index + 1} 条`;
}

/**
 * 校验台账 Markdown。
 * @param {string} markdown
 * @param {{files?: Array|object, username?: string, usernames?: string[]}} [opts]
 * @returns {{ok: boolean, errors: string[], stats: object}}
 */
export function validateLedger(markdown, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const parsed = parseLedgerDetailed(markdown);
  const errors = [...parsed.errors];
  const rows = parsed.rows;
  const changes = parsed.changes;
  const files = normalizeFiles(options.files);

  const stats = {
    rows: rows.length,
    changes: changes.length,
    byValidity: Object.fromEntries(VALIDITY.map((value) => [value, 0])),
    active: 0,
    archived: 0,
    invalidValidity: 0,
    duplicates: 0,
    selfRegistered: false,
    lastSequence: null,
    tempDeleted: 0,
    errors: 0,
  };

  const seqMap = new Map();
  const nameMap = new Map();

  if (parsed.hasAssetTable) {
    rows.forEach((row, index) => {
      const order = index + 1;
      const seq = String(row["序号"] == null ? "" : row["序号"]).trim();
      const name = String(row["资产名称"] == null ? "" : row["资产名称"]).trim();
      const type = String(row["资产类型"] == null ? "" : row["资产类型"]).trim();
      const validity = String(row["有效性"] == null ? "" : row["有效性"]).trim();
      const location = String(row["位置"] == null ? "" : row["位置"]).trim();

      if (!seq) {
        errors.push(`第 ${order} 条资产缺少序号`);
      } else if (!isValidSeq(seq)) {
        errors.push(`第 ${order} 条资产序号格式非法：${seq}（应为 A-0001 起）`);
      } else if (seqMap.has(seq)) {
        errors.push(`序号重复：${seq}（第 ${seqMap.get(seq) + 1}、${order} 条；序号唯一且永不复用）`);
      } else {
        seqMap.set(seq, index);
      }

      if (!name) {
        errors.push(`第 ${order} 条资产缺少资产名称`);
      } else {
        const key = normName(name);
        if (nameMap.has(key)) {
          errors.push(`资产名称重复：${name}（第 ${nameMap.get(key) + 1}、${order} 条；项目内必须唯一）`);
        } else {
          nameMap.set(key, index);
        }
      }

      if (!type) errors.push(`第 ${order} 条资产缺少资产类型`);

      if (!VALIDITY.includes(validity)) {
        stats.invalidValidity++;
        errors.push(`第 ${order} 条资产有效性非法：${validity || "(空)"}（只允许 ${VALIDITY_TEXT}）`);
      } else {
        stats.byValidity[validity]++;
        if (validity === "生效") stats.active++;
        if (ARCHIVED_VALIDITY.includes(validity)) stats.archived++;
      }

      const pathIssue = positionProblem(location, options);
      if (pathIssue) errors.push(`第 ${order} 条资产${pathIssue}`);
    });

    const selfRows = rows.filter((row) => normPath(row["位置"]) === normPath(SELF_LEDGER_PATH));
    const selfRow = selfRows.find((row) => String(row["资产名称"] || "").includes(SELF_LEDGER_NAME));
    if (!selfRows.length) {
      errors.push(
        `台账自身未登记：必须有一行 资产名称=${SELF_LEDGER_NAME}、位置=${SELF_LEDGER_PATH}`,
      );
    } else if (!selfRow) {
      errors.push(`台账自身行的资产名称必须包含「${SELF_LEDGER_NAME}」（位置 ${SELF_LEDGER_PATH}）`);
    }
    stats.selfRegistered = Boolean(selfRow);

    const seqNumbers = [...seqMap.keys()]
      .map((seq) => Number(seq.slice(2)))
      .filter((num) => Number.isFinite(num));
    if (seqNumbers.length) {
      stats.lastSequence = "A-" + String(Math.max(...seqNumbers)).padStart(4, "0");
    }

    const deleteCounts = new Map();
    const deletedSeen = new Set();
    const addCounts = new Map();
    const reuseSeqs = new Set();
    changes.forEach((change, index) => {
      const order = index + 1;
      const seq = String(change["序号"] == null ? "" : change["序号"]).trim();
      const type = String(change["变更类型"] == null ? "" : change["变更类型"]).trim();
      const isDelete = type.includes("删除");
      const isArchive = isDelete || type.includes("归档");
      const isAdd = type.includes("新增");

      if (!seq) {
        errors.push(`第 ${order} 条变更记录缺少序号`);
      } else if (!isValidSeq(seq)) {
        errors.push(`第 ${order} 条变更记录序号格式非法：${seq}（应为 A-0001 起）`);
      } else if (!seqMap.has(seq)) {
        const reason = String(change["原因"] == null ? "" : change["原因"]);
        const tempDelete = isDelete && /临时件/.test(reason) && options.allowTempDelete !== false;
        if (tempDelete) {
          stats.tempDeleted++;
        } else {
          errors.push(
            `第 ${order} 条变更记录引用不存在的序号：${seq}（删除必须保留原行，不得直接从台账移除；临时件清理需在原因注明“临时件”）`,
          );
        }
      }

      if (!type) errors.push(`第 ${order} 条变更记录缺少变更类型`);

      if (isArchive && seq) {
        deleteCounts.set(seq, (deleteCounts.get(seq) || 0) + 1);
        deletedSeen.add(seq);
        const row = rows.find((item) => String(item["序号"] || "").trim() === seq);
        if (row) {
          const validity = String(row["有效性"] == null ? "" : row["有效性"]).trim();
          if (!ARCHIVED_VALIDITY.includes(validity)) {
            errors.push(
              `变更记录标记删除/归档 ${seq}，但原行有效性为 ${validity || "(空)"}（应改为 已否决待处置 或 历史归档）`,
            );
          }
        }
      }

      if (isAdd && seq) {
        if (isValidSeq(seq)) addCounts.set(seq, (addCounts.get(seq) || 0) + 1);
        if (deletedSeen.has(seq)) {
          reuseSeqs.add(seq);
          errors.push(`序号复用：${seq} 已有删除记录，之后又登记新增（序号永不复用）`);
        }
      }
    });

    for (const [seq, count] of addCounts) {
      if (count > 1 && !reuseSeqs.has(seq)) {
        errors.push(`序号复用：${seq} 出现 ${count} 条新增记录（每个序号只能新增一次）`);
      }
    }

    rows.forEach((row, index) => {
      const seq = String(row["序号"] == null ? "" : row["序号"]).trim();
      const validity = String(row["有效性"] == null ? "" : row["有效性"]).trim();
      if (isValidSeq(seq) && ARCHIVED_VALIDITY.includes(validity) && !deleteCounts.has(seq)) {
        errors.push(`资产 ${rowLabel(row, index)} 有效性为 ${validity}，但变更记录缺少删除记录或归档记录`);
      }
    });

    const pairs = [];
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const reasons = duplicateReasons(rowView(rows[i]), rowView(rows[j]), files);
        if (reasons.length) pairs.push({ i, j, reasons });
      }
    }
    stats.duplicates = pairs.length;

    for (const pair of pairs) {
      const extra = pair.reasons.filter((reason) => reason !== "名称相同");
      if (!extra.length) continue;
      errors.push(
        `重复资产：${rowLabel(rows[pair.i], pair.i)} 与 ${rowLabel(rows[pair.j], pair.j)}（${extra.join("、")}）`,
      );
    }
  }

  stats.errors = errors.length;
  return { ok: errors.length === 0, errors, stats };
}
