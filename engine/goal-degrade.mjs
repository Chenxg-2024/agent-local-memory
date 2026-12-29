// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T410：无 hook 且不调用 MCP 宿主显式降级（END-DEGRADED）。
// - 显式降级提示：说明原因、可选手工/受限路径与能力边界；不写虚假自动支持状态（autoSupported/autoEveryTurn 恒 false）；不调用不存在的 hook；
// - 能力矩阵报告：8 类宿主三级能力（auto-hook 4 / explicit-mcp 3 / degraded 1）+ 样本来源（real/fixture 带依据才计入通过；none/unverified-fixture 不计通过）；
// - explicit-mcp 单独等级标注“按需/不保证每轮自动注入”；仅 auto-hook 可称自动每轮注入。
import { GOAL_HOSTS, CAPABILITY_LEVELS, SAMPLE_SOURCES, GOAL_HOST_CAPABILITY_MATRIX, capabilityOf, isTrustedSample, validateCapabilityMatrix } from "./goal-parser.mjs";
import { estimateTokens } from "./p0-budget.mjs";

export const DEGRADE_SCHEMA = "goal-degrade/1";
export const CAPABILITY_MATRIX_SCHEMA = "goal-capability-matrix/1";
export const DEGRADE_END_STATE = "END-DEGRADED";
export const DEGRADED_NOTICE_MARKER = "[agent-memory-goal-degraded]";

// 可选手工/受限路径（均 explicitCall=true、autoEveryTurn=false；不声明自动支持，不触发不存在的 hook）。
export const DEGRADED_MANUAL_PATHS = Object.freeze([
  Object.freeze({
    id: "manual-context-paste",
    title: "手工目标清单（通用兜底）",
    kind: "manual",
    requires: "无（不需要 hook 或 MCP）",
    steps: Object.freeze([
      "在每轮会话开头由用户或模型手工粘贴当前目标、验收条件与约束",
      "目标完成或取消后手工更新/删除该清单",
      "本路径不触发自动注入，不写入自动支持状态",
    ]),
    autoEveryTurn: false, explicitCall: true, available: true, recommended: true,
  }),
  Object.freeze({
    id: "manual-cli-add",
    title: "CLI 手工记录目标条目（可选）",
    kind: "manual",
    requires: "本机可运行 memory CLI",
    steps: Object.freeze([
      "执行 memory add \"<目标与验收条件>\" --scope project 手工保存目标条目（可按需加 --kind/--priority）",
      "用 memory list 或 memory search <关键词> 查看",
      "结束/取消后执行 memory forget <id> 或手工更新",
    ]),
    autoEveryTurn: false, explicitCall: true, available: true, recommended: false,
  }),
  Object.freeze({
    id: "mcp-explicit",
    title: "显式 MCP 调用 memory_goal_get（可选，若宿主支持 MCP）",
    kind: "explicit-mcp-optional",
    requires: "宿主支持 MCP 且已配置 agent-local-memory MCP 服务器",
    steps: Object.freeze([
      "按宿主 README 将宿主接入 ALM MCP 服务器（如 pi/hermes 的 mcp add 配置）",
      "需要时由用户/模型显式调用工具 memory_goal_get（幂等返回最新 /goal 块；按需，不保证每轮自动注入）",
      "接入后宿主能力等级为 explicit-mcp（仍非 auto-hook，不得声明自动每轮注入）",
    ]),
    autoEveryTurn: false, explicitCall: true, available: true, recommended: false,
  }),
]);

function clonePaths(host) {
  return DEGRADED_MANUAL_PATHS.map((p) => ({ id: p.id, title: p.title, kind: p.kind, requires: p.requires, steps: [...p.steps], autoEveryTurn: false, explicitCall: true, available: true, recommended: p.recommended === true, host }));
}

