// 1.5.0 progress 规范：15 列模板、解析、校验、detail 汇总。
// 纯函数：不读写文件、不依赖宿主运行时，可直接被 CLI/GUI/测试复用。

export const PROGRESS_COLUMNS = [
  "任务描述",
  "过关标准",
  "计划",
  "测试",
  "自检",
  "验收",
  "复核",
  "初盘通过标识",
  "复盘原因",
  "复盘测试",
  "复盘验收",
  "复盘通过标识",
  "证据/备注",
  "开始执行时间",
  "完成时间",
];

export const PROGRESS_HEADER = `| ${PROGRESS_COLUMNS.join(" | ")} |`;
const PROGRESS_SEPARATOR = `|${PROGRESS_COLUMNS.map(() => "---").join("|")}|`;

const COL = {
  task: 0,
  criteria: 1,
  plan: 2,
  test: 3,
  selfCheck: 4,
  accept: 5,
  review: 6,
  initialPass: 7,
  reworkReason: 8,
  reworkTest: 9,
  reworkAccept: 10,
  reworkPass: 11,
  evidence: 12,
  startedAt: 13,
  finishedAt: 14,
};

const DIMENSIONS = [
  ["计划", "plan"],
  ["测试", "test"],
  ["自检", "selfCheck"],
  ["验收", "accept"],
  ["复核", "review"],
];

const PASS_FLAGS = [
  ["初盘通过标识", "initialPass"],
  ["复盘通过标识", "reworkPass"],
];

const STAT_LABELS = {
  total: "任务总数",
  pass: "当前 pass",
  rework: "返工中",
  blocked: "阻塞",
};

const STAT_KEYS = {
  任务总数: "total",
  当前pass: "pass",
  返工中: "rework",
  阻塞: "blocked",
};

const REVIEW_RE = /复核\s*[:：]\s*([^\s@|]+)\s*@\s*(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?)/;
const BLOCKED_REASON_RE = /(?:^|[\s\[【（(])阻塞(?:[\]】）)]|[:：]|\s|$)/;
const BLOCKED_EN_RE = /^(?:\[?BLOCKED\]?)\b/i;

/** 生成 progress 模板。只保留 V7 标题、导读铁律、基线、A 段、15 列表头和统计。 */
export function renderProgressTemplate(project = "", opts = {}) {
  const projectText = String(project == null ? "" : project)
    .replace(/\r?\n/g, " ")
    .trim();
  const version = String(opts && opts.version ? opts.version : "").trim();
  const title = version
    ? `# ${projectText || "项目"} ${version} 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）`
    : "# 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）";
  return [
    title,
    "",
    "> 规则：每个任务独立验收；五维列（计划/测试/自检/验收/复核）完成打 ✔，严禁 x。",
    "> 未通过→返工→重测，直到通过；证据写入最后一列（截图/日志/变量值）。",
    "> 任务总数见文末统计。",
    "> 唯一进度事实源。每完成一步立即勾销并补记证据。",
    "",
    "<!-- PROGRESS-GUIDE:BEGIN -->",
    '<a id="guide"></a>',
    "## 导读与铁律（progress 自带，防走偏）",
    "",
    "**铁律（只允许两种内容）**",
    "1. 任务行表格：表头固定 `" +
      PROGRESS_HEADER +
      "`；五维（计划/测试/自检/验收/复核）全 ✔ 且过关标准满足才可标「初盘通过标识」= pass，**严禁 x**；未过 → 返工 → 重测。「全过」= 初盘通过标识 pass 或 复盘通过标识 pass。",
    "2. **开工前检测闸门**：开始一条任务前必须先确认检测链齐全，缺什么先补什么，禁止未检测就开始干活。",
    "<!-- PROGRESS-GUIDE:END -->",
    "",
    "## 基线与范围",
    ...(version
      ? [
          `- 项目：${projectText}`,
          `- 版本：${version}`,
          `- 手册：${opts.baselineFile || ""}`,
          "- 既有体检：",
          "- 环境事实：",
          `- 基线依据：${opts.baselineFile || ""}`,
          `- 基线哈希：${opts.baselineHash || ""}`,
        ]
      : [`- 项目：${projectText}`, "- 手册：", "- 既有体检：", "- 环境事实："]),
    "",
    "## A 基线与环境闸门",
    "",
    PROGRESS_HEADER,
    PROGRESS_SEPARATOR,
    "",
    "## 统计",
    "- 任务总数：0",
    "- 当前 pass：0",
    "- 返工中：0",
    "- 阻塞：0",
    "",
  ].join("\n");
}

/**
 * 解析 progress/detail markdown。
 * stats 为按表内任务行重算的结果；declared 为文末「## 统计」声明值（detail 可无统计段）。
 */
