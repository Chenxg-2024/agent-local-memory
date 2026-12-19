// 1.4.5 复评整改回归：铁律去重 / 恢复保字段 / 过期过滤 / 脱敏单次 / 路径逃逸 / 分级周期
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const R = join(here, "..");
const cli = join(R, "engine", "cli.mjs");
const hook = join(R, "engine", "hook-bridge.mjs");
let bad = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
}
const tag = Date.now().toString(36) + Math.random().toString(16).slice(2, 6);
// 1.4.6（复评 P2-2）：临时目录用系统 tmpdir，测试不再绑定作者机器路径。
const tmp = (p) => join(tmpdir(), "am-144b-" + tag, p);
const cliRun = (d, p, args) =>
  spawnSync(process.execPath, [cli, "--data-dir", d, "--project", p, ...args], { encoding: "utf8" }).stdout || "";
const hookRun = (d, p, prompt, sid) => {
  const r = spawnSync(process.execPath, [hook, "--data-dir", d, "--project", p, "--no-log"], {
    cwd: R,
    input: JSON.stringify({ prompt, cwd: p, session_id: sid }),
    encoding: "utf8",
  });
  try {
    return JSON.parse(r.stdout.trim()).hookSpecificOutput.additionalContext || "";
  } catch {
    return "";
  }
};
const parseJson = (s, ch = "{") => {
  const i = s.indexOf(ch);
  return i >= 0 ? JSON.parse(s.slice(i)) : null;
};

// 1) 铁律不重复注入（hook 首轮）
{
  const d = tmp("iron-d"), p = tmp("iron-p");
  mkdirSync(p, { recursive: true });
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  await m.add({ text: "IRONDEDUP P0 rule", kind: "fact", scope: "global", priority: 0 });
  m.flush();
  const ctx = hookRun(d, p, "IRONDEDUP check", "iron-sess");
  const count = (ctx.match(/IRONDEDUP P0 rule/g) || []).length;
  check("铁律不重复注入", count === 1, "count=" + count);
}

// 2) 备份→删除→恢复 保留 priority
{
  const d = tmp("rt-d"), p = tmp("rt-p");
  mkdirSync(p, { recursive: true });
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  const w = await m.add({ text: "RTTEST pure P0", kind: "fact", scope: "global", priority: 0 });
  m.flush();
  cliRun(d, p, ["backup"]);
  const bak = readdirSync(join(d, "backups", "daily")).filter((f) => f.endsWith(".tgz")).sort().pop();
  cliRun(d, p, ["forget", w.id, "--confirm"]);
  cliRun(d, p, ["restore", "--file", join(d, "backups", "daily", bak), "--yes"]);
  const list = parseJson(cliRun(d, p, ["list", "--json"]));
  const rec = (list.items || []).find((x) => x.id === w.id);
  const rules = parseJson(cliRun(d, p, ["rules", "--json"]), "[") || [];
  check("恢复保留 priority", rec && Number(rec.priority) === 0, "priority=" + (rec && rec.priority));
  check("恢复后铁律仍在 rules()", rules.some((x) => x.id === w.id));
}

// 3) 过期 ephemeral 不进检索/列表
{
  const d = tmp("exp-d"), p = tmp("exp-p");
  mkdirSync(p, { recursive: true });
  const { openMemory } = await import(pathToFileURL(join(R, "engine", "memory-engine.mjs")).href);
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  await m.add({ text: "EXPTEST obsolete", kind: "note", priority: 5, ephemeral: true, expiresAt: Date.now() - 1000 });
  await m.add({ text: "EXPTEST valid", kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 86400000 });
  m.flush();
  const r = await m.search("EXPTEST", { limit: 10 });
  const texts = (r.hits || []).map((h) => h.record.text);
  check("过期 ephemeral 不进检索", !texts.some((t) => t.includes("obsolete")) && texts.some((t) => t.includes("valid")));
}

// 4) 脱敏占位符不被二次吞
{
  const d = tmp("red-d"), p = tmp("red-p");
  mkdirSync(p, { recursive: true });
  const out = cliRun(d, p, ["redact", "--text", "api_key=" + "sk-" + "abcdefghij1234567890"]);
  check("脱敏单次替换", out.includes("api_key=[REDACTED:API_KEY]") && !out.includes("api_key=[REDACTED:TOKEN]"), out.trim().split("\n")[0]);
}

// 5) skill 分类路径逃逸被清洗
{
  const { moveSkill } = await import(pathToFileURL(join(R, "engine", "skills.mjs")).href);
  const home = tmp("sk-home"), proj = tmp("sk-proj");
  const src = join(home, ".config", "opencode", "skills", "demo");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), "---\nname: demo-skill\n---\n# demo\n");
  mkdirSync(proj, { recursive: true });
  moveSkill("demo-skill", {
    home,
    projects: [{ scope: "project", project: "p1", projectPath: proj, name: "p1" }],
    sel: { scope: "global" },
    to: "project",
    projectPath: proj,
    category: "../../escape",
  });
  const escaped = existsSync(join(home, "escape")) || existsSync(join(proj, "..", "escape"));
  check("skill 分类路径不可逃逸", !escaped);
}

// 6) 1.5.12 B 方案：取消轮次闸——hookInjectEvery=6 时 P3 不再按优先级周期被跳过，每次门控注入轮都出现
{
  const d = tmp("cad-d"), p = tmp("cad-p");
  mkdirSync(p, { recursive: true });
  cliRun(d, p, ["add", "CADTEST P3 detail", "--q1", "--q2", "--q3", "--kind", "fact", "--scope", "global", "--priority", "3", "--allow-global-non-p0"]);
  cliRun(d, p, ["config", "--apply", JSON.stringify({ hookInjectEvery: 6, contextMaxItems: 8, autoCapture: "off" })]);
  const rounds = [];
  for (let i = 1; i <= 13; i++) {
    if (hookRun(d, p, "CADTEST round " + i, "cad-sess").includes("CADTEST P3 detail")) rounds.push(i);
  }
  check("取消轮次闸：hookInjectEvery=6 时 P3 在门控注入轮（第 1/6/12 轮）都出现", rounds.includes(1) && rounds.includes(6) && rounds.includes(12), "rounds=" + rounds.join(","));
}

console.log(bad ? "\nREVIEW 1.4.5B FAIL " + bad : "\nREVIEW 1.4.5B OK");
process.exit(bad ? 1 : 0);
