// Author: Ansel · Chen
// T410：无 hook 且不调用 MCP 宿主显式降级（END-DEGRADED）+ 可选手工路径 + 不写虚假自动支持状态 + 能力矩阵（none/unverified 不计通过）。
import { GOAL_HOSTS, GOAL_HOST_CAPABILITY_MATRIX, SAMPLE_SOURCES, capabilityOf, isTrustedSample, validateCapabilityMatrix } from "../engine/goal-parser.mjs";
import {
  DEGRADE_SCHEMA, CAPABILITY_MATRIX_SCHEMA, DEGRADE_END_STATE, DEGRADED_NOTICE_MARKER, DEGRADED_MANUAL_PATHS,
  autoSupportStatus, degradedGuidance, applyDegradedToSystem, capabilityMatrixReport, renderCapabilityMatrixMarkdown, GOAL_HOSTS_FOR_DEGRADE,
} from "../engine/goal-degrade.mjs";
import { planGoalInjection, explicitGoalGet, GOAL_DEGRADED_HINT } from "../engine/goal-runtime.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const clone = (v) => JSON.parse(JSON.stringify(v));
const GOAL = { goalId: "g-t410", revision: 2, status: "active", summary: "完成 T410 降级测试", acceptance: ["降级提示明确"], constraints: ["不写虚假自动支持"] };