export function parseProgress(markdown) {
  const text = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const rows = [];
  const errors = [];
  let exactHeaders = 0;
  let headerCandidates = 0;
  let fence = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (fence) {
      if (line[0] === fence && /^(`{3,}|~{3,})/.test(line)) fence = "";
      continue;
    }
    if (/^(`{3,}|~{3,})/.test(line)) {
      fence = line[0];
      continue;
    }
    if (!line.startsWith("|")) continue;

    const cells = splitCells(line);
    if (isSeparator(cells)) continue;

    if (cells[0] === "任务描述") {
      headerCandidates++;
      if (line === PROGRESS_HEADER) {
        exactHeaders++;
      } else {
        errors.push(
          `第 ${i + 1} 行表头不精确：15 列表头必须为 ${PROGRESS_HEADER}`,
        );
      }
      continue;
    }

    if (cells.length !== PROGRESS_COLUMNS.length) {
      errors.push(
        `第 ${i + 1} 行列数为 ${cells.length}，应为 ${PROGRESS_COLUMNS.length}`,
      );
      continue;
    }

    const row = makeRow(cells, i + 1, raw);
    checkRowShape(row, errors);
    rows.push(row);
  }

  if (exactHeaders === 0 && headerCandidates === 0) {
    errors.push("缺少 15 列 progress 表头（表头必须精确匹配规范）");
  }

  return {
    rows,
    stats: computeStats(rows),
    declared: readDeclaredStats(lines),
    errors,
  };
}

