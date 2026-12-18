// 1.5.5 Agent 巡检引擎测试：零密钥、任务契约、覆盖率、防幻觉、结果与报告。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PATROL_DEFAULTS, normalizePatrolConfig, runPatrol } from "../engine/patrol.mjs";
import {
  prepareTask,
  listTasks,
  readTask,
  readResult,
  submitFindings,
  writeReport,
  pruneTasks,
  stopTask,
  deleteTask,
  parseSince,
  normalizeKinds,
  TASK_ID_RE,
  resultFilePath,
} from "../engine/patrol-agent.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const TMP = mkdtempSync(join(tmpdir(), "am-patrol-agent-"));
let seq = 0;
function newDir(name) {
  const d = join(TMP, name + "-" + ++seq);
  mkdirSync(d, { recursive: true });
  return d;
}

const now = Date.now();
const DAY = 86400000;
const fakeKey = String.fromCharCode(115, 107) + "-" + "A".repeat(24);

const baseRecords = [
  { id: "mem:a", ts: now - 1000, kind: "fact", scope: "global", priority: 1, title: "A", text: "alpha 记忆", tags: ["x"] },
  { id: "mem:b", ts: now - 2000, kind: "user", scope: "project", projectID: "p1", priority: 2, title: "B", text: "beta 记忆", tags: [] },
  { id: "mem:c", ts: now - 3000, kind: "tool", scope: "project", projectID: "p1", priority: 4, title: "C", text: "gamma 记忆", tags: [] },
  { id: "mem:d", ts: now - 4000, kind: "note", scope: "global", priority: 4, title: "D", text: "delta 记忆", tags: [] },
  { id: "mem:old", ts: now - 8 * DAY, kind: "fact", scope: "global", priority: 1, title: "OLD", text: "旧记忆", tags: [] },
];

function makeMem(records, dataDir, overrides = {}) {
  const meta = new Map(
    Object.entries({
      "meta:projects": { p1: { alias: "项目一", path: "D:\\work\\p1" } },
      "meta:rules": [{ id: "mem:p0", title: "语言铁律", text: "中文", scope: "global" }],
      "meta:p0:pending": [{ id: "cand:1", title: "待确认", text: "待确认内容", kind: "fact" }],
      ...overrides,
    }),
  );
  return {
    dataDir,
    dumpAll: async () => records,
    store: { get: async (k) => meta.get(k) },
  };
}

async function mkTask(records, opts = {}, overrides = {}) {
  const dir = newDir("task");
  const mem = makeMem(records, dir, overrides);
  const r = await prepareTask(mem, { limit: 10, host: "codex", model: "test-model", ...opts });
  return { dir, mem, r };
}

// 1–6 配置与执行矩阵
const d0 = normalizePatrolConfig({});
check("默认关闭/无模型", PATROL_DEFAULTS.enabled === false && PATROL_DEFAULTS.provider === "off" && d0.config.model === "");

const dAgent = normalizePatrolConfig({ enabled: true, provider: "agent", host: "codex", model: "codex-model" });
check("agent 归一化保留宿主与模型", dAgent.ok && dAgent.config.provider === "agent" && dAgent.config.host === "codex" && dAgent.config.model === "codex-model");

let modelCalls = 0;
const agentRun = await runPatrol({
  config: { enabled: true, provider: "agent" },
  modelCall: async () => {
    modelCalls++;
    return "{}";
  },
});
check("agent run 返回任务提示且 ok=false", agentRun.ok === false && agentRun.code === "PATROL_AGENT_TASK_REQUIRED" && modelCalls === 0);
check("agent run 带下一步命令", agentRun.nextCommand === "memory patrol task --json");

let checksCalled = 0;
const agentChecks = await runPatrol({
  config: { enabled: true, provider: "agent" },
  checks: async () => {
    checksCalled++;
    return { findings: [] };
  },
});
check("agent run 不执行 checks", checksCalled === 0 && agentChecks.code === "PATROL_AGENT_TASK_REQUIRED");