try {
  // 1) 常量与可选手工路径
  const ids = DEGRADED_MANUAL_PATHS.map((p) => p.id);
  const stepsText = DEGRADED_MANUAL_PATHS.map((p) => p.steps.join(" ")).join(" ");
  check("常量与手工路径：DEGRADE_SCHEMA=goal-degrade/1、CAPABILITY_MATRIX_SCHEMA=goal-capability-matrix/1、DEGRADE_END_STATE=END-DEGRADED、marker=[agent-memory-goal-degraded]、GOAL_HOSTS_FOR_DEGRADE 8 类；DEGRADED_MANUAL_PATHS 3 条 id=[manual-context-paste,manual-cli-add,mcp-explicit] 唯一、每条 title/kind/requires/steps(≥2)/autoEveryTurn=false/explicitCall=true/available=true、至少 1 条 recommended；步骤文案含 memory add/memory forget/memory_goal_get；无“自动每轮注入”作为该路径能力（路径均按需）",
    DEGRADE_SCHEMA === "goal-degrade/1" && CAPABILITY_MATRIX_SCHEMA === "goal-capability-matrix/1" && DEGRADE_END_STATE === "END-DEGRADED" && DEGRADED_NOTICE_MARKER === "[agent-memory-goal-degraded]" && GOAL_HOSTS_FOR_DEGRADE.length === 8 && DEGRADED_MANUAL_PATHS.length === 3 &&
    JSON.stringify(ids) === JSON.stringify(["manual-context-paste", "manual-cli-add", "mcp-explicit"]) && new Set(ids).size === 3 &&
    DEGRADED_MANUAL_PATHS.every((p) => p.title && p.kind && p.requires && Array.isArray(p.steps) && p.steps.length >= 2 && p.autoEveryTurn === false && p.explicitCall === true && p.available === true) && DEGRADED_MANUAL_PATHS.some((p) => p.recommended === true) &&
    stepsText.includes("memory add") && stepsText.includes("memory forget") && stepsText.includes("memory_goal_get"),
    JSON.stringify({ ids, counts: DEGRADED_MANUAL_PATHS.map((p) => p.steps.length) }));

  // 2) 能力矩阵报告（默认矩阵）
  const rep = capabilityMatrixReport();
  const rowOf = Object.fromEntries(rep.rows.map((r) => [r.host, r]));
  check("能力矩阵报告（默认）：ok=true/schema/total=8/countedTotal=8/byLevel{auto-hook:4,explicit-mcp:3,degraded:1}/uncountedHosts=[]/noneCountedAsPass=false/unverifiedCountedAsPass=false/validation.errors=[]/rules 4 条；autoSupportedHosts=[opencode,codex,workbuddy,loomy]；explicitMcpHosts=[pi,hermes,generic-mcp]；degradedHosts=[shell]；8 行均带 host/label/level/sampleSource/evidence/protocolBasis(file,version)/countedInPass=true；rows 的 autoEveryTurn/autoSupported 仅 auto-hook 为 true、explicitMcp 仅 3 个、degraded 仅 shell 且 endState=END-DEGRADED、requiresManualPath=degraded",
    rep.ok === true && rep.schema === CAPABILITY_MATRIX_SCHEMA && rep.total === 8 && rep.countedTotal === 8 && rep.byLevel["auto-hook"] === 4 && rep.byLevel["explicit-mcp"] === 3 && rep.byLevel.degraded === 1 && rep.uncountedHosts.length === 0 && rep.noneCountedAsPass === false && rep.unverifiedCountedAsPass === false && rep.validation.ok === true && rep.validation.errors.length === 0 && rep.rules.length === 4 &&
    JSON.stringify(rep.autoSupportedHosts) === JSON.stringify(["opencode", "codex", "workbuddy", "loomy"]) && JSON.stringify(rep.explicitMcpHosts) === JSON.stringify(["pi", "hermes", "generic-mcp"]) && JSON.stringify(rep.degradedHosts) === JSON.stringify(["shell"]) &&
    rep.rows.length === 8 && rep.rows.every((r) => r.host && r.label && r.level && r.sampleSource && r.evidence && r.protocolBasis && r.protocolBasis.file && r.protocolBasis.version && r.countedInPass === true && r.passEligible === true) &&
    rep.rows.every((r) => r.autoEveryTurn === (r.level === "auto-hook") && r.autoSupported === (r.level === "auto-hook") && r.explicitMcp === (r.level === "explicit-mcp") && r.degraded === (r.level === "degraded") && r.requiresManualPath === (r.level === "degraded") && r.endState === (r.level === "degraded" ? "END-DEGRADED" : null)) && rowOf.shell.endState === "END-DEGRADED",
    JSON.stringify({ byLevel: rep.byLevel, auto: rep.autoSupportedHosts, explicit: rep.explicitMcpHosts, degraded: rep.degradedHosts, ok: rep.ok }));

  // 3) 能力矩阵 none / unverified-fixture / 缺依据不计通过（r2 P2-1：未验证行不声明自动支持/显式/degraded，autoSupportedHosts 不含未验证宿主）
  const m3a = clone(GOAL_HOST_CAPABILITY_MATRIX); m3a.find((r) => r.host === "pi").sampleSource = "none";
  const r3a = capabilityMatrixReport(m3a); const v3a = validateCapabilityMatrix(m3a);
  const m3b = clone(GOAL_HOST_CAPABILITY_MATRIX); m3b.find((r) => r.host === "codex").sampleSource = "unverified-fixture";
  const r3b = capabilityMatrixReport(m3b); const v3b = validateCapabilityMatrix(m3b);
  const m3c = clone(GOAL_HOST_CAPABILITY_MATRIX); delete m3c.find((r) => r.host === "workbuddy").protocolBasis;
  const r3c = capabilityMatrixReport(m3c); const v3c = validateCapabilityMatrix(m3c);
  const m3d = clone(GOAL_HOST_CAPABILITY_MATRIX); m3d.find((r) => r.host === "shell").sampleSource = "none";
  const r3d = capabilityMatrixReport(m3d); const v3d = validateCapabilityMatrix(m3d);
  const piRow = r3a.rows.find((r) => r.host === "pi"); const codexRow = r3b.rows.find((r) => r.host === "codex"); const wbRow = r3c.rows.find((r) => r.host === "workbuddy"); const shellRow3d = r3d.rows.find((r) => r.host === "shell");
  const st3b = autoSupportStatus("codex", m3b.find((r) => r.host === "codex")); const st3d = autoSupportStatus("shell", m3d.find((r) => r.host === "shell"));
  check("能力矩阵 none 不计通过（含 r2 P2-1）：pi=none → ok=false/countedTotal=7/pi.countedInPass=false/noneNotCounted=true/pi.autoSupported=false/pi.explicitMcp=false/uncountedHosts=[pi]/noneCountedAsPass=false，validate ok=false/counted 不含 pi；codex=unverified-fixture → ok=false/countedTotal=7/codex.countedInPass=false/codex.autoSupported=false/codex.autoEveryTurn=false/codex.explicitMcp=false/codex.degraded=false、errors 含 unverified-fixture:codex、autoSupportedHosts=[opencode,workbuddy,loomy]（不含 codex）、autoSupportStatus(codex,row) autoSupported=false/countedInPass=false/note 含“未验证/不计通过”；workbuddy 删 protocolBasis → ok=false/countedTotal=7/wb.countedInPass=false/wb.autoSupported=false、errors 含 fixture-missing-basis:workbuddy、autoSupportedHosts=[opencode,codex,loomy]；shell=none → ok=false/countedTotal=7/shell.countedInPass=false/shell.degraded=false/shell.endState=null/shell.requiresManualPath=false/degradedHosts=[]、autoSupportStatus(shell,row) degraded=false/endState=null/countedInPass=false/note 含“未验证”；四种情况均不计入 countedTotal（8→7）",
    r3a.ok === false && r3a.countedTotal === 7 && piRow.countedInPass === false && piRow.noneNotCounted === true && piRow.autoSupported === false && piRow.explicitMcp === false && JSON.stringify(r3a.uncountedHosts) === JSON.stringify(["pi"]) && r3a.noneCountedAsPass === false && v3a.ok === false && !v3a.counted.includes("pi") && v3a.countedTotal === 7 && v3a.counted.length === 7 &&
    r3b.ok === false && r3b.countedTotal === 7 && codexRow.countedInPass === false && codexRow.noneNotCounted === true && codexRow.autoSupported === false && codexRow.autoEveryTurn === false && codexRow.explicitMcp === false && codexRow.degraded === false && r3b.uncountedHosts.includes("codex") && v3b.ok === false && v3b.errors.includes("unverified-fixture:codex") && !v3b.counted.includes("codex") && JSON.stringify(r3b.autoSupportedHosts) === JSON.stringify(["opencode", "workbuddy", "loomy"]) && st3b.autoSupported === false && st3b.autoEveryTurn === false && st3b.countedInPass === false && st3b.note.includes("未验证") &&
    r3c.ok === false && r3c.countedTotal === 7 && wbRow.countedInPass === false && wbRow.autoSupported === false && r3c.uncountedHosts.includes("workbuddy") && v3c.ok === false && v3c.errors.includes("fixture-missing-basis:workbuddy") && !v3c.counted.includes("workbuddy") && JSON.stringify(r3c.autoSupportedHosts) === JSON.stringify(["opencode", "codex", "loomy"]) &&
    r3d.ok === false && r3d.countedTotal === 7 && shellRow3d.countedInPass === false && shellRow3d.degraded === false && shellRow3d.endState === null && shellRow3d.requiresManualPath === false && r3d.degradedHosts.length === 0 && v3d.ok === false && !v3d.counted.includes("shell") && st3d.degraded === false && st3d.endState === null && st3d.countedInPass === false && st3d.autoSupported === false && st3d.note.includes("未验证"),
    JSON.stringify({ a: { ok: r3a.ok, counted: r3a.countedTotal, auto: r3a.autoSupportedHosts }, b: { ok: r3b.ok, counted: r3b.countedTotal, auto: r3b.autoSupportedHosts, st: st3b }, c: { ok: r3c.ok, counted: r3c.countedTotal, auto: r3c.autoSupportedHosts }, d: { ok: r3d.ok, degradedHosts: r3d.degradedHosts, st: st3d } }));

  // 4) 显式降级提示（shell）：END-DEGRADED、原因、手工路径、能力边界、不写虚假自动支持
  const g4 = degradedGuidance({ host: "shell", goal: GOAL });
  const g4paths = g4.manualPaths || [];
  check("显式降级提示（shell）：ok=true/schema=goal-degrade/1/host=shell/hostLabel=Shell/CLI/level=degraded/degraded=true/endState=END-DEGRADED/reason=no-hook-no-mcp/capabilityKnown=true/capability{host:shell,level:degraded,sampleSource:fixture,countedInPass:true}/sampleSource=fixture/countedInPass=true；autoSupported=false/autoEveryTurn=false/autoInjected=false/explicitMcpSupported=false/explicitReturnOnly=false/manualPathAvailable=true；manualPaths 3 条（explicitCall=true/autoEveryTurn=false/available=true/host=shell）；hint 含“END-DEGRADED”“不自动注入”“不声明自动支持”“autoSupported=false”“可选手工路径”“memory_goal_get”“memory add”与 goalId、不含“每轮自动注入可见”；noticeBlock.text=hint/marker=[agent-memory-goal-degraded]/tokens>0/endState=END-DEGRADED；claims 全 false（manualPathAvailable=true/endState=END-DEGRADED）；capabilityBoundary canParse=true/canAutoInject=false/canExplicitMcp=false/canManualPath=true/hookCalled=false/writesAutoSupportState=false；noFakeAutoSupport=true",
    g4.ok === true && g4.schema === DEGRADE_SCHEMA && g4.host === "shell" && g4.hostLabel === "Shell/CLI" && g4.level === "degraded" && g4.degraded === true && g4.endState === "END-DEGRADED" && g4.reason === "no-hook-no-mcp" && g4.capabilityKnown === true && g4.capability && g4.capability.host === "shell" && g4.capability.level === "degraded" && g4.capability.sampleSource === "fixture" && g4.capability.countedInPass === true && g4.sampleSource === "fixture" && g4.countedInPass === true &&
    g4.autoSupported === false && g4.autoEveryTurn === false && g4.autoInjected === false && g4.explicitMcpSupported === false && g4.explicitReturnOnly === false && g4.manualPathAvailable === true && g4.manualPaths.length === 3 && g4paths.every((p) => p.explicitCall === true && p.autoEveryTurn === false && p.available === true && p.host === "shell") &&
    g4.hint.includes("END-DEGRADED") && g4.hint.includes("不自动注入") && g4.hint.includes("不声明自动支持") && g4.hint.includes("autoSupported=false") && g4.hint.includes("可选手工路径") && g4.hint.includes("memory_goal_get") && g4.hint.includes("memory add") && g4.hint.includes("g-t410") && !g4.hint.includes("每轮自动注入可见") &&
    g4.noticeBlock.text === g4.hint && g4.noticeBlock.marker === DEGRADED_NOTICE_MARKER && g4.noticeBlock.tokens > 0 && g4.noticeBlock.endState === "END-DEGRADED" &&
    g4.claims.supported === false && g4.claims.autoSupported === false && g4.claims.autoEveryTurn === false && g4.claims.autoInjected === false && g4.claims.manualPathAvailable === true && g4.claims.endState === "END-DEGRADED" &&
    g4.capabilityBoundary.canParse === true && g4.capabilityBoundary.canAutoInject === false && g4.capabilityBoundary.canExplicitMcp === false && g4.capabilityBoundary.canManualPath === true && g4.capabilityBoundary.hookCalled === false && g4.capabilityBoundary.writesAutoSupportState === false && g4.noFakeAutoSupport === true,
    JSON.stringify({ ok: g4.ok, end: g4.endState, reason: g4.reason, tok: g4.noticeBlock && g4.noticeBlock.tokens, hint: (g4.hint || "").slice(0, 140) }));

  // 5) 未知宿主默认降级（无样本不计通过）与默认/标签边界
  const g5 = degradedGuidance({ host: "unknown-host-xyz" });
  const g5b = degradedGuidance({});
  const g5c = degradedGuidance({ host: "", label: "自定义宿主X" });
  const g5d = degradedGuidance(null);
  check("未知宿主显式降级：unknown-host-xyz → ok=true/level=degraded/degraded=true/endState=END-DEGRADED/reason=unknown-host/capabilityKnown=false/capability=null/sampleSource=null/countedInPass=false/autoSupported=false/autoEveryTurn=false；hint 含“END-DEGRADED”“无样本/未知宿主”“不计入能力矩阵通过数”“可选手工路径”，manualPaths 3 条；degradedGuidance({}) 默认 shell → ok/level degraded/endState END-DEGRADED；host 空 + label=自定义宿主X → ok、hostLabel=自定义宿主X、hint 含该标签、endState END-DEGRADED；degradedGuidance(null) 不抛错（r2 P3-1）默认 shell → ok/host=shell/level=degraded/endState=END-DEGRADED",
    g5.ok === true && g5.level === "degraded" && g5.degraded === true && g5.endState === "END-DEGRADED" && g5.reason === "unknown-host" && g5.capabilityKnown === false && g5.capability === null && g5.sampleSource === null && g5.countedInPass === false && g5.autoSupported === false && g5.autoEveryTurn === false && g5.hint.includes("END-DEGRADED") && g5.hint.includes("无样本/未知宿主") && g5.hint.includes("不计入能力矩阵通过数") && g5.hint.includes("可选手工路径") && g5.manualPaths.length === 3 &&
    g5b.ok === true && g5b.host === "shell" && g5b.level === "degraded" && g5b.endState === "END-DEGRADED" &&
    g5c.ok === true && g5c.hostLabel === "自定义宿主X" && g5c.hint.includes("自定义宿主X") && g5c.endState === "END-DEGRADED" &&
    g5d.ok === true && g5d.host === "shell" && g5d.level === "degraded" && g5d.endState === "END-DEGRADED" && g5d.autoSupported === false,
    JSON.stringify({ a: { ok: g5.ok, reason: g5.reason, known: g5.capabilityKnown, counted: g5.countedInPass }, b: { host: g5b.host, level: g5b.level }, c: { label: g5c.hostLabel }, d: { ok: g5d.ok, host: g5d.host } }));

  // 6) 非降级宿主不误标（degradedGuidance 仅对 degraded 生效；explicit-mcp 不声明自动）
  const g6a = degradedGuidance({ host: "opencode" });
  const g6b = degradedGuidance({ host: "codex" });
  const g6c = degradedGuidance({ host: "pi" });
  const g6d = degradedGuidance({ host: "generic-mcp" });
  check("非降级宿主不误标：opencode/codex → ok=false/code=NOT_DEGRADED/level=auto-hook/degraded=false/endState=null/autoSupported=true/autoEveryTurn=true/note 含 auto-hook；pi/generic-mcp → ok=false/code=NOT_DEGRADED/level=explicit-mcp/degraded=false/endState=null/autoSupported=false/autoEveryTurn=false/explicitMcpSupported=true/explicitReturnOnly=true/note 含“不保证每轮自动注入”；四者 manualPaths 仍 3 条可选；仅 degraded 宿主返回 ok=true",
    g6a.ok === false && g6a.code === "NOT_DEGRADED" && g6a.level === "auto-hook" && g6a.degraded === false && g6a.endState === null && g6a.autoSupported === true && g6a.autoEveryTurn === true && g6a.note.includes("auto-hook") &&
    g6b.ok === false && g6b.code === "NOT_DEGRADED" && g6b.level === "auto-hook" && g6b.autoSupported === true &&
    g6c.ok === false && g6c.code === "NOT_DEGRADED" && g6c.level === "explicit-mcp" && g6c.degraded === false && g6c.endState === null && g6c.autoSupported === false && g6c.autoEveryTurn === false && g6c.explicitMcpSupported === true && g6c.explicitReturnOnly === true && g6c.note.includes("不保证每轮自动注入") &&
    g6d.ok === false && g6d.code === "NOT_DEGRADED" && g6d.level === "explicit-mcp" && g6d.autoSupported === false && g6d.explicitMcpSupported === true && g6a.manualPaths.length === 3 && g6c.manualPaths.length === 3,
    JSON.stringify({ a: [g6a.ok, g6a.code, g6a.autoSupported], c: [g6c.ok, g6c.code, g6c.autoSupported, g6c.explicitMcpSupported], d: [g6d.ok, g6d.level] }));

  // 7) autoSupportStatus 全 8 类 + 未知：仅 auto-hook 自动支持；explicit-mcp 按需；degraded END-DEGRADED
  const stAll = GOAL_HOSTS.map((h) => autoSupportStatus(h));
  const stUnk = autoSupportStatus("unknown-host-xyz");
  const stBy = Object.fromEntries(stAll.map((s) => [s.host, s]));
  check("自动支持状态（8 类+未知）：每条 autoSupported===autoEveryTurn===(level==auto-hook)；explicitMcpSupported===explicitReturnOnly===(level==explicit-mcp)；degraded===(level==degraded)；endState 仅 degraded 为 END-DEGRADED（其余 null）；默认 8 类 countedInPass=true；note：auto-hook 含“每轮自动注入”、explicit-mcp 含“按需/不保证每轮自动注入”、degraded 含“END-DEGRADED”与“无自动支持”；汇总 autoSupported=4（opencode/codex/workbuddy/loomy）、explicitMcpSupported=3（pi/hermes/generic-mcp）、degraded=1（shell）；不存在 autoSupported=true 且 level!=auto-hook；未知宿主 level=degraded/capabilityKnown=false/countedInPass=false/autoSupported=false/autoEveryTurn=false/endState=END-DEGRADED/note 含 END-DEGRADED",
    stAll.length === 8 && stAll.every((s) => s.autoSupported === (s.level === "auto-hook") && s.autoEveryTurn === (s.level === "auto-hook") && s.explicitMcpSupported === (s.level === "explicit-mcp") && s.explicitReturnOnly === (s.level === "explicit-mcp") && s.degraded === (s.level === "degraded") && s.endState === (s.level === "degraded" ? "END-DEGRADED" : null) && s.countedInPass === true) &&
    stBy.opencode.note.includes("每轮自动注入") && stBy.pi.note.includes("按需/不保证每轮自动注入") && stBy.shell.note.includes("END-DEGRADED") && stBy.shell.note.includes("无自动支持") &&
    stAll.filter((s) => s.autoSupported).length === 4 && stAll.filter((s) => s.explicitMcpSupported).length === 3 && stAll.filter((s) => s.degraded).length === 1 && stAll.every((s) => !(s.autoSupported === true && s.level !== "auto-hook")) && stAll.every((s) => !(s.autoEveryTurn === true && s.level !== "auto-hook")) &&
    stUnk.host === "unknown-host-xyz" && stUnk.level === "degraded" && stUnk.capabilityKnown === false && stUnk.countedInPass === false && stUnk.autoSupported === false && stUnk.autoEveryTurn === false && stUnk.endState === "END-DEGRADED" && stUnk.note.includes("END-DEGRADED"),
    JSON.stringify({ auto: stAll.filter((s) => s.autoSupported).map((s) => s.host), explicit: stAll.filter((s) => s.explicitMcpSupported).map((s) => s.host), degraded: stAll.filter((s) => s.degraded).map((s) => s.host), unk: stUnk }));

  // 8) 不写虚假自动支持状态：degraded 输出 claims/边界；文本不含正向自动声明
  const degs = [degradedGuidance({ host: "shell", goal: GOAL }), degradedGuidance({ host: "unknown-host-xyz", goal: GOAL }), degradedGuidance({ host: "", label: "X" })];
  check("不写虚假自动支持状态：3 个降级输出 ok=true 且 claims.supported/autoSupported/autoEveryTurn/autoInjected 全 false、claims.manualPathAvailable=true、capabilityBoundary{writesAutoSupportState:false,hookCalled:false,canAutoInject:false}、noFakeAutoSupport=true；hint 均含“END-DEGRADED”“不声明自动支持”，不含“autoSupported=true”“autoEveryTurn=true”“每轮自动注入可见”；autoSupportStatus 对 pi 返回 autoSupported=false 且 note 含“不保证每轮自动注入”；不存在把 explicit-mcp/degraded 报为自动支持的字段",
    degs.every((g) => g.ok === true && g.claims.supported === false && g.claims.autoSupported === false && g.claims.autoEveryTurn === false && g.claims.autoInjected === false && g.claims.manualPathAvailable === true && g.capabilityBoundary.writesAutoSupportState === false && g.capabilityBoundary.hookCalled === false && g.capabilityBoundary.canAutoInject === false && g.noFakeAutoSupport === true && g.hint.includes("END-DEGRADED") && g.hint.includes("不声明自动支持") && !g.hint.includes("autoSupported=true") && !g.hint.includes("autoEveryTurn=true") && !g.hint.includes("每轮自动注入可见") && !JSON.stringify(g.claims).includes("true,\"auto") && !JSON.stringify(g).includes("autoSupported\":true")) &&
    autoSupportStatus("pi").autoSupported === false && autoSupportStatus("pi").note.includes("不保证每轮自动注入") && autoSupportStatus("hermes").autoSupported === false && autoSupportStatus("shell").autoSupported === false && autoSupportStatus("unknown-z").autoSupported === false,
    JSON.stringify({ n: degs.length, claims: degs.map((g) => g.claims), pi: autoSupportStatus("pi") }));

  // 9) planGoalInjection 集成（degraded 分支 END-DEGRADED + T402 兼容字段；非降级不误标）
  const p9 = planGoalInjection({ goal: GOAL, host: "shell" });
  const p9u = planGoalInjection({ goal: GOAL, host: "unknown-host-xyz" });
  const p9o = planGoalInjection({ goal: GOAL, host: "opencode" });
  const p9p = planGoalInjection({ goal: GOAL, host: "pi" });
  check("planGoalInjection 集成（T410）：shell+active goal → mode=degraded/degraded=true/endState=END-DEGRADED/autoSupported=false/autoEveryTurn=false/explicitMcpSupported=false；goalBlock.text=\"\"/reason=degraded、systemText=\"\"、blockText=\"\"、recurrenceBlock 存在；degradedHint===GOAL_DEGRADED_HINT 且含“不声明自动支持”；degradedNotice 含 END-DEGRADED 与 goalId 且 marker=[agent-memory-goal-degraded]/tokens>0/endState=END-DEGRADED；degradedGuidance.reason=no-hook-no-mcp/capabilityKnown=true/claims.autoSupported=false/noFakeAutoSupport=true；manualPaths 3 条/manualPathAvailable=true；p0BudgetUntouched=true/p0Touched=false/goalBudgetTokens=512；未知宿主同样 degraded/END-DEGRADED 且 degradedGuidance.reason=unknown-host；opencode → autoSupported=true/autoEveryTurn=true/无 endState/无 degradedNotice；pi → autoSupported=false/autoEveryTurn=false/explicitReturnOnly=true/无 endState/无 degradedNotice",
    p9.mode === "degraded" && p9.degraded === true && p9.endState === "END-DEGRADED" && p9.autoSupported === false && p9.autoEveryTurn === false && p9.explicitMcpSupported === false && p9.goalBlock.text === "" && p9.goalBlock.reason === "degraded" && p9.systemText === "" && p9.blockText === "" && !!p9.recurrenceBlock &&
    p9.degradedHint === GOAL_DEGRADED_HINT && p9.degradedHint.includes("不声明自动支持") && p9.degradedNotice && p9.degradedNotice.text.includes("END-DEGRADED") && p9.degradedNotice.text.includes("g-t410") && p9.degradedNotice.marker === DEGRADED_NOTICE_MARKER && p9.degradedNotice.tokens > 0 && p9.degradedNotice.endState === "END-DEGRADED" &&
    p9.degradedGuidance.reason === "no-hook-no-mcp" && p9.degradedGuidance.capabilityKnown === true && p9.degradedGuidance.claims.autoSupported === false && p9.degradedGuidance.noFakeAutoSupport === true && p9.manualPaths.length === 3 && p9.manualPathAvailable === true && p9.p0BudgetUntouched === true && p9.p0Touched === false && p9.goalBudgetTokens === 512 &&
    p9u.mode === "degraded" && p9u.endState === "END-DEGRADED" && p9u.degradedGuidance.reason === "unknown-host" && p9u.degradedGuidance.capabilityKnown === false && p9u.degradedNotice.text.includes("END-DEGRADED") && p9u.autoSupported === false &&
    p9o.autoSupported === true && p9o.autoEveryTurn === true && !p9o.endState && !p9o.degradedNotice && p9o.goalBlock.text.length > 0 &&
    p9p.autoSupported === false && p9p.autoEveryTurn === false && p9p.explicitReturnOnly === true && !p9p.endState && !p9p.degradedNotice,
    JSON.stringify({ deg: { m: p9.mode, end: p9.endState, auto: p9.autoSupported, tok: p9.degradedNotice && p9.degradedNotice.tokens }, unk: p9u.degradedGuidance && p9u.degradedGuidance.reason, ok: [p9o.autoSupported, p9o.autoEveryTurn], pi: [p9p.autoSupported, p9p.explicitReturnOnly] }));

  // 10) explicitGoalGet 兼容与降级幂等
  const e10 = explicitGoalGet({ goal: GOAL, host: "generic-mcp" });
  const e10s1 = explicitGoalGet({ goal: GOAL, host: "shell" });
  const e10s2 = explicitGoalGet({ goal: GOAL, host: "shell" });
  check("explicitGoalGet：generic-mcp → autoEveryTurn=false/autoSupported=false/explicitMcpSupported=true/explicitReturnOnly=true/endState=null/degradedNotice=null/manualPaths=[]；shell → degraded=true/endState=END-DEGRADED/autoSupported=false/autoEveryTurn=false/blockText=\"\"/degradedNotice 含 END-DEGRADED/manualPaths 3 条；explicitGoalGet(shell) 两次调用结果完全一致（幂等）",
    e10.autoEveryTurn === false && e10.autoSupported === false && e10.explicitMcpSupported === true && e10.explicitReturnOnly === true && e10.endState === null && e10.degradedNotice === null && JSON.stringify(e10.manualPaths) === JSON.stringify([]) &&
    e10s1.degraded === true && e10s1.endState === "END-DEGRADED" && e10s1.autoSupported === false && e10s1.autoEveryTurn === false && e10s1.blockText === "" && e10s1.degradedNotice && e10s1.degradedNotice.text.includes("END-DEGRADED") && e10s1.manualPaths.length === 3 &&
    JSON.stringify(e10s1) === JSON.stringify(e10s2),
    JSON.stringify({ ex: [e10.autoEveryTurn, e10.autoSupported, e10.explicitReturnOnly, e10.endState], sh: [e10s1.degraded, e10s1.endState, e10s1.manualPaths.length] }));

  // 11) applyDegradedToSystem：清旧 goal/notice/conflict → 写 degraded 块；幂等；保留 P0；非降级不动
  const sys1 = ["【R0】铁律块", "[agent-memory-goal]\n旧目标块", "[agent-memory-goal-notice]\n旧提示", "普通条目"];
  const a11 = applyDegradedToSystem(sys1, { host: "shell", goal: GOAL });
  const degBlocks1 = sys1.filter((s) => typeof s === "string" && s.includes(DEGRADED_NOTICE_MARKER));
  const a11b = applyDegradedToSystem(sys1, { host: "shell", goal: GOAL });
  const degBlocks2 = sys1.filter((s) => typeof s === "string" && s.includes(DEGRADED_NOTICE_MARKER));
  const sys2 = ["[agent-memory-goal]\n目标块"];
  const a11c = applyDegradedToSystem(sys2, { host: "opencode", goal: GOAL });
  const a11d = applyDegradedToSystem(null, { host: "shell" });
  const sys0 = ["[agent-memory-goal]\n目标块"];
  const a11e = applyDegradedToSystem(sys0, {});
  const a11f = applyDegradedToSystem(sys0, null);
  const sysKeep = ["【R0】铁律块", degBlocks1[0], "尾条目"];
  const a11g = applyDegradedToSystem(sysKeep, { host: "shell", goal: GOAL });
  const sys5 = ["【R0】铁律块"];
  const a11h = applyDegradedToSystem(sys5, { host: "shell", maxTokens: 10 });
  check("applyDegradedToSystem（含 r2 P3-1/P3-2）：system 含 R0 块+旧 goal 块+旧 notice 块+普通条目 → 调 shell：kind=degraded/applied=true/changed=true/tokens>0/endState=END-DEGRADED/autoSupported=false/removedOtherBlocks=true；旧 goal/notice 块被清、保留 R0 块与普通条目、新增 1 个含 marker 的 degraded 块（含 END-DEGRADED/手工路径/goalId）；再调 → changed=false、degraded 块仍 1、长度不变（幂等）；对 opencode 调（system=[goal 块]）→ kind=none/applied=false/changed=false、goal 块保留、无 degraded 块（不误写/不清）；非数组 → kind=none/applied=false；缺 host/空 opts/null opts → kind=none/code=HOST_REQUIRED、不改动 system（不默认 shell，不误降级 auto-hook 宿主）；内容相同（system=[R0, degraded 块, 尾条目]）→ changed=false/keptInPlace=true、degraded 块仍在索引 1、尾条目仍在索引 2（不移位）；maxTokens=10（noticeTokens>10）→ kind=degraded/applied=false/changed=false/code=DEGRADED_NOTICE_OVER_BUDGET/noticeTokens>10/maxTokens=10、system 不变（不静默截断/写入）",
    a11.kind === "degraded" && a11.applied === true && a11.changed === true && a11.tokens > 0 && a11.endState === "END-DEGRADED" && a11.autoSupported === false && a11.removedOtherBlocks === true && a11.marker === DEGRADED_NOTICE_MARKER &&
    sys1.length === 3 && sys1.includes("【R0】铁律块") && sys1.includes("普通条目") && degBlocks1.length === 1 && degBlocks1[0].includes("END-DEGRADED") && degBlocks1[0].includes("可选手工路径") && degBlocks1[0].includes("g-t410") && !sys1.some((s) => s.includes("[agent-memory-goal]\n") || s.includes("[agent-memory-goal-notice]\n")) &&
    a11b.kind === "degraded" && a11b.applied === true && a11b.changed === false && sys1.length === 3 && degBlocks2.length === 1 &&
    a11c.kind === "none" && a11c.applied === false && a11c.changed === false && sys2.length === 1 && sys2[0].includes("[agent-memory-goal]") && !sys2.some((s) => s.includes(DEGRADED_NOTICE_MARKER)) &&
    a11d.kind === "none" && a11d.applied === false &&
    a11e.kind === "none" && a11e.applied === false && a11e.code === "HOST_REQUIRED" && a11e.changed === false && sys0.length === 1 && sys0[0].includes("[agent-memory-goal]") && !sys0.some((s) => s.includes(DEGRADED_NOTICE_MARKER)) &&
    a11f.kind === "none" && a11f.applied === false && a11f.code === "HOST_REQUIRED" && sys0.length === 1 && !sys0.some((s) => s.includes(DEGRADED_NOTICE_MARKER)) &&
    a11g.kind === "degraded" && a11g.applied === true && a11g.changed === false && a11g.keptInPlace === true && sysKeep.length === 3 && sysKeep[1].includes(DEGRADED_NOTICE_MARKER) && sysKeep[2] === "尾条目" && sysKeep[0] === "【R0】铁律块" &&
    a11h.kind === "degraded" && a11h.applied === false && a11h.changed === false && a11h.code === "DEGRADED_NOTICE_OVER_BUDGET" && a11h.noticeTokens > 10 && a11h.maxTokens === 10 && sys5.length === 1 && sys5[0] === "【R0】铁律块",
    JSON.stringify({ a: [a11.kind, a11.changed, a11.removedOtherBlocks], len: [sys1.length, degBlocks1.length], b: [a11b.changed, degBlocks2.length], c: [a11c.kind, sys2.length], e: [a11e.code, sys0.length], g: [a11g.changed, a11g.keptInPlace, sysKeep[1].slice(0, 20)], h: [a11h.code, a11h.noticeTokens] }));

  // 12) 渲染能力矩阵 markdown（文档/证据）
  const md12 = renderCapabilityMatrixMarkdown(rep);
  const md12none = renderCapabilityMatrixMarkdown(r3a);
  const mdLines = md12.split(/\r?\n/);
  const shellLine = mdLines.find((l) => l.startsWith("| shell |")) || "";
  const piLine = mdLines.find((l) => l.startsWith("| pi |")) || "";
  check("renderCapabilityMatrixMarkdown：含标题/版本/schema/总数 8/计入通过 8/noneCountedAsPass=false/校验 ok=true；表头含 autoEveryTurn/explicitMcp/degraded/countedInPass；8 个宿主行齐全（opencode auto-hook 自动每轮=是 / pi explicit-mcp 显式按需=是（按需/不保证每轮自动）自动每轮=否 / shell degraded 需手工路径=是（END-DEGRADED）计入通过=是）；自动支持状态段：opencode autoSupported=true、pi autoSupported=false 且 explicitMcpSupported=true、shell degraded=true/endState=END-DEGRADED；降级出口段含 3 个手工路径 id 与“不写虚假自动支持状态”；none 矩阵渲染含“计入通过 7”“否（不计通过）”，且状态段按传入矩阵行渲染：none 矩阵 pi 行 autoSupported=false/explicitMcpSupported=false/degraded=false/endState=-/note 未验证/不计通过（r2 P2-1）",
    md12.includes("# T410 能力矩阵") && md12.includes("1.6.0-fixed-r5") && md12.includes("计入通过 8") && md12.includes("noneCountedAsPass=false") && md12.includes("校验 ok=true") && mdLines.some((l) => l.includes("autoEveryTurn") && l.includes("explicitMcp") && l.includes("degraded") && l.includes("countedInPass")) &&
    GOAL_HOSTS.every((h) => md12.includes("| " + h + " |")) && (mdLines.find((l) => l.startsWith("| opencode |")) || "").includes("| auto-hook | real | 是 | 否 | 否 | 是 |") && piLine.includes("| explicit-mcp | fixture | 否 | 是（按需/不保证每轮自动） | 否 | 是 |") && shellLine.includes("| degraded | fixture | 否 | 否 | 是（END-DEGRADED） | 是 |") &&
    md12.includes("- opencode（OpenCode）：autoSupported=true") && md12.includes("- pi（Pi）：autoSupported=false / autoEveryTurn=false / explicitMcpSupported=true") && md12.includes("- shell（Shell/CLI）：autoSupported=false / autoEveryTurn=false / explicitMcpSupported=false / degraded=true / endState=END-DEGRADED") &&
    md12.includes("manual-context-paste") && md12.includes("manual-cli-add") && md12.includes("mcp-explicit") && md12.includes("不写虚假自动支持状态") &&
    md12none.includes("计入通过 7") && md12none.includes("否（不计通过）") && md12none.includes("校验 ok=false") && md12none.includes("- pi（Pi）：autoSupported=false / autoEveryTurn=false / explicitMcpSupported=false / degraded=false / endState=-；未验证/不计通过") && md12.includes("按传入矩阵行渲染") && md12.includes("- codex（Codex）：autoSupported=true") && md12.includes("- generic-mcp（通用 MCP）：autoSupported=false / autoEveryTurn=false / explicitMcpSupported=true"),
    JSON.stringify({ len: md12.length, shell: shellLine.slice(0, 90), pi: piLine.slice(0, 90), none: (md12none.split(/\r?\n/).find((l) => l.startsWith("- pi（Pi）")) || "").slice(0, 120) }));

  // 13) 能力矩阵依据校验（isTrustedSample / validateCapabilityMatrix / SAMPLE_SOURCES）
  const trustedCases = [
    { name: "real", row: { level: "auto-hook", sampleSource: "real" }, expect: true },
    { name: "fixture+basis", row: { level: "degraded", sampleSource: "fixture", protocolBasis: { file: "engine/cli.mjs", line: 1, version: "1.6.0" } }, expect: true },
    { name: "fixture-no-basis", row: { level: "explicit-mcp", sampleSource: "fixture" }, expect: false },
    { name: "none", row: { level: "auto-hook", sampleSource: "none" }, expect: false },
    { name: "unverified-fixture", row: { level: "auto-hook", sampleSource: "unverified-fixture", protocolBasis: { file: "x", version: "1" } }, expect: false },
    { name: "bad-level", row: { level: "auto", sampleSource: "real" }, expect: false },
    { name: "bad-source", row: { level: "auto-hook", sampleSource: "verified" }, expect: false },
    { name: "null", row: null, expect: false },
  ];
  const v13 = validateCapabilityMatrix(GOAL_HOST_CAPABILITY_MATRIX);
  const rep13 = capabilityMatrixReport();
  check("能力矩阵依据校验：validateCapabilityMatrix(默认矩阵) ok=true/errors=[]/countedTotal=8/counted=8 类；isTrustedSample：real→true、fixture+basis→true、fixture 无 basis→false、none→false、unverified-fixture→false、非法 level/来源→false、null→false（8 例）；默认矩阵每行 isTrustedSample(row)===report.rows[i].countedInPass；矩阵每行 sampleSource ∈ SAMPLE_SOURCES 且无 none/unverified-fixture；capabilityOf(unknown)===null；autoSupportStatus(unknown).countedInPass=false；默认矩阵 protocolBasis 行号均为正整数",
    v13.ok === true && v13.errors.length === 0 && v13.countedTotal === 8 && v13.counted.length === 8 && trustedCases.every((c) => isTrustedSample(c.row) === c.expect) &&
    GOAL_HOST_CAPABILITY_MATRIX.every((row, i) => isTrustedSample(row) === rep13.rows[i].countedInPass && SAMPLE_SOURCES.includes(row.sampleSource) && row.sampleSource !== "none" && row.sampleSource !== "unverified-fixture" && row.protocolBasis && Number.isInteger(row.protocolBasis.line) && row.protocolBasis.line > 0) &&
    capabilityOf("unknown-xyz") === null && autoSupportStatus("unknown-xyz").countedInPass === false,
    JSON.stringify({ v: { ok: v13.ok, counted: v13.countedTotal, errors: v13.errors }, trusted: trustedCases.map((c) => c.name + ":" + isTrustedSample(c.row)) }));

  // 14) 端到端降级流程（D1-DEGRADE → END-DEGRADED）：逐宿主分类、降级输出、system 写入、无虚假自动支持
  const e2e = [];
  for (const h of [...GOAL_HOSTS, "unknown-host-xyz"]) {
    const st = autoSupportStatus(h);
    const g = degradedGuidance({ host: h, goal: GOAL });
    const plan = planGoalInjection({ goal: GOAL, host: h });
    const sys = [];
    const ap = g.ok ? applyDegradedToSystem(sys, { host: h, goal: GOAL }) : null;
    e2e.push({
      host: h, level: st.level, degraded: st.degraded, autoSupported: st.autoSupported, explicitMcp: st.explicitMcpSupported,
      gOk: g.ok, gEnd: g.endState || null, planEnd: plan.endState || null, planMode: plan.mode, planAuto: plan.autoSupported === true,
      degBlocks: sys.filter((s) => typeof s === "string" && s.includes(DEGRADED_NOTICE_MARKER)).length, goalBlocksInDeg: sys.filter((s) => typeof s === "string" && s.startsWith("[agent-memory-goal]\n")).length, apKind: ap ? ap.kind : null,
    });
  }
  const byHost = Object.fromEntries(e2e.map((x) => [x.host, x]));
  const degradedHosts = e2e.filter((x) => x.degraded).map((x) => x.host);
  const e2eOk = e2e.every((x) => {
    if (x.degraded) return x.level === "degraded" && x.autoSupported === false && x.gOk === true && x.gEnd === "END-DEGRADED" && x.planEnd === "END-DEGRADED" && x.planMode === "degraded" && x.planAuto === false && x.degBlocks === 1 && x.goalBlocksInDeg === 0 && x.apKind === "degraded";
    if (x.level === "auto-hook") return x.autoSupported === true && x.explicitMcp === false && x.gOk === false && x.gEnd === null && x.planEnd === null && x.planMode === "auto-hook" && x.planAuto === true && x.degBlocks === 0 && x.goalBlocksInDeg === 0 && x.apKind === null;
    return x.level === "explicit-mcp" && x.autoSupported === false && x.explicitMcp === true && x.gOk === false && x.gEnd === null && x.planEnd === null && x.planMode === "explicit-mcp" && x.planAuto === false && x.degBlocks === 0 && x.apKind === null;
  });
  check("端到端降级流程（D1-DEGRADE → END-DEGRADED）：8 类宿主+未知宿主逐一分类——auto-hook 4 类（opencode/codex/workbuddy/loomy）planMode=auto-hook/autoSupported=true/无 END-DEGRADED/不写 degraded 块；explicit-mcp 3 类（pi/hermes/generic-mcp）planMode=explicit-mcp/autoSupported=false/无 END-DEGRADED；degraded 仅 shell+未知宿主 → planMode=degraded/planEnd=END-DEGRADED/planAuto=false/gOk=true/gEnd=END-DEGRADED/系统仅写入 1 个 degraded 块且无 goal 块（apKind=degraded）；全部宿主均无 autoSupported=true 且 level!=auto-hook",
    e2e.length === 9 && JSON.stringify(degradedHosts) === JSON.stringify(["shell", "unknown-host-xyz"]) && e2eOk && byHost.opencode.planAuto === true && byHost.pi.planAuto === false && byHost.pi.explicitMcp === true && byHost.shell.degBlocks === 1 && byHost["unknown-host-xyz"].gEnd === "END-DEGRADED" && e2e.every((x) => !(x.autoSupported === true && x.level !== "auto-hook")),
    JSON.stringify({ degradedHosts, e2eOk, shell: byHost.shell, unk: byHost["unknown-host-xyz"], pi: byHost.pi }));
} finally {
}
console.log(fail === 0 ? "\nT410 GOAL DEGRADE OK" : "\nT410 GOAL DEGRADE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