/** 校验 progress：结构、五维/标识取值、pass 条件、统计四项一致性。 */
export function validateProgress(markdown, opts = {}) {
  const options = typeof opts === "boolean" ? { requireReview: opts } : (opts || {});
  const requireReview = options.requireReview !== false;
  const parsed = parseProgress(markdown);
  const errors = [...parsed.errors];

  validateRowPasses(parsed.rows, requireReview, errors);

  if (!parsed.declared) {
    errors.push("缺少「## 统计」段（任务总数/当前 pass/返工中/阻塞）");
  } else {
    for (const key of ["total", "pass", "rework", "blocked"]) {
      const declared = parsed.declared[key];
      if (declared == null) {
        errors.push(`统计「${STAT_LABELS[key]}」缺失或不是非负整数`);
      } else if (declared !== parsed.stats[key]) {
        errors.push(
          `统计不符：「${STAT_LABELS[key]}」声明 ${declared}，表内实际 ${parsed.stats[key]}`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, stats: parsed.stats };
}

/**
 * 汇总 detail：主表每个 pass 行必须引用存在的 detail，且 detail 内所有任务 pass。
 * details 支持：数组 [{file,name,path,markdown,content,text}]、{文件名: markdown}、单个 markdown。
 */
export function rollupDetail(main, details) {
  const errors = [];
  const mainParsed = parseProgress(main);
  errors.push(...mainParsed.errors);
  const detailList = normalizeDetails(details);
  const checked = new Set();

  for (const row of mainParsed.rows) {
    if (!isPassRow(row)) continue;

    const refs = extractDetailRefs(row.evidence);
    if (refs.length === 0) {
      errors.push(
        `主表第 ${row.line} 行 pass 但「证据/备注」未引用 detail:<file>#task-<slug>`,
      );
      continue;
    }

    const seenFiles = new Set();
    for (const ref of refs) {
      const refKey = normalizePath(ref.file);
      if (seenFiles.has(refKey)) continue;
      seenFiles.add(refKey);

      const detail = findDetail(detailList, ref.file);
      if (!detail) {
        errors.push(`主表第 ${row.line} 行引用的 detail 不存在：${ref.file}`);
        continue;
      }

      const label = detail.name || ref.file;
      if (checked.has(label)) continue;
      checked.add(label);

      const parsed = parseProgress(detail.markdown);
      for (const error of parsed.errors) {
        errors.push(`detail ${label}：${error}`);
      }
      if (parsed.rows.length === 0) {
        errors.push(`detail ${label}：没有任何任务行`);
      }
      validateRowPasses(parsed.rows, true, errors, `detail ${label}：`);
      for (const detailRow of parsed.rows) {
        if (!isPassRow(detailRow)) {
          errors.push(
            `detail ${label} 第 ${detailRow.line} 行未 pass（${brief(detailRow.task)}）`,
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function splitCells(line) {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) {
    let backslashes = 0;
    for (let i = body.length - 2; i >= 0 && body[i] === "\\"; i--) backslashes++;
    if (backslashes % 2 === 0) body = body.slice(0, -1);
  }

  const cells = [];
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && body[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isSeparator(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function makeRow(cells, line, raw) {
  const row = {
    line,
    raw,
    cells,
    task: cells[COL.task],
    criteria: cells[COL.criteria],
    plan: cells[COL.plan],
    test: cells[COL.test],
    selfCheck: cells[COL.selfCheck],
    accept: cells[COL.accept],
    review: cells[COL.review],
    initialPass: cells[COL.initialPass],
    reworkReason: cells[COL.reworkReason],
    reworkTest: cells[COL.reworkTest],
    reworkAccept: cells[COL.reworkAccept],
    reworkPass: cells[COL.reworkPass],
    evidence: cells[COL.evidence],
    startedAt: cells[COL.startedAt],
    finishedAt: cells[COL.finishedAt],
  };
  row.pass = isPassRow(row);
  return row;
}

function checkRowShape(row, errors) {
  for (const [label, key] of DIMENSIONS) {
    const value = row[key];
    if (!dimensionValueOk(label, value)) {
      const hint = label === "复核" ? "（复核列可附 复核:<session>@<ISO>）" : "";
      errors.push(
        `第 ${row.line} 行「${label}」只允许 ✔ 或空${hint}，实际为 ${JSON.stringify(value)}`,
      );
    }
  }
  for (const [label, key] of PASS_FLAGS) {
    const value = row[key];
    if (value !== "" && value !== "pass") {
      errors.push(
        `第 ${row.line} 行「${label}」只允许 pass 或空，实际为 ${JSON.stringify(value)}`,
      );
    }
  }
}

function isPassRow(row) {
  return row.initialPass === "pass" || row.reworkPass === "pass";
}

// 复核列同时承担五维完成标记与独立复核证据：允许 ✔、空、或含合法复核标记的文本；
// 其余四维严格只允许 ✔ 或空。这样 `✔ 复核:ses_x@ISO` 与 `复核:ses_x@ISO` 都能表达。
function dimensionValueOk(label, value) {
  if (value === "" || value === "✔") return true;
  return label === "复核" && isReviewCell(value);
}

function dimensionDone(label, value) {
  if (value === "✔") return true;
  return label === "复核" && isReviewCell(value);
}

function isReviewCell(value) {
  if (!hasReviewMarker(value)) return false;
  return /^(?:✔\s*)?复核\s*[:：]/.test(value);
}

function computeStats(rows) {
  let pass = 0;
  let rework = 0;
  let blocked = 0;
  for (const row of rows) {
    if (isPassRow(row)) {
      pass++;
      continue;
    }
    if (isBlockedRow(row)) {
      blocked++;
      continue;
    }
    if (String(row.reworkReason || "").trim() !== "") rework++;
  }
  return { total: rows.length, pass, rework, blocked };
}

// 阻塞口径：复盘原因以「阻塞」开头/标记，或证据里显式写 [阻塞]。
// 未 pass 且有复盘原因 → 返工中；其余未 pass 行是尚未开始，不计入返工中。
function isBlockedRow(row) {
  const reason = String(row.reworkReason || "").trim();
  const evidence = String(row.evidence || "");
  return BLOCKED_REASON_RE.test(reason) || BLOCKED_EN_RE.test(reason) || /\[阻塞\]/.test(evidence);
}

function validateRowPasses(rows, requireReview, errors, prefix = "") {
  for (const row of rows) {
    const where = `${prefix}第 ${row.line} 行${row.task ? `（${brief(row.task)}）` : ""}`;

    if (row.initialPass === "pass") {
      const missing = DIMENSIONS.filter(([label, key]) => !dimensionDone(label, row[key])).map(
        ([label]) => label,
      );
      if (missing.length > 0) {
        errors.push(`${where} 初盘 pass 但五维未全 ✔（缺：${missing.join("、")}）`);
      }
      if (row.accept === "") {
        errors.push(`${where} 初盘 pass 但「验收」为空`);
      }
      if (row.evidence === "") {
        errors.push(`${where} 初盘 pass 但「证据/备注」为空`);
      }
      if (requireReview && !hasReviewMarker(row.review)) {
        errors.push(`${where} 初盘 pass 但「复核」缺少 复核:<session>@<ISO>`);
      }
    }

    if (row.reworkPass === "pass") {
      if (row.reworkReason === "") {
        errors.push(`${where} 复盘 pass 但「复盘原因」为空`);
      }
      if (row.reworkTest !== "✔") {
        errors.push(`${where} 复盘 pass 但「复盘测试」不是 ✔`);
      }
      if (row.reworkAccept !== "✔") {
        errors.push(`${where} 复盘 pass 但「复盘验收」不是 ✔`);
      }
      if (row.evidence === "") {
        errors.push(`${where} 复盘 pass 但「证据/备注」为空`);
      }
      if (requireReview && !hasReviewMarker(row.review)) {
        errors.push(`${where} 复盘 pass 但「复核」缺少 复核:<session>@<ISO>`);
      }
    }
  }
}

function hasReviewMarker(text) {
  const match = String(text || "").match(REVIEW_RE);
  if (!match) return false;
  return Number.isFinite(Date.parse(match[2]));
}

function readDeclaredStats(lines) {
  let start = -1;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (fence) {
      if (line[0] === fence && /^(`{3,}|~{3,})/.test(line)) fence = "";
      continue;
    }
    if (/^(`{3,}|~{3,})/.test(line)) {
      fence = line[0];
      continue;
    }
    if (/^##\s*统计\s*$/.test(line)) start = i;
  }
  if (start < 0) return null;

  const values = { total: null, pass: null, rework: null, blocked: null };
  fence = "";
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (fence) {
      if (line[0] === fence && /^(`{3,}|~{3,})/.test(line)) fence = "";
      continue;
    }
    if (/^(`{3,}|~{3,})/.test(line)) {
      fence = line[0];
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) break;

    const match = line.match(
      /^[-*]\s*(任务总数|当前\s*pass|返工中|阻塞)\s*[:：]\s*(.*)$/i,
    );
    if (!match) continue;
    const key = match[1].replace(/\s+/g, "").toLowerCase();
    const field = STAT_KEYS[key];
    if (field) values[field] = parseIntLoose(match[2]);
  }
  return values;
}

function parseIntLoose(text) {
  const match = String(text == null ? "" : text).match(/^\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

function brief(text, max = 32) {
  const value = String(text == null ? "" : text)
    .replace(/\s+/g, " ")
    .trim();
  if (value.length <= max) return value;
  return value.slice(0, max) + "…";
}

function extractDetailRefs(evidence) {
  const text = String(evidence || "");
  const re = /\bdetail\s*[:：]\s*`?([^\s`|#；;，,。]+)`?(?:#([A-Za-z0-9._-]+))?/gi;
  const refs = [];
  for (const match of text.matchAll(re)) {
    const file = match[1]
      .replace(/^[`"'（(\[]+/, "")
      .replace(/[`"'）)\],.;，。；、】]+$/, "");
    if (!file) continue;
    refs.push({ file, anchor: match[2] || "" });
  }
  return refs;
}

function normalizeDetails(details) {
  const out = [];
  const add = (name, markdown) => {
    if (markdown == null) return;
    out.push({ name: name ? String(name) : "", markdown: String(markdown) });
  };

  if (details == null) return out;

  if (typeof details === "string") {
    add("", details);
    return out;
  }

  if (details instanceof Map) {
    for (const [name, value] of details) {
      if (typeof value === "string") {
        add(name, value);
      } else if (value && typeof value === "object") {
        add(
          value.file || value.name || value.path || value.id || name,
          pickMarkdown(value),
        );
      }
    }
    return out;
  }

  if (Array.isArray(details)) {
    for (const item of details) {
      if (typeof item === "string") {
        add("", item);
      } else if (item && typeof item === "object") {
        add(
          item.file || item.name || item.path || item.filename || item.id || "",
          pickMarkdown(item),
        );
      }
    }
    return out;
  }

  if (typeof details === "object") {
    const content = pickMarkdown(details);
    if (content !== null) {
      add(
        details.file ||
          details.name ||
          details.path ||
          details.filename ||
          details.id ||
          "",
        content,
      );
      return out;
    }
    for (const [name, value] of Object.entries(details)) {
      if (typeof value === "string") {
        add(name, value);
      } else if (value && typeof value === "object") {
        add(
          value.file || value.name || value.path || value.id || name,
          pickMarkdown(value),
        );
      }
    }
  }

  return out;
}

function pickMarkdown(value) {
  if (!value || typeof value !== "object") return null;
  for (const key of ["markdown", "content", "text", "md", "body"]) {
    if (typeof value[key] === "string") return value[key];
  }
  return null;
}

function normalizePath(value) {
  return String(value || "")
    .trim()
    .replace(/^detail\s*[:：]\s*/i, "")
    .replace(/[`"']/g, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/#.*$/, "");
}

function findDetail(list, refFile) {
  const ref = normalizePath(refFile);
  const refBase = ref.split("/").pop();
  for (const detail of list) {
    if (!detail.name) continue;
    const name = normalizePath(detail.name);
    if (name === ref || name.split("/").pop() === refBase) return detail;
  }
  if (list.length === 1 && !list[0].name) return list[0];
  return null;
}