const agentOff = await runPatrol({ config: { enabled: false, provider: "agent" } });
check("agent 关闭时 PATROL_OFF", agentOff.ok === true && agentOff.code === "PATROL_OFF");

const apiNoModel = await runPatrol({ config: { enabled: true, provider: "api" } });
check("api 旧行为：无模型仍报错", apiNoModel.ok === false && apiNoModel.code === "PATROL_MODEL_REQUIRED");

// 7 task 生成
const t7 = await mkTask(baseRecords);
const task7 = t7.r.task;
check("task 生成 schema/id/reviewer", t7.r.ok && task7.schema === "agent-memory.patrol.task/v1" && TASK_ID_RE.test(t7.r.id) && task7.reviewer && task7.reviewer.host === "codex" && task7.reviewer.model === "test-model" && task7.reviewer.source === "manual");
check("task 文件已落盘", existsSync(t7.r.file) && JSON.parse(readFileSync(t7.r.file, "utf8")).id === t7.r.id);
check("task 默认 7d 排除旧记录", !task7.candidates.some((c) => c.id === "mem:old"));
const tNoModel = await mkTask(baseRecords, { host: "unspecified", model: "" });
check("未指定宿主模型时告警", tNoModel.r.ok && tNoModel.r.reviewer.source === "unset" && tNoModel.r.warnings.some((w) => w.code === "PATROL_REVIEWER_MODEL_UNSET"));

// 8 limit 边界
const t8a = await mkTask(baseRecords);
const t8b = await mkTask(baseRecords, { limit: 1 });
const t8c = await mkTask(baseRecords, { limit: 50 });
check("limit 缺省 30 且候选 4", t8a.r.ok && t8a.r.task.candidates.length === 4);
check("limit=1 只取 1 条", t8b.r.ok && t8b.r.task.candidates.length === 1);
check("limit=50 不超过记录数", t8c.r.ok && t8c.r.task.candidates.length === 4);

// 9 limit 非法
const badLimits = [0, 51, "abc"];
const limitCodes = [];
for (const v of badLimits) {
  const x = await mkTask(baseRecords, { limit: v });
  limitCodes.push(x.r.ok ? "OK" : x.r.code);
}
check("limit 0/51/abc 全部参数错误", limitCodes.every((c) => c === "PATROL_ARG_INVALID"), JSON.stringify(limitCodes));

// 10 since 解析与过滤
const seven = parseSince("7d");
const iso = "2026-01-01T00:00:00Z";
check("since 7d 解析", Math.abs(seven - (Date.now() - 7 * DAY)) < 5000);
check("since ISO 解析", parseSince(iso) === Date.parse(iso));
check("since 非法返回 null", parseSince("abc") === null);
const t10 = await mkTask(baseRecords, { since: "24h" });
check("since 24h 只含窗口内记录", t10.r.ok && t10.r.task.candidates.length === 4);

// 11 since/kinds 非法
const t11a = await mkTask(baseRecords, { since: "abc" });
const t11b = await mkTask(baseRecords, { kinds: "fact,bogus" });
check("since 非法报参数错误", !t11a.r.ok && t11a.r.code === "PATROL_ARG_INVALID");
check("kinds 非法报参数错误", !t11b.r.ok && t11b.r.code === "PATROL_ARG_INVALID");

// 12 kinds 过滤
const t12 = await mkTask(baseRecords, { kinds: "fact" });
check("kinds 只保留 fact", t12.r.ok && t12.r.task.candidates.every((c) => c.kind === "fact"));

// 13 0 候选
const t13 = await mkTask(baseRecords, { since: "2099-01-01T00:00:00Z" });
check("0 候选不落盘", !t13.r.ok && t13.r.code === "PATROL_NO_CANDIDATES" && !existsSync(join(t13.dir, "patrol", "tasks")));

