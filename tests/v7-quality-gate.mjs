import { evaluate, hardGate, confidence, contentHash, pickAuthority, redactSecrets } from "../engine/v7/quality-gate.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const now = Date.parse("2026-12-26T00:00:00Z");
const base = (over = {}) => ({ agent: "opencode", session: "s1", turn: 1, ts: "2026-12-24T00:00:00Z", eventTs: "2026-12-24T00:00:00Z", source: "prod", project: "p1", text: "项目规则：发布前必须跑 change-gate 全量检查。", ...over });

// D1-D12 hard rules
check("D1 test source rejected", hardGate(base({ source: "test" }), { now }).decision === "REJECT");
check("D2 missing metadata isolated", hardGate({ source: "prod", text: "项目规则：发布前必须跑 change-gate 全量检查。", ts: 1 }, { now }).decision === "ISOLATE");
check("D3 random-data blacklist rejected", hardGate(base({ text: "这是随机数据，只回复 OK `<file name=\"big64.txt\">`" }), { now }).decision === "REJECT");
check("D3 Artificial intelligence rejected", hardGate(base({ text: "Artificial intelligence is changing software development" }), { now }).decision === "REJECT");
check("D4 short fragment rejected", hardGate(base({ text: "统一" }), { now }).decision === "REJECT");
check("D4 evidence-backed short rule exempt", hardGate(base({ text: "中文回复", evidenceRefs: [{ messageId: "m1", quote: "中文回复" }] }), { now }).decision === "ACCEPT");
check("D5 system noise isolated", hardGate(base({ text: "<conversation-checkpoint> abcdefghij" }), { now }).decision === "ISOLATE");
check("D6 secret redacted", redactSecrets("Bearer abcdefghijklmnop and password=secret123").redacted === true);
check("D7 exact duplicate merge", hardGate(base({ text: "项目规则：发布前必须跑 change-gate 全量检查。" }), { now, existingHashes: new Set([contentHash("项目规则：发布前必须跑 change-gate 全量检查。")]) }).decision === "MERGE");
check("D8 near duplicate merge", hardGate(base({ text: "项目规则：发布前必须跑 change-gate 全量检查。" }), { now, existingTexts: ["项目规则：发布前必须跑 change-gate 全量检查"] }).decision === "MERGE");
check("D9 conflict flags", hardGate(base(), { now, conflicts: ["R0:中文回复 vs 英文回复"] }).decision === "FLAG");
check("D10 low info isolated", hardGate(base({ text: "这个方案整体感觉还可以优化一下吧" }), { now }).decision === "ISOLATE");
check("D11 future ts isolated", hardGate(base({ ts: "2030-01-01T00:00:00Z", eventTs: "2030-01-01T00:00:00Z" }), { now }).decision === "ISOLATE");
check("D12 rejected fingerprint", hardGate(base({ text: "已被否决的内容样本记录" }), { now, rejectedHashes: new Set([contentHash("已被否决的内容样本记录")]) }).decision === "REJECT");

