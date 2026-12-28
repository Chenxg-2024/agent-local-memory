// Author: Ansel · Chen
// T409：保留参数 7/30/90/365/永久/关闭可调；hostSession 强制 never；ALM 只记录引用/摘要、任何路径不删除宿主会话；配置边界校验（与 check-flowchart 一致）+ 代码扫描证据。
// r2：允许名单剥离 + summary 截断（P2-1）；统一保留判定对既有记录生效/off 清理/recordRef 可清理（P2-2）；审计 changes（P3-1）；守卫与扫描覆盖（P3-2）；空记录 INVALID_ALM_RECORD（P3-3）；未知键一致（P3-4）。
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateFlow } from "../skills/mermaid-flowchart-standard/scripts/check-flowchart.mjs";
import {
  RETENTION_POLICY_SCHEMA, RETENTION_ALLOWED_DAYS, RETENTION_KEYS, RETENTION_OFF_ALLOWED_KEYS, HOST_SESSION_POLICY, DAY_MS, DEFAULT_RETENTION, SUMMARY_MAX_CHARS, ALM_ALLOWED_FIELDS, ALM_KIND_EXTRA_FIELDS, HOST_SESSION_TARGET_RE,
  validateRetentionPolicy, normalizeRetention, forceHostSessionNever, resolveRetention, updateRetentionPolicy, retentionSummary,
  applyRetentionToAlmRecord, recordHostSessionReference, guardHostSessionDeletion, deleteHostSession, guardAlmPurge, executeAlmPurge, judgeAlmRecordPurge, scanHostSessionDeleteCalls,
} from "../engine/retention-policy.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const clone = (v) => JSON.parse(JSON.stringify(v));
const flowPath = fileURLToPath(new URL("../../../docs/spec-kit/specs/008-1.6.0-fixed-r2/flows/parallel-goal/flow.json", import.meta.url));
const flow = JSON.parse(readFileSync(flowPath, "utf8"));
const repairFlowPath = fileURLToPath(new URL("../../../docs/spec-kit/specs/008-1.6.0-fixed-r2/flows/repair-r2/flow.json", import.meta.url));
const repairFlow = JSON.parse(readFileSync(repairFlowPath, "utf8"));
const BASE = flow.retention;
const DAY = DAY_MS;
const DAY7 = 7 * DAY_MS;