// 14 任务超 512KB
const bigRecords = Array.from({ length: 50 }, (_, i) => ({
  id: "mem:big" + i,
  ts: now - i,
  kind: "fact",
  scope: "global",
  title: "BIG" + i,
  text: "x",
  tags: Array.from({ length: 12 }, () => "y".repeat(1000)),
}));
const t14 = await mkTask(bigRecords, { limit: 50 });
check("任务超 512KB 拒绝", !t14.r.ok && t14.r.code === "PATROL_TASK_TOO_LARGE", t14.r.code);

// 15 id 格式与路径穿越
check("合法 id 通过正则", TASK_ID_RE.test("patrol-20261211-153012-a1b2"));
const badIds = ["../x", "C:\\x", "patrol-x", "patrol-20261211-153012-ABCD"];
const badIdResults = badIds.map((id) => readTask(t7.dir, id));
check("非法 id 全部拒绝", badIdResults.every((r) => !r.ok && r.code === "PATROL_TASK_ID_INVALID"));

// 17 不写记忆库（内容哈希）
const beforeHash = createHash("sha256").update(JSON.stringify(baseRecords)).digest("hex");
await mkTask(baseRecords);
const afterHash = createHash("sha256").update(JSON.stringify(baseRecords)).digest("hex");
check("生成任务不修改记忆库", beforeHash === afterHash);

// 18 list 派生状态与排序
const t18 = await mkTask(baseRecords);
const listPending = listTasks(t18.dir);
const pendingItem = listPending.tasks.find((x) => x.id === t18.r.id);
check("list 初始为 pending", pendingItem && pendingItem.status === "pending");
const allIds18 = t18.r.task.candidates.map((c) => c.id);
const sub18 = submitFindings(t18.dir, t18.r.id, { taskId: t18.r.id, reviewedIds: allIds18, findings: [] });
const listDone = listTasks(t18.dir).tasks.find((x) => x.id === t18.r.id);
check("提交后派生为 done", sub18.ok && listDone && listDone.status === "done");

// 19 show 不存在
const missing = readTask(t7.dir, "patrol-20200101-000000-zzzz");
check("不存在任务报 NOT_FOUND", !missing.ok && missing.code === "PATROL_TASK_NOT_FOUND");

function fullPayload(task, findings = []) {
  return { taskId: task.id, reviewedIds: task.candidates.map((c) => c.id), findings };
}

// 20 submit 非对象
const t20 = await mkTask(baseRecords);
const r20 = submitFindings(t20.dir, t20.r.id, []);
check("submit 非对象拒绝", !r20.ok && r20.code === "PATROL_FINDINGS_INVALID");

// 21 0 findings + 全覆盖
const t21 = await mkTask(baseRecords);
const r21 = submitFindings(t21.dir, t21.r.id, fullPayload(t21.r.task, []));
check("0 findings + 全覆盖合法", r21.ok && r21.result.stats.total === 0);
check("空结果报告写未发现问题", /未发现问题/.test(r21.markdown) && !/pass/i.test(r21.markdown));

// 22 reviewedIds 空
const t22 = await mkTask(baseRecords);
const r22 = submitFindings(t22.dir, t22.r.id, { taskId: t22.r.id, reviewedIds: [], findings: [] });
check("reviewedIds 空报 COVERAGE_EMPTY", !r22.ok && r22.code === "PATROL_COVERAGE_EMPTY");

// 23 覆盖不全
const t23 = await mkTask(baseRecords);
const ids23 = t23.r.task.candidates.map((c) => c.id);
const r23 = submitFindings(t23.dir, t23.r.id, { taskId: t23.r.id, reviewedIds: [ids23[0]], findings: [] });
check("覆盖不全报 COVERAGE_INCOMPLETE", !r23.ok && r23.code === "PATROL_COVERAGE_INCOMPLETE");