/** 自动支持状态（不写虚假自动支持）：仅“已验证（real 或带协议依据 fixture）且 auto-hook”可声明自动每轮注入；explicit-mcp 按需/不保证每轮自动；degraded 显式降级 END-DEGRADED；未验证行不声明任何自动支持。可选 rowOverride 使用传入矩阵行（r2 P2-1）。 */
export function autoSupportStatus(host, rowOverride = null) {
  const h = String(host == null ? "" : host).trim().toLowerCase();
  const cap = rowOverride && typeof rowOverride === "object" ? rowOverride : capabilityOf(h);
  const known = !!cap;
  const rawLevel = known ? String(cap.level || "") : "degraded";
  const level = known ? rawLevel : "degraded";
  const trusted = known ? isTrustedSample(cap) : false;
  const autoSupported = trusted && level === "auto-hook";
  const autoEveryTurn = autoSupported;
  const explicitMcpSupported = trusted && level === "explicit-mcp";
  const explicitReturnOnly = explicitMcpSupported;
  const degraded = known ? (trusted && level === "degraded") : true;
  const countedInPass = trusted;
  const note = !known
    ? "未知宿主：显式降级 END-DEGRADED（无自动支持，不声明自动每轮注入）"
    : !trusted
      ? "未验证/不计通过（不声明自动支持；仅 real 或带协议依据 fixture 才计入通过）"
      : level === "auto-hook"
        ? "每轮自动注入可见 /goal 块（仅 auto-hook 可声明）"
        : level === "explicit-mcp"
          ? "按需/不保证每轮自动注入（仅显式调用 memory_goal_get 返回幂等最新 /goal 块）"
          : "显式降级 END-DEGRADED（无自动支持，不声明自动每轮注入）";
  return {
    host: h || String((cap && cap.host) || "unknown"),
    label: (cap && (cap.label || cap.host)) || (h || "unknown"),
    level,
    sampleSource: cap ? cap.sampleSource : null,
    capabilityKnown: known,
    countedInPass,
    autoSupported,
    autoEveryTurn,
    explicitMcpSupported,
    explicitReturnOnly,
    degraded,
    endState: degraded ? DEGRADE_END_STATE : null,
    note,
  };
}

/** 显式降级提示（D1-DEGRADE → END-DEGRADED）：仅对 degraded 宿主（shell/未知宿主）生效；返回原因、可选手工路径、能力边界与不写虚假自动支持声明。r2：null 安全（degradedGuidance(null) 默认 shell）。 */
export function degradedGuidance(opts = {}) {
  const o = opts && typeof opts === "object" ? opts : {};
  const { host = "shell", label = "", goal = null } = o;
  const rawHost = String(host == null ? "" : host).trim();
  const h = rawHost.toLowerCase();
  const cap = capabilityOf(h);
  const level = cap ? cap.level : "degraded";
  const capInfo = cap
    ? { host: cap.host, label: cap.label || cap.host, level: cap.level, sampleSource: cap.sampleSource, evidence: cap.evidence || "", protocolBasis: cap.protocolBasis ? { ...cap.protocolBasis } : null, countedInPass: isTrustedSample(cap) }
    : null;
  const hostLabel = (cap && (cap.label || cap.host)) || label || rawHost || "unknown";
  if (level !== "degraded") {
    return {
      ok: false, code: "NOT_DEGRADED", schema: DEGRADE_SCHEMA, host: h, hostLabel,
      level, degraded: false, endState: null,
      autoSupported: level === "auto-hook", autoEveryTurn: level === "auto-hook", autoInjected: false,
      explicitMcpSupported: level === "explicit-mcp", explicitReturnOnly: level === "explicit-mcp",
      capabilityKnown: true, capability: capInfo, sampleSource: cap.sampleSource, countedInPass: capInfo.countedInPass,
      manualPathAvailable: true, manualPaths: clonePaths(h),
      note: level === "auto-hook" ? "auto-hook：有 hook，可每轮自动注入可见 /goal 块（非降级宿主）" : "explicit-mcp：仅显式 MCP 调用（按需，不保证每轮自动注入；非降级宿主）",
    };
  }
  const known = !!cap;
  const reason = known ? "no-hook-no-mcp" : "unknown-host";
  const sampleSource = known ? cap.sampleSource : null;
  const countedInPass = known ? isTrustedSample(cap) : false;
  const manualPaths = clonePaths(h);
  const goalId = goal && typeof goal === "object" ? String(goal.goalId || "") : "";
  const lines = [
    "【显式降级 END-DEGRADED】宿主 " + hostLabel + "（" + (h || "unknown") + "）" + (known ? "无 hook 且不调用 MCP" : "无样本/未知宿主") + "：/goal 不自动注入，不声明自动支持（level=degraded，autoSupported=false）。",
    known ? "能力边界：可解析目标文本，但不存在每轮自动注入通道，不调用不存在的 hook。" : "能力边界：未知宿主默认按 degraded 处理，未验证前不声明任何自动支持，不计入能力矩阵通过数。",
    "可选手工路径：" + manualPaths.map((p, i) => (i + 1) + ") " + p.title + "（" + p.steps[0] + "）").join("；"),
    goalId ? "当前目标 goalId=" + goalId + " 保持未注入（不写入自动支持状态）。" : "如需自动每轮注入请在 auto-hook 宿主使用；或改用显式 MCP 可用宿主（按需调用 memory_goal_get，不保证自动每轮）。",
  ];
  const hint = lines.join("\n");
  const noticeBlock = { text: hint, marker: DEGRADED_NOTICE_MARKER, tokens: estimateTokens(hint), endState: DEGRADE_END_STATE };
  return {
    ok: true, schema: DEGRADE_SCHEMA, host: h, hostLabel, level: "degraded", degraded: true, endState: DEGRADE_END_STATE,
    reason, capabilityKnown: known, capability: capInfo, sampleSource, countedInPass,
    autoSupported: false, autoEveryTurn: false, autoInjected: false,
    explicitMcpSupported: false, explicitReturnOnly: false,
    manualPathAvailable: true, manualPaths,
    hint, noticeBlock, marker: DEGRADED_NOTICE_MARKER,
    capabilityBoundary: { canParse: true, canAutoInject: false, canExplicitMcp: false, canManualPath: true, hookCalled: false, writesAutoSupportState: false, note: "不调用不存在的 hook；不写虚假自动支持状态（autoSupported/autoEveryTurn 恒 false）" },
    claims: { supported: false, autoSupported: false, autoEveryTurn: false, autoInjected: false, manualPathAvailable: true, endState: DEGRADE_END_STATE },
    noFakeAutoSupport: true,
  };
}