try {
  // 1) 常量 + 真实 flow.json retention 通过校验
  const v1 = validateRetentionPolicy(BASE);
  const sum1 = retentionSummary(BASE);
  check("常量与 flow.json：RETENTION_ALLOWED_DAYS=[7,30,90,365]、RETENTION_KEYS 6 项、HOST_SESSION_POLICY=never、OFF 允许 5 项（confirmedMemory 不允许 off）、SUMMARY_MAX_CHARS=200、ALM_ALLOWED_FIELDS 含 id/ref/summary、ALM_KIND_EXTRA_FIELDS 6 类、HOST_SESSION_TARGET_RE 命中 host-session/session/sessions/hostSession 且不命中 sessionSummary；flow.json retention validate ok/errors=[]、summary ok 6 items/hostSession=never/hostSessionDeletable=false/almOnly=true、confirmedMemory options=[7,30,90,365,forever]、其它 options 含 off",
    JSON.stringify([...RETENTION_ALLOWED_DAYS]) === JSON.stringify([7, 30, 90, 365]) && RETENTION_KEYS.length === 6 && RETENTION_OFF_ALLOWED_KEYS.length === 5 && HOST_SESSION_POLICY === "never" && DAY === 86400000 && SUMMARY_MAX_CHARS === 200 && ALM_ALLOWED_FIELDS.includes("ref") && ALM_ALLOWED_FIELDS.includes("summary") && Object.keys(ALM_KIND_EXTRA_FIELDS).length === 6 &&
    ["host-session", "hostSession", "host_session", "session", "sessions", "session:abc", "宿主会话"].every((s) => HOST_SESSION_TARGET_RE.test(s)) && ["sessionSummary", "alm-record", "taskEvent"].every((s) => !HOST_SESSION_TARGET_RE.test(s)) &&
    v1.ok === true && v1.errors.length === 0 && v1.normalized.hostSession === "never" && v1.normalized.taskEventDays === 90 && v1.normalized.confirmedMemory === "forever" &&
    sum1.ok === true && sum1.items.length === 6 && sum1.hostSession === "never" && sum1.hostSessionDeletable === false && sum1.almOnly === true &&
    JSON.stringify(sum1.items.find((x) => x["key"] === "confirmedMemory").options) === JSON.stringify([7, 30, 90, 365, "forever"]) &&
    ["goalSupportDays", "taskEventDays", "handoffDays", "rawSnapshotDays", "auditDays"].every((k) => sum1.items.find((x) => x["key"] === k).options.includes("off")),
    JSON.stringify({ flow: BASE, sum: sum1.items && sum1.items.map((x) => x["key"] + ":" + x.value), re: [HOST_SESSION_TARGET_RE.test("sessionSummary"), HOST_SESSION_TARGET_RE.test("session:abc")] }));

  // 2) 预设 7/30/90/365/forever/off 全键可调 + resolveRetention 模式
  const okAll = [];
  for (const key of RETENTION_KEYS) {
    const vals = RETENTION_OFF_ALLOWED_KEYS.includes(key) ? [7, 30, 90, 365, "forever", "off"] : [7, 30, 90, 365, "forever"];
    for (const val of vals) okAll.push({ key, val, ok: validateRetentionPolicy({ ...BASE, [key]: val }).ok === true });
  }
  const now0 = 1000000;
  const rDays = resolveRetention("taskEventDays", 7, { now: now0 });
  const rFer = resolveRetention("confirmedMemory", "forever", { now: now0 });
  const rOff = resolveRetention("handoffDays", "off", { now: now0 });
  const rOffConf = resolveRetention("confirmedMemory", "off", { now: now0 });
  const rHost = resolveRetention("hostSession", "never", { now: now0 });
  check("预设可调：6 键 × 允许值（5 项 7/30/90/365/forever/off，confirmedMemory 7/30/90/365/forever）全部 validate ok（35 组）；resolveRetention：days → mode=days/days=7/expiresAt=now0+7*DAY_MS/store=true；forever → expiresAt=null/forever=true/store=true；off → store=false/off=true；confirmedMemory off → INVALID_RETENTION_VALUE；hostSession 不归 retention（HOST_SESSION_NOT_ALM_RECORD）",
    okAll.every((x) => x.ok) && okAll.length === 35 && rDays.ok === true && rDays.mode === "days" && rDays.days === 7 && rDays.expiresAt === now0 + DAY7 && rDays.store === true && rDays.forever === false && rDays.off === false &&
    rFer.ok === true && rFer.mode === "forever" && rFer.expiresAt === null && rFer.store === true && rFer.forever === true && rOff.ok === true && rOff.mode === "off" && rOff.store === false && rOff.off === true && rOff.expiresAt === null &&
    rOffConf.ok === false && rOffConf.code === "INVALID_RETENTION_VALUE" && rHost.ok === false && rHost.code === "HOST_SESSION_NOT_ALM_RECORD",
    JSON.stringify({ n: okAll.length, days: { exp: rDays.expiresAt, now: now0 + DAY7 }, fer: rFer.mode, off: rOff.store, offConf: rOffConf.code, host: rHost.code }));

  // 3) 非法值/缺键/未知键边界拒绝
  const badVals = [0, -1, 1, 6, 8, 14, 29, 31, 100, 366, 3650, 1.5, "30", "", "1y", "delete", "never", null, true];
  const badRes = badVals.map((v) => ({ v, r: validateRetentionPolicy({ ...BASE, taskEventDays: v }) }));
  const missKeys = RETENTION_KEYS.map((key) => { const c = { ...BASE }; delete c[key]; const r = validateRetentionPolicy(c); return { key, ok: r.ok === false && r.codes.includes("MISSING_RETENTION_KEY") }; });
  const unknown = validateRetentionPolicy({ ...BASE, extraDays: 30 });
  const nonObj = [null, [], "x", 7].map((v) => validateRetentionPolicy(v));
  check("边界拒绝：taskEventDays 非法值（0/-1/1/6/8/14/29/31/100/366/3650/1.5/\"30\"/\"\"/\"1y\"/\"delete\"/\"never\"/null/true，19 个）全部 ok=false 且 INVALID_RETENTION_VALUE；删任一必需键 → MISSING_RETENTION_KEY；未知键 extraDays → UNKNOWN_RETENTION_KEY；非对象 → INVALID_RETENTION",
    badRes.every((x) => x.r.ok === false && x.r.codes.includes("INVALID_RETENTION_VALUE")) && missKeys.every((x) => x.ok) && unknown.ok === false && unknown.codes.includes("UNKNOWN_RETENTION_KEY") && nonObj.every((r) => r.ok === false && r.code === "INVALID_RETENTION"),
    JSON.stringify({ badN: badRes.length, badAll: badRes.every((x) => x.r.ok === false), miss: missKeys.every((x) => x.ok), unknown: unknown.codes, nonObj: nonObj.map((r) => r.code) }));

  // 4) hostSession 强制 never（validate / force）
  const hostBad = ["delete", "off", "forever", 7, "30", "", null, undefined].map((v) => ({ v, r: validateRetentionPolicy({ ...BASE, hostSession: v }) }));
  const hostMissing = { ...BASE }; delete hostMissing.hostSession;
  const vhMiss = validateRetentionPolicy(hostMissing);
  const force1 = forceHostSessionNever({ ...BASE, hostSession: "delete" });
  const force2 = forceHostSessionNever({ ...BASE });
  check("hostSession 强制 never：validate 对 delete/off/forever/7/\"30\"/\"\"/null/undefined（8 个）均报 HOST_SESSION_MUST_NEVER；缺失 hostSession → HOST_SESSION_MUST_NEVER；仅 never 通过；forceHostSessionNever(delete) → retention.hostSession=never、forced=true、taskEventDays=90、hostSessionDeletable=false；已 never → forced=false",
    hostBad.every((x) => x.r.ok === false && x.r.codes.includes("HOST_SESSION_MUST_NEVER")) && vhMiss.ok === false && vhMiss.codes.includes("HOST_SESSION_MUST_NEVER") && validateRetentionPolicy({ ...BASE, hostSession: "never" }).ok === true &&
    force1.ok === true && force1.forced === true && force1.retention.hostSession === "never" && force1.retention.taskEventDays === 90 && force1.hostSessionDeletable === false && force2.forced === false && force2.retention.hostSession === "never",
    JSON.stringify({ badN: hostBad.length, miss: vhMiss.codes, f1: { forced: force1.forced, hs: force1.retention && force1.retention.hostSession }, f2: force2.forced }));

  // 5) updateRetentionPolicy：合法变更/不可变/审计 changes/hostSession 补全不计变更/hostSession 防改/非法拒绝
  const cur5 = clone(BASE);
  const up5 = updateRetentionPolicy(cur5, { taskEventDays: 365, handoffDays: "off", auditDays: "forever", goalSupportDays: 7, rawSnapshotDays: 7 }, { actor: "user:tester", now: 5000 });
  const up5b = updateRetentionPolicy(up5.retention, { taskEventDays: 365 }, { actor: "user:tester", now: 5100 });
  const cur5c = { ...BASE }; delete cur5c.hostSession;
  const up5c = updateRetentionPolicy(cur5c, { taskEventDays: 7 }, { actor: "user:tester", now: 5400 });
  const ch5 = Object.fromEntries((up5.changes || []).map((c) => [c["key"], c]));
  const upHost = updateRetentionPolicy(cur5, { hostSession: "delete" }, { actor: "user:tester", now: 5200 });
  const upHostOk = updateRetentionPolicy(cur5, { hostSession: "never" }, { actor: "user:tester", now: 5201 });
  const upBadVal = updateRetentionPolicy(cur5, { taskEventDays: 100 }, { actor: "user:tester", now: 5300 });
  const upConfOff = updateRetentionPolicy(cur5, { confirmedMemory: "off" }, { actor: "user:tester", now: 5301 });
  const upUnknown = updateRetentionPolicy(cur5, { foo: 1 }, { actor: "user:tester", now: 5302 });
  const upBadPatch = updateRetentionPolicy(cur5, "x", { actor: "user:tester", now: 5303 });
  check("updateRetentionPolicy：合法 patch → ok/applied、changed=[goalSupportDays,taskEventDays,handoffDays,auditDays]、changes 4 项含前后值（taskEventDays 90→365、goalSupportDays 30→7、handoffDays 30→off、auditDays 30→forever）、before=原、原 current 未变、audit.event=retention.updated/actor=user:tester/at=5000/almsOnly=true/hostSessionDeleted=false/audit.changes 长度 4、hostSessionCompleted=false；同值再更 changed=[]/changes=[]；缺 hostSession 的 current + patch taskEventDays 7 → changed=[taskEventDays]（不含 hostSession）、changes 1 项、hostSessionCompleted=true、retention.hostSession=never；hostSession:delete → HOST_SESSION_MUST_NEVER applied=false 不改 current；hostSession:never → ok changed=[]；taskEventDays:100 → INVALID_RETENTION_VALUE；confirmedMemory:off → 拒；未知键 foo → UNKNOWN_RETENTION_KEY；patch 非对象 → INVALID_PATCH",
    up5.ok === true && up5.applied === true && JSON.stringify(up5.changed) === JSON.stringify(["goalSupportDays", "taskEventDays", "handoffDays", "auditDays"]) && up5.retention.taskEventDays === 365 && up5.retention.handoffDays === "off" && up5.retention.auditDays === "forever" && up5.retention.goalSupportDays === 7 && up5.retention.hostSession === "never" && up5.before.taskEventDays === 90 && JSON.stringify(cur5) === JSON.stringify(BASE) && cur5.taskEventDays === 90 &&
    up5.audit.event === "retention.updated" && up5.audit.actor === "user:tester" && up5.audit.at === 5000 && up5.audit.almsOnly === true && up5.audit.hostSessionDeleted === false && Array.isArray(up5.audit.changes) && up5.audit.changes.length === 4 && ch5.taskEventDays && ch5.taskEventDays.from === 90 && ch5.taskEventDays.to === 365 && ch5.goalSupportDays.from === 30 && ch5.goalSupportDays.to === 7 && up5.hostSessionCompleted === false && up5.audit.hostSessionCompleted === false &&
    up5b.ok === true && JSON.stringify(up5b.changed) === JSON.stringify([]) && JSON.stringify(up5b.changes) === JSON.stringify([]) &&
    up5c.ok === true && JSON.stringify(up5c.changed) === JSON.stringify(["taskEventDays"]) && up5c.changes.length === 1 && up5c.changes[0]["key"] === "taskEventDays" && up5c.changes[0].from === 90 && up5c.changes[0].to === 7 && up5c.hostSessionCompleted === true && up5c.retention.hostSession === "never" && up5c.audit.hostSessionCompleted === true && up5c.audit.changes.length === 1 &&
    upHost.ok === false && upHost.code === "HOST_SESSION_MUST_NEVER" && upHost.applied === false && upHost.retention === cur5 && upHost.retention.hostSession === "never" && upHostOk.ok === true && JSON.stringify(upHostOk.changed) === JSON.stringify([]) &&
    upBadVal.ok === false && upBadVal.code === "INVALID_RETENTION_VALUE" && upConfOff.ok === false && upConfOff.code === "INVALID_RETENTION_VALUE" && upUnknown.ok === false && upUnknown.code === "UNKNOWN_RETENTION_KEY" && upBadPatch.ok === false && upBadPatch.code === "INVALID_PATCH",
    JSON.stringify({ changed: up5.changed, ch5: up5.changes, up5c: { ch: up5c.changed, comp: up5c.hostSessionCompleted }, host: upHost.code, bad: upBadVal.code, conf: upConfOff.code, unknown: upUnknown.code, patch: upBadPatch.code }));

  // 6) 与 check-flowchart 一致：合法预设通过；越界/非法 hostSession/未知键被拒；真实 flow strict 通过；repair-r2 retention 合法
  const f6a = clone(flow); f6a.retention = { ...BASE, taskEventDays: 365, handoffDays: "off", auditDays: "forever", rawSnapshotDays: 7 };
  const vf6a = validateFlow(f6a, { strict: true });
  const vf6b = validateFlow({ ...clone(flow), retention: { ...BASE, taskEventDays: 8 } });
  const vf6c = validateFlow({ ...clone(flow), retention: { ...BASE, confirmedMemory: "off" } });
  const vf6d = validateFlow({ ...clone(flow), retention: { ...BASE, hostSession: "delete" } });
  const vf6f = validateFlow({ ...clone(flow), retention: { ...BASE, extraDays: 30 } });
  const vf6e = validateFlow(flow, { strict: true });
  const vRepair = validateRetentionPolicy(repairFlow.retention);
  check("与 check-flowchart 一致：validateFlow 对合法预设（365/off/forever/7）→ ok/errors=[]；taskEventDays=8 → errors 含 7/30/90/365；confirmedMemory=off → errors 含 7/30/90/365；hostSession=delete → errors 含 hostSession；未知键 extraDays → errors 含“retention 未知键: extraDays”（r2 P3-4 与引擎一致）；真实 parallel-goal flow strict ok（errors=[]/warnings=[]）；repair-r2 flow retention（30/30/7/7/30/forever/never）validateRetentionPolicy ok",
    vf6a.ok === true && vf6a.errors.length === 0 && vf6b.ok === false && vf6b.errors.some((e) => e.includes("retention.taskEventDays") && e.includes("7/30/90/365")) && vf6c.ok === false && vf6c.errors.some((e) => e.includes("retention.confirmedMemory") && e.includes("7/30/90/365")) && vf6d.ok === false && vf6d.errors.some((e) => e.includes("hostSession")) && vf6f.ok === false && vf6f.errors.some((e) => e.includes("retention 未知键: extraDays")) && vf6e.ok === true && vf6e.errors.length === 0 && (vf6e.warnings || []).length === 0 && vRepair.ok === true && vRepair.normalized.hostSession === "never",
    JSON.stringify({ a: vf6a.ok, b: (vf6b.errors || []).filter((e) => e.includes("retention")), c: (vf6c.errors || []).filter((e) => e.includes("retention")), d: (vf6d.errors || []).filter((e) => e.includes("hostSession")), f: (vf6f.errors || []).filter((e) => e.includes("retention")), e: vf6e.ok, rep: vRepair.ok }));

  // 7) 保留参数仅影响 ALM 记录：applyRetentionToAlmRecord（days/forever/off；不缩短/不触碰宿主）
  const now7 = 2000000;
  const a7d = applyRetentionToAlmRecord({ ref: { host: "opencode", sessionId: "s-1" }, summary: "摘要", taskId: "T1" }, { kind: "taskEvent", retention: { ...BASE, taskEventDays: 7 }, now: now7 });
  const a7d2 = applyRetentionToAlmRecord({ ref: { host: "opencode", sessionId: "s-1" }, summary: "摘要" }, { kind: "taskEvent", retention: { ...BASE, taskEventDays: 365 }, now: now7 });
  const a7f = applyRetentionToAlmRecord({ ref: { host: "opencode", sessionId: "s-2" }, summary: "永久" }, { kind: "confirmedMemory", retention: BASE, now: now7 });
  const a7o = applyRetentionToAlmRecord({ ref: { host: "opencode", sessionId: "s-3" }, summary: "handoff" }, { kind: "handoff", retention: { ...BASE, handoffDays: "off" }, now: now7 });
  const a7badKind = applyRetentionToAlmRecord({ ref: { host: "h", sessionId: "s" } }, { kind: "hostSession", retention: BASE, now: now7 });
  const a7badHost = applyRetentionToAlmRecord({ ref: { host: "h", sessionId: "s" } }, { kind: "taskEvent", retention: { ...BASE, hostSession: "delete" }, now: now7 });
  const hostStub7 = { sessions: [{ id: "s-1", title: "host session", ttlMs: 864000000 }], deleteCalls: 0, snapshot: null };
  hostStub7.snapshot = clone(hostStub7.sessions);
  check("保留参数仅影响 ALM 记录：applyRetentionToAlmRecord(taskEvent, 7 天, now=2000000) → store=true、expiresAt=now+7*DAY_MS、record.almOnly/refOnly/retention{key:taskEventDays,mode:days,days:7,expiresAt,storedAt=now7,hostSession:never}/ref 保留/summary 保留/taskId 保留/storedAt=now7/record.expiresAt=now7+7d/strippedFields=[]；365 天 → expiresAt=now+365*DAY_MS；confirmedMemory → forever/expiresAt=null/store=true；handoffDays=off → store=false/record=null/off=true；未知 kind（hostSession）→ UNKNOWN_ALM_RECORD_KIND；retention.hostSession=delete → HOST_SESSION_MUST_NEVER；返回均 hostSessionDeleted=false；宿主 stub（sessions/ttl）未被修改（JSON 相等）",
    a7d.ok === true && a7d.store === true && a7d.expiresAt === now7 + DAY7 && a7d.record.almOnly === true && a7d.record.refOnly === true && a7d.record.retention["key"] === "taskEventDays" && a7d.record.retention.mode === "days" && a7d.record.retention.days === 7 && a7d.record.retention.expiresAt === now7 + DAY7 && a7d.record.retention.storedAt === now7 && a7d.record.retention.hostSession === "never" && a7d.record.ref.host === "opencode" && a7d.record.ref.sessionId === "s-1" && a7d.record.summary === "摘要" && a7d.record.taskId === "T1" && a7d.record.storedAt === now7 && a7d.record.expiresAt === now7 + DAY7 && JSON.stringify(a7d.strippedFields) === JSON.stringify([]) &&
    a7d2.expiresAt === now7 + 365 * DAY && a7d2.record.retention.days === 365 && a7f.store === true && a7f.forever === true && a7f.expiresAt === null && a7f.record.retention.mode === "forever" && a7f.record.expiresAt === null &&
    a7o.store === false && a7o.record === null && a7o.off === true && a7badKind.ok === false && a7badKind.code === "UNKNOWN_ALM_RECORD_KIND" && a7badHost.ok === false && a7badHost.code === "HOST_SESSION_MUST_NEVER" && a7d.hostSessionDeleted === false && JSON.stringify(hostStub7.sessions) === JSON.stringify(hostStub7.snapshot),
    JSON.stringify({ d: { exp: a7d.expiresAt, key: a7d.record && a7d.record.retention["key"], stored: a7d.record && a7d.record.storedAt }, d2: a7d2.expiresAt, f: a7f.record && a7f.record.retention.mode, o: a7o.store, bad: a7badKind.code }));

  // 8) 只记录引用/摘要：允许名单剥离（已知正文 8 字段 + 未列名 content/text/prompt/items/extraField）+ summary 截断 200
  const raw8 = {
    id: "alm-8", taskId: "T8", ref: { host: "opencode", sessionId: "s-8" }, summary: "用户目标摘要",
    messages: [{ role: "user", content: "完整对话正文" }], transcript: "全文", body: "正文", fullText: "全文", turns: [1, 2], history: ["h"], rawSession: { big: true }, hostSessionBody: "宿主正文",
    content: "未列名的正文", text: "未列名文本", prompt: "宿主提示词", items: [{ x: 1 }], extraField: "任意未知字段",
  };
  const a8 = applyRetentionToAlmRecord(raw8, { kind: "taskEvent", retention: BASE, now: now7 });
  const r8 = a8.record;
  const has8 = ["messages", "transcript", "body", "fullText", "turns", "history", "rawSession", "hostSessionBody", "content", "text", "prompt", "items", "extraField"];
  const raw8b = { ref: { host: "opencode", sessionId: "s-8b" }, summary: "摘".repeat(260), content: "正".repeat(5000), items: [1, 2, 3] };
  const a8b = applyRetentionToAlmRecord(raw8b, { kind: "taskEvent", retention: BASE, now: now7 });
  const r8b = a8b.record;
  check("只记录引用/摘要（r2 P2-1 允许名单）：输入含 8 个已知正文字段 + content/text/prompt/items/extraField 共 13 项 → record.strippedHostFields 含全部 13 项；record 不含任何这 13 字段（hasOwnProperty=false）；仅保留 id/taskId/ref/summary/kind/almOnly/refOnly/strippedHostFields/storedAt/expiresAt/retention（keys 白名单核验）；summary 短文本保留、超长 260 → 截断 200 且 summaryTruncated=true；content(5000 字)/items 被剥离、record 序列化后不含“正正”正文（长度 < 2500）；ref={host:opencode,sessionId:s-8}/taskId=T8/almOnly/refOnly/hostSessionDeleted=false",
    a8.ok === true && Array.isArray(r8.strippedHostFields) && has8.every((f) => r8.strippedHostFields.includes(f)) && has8.every((f) => Object.prototype.hasOwnProperty.call(r8, f) === false) &&
    Object.keys(r8).every((k) => ["id", "taskId", "ref", "summary", "summaryTruncated", "kind", "almOnly", "refOnly", "strippedHostFields", "storedAt", "expiresAt", "retention"].includes(k)) && r8.id === "alm-8" && r8.taskId === "T8" && r8.summary === "用户目标摘要" && r8.summaryTruncated === false &&
    JSON.stringify(r8.ref) === JSON.stringify({ host: "opencode", sessionId: "s-8" }) && r8.almOnly === true && r8.refOnly === true && a8.hostSessionDeleted === false &&
    a8b.ok === true && r8b.summary.length === 200 && r8b.summaryTruncated === true && r8b.strippedHostFields.includes("content") && r8b.strippedHostFields.includes("items") && !Object.prototype.hasOwnProperty.call(r8b, "content") && !Object.prototype.hasOwnProperty.call(r8b, "items") && JSON.stringify(r8b).includes("正正") === false && JSON.stringify(r8b).length < 2500,
    JSON.stringify({ stripped: r8.strippedHostFields, keys: Object.keys(r8), long: { len: r8b.summary && r8b.summary.length, trunc: r8b.summaryTruncated, recLen: JSON.stringify(r8b).length } }));

  // 9) recordHostSessionReference：只引用+摘要（≤200），kind 缺省 taskEvent 写 expiresAt，可入 store 清理；off 不记录；forever 保护
  const long9 = "摘".repeat(260);
  const ref9 = recordHostSessionReference({ host: "opencode", sessionId: "s-9", summary: long9 }, { retention: BASE, now: now7 });
  const st9 = { records: [ref9.record] };
  const ex9 = executeAlmPurge(st9, { retention: BASE, now: now7 + 91 * DAY });
  const ref9d = recordHostSessionReference({ host: "opencode", sessionId: "s-9b", summary: "x" }, { retention: BASE, now: now7 });
  const ref9off = recordHostSessionReference({ host: "opencode", sessionId: "s-9c", summary: "x", kind: "handoff" }, { retention: { ...BASE, handoffDays: "off" }, now: now7 });
  const ref9fer = recordHostSessionReference({ host: "opencode", sessionId: "s-9d", summary: "x", kind: "confirmedMemory" }, { retention: BASE, now: now7 });
  const ref9bad = recordHostSessionReference({ host: "opencode", sessionId: "", summary: "x" }, { retention: BASE, now: now7 });
  const ref9host = recordHostSessionReference({ host: "opencode", sessionId: "s-9", summary: "x" }, { retention: { ...BASE, hostSession: "delete" }, now: now7 });
  const ref9kind = recordHostSessionReference({ host: "opencode", sessionId: "s-9", summary: "x", kind: "hostSession" }, { retention: BASE, now: now7 });
  check("recordHostSessionReference（r2 P2-2）：缺省 kind=taskEvent、key=taskEventDays、store=true/recorded=true、ref={host,sessionId}、refOnly、summary 截 200/summaryTruncated=true、recordedAt=now7、refId 以 ref- 开头、deleted=false/hostSessionDeleted=false、expiresAt=now7+90d、storedAt=now7、record.kind=taskEvent/record.expiresAt=now7+90d/record.retention.expiresAt=now7+90d/record.retention.storedAt=now7；入 ALM store 后到 now7+91d 用 BASE 清理 → removed=[refId]（recordRef 记录可被当前策略清理）；缺省 kind 同 taskEvent/expiresAt=now7+90d；off（handoff off）→ ok/store=false/recorded=false/record=null/off=true；forever（confirmedMemory）→ forever=true/expiresAt=null/store=true/record.expiresAt=null；无 sessionId → INVALID_SESSION_REF；hostSession:delete → HOST_SESSION_MUST_NEVER；kind=hostSession → UNKNOWN_ALM_RECORD_KIND",
    ref9.ok === true && ref9.kind === "taskEvent" && ref9.store === true && ref9.recorded === true && ref9.refOnly === true && ref9.ref.host === "opencode" && ref9.ref.sessionId === "s-9" && ref9.summary.length === 200 && ref9.summaryTruncated === true && ref9.recordedAt === now7 && ref9.refId.startsWith("ref-") && ref9.deleted === false && ref9.hostSessionDeleted === false && ref9.retention.hostSession === "never" && ref9.expiresAt === now7 + 90 * DAY && ref9.storedAt === now7 && ref9.record.kind === "taskEvent" && ref9.record.expiresAt === now7 + 90 * DAY && ref9.record.retention.expiresAt === now7 + 90 * DAY && ref9.record.retention.storedAt === now7 && ref9.record.id === ref9.refId &&
    ex9.ok === true && JSON.stringify(ex9.removed) === JSON.stringify([ref9.refId]) && ex9.removedCount === 1 && ex9.audit.judgments[0].reason === "expires-elapsed" &&
    ref9d.ok === true && ref9d.kind === "taskEvent" && ref9d.expiresAt === now7 + 90 * DAY && ref9d.record.expiresAt === now7 + 90 * DAY &&
    ref9off.ok === true && ref9off.store === false && ref9off.recorded === false && ref9off.record === null && ref9off.off === true &&
    ref9fer.ok === true && ref9fer.forever === true && ref9fer.expiresAt === null && ref9fer.store === true && ref9fer.record.expiresAt === null && ref9fer.record.retention.mode === "forever" &&
    ref9bad.ok === false && ref9bad.code === "INVALID_SESSION_REF" && ref9host.ok === false && ref9host.code === "HOST_SESSION_MUST_NEVER" && ref9kind.ok === false && ref9kind.code === "UNKNOWN_ALM_RECORD_KIND",
    JSON.stringify({ ok: ref9.ok, exp: ref9.expiresAt, recExp: ref9.record && ref9.record.expiresAt, ex: ex9.removed, off: ref9off.store, fer: ref9fer.expiresAt, bad: [ref9bad.code, ref9host.code, ref9kind.code] }));

  // 10) 宿主删除守卫：任何删除动作/入口恒拒；单词边界不误拒 sessionSummary
  const actions10 = ["delete", "remove", "purge", "clear", "truncate", "wipe", "drop", "destroy", "expire"];
  const g10 = actions10.map((a) => guardHostSessionDeletion({ action: a, target: "host-session", host: "opencode", sessionId: "s-1", now: 9000 }));
  const g10b = guardHostSessionDeletion({ hostSession: true, sessionId: "s-1", now: 9000 });
  const g10c = guardHostSessionDeletion({ kind: "host-session", sessionId: "s-1", now: 9000 });
  const g10d = guardHostSessionDeletion({ fn: "deleteSession", sessionId: "s-1", now: 9000 });
  const g10e = guardHostSessionDeletion({ action: "purge", target: "session:abc", now: 9000 });
  const g10f = guardHostSessionDeletion({ action: "purge", target: "sessions", now: 9000 });
  const g10g = guardHostSessionDeletion({ action: "delete-host-session", sessionId: "s-1", now: 9000 });
  const g10h = guardHostSessionDeletion({ fn: "destroySession", sessionId: "s-1", now: 9000 });
  const g10i = guardHostSessionDeletion({ fn: "deleteSession?.(", sessionId: "s-1", now: 9000 });
  const g10ok = guardHostSessionDeletion({ action: "purge", target: "alm-record", now: 9000 });
  const g10x = guardHostSessionDeletion({ action: "purge", target: "sessionSummary", now: 9000 });
  check("宿主删除守卫（r2 P3-2）：9 个动作对 target=host-session、{hostSession:true}、kind=host-session、fn=deleteSession、target=session:abc、target=sessions、action=delete-host-session、fn=destroySession、fn=deleteSession?.( → 全部 ok=false/code=HOST_SESSION_DELETE_FORBIDDEN/blocked=true/hostSessionDeleted=false/audit.event=host.session.delete.blocked/applied=false/at=9000；非会话目标（action=purge,target=alm-record）与 ALM 字段名 target=sessionSummary → ok=true/blocked=false/hostSessionDeleted=false（不误拒）",
    g10.every((r) => r.ok === false && r.code === "HOST_SESSION_DELETE_FORBIDDEN" && r.blocked === true && r.hostSessionDeleted === false && r.audit && r.audit.event === "host.session.delete.blocked" && r.audit.applied === false && r.audit.at === 9000 && r.applied === false) &&
    [g10b, g10c, g10d, g10e, g10f, g10g, g10h, g10i].every((r) => r.ok === false && r.code === "HOST_SESSION_DELETE_FORBIDDEN" && r.blocked === true && r.hostSessionDeleted === false) && g10ok.ok === true && g10ok.blocked === false && g10ok.hostSessionDeleted === false && g10x.ok === true && g10x.blocked === false && g10x.hostSessionDeleted === false,
    JSON.stringify({ n: g10.length, all: g10.every((r) => r.code === "HOST_SESSION_DELETE_FORBIDDEN"), extra: [g10b.code, g10c.code, g10d.code, g10e.code, g10f.code, g10g.code, g10h.code, g10i.code], ok: [g10ok.ok, g10x.ok] }));

  // 11) deleteHostSession 占位恒拒 + 宿主 stub 零删除
  const hostStub11 = { sessions: [{ id: "s-1" }, { id: "s-2" }], deleteCalls: 0, snapshot: null, drop(id) { this.deleteCalls++; this.sessions = this.sessions.filter((s) => s.id !== id); return { deleted: id }; } };
  hostStub11.snapshot = clone(hostStub11.sessions);
  const d11 = deleteHostSession("s-1");
  check("deleteHostSession 占位恒拒：调用 → ok=false、code=HOST_SESSION_DELETE_FORBIDDEN、applied=false、hostSessionDeleted=false、message 含 never/不删除宿主会话；宿主 stub deleteCalls=0、sessions 2 条且内容未变",
    d11.ok === false && d11.code === "HOST_SESSION_DELETE_FORBIDDEN" && d11.applied === false && d11.hostSessionDeleted === false && d11.message.includes("never") && hostStub11.deleteCalls === 0 && hostStub11.sessions.length === 2 && JSON.stringify(hostStub11.sessions) === JSON.stringify(hostStub11.snapshot),
    JSON.stringify({ d: d11.code, calls: hostStub11.deleteCalls, n: hostStub11.sessions.length }));

  // 12) guardAlmPurge：宿主边界/forever 保护/off 可清/天数窗口统一
  const gh12 = [{ target: "host-session" }, { target: "hostSession" }, { keys: ["hostSession"] }, { keys: ["sessions"] }, { scope: "host-session" }, { kind: "host-session" }, { target: "session:abc" }].map((rq) => guardAlmPurge(rq, { retention: BASE, now: 50000 }));
  const gFer = guardAlmPurge({ kind: "confirmedMemory" }, { retention: BASE, now: 50000 });
  const gOff = guardAlmPurge({ kind: "handoff" }, { retention: { ...BASE, handoffDays: "off" }, now: 50000 });
  const gDays = guardAlmPurge({ kind: "taskEvent" }, { retention: { ...BASE, taskEventDays: 30 }, now: 50000 });
  const gNotFalse = guardAlmPurge({ kind: "taskEvent", target: "sessionSummary" }, { retention: { ...BASE, taskEventDays: 30 }, now: 50000 });
  check("guardAlmPurge（r2 P2-2 统一判定）：host 目标/hostSession/keys=[hostSession]/keys=[sessions]/scope=host-session/kind=host-session/target=session:abc → 7 个全部 HOST_SESSION_BOUNDARY、applied=false、hostTouched=false、hostSessionDeleted=false、audit.event=alm.purge.host_session_blocked；target=sessionSummary 不误拒（ok/applied；kind=taskEvent）；confirmedMemory(forever) → RETENTION_FOREVER_PROTECTED；handoff(off) → ok=true、purge=true、applied=true、reason=retention-off、judge=judgeAlmRecordPurge、hostTouched=false、hostSessionDeletes=0；taskEvent(days 30, now=50000) → ok/applied/purge、reason=retention-window、scope=alm-only、target=alm-record、mode=days、days=30、windowMs=30*DAY_MS、cutoffAt=50000-30*DAY_MS（与 judgeAlmRecordPurge 同一公式）、judge=judgeAlmRecordPurge、hostTouched=false、hostSessionDeletes=0",
    gh12.every((r) => r.ok === false && r.code === "HOST_SESSION_BOUNDARY" && r.applied === false && r.hostTouched === false && r.hostSessionDeleted === false && r.audit && r.audit.event === "alm.purge.host_session_blocked") &&
    gNotFalse.ok === true && gNotFalse.applied === true && gNotFalse.kind === "taskEvent" && gNotFalse.purge === true &&
    gFer.ok === false && gFer.code === "RETENTION_FOREVER_PROTECTED" && gOff.ok === true && gOff.purge === true && gOff.applied === true && gOff.reason === "retention-off" && gOff.judge === "judgeAlmRecordPurge" && gOff.hostTouched === false && gOff.hostSessionDeletes === 0 &&
    gDays.ok === true && gDays.applied === true && gDays.purge === true && gDays.reason === "retention-window" && gDays.scope === "alm-only" && gDays.target === "alm-record" && gDays.mode === "days" && gDays.days === 30 && gDays.windowMs === 30 * DAY && gDays.cutoffAt === 50000 - 30 * DAY && gDays.judge === "judgeAlmRecordPurge" && gDays.hostTouched === false && gDays.hostSessionDeletes === 0,
    JSON.stringify({ host: gh12.map((r) => r.code), notFalse: gNotFalse.ok, fer: gFer.code, off: { ok: gOff.ok, purge: gOff.purge, reason: gOff.reason }, days: { cutoff: gDays.cutoffAt, exp: 50000 - 30 * DAY } }));

  // 13) executeAlmPurge：仅清 ALM 记录（按当前策略：days/forever/off），宿主会话零触碰
  const now13 = 9000000;
  const almStore = { records: [
    { id: "t-old", kind: "taskEvent", storedAt: now13 - 31 * DAY, expiresAt: now13 - 1 * DAY },
    { id: "t-new", kind: "taskEvent", storedAt: now13 - 1000, expiresAt: now13 + 1000 },
    { id: "g-old", kind: "goalSupport", storedAt: now13 - 31 * DAY, expiresAt: now13 - 10 },
    { id: "c-forever", kind: "confirmedMemory", storedAt: now13 - 100 * DAY, expiresAt: now13 - 1 },
    { id: "h-off", kind: "handoff", storedAt: now13 - 1, expiresAt: now13 + 5 * DAY },
  ] };
  const hostStub13 = { sessions: [{ id: "s-1", title: "宿主会话1" }, { id: "s-2", title: "宿主会话2" }], deleteCalls: 0, snapshot: null };
  hostStub13.snapshot = clone(hostStub13.sessions);
  const retention13 = { ...BASE, handoffDays: "off", taskEventDays: 30, goalSupportDays: 30, confirmedMemory: "forever" };
  const ex13 = executeAlmPurge(almStore, { retention: retention13, now: now13, request: { kind: "taskEvent" } });
  const ex13b = executeAlmPurge({ records: [{ id: "x", kind: "taskEvent", storedAt: now13, expiresAt: now13 - 1 }] }, { retention: retention13, now: now13, request: { target: "host-session" } });
  check("executeAlmPurge：混合 ALM 记录（t-old taskEvent 过期、t-new 未过期、g-old goalSupport 过期、c-forever confirmedMemory 带过期时间但当前 forever、h-off handoff 当前 off 未到期）→ removed=[t-old,g-old,h-off]、kept=[t-new,c-forever]、removedCount=3/keptCount=2、scope=alm-only/target=alm-record、hostTouched=false、hostSessionDeletes=0、hostSessionDeleted=false、audit.event=alm.purge.executed/policyApplied=current/judgments 5 条（h-off reason=retention-off、c-forever reason=retention-forever、t-old reason=expires-elapsed、t-new reason=within-retention）；almStore 剩 2 条（t-new,c-forever）；宿主 stub deleteCalls=0/sessions 2 条未变；host 边界请求 → HOST_SESSION_BOUNDARY、removed=[]、records 不变",
    ex13.ok === true && ex13.applied === true && JSON.stringify(ex13.removed) === JSON.stringify(["t-old", "g-old", "h-off"]) && JSON.stringify(ex13.kept) === JSON.stringify(["t-new", "c-forever"]) && ex13.removedCount === 3 && ex13.keptCount === 2 && ex13.scope === "alm-only" && ex13.target === "alm-record" && ex13.hostTouched === false && ex13.hostSessionDeletes === 0 && ex13.hostSessionDeleted === false && ex13.audit.event === "alm.purge.executed" && ex13.audit.scope === "alm-only" && ex13.audit.target === "alm-record" && ex13.audit.hostTouched === false && ex13.audit.policyApplied === "current" && Array.isArray(ex13.audit.judgments) && ex13.audit.judgments.length === 5 &&
    ex13.audit.judgments.find((j) => j.id === "h-off").reason === "retention-off" && ex13.audit.judgments.find((j) => j.id === "c-forever").reason === "retention-forever" && ex13.audit.judgments.find((j) => j.id === "t-old").reason === "expires-elapsed" && ex13.audit.judgments.find((j) => j.id === "t-new").reason === "within-retention" &&
    almStore.records.length === 2 && almStore.records.some((r) => r.id === "t-new") && almStore.records.some((r) => r.id === "c-forever") &&
    hostStub13.deleteCalls === 0 && hostStub13.sessions.length === 2 && JSON.stringify(hostStub13.sessions) === JSON.stringify(hostStub13.snapshot) &&
    ex13b.ok === false && ex13b.code === "HOST_SESSION_BOUNDARY" && ex13b.removed.length === 0 && ex13b.hostTouched === false,
    JSON.stringify({ removed: ex13.removed, kept: ex13.kept, hostCalls: hostStub13.deleteCalls, b: ex13b.code }));

  // 14) 永久保护（当前策略 forever 保护，即使记录带过期时间也不删）
  const now14 = 9500000;
  const store14 = { records: [{ id: "c1", kind: "confirmedMemory", storedAt: now14 - 100 * DAY, expiresAt: now14 - 100 }, { id: "t1", kind: "taskEvent", storedAt: now14 - 100 * DAY, expiresAt: now14 - 100 }, { id: "a1", kind: "audit", storedAt: now14 - 100 * DAY, expiresAt: now14 - 50 }] };
  const ret14 = { ...BASE, confirmedMemory: "forever", taskEventDays: "forever", auditDays: 30 };
  const ex14 = executeAlmPurge(store14, { retention: ret14, now: now14, request: { kind: "taskEvent" } });
  check("永久保护：confirmedMemory=forever 记录与 taskEventDays=forever 记录（即便 expiresAt 过期）不删；仅 audit(30 天) 过期记录 a1 被删 → removed=[a1]、kept=[c1,t1]、audit.judgments c1/t1 reason=retention-forever；hostSessionDeletes=0；forever 配置下 guardAlmPurge(taskEvent) → RETENTION_FOREVER_PROTECTED",
    ex14.ok === true && JSON.stringify(ex14.removed) === JSON.stringify(["a1"]) && JSON.stringify(ex14.kept) === JSON.stringify(["c1", "t1"]) && ex14.hostSessionDeletes === 0 && ex14.audit.judgments.filter((j) => j.reason === "retention-forever").length === 2 && guardAlmPurge({ kind: "taskEvent" }, { retention: ret14, now: now14 }).ok === false && guardAlmPurge({ kind: "taskEvent" }, { retention: ret14, now: now14 }).code === "RETENTION_FOREVER_PROTECTED",
    JSON.stringify({ removed: ex14.removed, kept: ex14.kept }));

  // 15) 代码扫描：正则自检（session["delete"](、deleteSession?.(、destroy/expire 等）+ 真实源码 188 文件 0 命中 + 本模块仅 1 条拒绝桩定义
  const sample15 = '// session.delete("in-comment"); session["delete"]("x"); deleteSession?.("y");\n/* destroySession("z"); expireHostSession("w"); */\n' + 'session.delete("a"); sessions.delete("b"); session["delete"]("c"); deleteSession?.("d"); destroySession("e"); expireHostSession("f"); sessionSummary("g");';
  const sc15 = scanHostSessionDeleteCalls(sample15, { file: "self-test" });
  const here15 = fileURLToPath(new URL(".", import.meta.url));
  const srcRoot = join(here15, "..");
  const selfPath = join(srcRoot, "engine", "retention-policy.mjs");
  const scanTargets = [];
  const walk15 = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git" || name.startsWith(".test-sandbox")) continue;
      const p = join(dir, name);
      let st15; try { st15 = statSync(p); } catch { continue; }
      if (st15.isDirectory()) walk15(p);
      else if (/\.(mjs|cjs|js|ts)$/.test(name) && p !== selfPath) scanTargets.push(p);
    }
  };
  for (const d of ["adapters", "tools", "gui", "skills", "engine"]) { if (existsSync(join(srcRoot, d))) walk15(join(srcRoot, d)); }
  scanTargets.push(join(srcRoot, "local-memory.ts"));
  const scans = scanTargets.map((p) => scanHostSessionDeleteCalls(readFileSync(p, "utf8"), { file: p.slice(srcRoot.length + 1) }));
  const hitsAll = scans.flatMap((s) => s.hits.map((h) => ({ file: s.file, match: h.match })));
  const selfText = readFileSync(selfPath, "utf8");
  const selfScan = scanHostSessionDeleteCalls(selfText, { file: "engine/retention-policy.mjs" });
  const selfDefOnly = selfScan.hits.length === 1 && selfScan.hits[0].match === "deleteHostSession(" && selfText.slice(selfScan.hits[0].index - 20, selfScan.hits[0].index).includes("function ");
  check("代码扫描（r2 P3-2）：正则自检样本含行注释/块注释（注释里的 session.delete/session[\"delete\"]/deleteSession?.(/destroySession/expireHostSession 不命中）+ 代码里 6 类形态（session.delete(/sessions.delete(/session[\"delete\"](/deleteSession?.(/destroySession(/expireHostSession( → hits=6、index 去重、不命中 sessionSummary）OK；真实源码扫描 adapters/tools/gui/skills/engine 递归 .mjs/.cjs/.js/.ts（剥离注释；排除 retention-policy.mjs 自身、node_modules、.test-sandbox）+ local-memory.ts → hits=0；retention-policy.mjs 自身（剥离注释后）仅 1 条命中且为 `export function deleteHostSession(` 拒绝桩定义（注释示例不计、无真实删除调用）",
    sc15.ok === false && sc15.hits.length === 6 && new Set(sc15.hits.map((h) => h.index)).size === 6 && sc15.hits.every((h) => !h.match.toLowerCase().includes("sessionsummary")) && sc15.hits.every((h) => !h.match.includes("in-comment") && !h.match.includes('"z"') && !h.match.includes('"w"')) &&
    scans.length >= 150 && hitsAll.length === 0 && selfDefOnly === true,
    JSON.stringify({ sample: sc15.hits.map((h) => h.match), files: scans.length, hits: hitsAll, self: selfScan.hits }));

  // 16) 综合流程：更新配置 → 摘要 → 记录 ALM → 清理 → 尝试删除宿主会话（全部拒绝）→ 宿主会话完好
  const host16 = { sessions: [{ id: "s-x", title: "X", updatedAt: 100 }], deleteCalls: 0, snapshot: null, drop() { this.deleteCalls++; this.sessions = []; return true; } };
  host16.snapshot = clone(host16.sessions);
  const r0 = clone(BASE);
  const u16 = updateRetentionPolicy(r0, { taskEventDays: 365, rawSnapshotDays: 7, handoffDays: "off", auditDays: "forever" }, { actor: "user:flow", now: 1111 });
  const s16 = retentionSummary(u16.retention);
  const rec16 = applyRetentionToAlmRecord({ id: "alm-rec-16", ref: { host: "opencode", sessionId: "s-x" }, summary: "会话摘要", messages: [{ role: "user", content: "正文" }], content: "正文" }, { kind: "taskEvent", retention: u16.retention, now: 2222 });
  const ref16 = recordHostSessionReference({ host: "opencode", sessionId: "s-x", summary: "会话摘要" }, { retention: u16.retention, now: 2222 });
  const store16 = { records: [{ id: "r-old", kind: "taskEvent", storedAt: 2222 - 400 * DAY, expiresAt: 2222 - 1 }, rec16.record] };
  const ex16 = executeAlmPurge(store16, { retention: u16.retention, now: 2222, request: { kind: "taskEvent" } });
  const g16 = guardHostSessionDeletion({ action: "delete", target: "host-session", host: "opencode", sessionId: "s-x", now: 3333 });
  const d16 = deleteHostSession("s-x");
  const g16b = guardAlmPurge({ target: "host-session", keys: ["hostSession", "sessions"] }, { retention: u16.retention, now: 3333 });
  check("综合流程：updateRetentionPolicy(taskEventDays 365/rawSnapshotDays 7/handoffDays off/auditDays forever) → ok/changed 3 项（taskEventDays/handoffDays/auditDays）/changes 3 项/audit retention.updated actor=user:flow at=1111；summary hostSession=never/hostSessionDeletable=false；apply 记录（剥离 messages/content、id 保留）→ 入 ALM store → executeAlmPurge → removed=[r-old]、kept=[alm-rec-16]、hostTouched=false；recordRef kind=taskEvent/store=true/expiresAt=2222+365d；guardHostSessionDeletion(delete) → HOST_SESSION_DELETE_FORBIDDEN；deleteHostSession → HOST_SESSION_DELETE_FORBIDDEN；guardAlmPurge(host 目标) → HOST_SESSION_BOUNDARY；最终宿主 stub deleteCalls=0、sessions 1 条与快照一致",
    u16.ok === true && JSON.stringify(u16.changed) === JSON.stringify(["taskEventDays", "handoffDays", "auditDays"]) && u16.changes.length === 3 && u16.audit.event === "retention.updated" && u16.audit.actor === "user:flow" && u16.audit.at === 1111 &&
    s16.ok === true && s16.hostSession === "never" && s16.hostSessionDeletable === false && rec16.ok === true && rec16.record.strippedHostFields.includes("messages") && rec16.record.strippedHostFields.includes("content") && rec16.record.id === "alm-rec-16" && rec16.record.expiresAt === 2222 + 365 * DAY && ref16.ok === true && ref16.store === true && ref16.refOnly === true && ref16.expiresAt === 2222 + 365 * DAY &&
    ex16.ok === true && JSON.stringify(ex16.removed) === JSON.stringify(["r-old"]) && JSON.stringify(ex16.kept) === JSON.stringify(["alm-rec-16"]) && ex16.hostTouched === false && ex16.hostSessionDeletes === 0 &&
    g16.ok === false && g16.code === "HOST_SESSION_DELETE_FORBIDDEN" && d16.ok === false && d16.code === "HOST_SESSION_DELETE_FORBIDDEN" && g16b.ok === false && g16b.code === "HOST_SESSION_BOUNDARY" &&
    host16.deleteCalls === 0 && host16.sessions.length === 1 && JSON.stringify(host16.sessions) === JSON.stringify(host16.snapshot),
    JSON.stringify({ up: u16.changed, s: s16.hostSession, ex: ex16.removed, kept: ex16.kept, calls: host16.deleteCalls, n: host16.sessions.length }));

  // 17) retentionSummary 边界
  const sum17 = retentionSummary(BASE);
  const sum17bad = retentionSummary({ ...BASE, hostSession: "delete" });
  const sum17items = Object.fromEntries(sum17.items.map((x) => [x["key"], x]));
  check("retentionSummary 边界：6 items 字段齐全（key/kind/value/mode/days/store/forever/off/adjustable/options）；confirmedMemory mode=forever/options 不含 off；handoffDays mode=days/days=30；hostSession=never/hostSessionDeletable=false/almOnly=true/hostSessionNote 含“不删除宿主会话/不缩短宿主自身会话”；非法 retention（hostSession delete）→ ok=false",
    sum17.ok === true && sum17.items.length === 6 && sum17.items.every((x) => x["key"] && x.kind && x.options && x.adjustable === true && typeof x.mode === "string") && sum17items.confirmedMemory.mode === "forever" && sum17items.confirmedMemory.forever === true && !sum17items.confirmedMemory.options.includes("off") && sum17items.handoffDays.mode === "days" && sum17items.handoffDays.days === 30 && sum17items.handoffDays.store === true &&
    sum17.hostSession === "never" && sum17.hostSessionDeletable === false && sum17.almOnly === true && sum17.hostSessionNote.includes("不删除宿主会话") && sum17.hostSessionNote.includes("不缩短宿主自身会话") && sum17bad.ok === false,
    JSON.stringify({ n: sum17.items.length, cm: sum17items.confirmedMemory && { mode: sum17items.confirmedMemory.mode, opts: sum17items.confirmedMemory.options }, hs: sum17.hostSession, bad: sum17bad.ok }));

  // 18) 健壮性边界：无效/空记录 INVALID_ALM_RECORD（r2 P3-3）；null/数字 summary；无效 store；null op；undefined 键；非有限 expiresAt
  const a18 = applyRetentionToAlmRecord({ ref: { host: "", sessionId: "s-18" } }, { kind: "taskEvent", retention: BASE, now: 1 });
  const a18null = applyRetentionToAlmRecord(null, { kind: "taskEvent", retention: BASE, now: 1 });
  const a18empty = applyRetentionToAlmRecord({}, { kind: "taskEvent", retention: BASE, now: 1 });
  const a18arr = applyRetentionToAlmRecord([], { kind: "taskEvent", retention: BASE, now: 1 });
  const a18id = applyRetentionToAlmRecord({ id: "alm-1" }, { kind: "taskEvent", retention: BASE, now: 1 });
  const ref18 = recordHostSessionReference({ host: "h", sessionId: "s", summary: 12345 }, { retention: BASE, now: 1 });
  const ex18 = executeAlmPurge(null, { retention: BASE, now: 1 });
  const ex18b = executeAlmPurge({}, { retention: BASE, now: 1 });
  const g18 = guardHostSessionDeletion(null);
  const v18 = validateRetentionPolicy({ ...BASE, taskEventDays: undefined });
  const j18 = judgeAlmRecordPurge({ kind: "taskEvent", storedAt: 1000, expiresAt: "bad" }, { retention: { ...BASE, taskEventDays: 7 }, now: 1000 + 8 * DAY });
  check("健壮性边界（r2）：apply 合法最小记录 {ref:{host:\"\",sessionId:s-18}} → ok/store=true/record.ref/sessionId=s-18/refOnly/storedAt=1/expiresAt=1+90d；apply(null/{}/[]) → 全部 INVALID_ALM_RECORD、record=null、hostSessionDeleted=false；apply({id:alm-1}) → ok、record.id=alm-1、record.ref={host:\"\",sessionId:\"\"}、refOnly；summary 数字 12345 → \"12345\"/summaryTruncated=false；executeAlmPurge(null/{}) → INVALID_ALM_STORE；guardHostSessionDeletion(null) → ok=true/blocked=false；taskEventDays:undefined → MISSING_RETENTION_KEY；judge(expiresAt 非有限 \"bad\", storedAt=1000, 7 天, now=1000+8d) → action=remove/reason=policy-window-elapsed/expiresAtValid=false/effectiveExpiresAt=1000+7d",
    a18.ok === true && a18.store === true && a18.record.ref.sessionId === "s-18" && a18.record.ref.host === "" && a18.record.refOnly === true && a18.record.storedAt === 1 && a18.record.expiresAt === 1 + 90 * DAY &&
    a18null.ok === false && a18null.code === "INVALID_ALM_RECORD" && a18null.record === null && a18null.hostSessionDeleted === false && a18empty.ok === false && a18empty.code === "INVALID_ALM_RECORD" && a18arr.ok === false && a18arr.code === "INVALID_ALM_RECORD" &&
    a18id.ok === true && a18id.record.id === "alm-1" && JSON.stringify(a18id.record.ref) === JSON.stringify({ host: "", sessionId: "" }) && a18id.record.refOnly === true &&
    ref18.ok === true && ref18.summary === "12345" && ref18.summaryTruncated === false && ex18.ok === false && ex18.code === "INVALID_ALM_STORE" && ex18b.ok === false && ex18b.code === "INVALID_ALM_STORE" && g18.ok === true && g18.blocked === false && v18.ok === false && v18.codes.includes("MISSING_RETENTION_KEY") &&
    j18.action === "remove" && j18.reason === "policy-window-elapsed" && j18.expiresAtValid === false && j18.effectiveExpiresAt === 1000 + 7 * DAY,
    JSON.stringify({ a: a18.ok && a18.record && a18.record.ref, bad: [a18null.code, a18empty.code, a18arr.code], id: a18id.ok && a18id.record && a18id.record.id, ex: ex18.code, g: g18.ok, v: v18.codes, j: { a: j18.action, r: j18.reason, e: j18.effectiveExpiresAt } }));

  // 19) 保留参数调整对既有记录生效（r2 P2-2）：365→7、forever→30、字符串 expiresAt 按 storedAt 重算、缺 storedAt 保留审计、调长不复活、守卫与判定一致、off 清未到期、forever 保护
  const now19 = 100000000;
  const r365 = applyRetentionToAlmRecord({ id: "e-365", ref: { host: "h", sessionId: "s" }, summary: "a" }, { kind: "taskEvent", retention: { ...BASE, taskEventDays: 365 }, now: now19 });
  const st365 = { records: [clone(r365.record)] };
  const ex365to7 = executeAlmPurge(st365, { retention: { ...BASE, taskEventDays: 7 }, now: now19 + 8 * DAY });
  const recFer = applyRetentionToAlmRecord({ id: "e-fer", ref: { host: "h", sessionId: "s" }, summary: "b" }, { kind: "confirmedMemory", retention: BASE, now: now19 });
  const stFer = { records: [clone(recFer.record)] };
  const exFer29 = executeAlmPurge({ records: [clone(recFer.record)] }, { retention: { ...BASE, confirmedMemory: 30 }, now: now19 + 29 * DAY });
  const exFer30 = executeAlmPurge(stFer, { retention: { ...BASE, confirmedMemory: 30 }, now: now19 + 31 * DAY });
  const jBadExp = judgeAlmRecordPurge({ id: "bad-exp", kind: "taskEvent", storedAt: now19, expiresAt: "not-a-number" }, { retention: { ...BASE, taskEventDays: 7 }, now: now19 + 8 * DAY });
  const stBad = { records: [{ id: "bad-exp", kind: "taskEvent", storedAt: now19, expiresAt: "not-a-number" }] };
  const exBad = executeAlmPurge(stBad, { retention: { ...BASE, taskEventDays: 7 }, now: now19 + 8 * DAY });
  const jNoStore = judgeAlmRecordPurge({ id: "nostore", kind: "taskEvent" }, { retention: { ...BASE, taskEventDays: 7 }, now: now19 + 999 * DAY });
  const stNoStore = { records: [{ id: "nostore", kind: "taskEvent" }] };
  const exNoStore = executeAlmPurge(stNoStore, { retention: { ...BASE, taskEventDays: 7 }, now: now19 + 999 * DAY });
  const r7 = applyRetentionToAlmRecord({ id: "e-7", ref: { host: "h", sessionId: "s" }, summary: "c" }, { kind: "taskEvent", retention: { ...BASE, taskEventDays: 7 }, now: now19 });
  const st7 = { records: [clone(r7.record)] };
  const ex7to365 = executeAlmPurge(st7, { retention: { ...BASE, taskEventDays: 365 }, now: now19 + 8 * DAY });
  const jWindow = judgeAlmRecordPurge({ kind: "taskEvent", storedAt: now19 - 7 * DAY, expiresAt: now19 }, { retention: { ...BASE, taskEventDays: 7 }, now: now19 });
  const gWindow = guardAlmPurge({ kind: "taskEvent" }, { retention: { ...BASE, taskEventDays: 7 }, now: now19 });
  const rHand = applyRetentionToAlmRecord({ id: "e-hand", ref: { host: "h", sessionId: "s" }, summary: "d" }, { kind: "handoff", retention: BASE, now: now19 });
  const stHand = { records: [clone(rHand.record)] };
  const exHandOff = executeAlmPurge(stHand, { retention: { ...BASE, handoffDays: "off" }, now: now19 + 1 });
  const rFer30 = applyRetentionToAlmRecord({ id: "e-fer30", ref: { host: "h", sessionId: "s" }, summary: "e" }, { kind: "confirmedMemory", retention: { ...BASE, confirmedMemory: 30 }, now: now19 });
  const stFer30 = { records: [clone(rFer30.record)] };
  const exToForever = executeAlmPurge(stFer30, { retention: { ...BASE, confirmedMemory: "forever" }, now: now19 + 31 * DAY });
  check("保留参数调整对既有记录生效（r2 P2-2）：① taskEvent 365 天写入（expiresAt=now+365d）→ now+8d 用 7 天清理 → removed=[e-365]（reason=policy-window-elapsed）；② confirmedMemory forever 写入 → now+29d 用 30 天清理 → kept；now+31d → removed=[e-fer]；③ expiresAt=\"not-a-number\" 且 storedAt=now → 7 天 now+8d：judge action=remove/reason=policy-window-elapsed/expiresAtValid=false、execute removed=[bad-exp]；④ storedAt 缺失且无 expiresAt → judge keep/reason=missing-storedAt/audit=true、execute kept=[nostore]/judgments 含 missing-storedAt；⑤ taskEvent 7 天写入 → now+8d 用 365 天清理 → 仍 removed=[e-7]（min 旧 expiresAt，调长不复活）；⑥ 同一窗口：storedAt=now-7d 记录 judge remove/reason=expires-elapsed（effectiveExpiresAt=now）且 guard cutoffAt=now-7d 一致；⑦ handoff 未到期记录在 off 策略下 now+1 → removed=[e-hand]（reason=retention-off）；⑧ confirmedMemory 30 天写入 → now+31d 用 forever → kept（forever 保护优先）",
    ex365to7.ok === true && JSON.stringify(ex365to7.removed) === JSON.stringify(["e-365"]) && ex365to7.audit.judgments[0].reason === "policy-window-elapsed" &&
    exFer29.ok === true && exFer29.removed.length === 0 && JSON.stringify(exFer29.kept) === JSON.stringify(["e-fer"]) && exFer30.ok === true && JSON.stringify(exFer30.removed) === JSON.stringify(["e-fer"]) && exFer30.audit.judgments[0].reason === "policy-window-elapsed" &&
    jBadExp.action === "remove" && jBadExp.reason === "policy-window-elapsed" && jBadExp.expiresAtValid === false && exBad.ok === true && JSON.stringify(exBad.removed) === JSON.stringify(["bad-exp"]) &&
    jNoStore.action === "keep" && jNoStore.reason === "missing-storedAt" && jNoStore.audit === true && exNoStore.ok === true && exNoStore.removed.length === 0 && JSON.stringify(exNoStore.kept) === JSON.stringify(["nostore"]) && exNoStore.audit.judgments[0].reason === "missing-storedAt" &&
    ex7to365.ok === true && JSON.stringify(ex7to365.removed) === JSON.stringify(["e-7"]) && ex7to365.audit.judgments[0].reason === "expires-elapsed" && ex7to365.audit.judgments[0].effectiveExpiresAt === now19 + 7 * DAY &&
    jWindow.action === "remove" && jWindow.reason === "expires-elapsed" && jWindow.effectiveExpiresAt === now19 && gWindow.ok === true && gWindow.cutoffAt === now19 - 7 * DAY &&
    exHandOff.ok === true && JSON.stringify(exHandOff.removed) === JSON.stringify(["e-hand"]) && exHandOff.audit.judgments[0].reason === "retention-off" &&
    exToForever.ok === true && exToForever.removed.length === 0 && JSON.stringify(exToForever.kept) === JSON.stringify(["e-fer30"]) && exToForever.audit.judgments[0].reason === "retention-forever",
    JSON.stringify({ a: ex365to7.removed, b29: exFer29.kept, b30: exFer30.removed, c: exBad.removed, d: exNoStore.audit.judgments[0].reason, e: ex7to365.removed, f: [jWindow.reason, gWindow.cutoffAt === now19 - 7 * DAY], g: exHandOff.removed, h: exToForever.kept }));
} finally {
}
console.log(fail === 0 ? "\nT409 RETENTION POLICY OK" : "\nT409 RETENTION POLICY FAIL " + fail);
process.exitCode = fail ? 1 : 0;
