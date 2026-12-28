// Author: Ansel · Chen
// T106 公开快照构建器测试。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPublicSnapshot, verifyPublicSnapshot, PUBLIC_SNAPSHOT_RULES } from "../tools/build-public-snapshot.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : "")); if (ok) pass++; else fail++; };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-public-snap-"));
try {
  const src = path.join(root, "internal");
  const out = path.join(root, "public");
  const needle = PUBLIC_SNAPSHOT_RULES.hiddenName;
  const w = (rel, text) => { const f = path.join(src, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, "utf8"); };
  const hiddenSample = ".hidden-cache";
  const opaqueSample = "opaque.xyz";
  const samplePath = ["C:", "Users", "demo", "sample.txt"].join("\\");
  const fileUrlTarget = ["C:", "Users", "demo", "a.txt"].join("/");
  w("README.md", "# demo\n含 " + needle + " 与路径 " + samplePath + "\n链接 https://example.com/a 与 http://demo.test/b 保留；file:///" + fileUrlTarget + " 路径改写\n公开历史行\n");
  w("backups/old.txt", "old backup\n");
  w(hiddenSample, "placeholder\n");
  w(opaqueSample, "placeholder\n");
  const removedSkill = ["local", "memory"].join("-");
  w("skills/" + removedSkill + "/SKILL.md", "# old\n");
  w("engine/a.mjs", "export const ok = 1;\n");
  w("skills/" + needle + "/SKILL.md", "# internal\n");
  w("docs/spec-kit/x.md", "# internal spec\n");
  w("docs/reviews/y.md", "# internal review\n");
  w("history/z.txt", "old\n");
  w(".test-sandbox/t.txt", "sandbox\n");
  w("skills/project-blueprint/SKILL.md", "---\nname: project-blueprint\nversion: 1.6.0\n---\n# blueprint\n");
  const r = buildPublicSnapshot({ source: src, out, now: "2026-12-27T00:00:00.000Z" });
  const paths = r.manifest.files.map((f) => f.path);
  check("包含公开白名单文件（README/engine/new skill）", paths.includes("README.md") && paths.includes("engine/a.mjs") && paths.includes("skills/project-blueprint/SKILL.md"), JSON.stringify(paths));
  check("排除私有目录与旧 Skill（docs/history/sandbox/backups/hidden/key/removed-skill/private）", !paths.some((p) => p.startsWith("docs/") || p.startsWith("history/") || p.startsWith(".test-sandbox/") || p.startsWith("backups/") || p === hiddenSample || p === opaqueSample || p.includes(removedSkill) || p.includes(needle)), JSON.stringify(paths));
  check("manifest 排除清单含 backups 与隐藏/密钥类文件", r.manifest.excluded.some((p) => p === "backups") && r.manifest.excluded.includes(hiddenSample) && r.manifest.excluded.includes(opaqueSample), JSON.stringify(r.manifest.excluded));
  const readme = fs.readFileSync(path.join(out, "README.md"), "utf8");
  check("公开快照改写受限名与本机路径", !readme.includes(needle) && !/[A-Za-z]:\\/.test(readme) && !readme.includes("<local-path>") && readme.includes("[internal-skill-redacted]") && readme.includes("<local-path>"), readme);
  check("URL 不被误改写（https/http 保留、file:/// 仅本地路径段改写）", readme.includes("https://example.com/a") && readme.includes("http://demo.test/b") && readme.includes("file:///<local-path>") && !readme.includes("http<local-path>") && !readme.includes("https<local-path>"), readme);
  const sourceReadme = fs.readFileSync(path.join(src, "README.md"), "utf8");
  check("内部源不被改写（单一事实源保持原样）", sourceReadme.includes(needle) && sourceReadme.includes("C:\\"), "");
  check("manifest 计数/哈希/排除清单", r.manifest.counts.files === 3 && r.manifest.counts.redactions >= 2 && r.manifest.excluded.some((p) => p === "docs" || p.startsWith("docs/")) && r.manifest.files.every((f) => f.sha256 && f.sourceSha256), JSON.stringify(r.manifest.counts));
  const v = verifyPublicSnapshot({ out });
  check("verifyPublicSnapshot 通过", v.ok === true && v.bad === 0, JSON.stringify({ ok: v.ok, bad: v.bad }));
  fs.writeFileSync(path.join(out, "README.md"), readme + "\n" + needle + "\n", "utf8");
  const v2 = verifyPublicSnapshot({ out });
  check("verify 负向：篡改/受限名检出失败", v2.ok === false && v2.bad >= 1, JSON.stringify({ ok: v2.ok, bad: v2.bad }));
  fs.writeFileSync(path.join(out, "STALE-extra.txt"), "stale\n", "utf8");
  const v3 = verifyPublicSnapshot({ out });
  check("verify 负向：清单外残留文件检出失败（extra）", v3.ok === false && (v3.issues || []).some((i) => i.why === "extra" && i.path === "STALE-extra.txt"), JSON.stringify(v3.issues));
  const rRebuild = buildPublicSnapshot({ source: src, out });
  const v4 = verifyPublicSnapshot({ out });
  check("重新构建清空输出目录：残留/篡改被清除且 verify 通过", rRebuild.ok === true && v4.ok === true && v4.bad === 0 && !fs.existsSync(path.join(out, "STALE-extra.txt")) && !fs.readFileSync(path.join(out, "README.md"), "utf8").includes(needle), JSON.stringify({ ok: v4.ok, bad: v4.bad }));
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log("\nPUBLIC SNAPSHOT OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