// 24 --allow-partial
const t24 = await mkTask(baseRecords);
const ids24 = t24.r.task.candidates.map((c) => c.id);
const r24 = submitFindings(t24.dir, t24.r.id, { taskId: t24.r.id, reviewedIds: [ids24[0]], findings: [] }, { allowPartial: true });
check("--allow-partial 放行并标 partial", r24.ok && r24.result.coverage.partial === true);

// 25 幻觉 recordId
const t25 = await mkTask(baseRecords);
const r25 = submitFindings(
  t25.dir,
  t25.r.id,
  fullPayload(t25.r.task, [{ code: "DUP", severity: "low", recordId: "mem:nope", relatedIds: [], detail: "幻觉", suggestion: "", evidence: "" }]),
);
check("幻觉 recordId 拒绝", !r25.ok && r25.code === "PATROL_FINDING_RECORD_UNKNOWN");

// 26 recordId 指向 P0
const t26 = await mkTask(baseRecords);
const r26 = submitFindings(
  t26.dir,
  t26.r.id,
  fullPayload(t26.r.task, [{ code: "CONFLICT", severity: "high", recordId: "mem:p0", relatedIds: [], detail: "指向 P0", suggestion: "", evidence: "" }]),
);
check("recordId 指向 P0 拒绝", !r26.ok && r26.code === "PATROL_FINDING_RECORD_NOT_CANDIDATE");

// 27 detail 超长
const t27 = await mkTask(baseRecords);
const r27 = submitFindings(
  t27.dir,
  t27.r.id,
  fullPayload(t27.r.task, [{ code: "OTHER", severity: "low", recordId: t27.r.task.candidates[0].id, relatedIds: [], detail: "x".repeat(1001), suggestion: "", evidence: "" }]),
);
check("detail 超长拒绝且不截断", !r27.ok && r27.code === "PATROL_FINDING_TEXT_TOO_LONG");

// 28 合法提交
const t28 = await mkTask(baseRecords);
const ids28 = t28.r.task.candidates.map((c) => c.id);
const payload28 = {
  taskId: t28.r.id,
  reviewedIds: ids28,
  findings: [
    {
      code: "DUP",
      severity: "high",
      recordId: ids28[0],
      relatedIds: [ids28[1]],
      detail: "两条记录文本高度重复",
      suggestion: "合并到较早一条",
      evidence: "前 200 字一致",
    },
  ],
};
const r28 = submitFindings(t28.dir, t28.r.id, payload28);
check("合法提交生成 result + report", r28.ok && existsSync(resultFilePath(t28.dir, t28.r.id)) && existsSync(r28.report));
check("合法提交统计正确", r28.result.stats.total === 1 && r28.result.stats.high === 1 && r28.result.byCode === undefined);
check("结果继承审阅宿主", r28.result.reviewer.host === "codex" && r28.result.reviewer.model === "test-model");

// 29 重复提交
const r29 = submitFindings(t28.dir, t28.r.id, payload28);
check("重复提交报 RESULT_EXISTS", !r29.ok && r29.code === "PATROL_RESULT_EXISTS");

// 30 --force 覆盖
const r30 = submitFindings(t28.dir, t28.r.id, payload28, { force: true });
const prev30 = resultFilePath(t28.dir, t28.r.id).replace(/\.json$/, ".prev.json");
check("--force 产生 prev 审计副本", r30.ok && existsSync(prev30));
check("--force 记录 replacedAt", r30.ok && Boolean(r30.result.replacedAt));