// Confidence examples (spec supplement §1.3)
const A = { provenance: "user_explicit", frequency: 12, evidenceRefs: [{ messageId: "m1", quote: "数据分析 HTML 署名 Ansel Chen" }], consistency: "consistent", text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据", uniqueness: "unique" };
const B = { provenance: "system", frequency: 3, evidenceRefs: [{ messageId: "m2" }], consistency: "single", text: "项目使用 pnpm 作为包管理器", uniqueness: "unique" };
const B2 = { ...B, provenance: "user_confirmed" };
const D = { provenance: "model", frequency: 20, evidenceRefs: [{ messageId: "m3" }], consistency: "consistent", text: "git status 检查工作区", uniqueness: "unique" };
check("confidence A=1.00", confidence(A).score === 1.0, JSON.stringify(confidence(A)));
check("confidence B=0.615", confidence(B).score === 0.615, JSON.stringify(confidence(B)));
check("confidence B confirmed=0.715", confidence(B2).score === 0.715, JSON.stringify(confidence(B2)));
check("confidence D=0.70", confidence(D).score === 0.7, JSON.stringify(confidence(D)));

// evaluate routing
const evA = evaluate({ ...base({ text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据" }), provenance: "user_explicit", frequency: 12, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", uniqueness: "unique", requiresSelection10: true, selectionCount: 12 }, { now });
check("auto-active H with selection>=10", evA.route === "auto-active" && evA.score === 1, JSON.stringify(evA));
const evA9 = evaluate({ ...base({ text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据" }), provenance: "user_explicit", frequency: 9, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", uniqueness: "unique", requiresSelection10: true, selectionCount: 9 }, { now });
check("H below selection 10 -> candidate", evA9.route === "candidate", JSON.stringify(evA9));
const evJunk = evaluate(base({ text: "这是随机数据，只回复 OK `<file name=\"big64.txt\">`" }), { now });
check("junk rejected before scoring", evJunk.route === "reject" && evJunk.rule === "D3");
check("authority manual > confirmed > auto", pickAuthority([{ provenance: "auto", ts: 300 }, { provenance: "manual", ts: 100 }, { provenance: "confirmed", ts: 200 }]).provenance === "manual");
check("authority user_explicit outranks auto", pickAuthority([{ provenance: "auto", ts: 300 }, { provenance: "user_explicit", ts: 100 }]).provenance === "user_explicit");
check("P1-2 low score decision REJECT + route reject", (() => { const e = evaluate({ ...base({ text: "这个系统整体感觉还可以再想想办法吧" }), provenance: "model", frequency: 1, evidenceRefs: [], consistency: "single", uniqueness: "duplicate" }, { now }); return e.decision === "REJECT" && e.route === "reject" && e.rule === "S1:low-score"; })(), JSON.stringify(evaluate({ ...base({ text: "这个系统整体感觉还可以再想想办法吧" }), provenance: "model", frequency: 1, evidenceRefs: [], consistency: "single", uniqueness: "duplicate" }, { now })));
check("P1-3 secret record forced FLAG", (() => { const e = evaluate(base({ text: "password=1234567890abcdef 这是密码记录" }), { now }); return e.decision === "FLAG" && e.rule === "D6"; })());
check("P1-4 conflict before near-duplicate => FLAG", (() => { const e = evaluate(base({ text: "项目规则：必须署名 Ansel Chen 不得改写" }), { now, existingTexts: ["项目规则：必须署名 Ansel Chen 不得改写。"], conflicts: ["相反规则"] }); return e.decision === "FLAG" && e.rule === "D9"; })());
check("P1-5 manual short rule exempt D4", (() => { const h = hardGate(base({ text: "中文回复", provenance: "user_explicit" }), { now }); return h.decision === "ACCEPT" && h.reasons.includes("D4:manual-exempt"); })());
check("P1-5 manual TODO exempt D3", (() => { const h = hardGate(base({ text: "TODO", provenance: "user_explicit" }), { now }); return h.decision === "ACCEPT" && h.reasons.includes("D3:manual-exempt"); })());
check("system role ISOLATE", hardGate(base({ role: "system", text: "系统提示：用户要求必须中文回复" }), { now }).decision === "ISOLATE");
check("requireProject default off ACCEPT / on ISOLATE", hardGate(base({ project: "" }), { now }).decision === "ACCEPT" && hardGate(base({ project: "" }), { now, requireProject: true }).decision === "ISOLATE");
check("selectionCount===10 auto-active boundary", (() => { const e = evaluate({ ...base({ text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据" }), provenance: "user_explicit", frequency: 10, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", uniqueness: "unique", requiresSelection10: true, selectionCount: 10 }, { now }); return e.route === "auto-active" && e.score === 1; })());
check("penalty caps at 0.5", (() => { const c = confidence({ provenance: "user_explicit", frequency: 10, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", text: "必须署名 Ansel Chen 先结论后依据", uniqueness: "unique", flags: ["conflict-unresolved", "test-suspect", "vague", "near-dup-unmerged"] }); return c.score === 0.5; })(), JSON.stringify(confidence({ provenance: "user_explicit", frequency: 10, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", text: "必须署名 Ansel Chen 先结论后依据", uniqueness: "unique", flags: ["conflict-unresolved", "test-suspect", "vague", "near-dup-unmerged"] })));
console.log(fail === 0 ? "V7 QUALITY GATE OK" : "V7 QUALITY GATE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