/** 将显式降级提示写入 system（清旧 goal/notice/conflict/degraded 块 → 写 [agent-memory-goal-degraded]；幂等且内容相同时不移位；r2：要求显式 host（缺省返回 HOST_REQUIRED 不改动）；可选 maxTokens 预算守卫（超预算返回 DEGRADED_NOTICE_OVER_BUDGET 不改动）；非降级宿主不改动）。 */
export function applyDegradedToSystem(system, opts = {}) {
  const o = opts && typeof opts === "object" ? opts : {};
  const hostRaw = o.host == null ? "" : String(o.host).trim();
  if (!Array.isArray(system)) return { kind: "none", applied: false, changed: false, tokens: 0, endState: null, autoSupported: false };
  if (!hostRaw) return { kind: "none", applied: false, changed: false, tokens: 0, endState: null, autoSupported: false, code: "HOST_REQUIRED", note: "applyDegradedToSystem 需要显式 host；未提供时不写入、不改动 system" };
  const g = degradedGuidance({ ...o, host: hostRaw });
  if (!g.ok) return { kind: "none", applied: false, changed: false, tokens: 0, endState: null, autoSupported: g.autoSupported === true, level: g.level, note: g.note || "" };
  const maxTokens = Number.isFinite(Number(o.maxTokens)) && Number(o.maxTokens) > 0 ? Number(o.maxTokens) : null;
  if (maxTokens !== null && g.noticeBlock.tokens > maxTokens) {
    return { kind: "degraded", applied: false, changed: false, tokens: 0, endState: DEGRADE_END_STATE, autoSupported: false, code: "DEGRADED_NOTICE_OVER_BUDGET", noticeTokens: g.noticeBlock.tokens, maxTokens, marker: DEGRADED_NOTICE_MARKER };
  }
  const textOf = (x) => (typeof x === "string" ? x : x && typeof x.text === "string" ? x.text : "");
  const markers = ["[agent-memory-goal]", "[agent-memory-goal-notice]", "[agent-memory-goal-conflict]", DEGRADED_NOTICE_MARKER];
  const rendered = DEGRADED_NOTICE_MARKER + "\n" + g.noticeBlock.text;
  let hadOther = false;
  let hadDeg = null;
  for (const item of system) {
    const s = textOf(item);
    if (s.includes(DEGRADED_NOTICE_MARKER)) hadDeg = s;
    if (s.includes("[agent-memory-goal]") || s.includes("[agent-memory-goal-notice]") || s.includes("[agent-memory-goal-conflict]")) hadOther = true;
  }
  // r2 P3-2：内容相同且无旧 goal/notice/conflict 块 → 直接返回 changed=false，不 splice/push 移动块。
  if (!hadOther && hadDeg === rendered) {
    return { kind: "degraded", applied: true, changed: false, tokens: g.noticeBlock.tokens, endState: DEGRADE_END_STATE, autoSupported: false, marker: DEGRADED_NOTICE_MARKER, removedOtherBlocks: false, keptInPlace: true };
  }
  for (let i = system.length - 1; i >= 0; i--) {
    const s = textOf(system[i]);
    if (markers.some((m) => s.includes(m))) system.splice(i, 1);
  }
  system.push(rendered);
  return { kind: "degraded", applied: true, changed: true, tokens: g.noticeBlock.tokens, endState: DEGRADE_END_STATE, autoSupported: false, marker: DEGRADED_NOTICE_MARKER, removedOtherBlocks: hadOther };
}