// 31/32 prune
const pruneDir = newDir("prune");
const pruneMem = makeMem(baseRecords, pruneDir);
const made = [];
for (let i = 0; i < 3; i++) {
  const x = await prepareTask(pruneMem, { limit: 1 });
  made.push(x);
}
const pids = made[0].task.candidates.map((c) => c.id);
const subA = submitFindings(pruneDir, made[0].id, { taskId: made[0].id, reviewedIds: pids, findings: [] });
const subB = submitFindings(pruneDir, made[1].id, { taskId: made[1].id, reviewedIds: made[1].task.candidates.map((c) => c.id), findings: [] });
const dry = pruneTasks(pruneDir, { keep: 1, yes: false });
check("prune dry-run 不删除", subA.ok && subB.ok && dry.ok && dry.dryRun === true && existsSync(made[0].file));
const pruned = pruneTasks(pruneDir, { keep: 1, yes: true });
check("prune --yes 删除关联文件", pruned.ok && !pruned.dryRun && pruned.deleted > 0 && !existsSync(made[0].file));
check("prune 保留 pending 任务", existsSync(made[2].file));

// 33 报告重生成一致
const regenerated = writeReport(t28.dir, t28.r.id);
const regenerated2 = writeReport(t28.dir, t28.r.id);
check("报告重生成稳定", regenerated.ok && regenerated2.ok && regenerated.markdown === regenerated2.markdown);
check("报告与当前结果一致", regenerated.ok && regenerated.markdown === r30.markdown);

// 34 去重保留最高 severity
const t34 = await mkTask(baseRecords);
const rid34 = t34.r.task.candidates[0].id;
const dupFinding = { code: "DUP", severity: "low", recordId: rid34, relatedIds: [], detail: "同一条重复", suggestion: "", evidence: "" };
const r34 = submitFindings(t34.dir, t34.r.id, fullPayload(t34.r.task, [dupFinding, { ...dupFinding, severity: "high" }]));
check("相同 finding 去重并保留 high", r34.ok && r34.result.stats.total === 1 && r34.result.stats.high === 1 && r34.result.stats.deduped === 1);

// 35 敏感模式告警
const secretRecords = [{ id: "mem:secret", ts: now - 1000, kind: "fact", scope: "global", title: "secret", text: "key=" + fakeKey, tags: [] }];
const t35 = await mkTask(secretRecords);
check("任务检测到敏感模式并只报字段", t35.r.ok && t35.r.warnings.length > 0 && !JSON.stringify(t35.r.warnings).includes(fakeKey));

// 36 --redact
const t36 = await mkTask(secretRecords, { redact: true });
check("--redact 标记并脱敏正文", t36.r.ok && t36.r.task.redacted === true && !JSON.stringify(t36.r.task).includes(fakeKey));

// 37 停止待提交任务
const t37 = await mkTask(baseRecords);
const s37 = stopTask(t37.dir, t37.r.id);
const l37 = listTasks(t37.dir).tasks.find((x) => x.id === t37.r.id);
check("停止任务写 cancelled 标记", s37.ok && l37 && l37.status === "cancelled");
const sub37 = submitFindings(t37.dir, t37.r.id, fullPayload(t37.r.task, []));
check("已停止任务不能提交", !sub37.ok && sub37.code === "PATROL_TASK_CANCELLED");

// 38 删除需确认
const t38 = await mkTask(baseRecords);
const d38a = deleteTask(t38.dir, t38.r.id, {});
const d38b = deleteTask(t38.dir, t38.r.id, { yes: true });
check("删除需显式确认", !d38a.ok && d38a.code === "PATROL_DELETE_CONFIRM_REQUIRED");
check("删除移除任务文件", d38b.ok && !existsSync(t38.r.file));

// 39 已完成任务只能删除
const t39 = await mkTask(baseRecords);
const s39 = submitFindings(t39.dir, t39.r.id, fullPayload(t39.r.task, []));
const stop39 = stopTask(t39.dir, t39.r.id);
check("已完成任务不能停止", s39.ok && !stop39.ok && stop39.code === "PATROL_TASK_DONE");

// 额外：kinds 去重
const kd = normalizeKinds("fact,fact,user");
check("kinds 去重", kd.ok && kd.kinds.length === 2);

console.log("");
if (fail) {
  console.log("PATROL AGENT FAIL(" + fail + ")");
  process.exit(1);
}
console.log("PATROL AGENT OK(" + pass + ")");
process.exit(0);
