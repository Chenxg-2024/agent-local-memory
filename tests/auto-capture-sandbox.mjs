// 1.5.1 autoCapture 临时沙盒：规则拒绝 + 蒸馏不升级。
// 运行：node tests/auto-capture-sandbox.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { distillLadder } from "../engine/habits.mjs";
import { checkAutoCapture } from "../engine/memory-gate.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-ac-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-ac-proj-"));
const mem = openMemory({ projectDir, dataDir });
const now = Date.now();

const base = {
  kind: "note",
  priority: 5,
  ephemeral: true,
  expiresAt: now + 86400000,
  tags: ["auto-capture"],
};
const autoOk = checkAutoCapture({ ...base, text: "用户提到的临时上下文，先记住。" });
check("沙盒规则：合法临时捕获通过", autoOk.ok === true, JSON.stringify(autoOk));
for (const [name, patch] of [
  ["fact 拒绝", { kind: "fact" }],
  ["P0 拒绝", { priority: 0 }],
  ["global 拒绝", { scope: "global" }],
  ["长 TTL 拒绝", { expiresAt: now + 8 * 86400000 }],
  ["缺标签拒绝", { tags: [] }],
  ["非 ephemeral 拒绝", { ephemeral: false }],
]) {
  const r = checkAutoCapture({ ...base, text: "用户提到的临时上下文，先记住。", ...patch });
  check("沙盒规则：" + name, r.ok === false, JSON.stringify(r));
}

// 3 条自动捕获 + 3 条正常事实，同主题；蒸馏只允许正常事实进入 P3。
for (const t of [
  "临时捕获内容甲：用户问了一个构建问题，附带上下文说明，足够长。",
  "临时捕获内容乙：用户问了一个构建问题，附带上下文说明，足够长。",
  "临时捕获内容丙：用户问了一个构建问题，附带上下文说明，足够长。",
]) {
  await mem.add({ ...base, text: t });
}
for (const t of [
  "构建规范甲：构建失败必须先跑 lint 再重试（规范细节说明）。",
  "构建规范乙：统一用 pnpm，禁止 npm 装依赖（规范细节说明）。",
  "构建规范丙：提交前必须跑全量回归测试（规范细节说明）。",
]) {
  await mem.add({ text: t, kind: "fact", tags: ["build"] });
}

const dry = await distillLadder(mem, { apply: false });
const plans = (dry.p3Plans || []).map((p) => String(p.theme || p.tag || ""));
check("蒸馏计划不含 auto-capture", plans.every((t) => !/capture|auto/i.test(t)), JSON.stringify(plans));

const applied = await distillLadder(mem, { apply: true });
check("蒸馏 P3 正常产生", applied.p3 >= 1, JSON.stringify({ p3: applied.p3 }));

const items = (await mem.list({ limit: 200 })).items;
const captured = items.filter((x) => Array.isArray(x.tags) && x.tags.includes("auto-capture"));
check("auto-capture 记录仍在", captured.length === 3, "count=" + captured.length);
check(
  "auto-capture 仍为 priority 5 + ephemeral",
  captured.every((x) => Number(x.priority) === 5 && x.ephemeral === true),
  JSON.stringify(captured.map((x) => ({ p: x.priority, e: x.ephemeral }))),
);

const distilled = items.filter((x) => Number(x.priority) <= 3);
check(
  "蒸馏产物不含临时捕获文本",
  distilled.every((x) => !String(x.text || "").includes("临时捕获内容")),
  JSON.stringify(distilled.map((x) => x.text.slice(0, 30))),
);

console.log(fail ? "AUTO CAPTURE SANDBOX FAIL(" + fail + ")" : "AUTO CAPTURE SANDBOX OK");
process.exit(fail ? 1 : 0);