/** 能力矩阵报告：8 类宿主三级能力 + 来源 + 自动支持状态 + 是否计入通过（none/unverified-fixture 不计通过）。 */
export function capabilityMatrixReport(matrix = GOAL_HOST_CAPABILITY_MATRIX) {
  const list = Array.isArray(matrix) ? matrix : [];
  const v = validateCapabilityMatrix(list);
  const rows = list.map((row, i) => {
    const r = row && typeof row === "object" ? row : {};
    const level = String(r.level || "");
    const src = String(r.sampleSource || "");
    const trusted = isTrustedSample(r);
    // r2 P2-1：未验证/不计通过（none、unverified-fixture、缺依据）的行不声明任何能力支持（autoSupported/explicitMcp/degraded 均 false）。
    const autoEveryTurn = trusted && level === "auto-hook";
    const explicitMcp = trusted && level === "explicit-mcp";
    const degraded = trusted && level === "degraded";
    return {
      index: i, host: String(r.host || ""), label: String(r.label || r.host || ""), level, sampleSource: src,
      autoEveryTurn, autoSupported: autoEveryTurn, explicitMcp, explicitReturnOnly: explicitMcp, degraded, requiresManualPath: degraded,
      endState: degraded ? DEGRADE_END_STATE : null,
      countedInPass: trusted, passEligible: trusted, counted: trusted,
      noneNotCounted: src === "none" || src === "unverified-fixture" || !trusted,
      evidence: String(r.evidence || ""),
      protocolBasis: r.protocolBasis && typeof r.protocolBasis === "object" ? { file: String(r.protocolBasis.file || ""), line: r.protocolBasis.line == null ? null : r.protocolBasis.line, version: String(r.protocolBasis.version || "") } : null,
    };
  });
  const byLevel = { "auto-hook": 0, "explicit-mcp": 0, "degraded": 0 };
  for (const r of rows) if (CAPABILITY_LEVELS.includes(r.level)) byLevel[r.level]++;
  const uncounted = rows.filter((r) => !r.countedInPass).map((r) => r.host);
  return {
    ok: v.ok, schema: CAPABILITY_MATRIX_SCHEMA, productVersion: "1.6.0", releaseLabel: "1.6.0-fixed-r3",
    total: rows.length, countedTotal: v.countedTotal, byLevel, rows, uncountedHosts: uncounted,
    noneCountedAsPass: false, unverifiedCountedAsPass: false,
    autoSupportedHosts: rows.filter((r) => r.autoSupported).map((r) => r.host),
    explicitMcpHosts: rows.filter((r) => r.explicitMcp).map((r) => r.host),
    degradedHosts: rows.filter((r) => r.degraded).map((r) => r.host),
    validation: { ok: v.ok, errors: [...v.errors], counted: [...v.counted], total: v.total, countedTotal: v.countedTotal },
    rules: [
      "仅 auto-hook 可声明每轮自动注入（autoSupported/autoEveryTurn=true）",
      "explicit-mcp 单独等级：按需/不保证每轮自动注入（autoSupported=false）",
      "degraded 显式降级 END-DEGRADED：不自动注入、不声明自动支持，提供可选手工路径",
      "样本来源 real 或带协议依据的 fixture 才计入通过；none/unverified-fixture 不计通过（countedInPass=false）",
    ],
  };
}

/** 渲染能力矩阵 markdown（证据/文档；含 8 类宿主、自动支持状态、降级出口与手工路径）。 */
export function renderCapabilityMatrixMarkdown(report = capabilityMatrixReport()) {
  const r = report && typeof report === "object" ? report : capabilityMatrixReport();
  const lines = [];
  lines.push("# T410 能力矩阵（8 类宿主；auto-hook / explicit-mcp / degraded）");
  lines.push("");
  lines.push("- 产品版本：" + (r.productVersion || "1.6.0") + " / " + (r.releaseLabel || "1.6.0-fixed-r3") + "；schema：" + (r.schema || CAPABILITY_MATRIX_SCHEMA) + "；宿主总数 " + r.total + "；计入通过 " + r.countedTotal + "；none/unverified-fixture 不计通过（noneCountedAsPass=false）；校验 ok=" + (r.ok === true) + (r.validation && r.validation.errors && r.validation.errors.length ? "；errors=" + r.validation.errors.join(", ") : "。"));
  lines.push("- 规则：仅 auto-hook 可声明每轮自动注入；explicit-mcp 按需/不保证每轮自动注入；degraded 显式降级 END-DEGRADED（不自动注入、不声明自动支持、提供可选手工路径）；real 或带协议依据的 fixture 才计入通过，none/unverified-fixture 不计通过。");
  lines.push("");
  lines.push("| 宿主 | 标签 | 能力等级 | 样本来源 | 自动每轮 autoEveryTurn | 显式 MCP 按需 explicitMcp | 需手工路径 degraded | 计入通过 countedInPass | 依据 |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const row of r.rows) {
    const basis = row.protocolBasis ? "（" + row.protocolBasis.file + ":" + row.protocolBasis.line + " v" + row.protocolBasis.version + "）" : "";
    lines.push("| " + row.host + " | " + row.label + " | " + row.level + " | " + row.sampleSource + " | " + (row.autoEveryTurn ? "是" : "否") + " | " + (row.explicitMcp ? "是（按需/不保证每轮自动）" : "否") + " | " + (row.degraded ? "是（END-DEGRADED）" : "否") + " | " + (row.countedInPass ? "是" : "否（不计通过）") + " | " + String(row.evidence || "").replace(/\|/g, "/") + basis + " |");
  }
  lines.push("");
  lines.push("## 自动支持状态（不写虚假自动支持；按传入矩阵行渲染，未验证/不计通过行不声明自动支持）");
  lines.push("");
  for (const row of r.rows) {
    const st = autoSupportStatus(row.host, row);
    lines.push("- " + row.host + "（" + st.label + "）：autoSupported=" + st.autoSupported + " / autoEveryTurn=" + st.autoEveryTurn + " / explicitMcpSupported=" + st.explicitMcpSupported + " / degraded=" + st.degraded + " / endState=" + (st.endState || "-") + "；" + st.note);
  }
  lines.push("");
  lines.push("## 降级出口（D1-DEGRADE → END-DEGRADED）");
  lines.push("");
  lines.push("- 无 hook 且不调用 MCP 的宿主（degraded：如 shell，或未在矩阵中的未知宿主）输出显式降级提示：说明原因、可选手工/受限路径与能力边界；不写虚假自动支持状态；不调用不存在的 hook。");
  lines.push("- 可选手工路径（`degradedGuidance()`）：" + DEGRADED_MANUAL_PATHS.map((p) => p.id).join(" / ") + "（均 explicitCall=true、autoEveryTurn=false、available=true）。");
  lines.push("- 用户可按说明改用显式 MCP 可用宿主（" + (r.explicitMcpHosts || []).join("/") + "：按需调用 memory_goal_get，不保证自动每轮）。");
  return lines.join("\n") + "\n";
}

export const GOAL_HOSTS_FOR_DEGRADE = GOAL_HOSTS;
export const CAPABILITY_LEVELS_FOR_DEGRADE = CAPABILITY_LEVELS;
export const SAMPLE_SOURCES_FOR_DEGRADE = SAMPLE_SOURCES;
