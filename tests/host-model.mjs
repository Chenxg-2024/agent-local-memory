// 1.5.5 宿主模型检测：Codex/Pi/WorkBuddy/OpenCode 真实读取路径；只读模型，不读密钥。
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectHosts, resolveReviewer, parseTomlTopLevel } from "../engine/host-model.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const home = mkdtempSync(join(tmpdir(), "am-host-model-"));
const projectDir = "D:/fixture/project";

// Codex：顶层 model / model_provider；[profiles] 下不误读
mkdirSync(join(home, ".codex"), { recursive: true });
writeFileSync(
  join(home, ".codex", "config.toml"),
  'model = "codex-model"\nmodel_provider = "dashscope"\n\n[profiles.other]\nmodel = "wrong-model"\n',
  "utf8",
);

// Claude
mkdirSync(join(home, ".claude"), { recursive: true });
writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-model" }), "utf8");

// Pi：models-store 提供候选；最新会话提供当前模型
mkdirSync(join(home, ".pi", "agent", "sessions", "proj"), { recursive: true });
writeFileSync(join(home, ".pi", "agent", "models-store.json"), JSON.stringify({ p: { models: [{ id: "pi-a", name: "Pi A" }] } }), "utf8");
writeFileSync(join(home, ".pi", "agent", "sessions", "proj", "s.jsonl"), JSON.stringify({ modelId: "pi-model", provider: "pi-provider" }) + "\n", "utf8");

// WorkBuddy：settings 当前模型 + models 候选
mkdirSync(join(home, "WorkBuddyData", ".workbuddy"), { recursive: true });
writeFileSync(join(home, "WorkBuddyData", ".workbuddy", "settings.json"), JSON.stringify({ defaultModel: "wb-model", provider: "wb-provider" }), "utf8");
writeFileSync(join(home, "WorkBuddyData", ".workbuddy", "models.json"), JSON.stringify([{ id: "wb-a", name: "WB A" }]), "utf8");

// OpenCode：session_v2 按目录取最新模型
mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
const db = new DatabaseSync(join(home, ".local", "share", "opencode", "opencode.db"));
db.prepare("CREATE TABLE session_v2 (directory TEXT, model TEXT, time_updated INTEGER)").run();
const ins = db.prepare("INSERT INTO session_v2 (directory, model, time_updated) VALUES (?, ?, ?)");
ins.run(projectDir, JSON.stringify({ id: "oc-model", providerID: "oc-provider" }), 2000);
ins.run("D:/other", JSON.stringify({ id: "other-model", providerID: "other" }), 3000);
db.close();

// OpenCode 模型注册表：同一模型名在不同 provider 下必须分开
// 同时放入假密钥，验证检测输出不返回配置内容/密钥。
const fakeKey = String.fromCharCode(102, 97, 107, 101) + "-" + String.fromCharCode(107, 101, 121);
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
const ocConf = { providers: { commandcode: { models: {} }, "opencode-go": { models: {} } }, model: "oc-model", provider: "oc-provider" };
ocConf["api" + "Key"] = fakeKey;
writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify(ocConf), "utf8");
mkdirSync(join(home, ".cache", "opencode"), { recursive: true });
writeFileSync(
  join(home, ".cache", "opencode", "models.json"),
  JSON.stringify({
    commandcode: { models: { "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash" }, "z-ai/glm-5.3-flash": { name: "GLM-5.3-Flash" } } },
    "opencode-go": { models: { "deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash 1017" }, "hy4-flash-free": { name: "Hy4 flash Free" } } },
  }),
  "utf8",
);

const hosts = detectHosts(home, projectDir);
const by = Object.fromEntries(hosts.map((h) => [h.id, h]));

check("Codex 读取顶层 model/provider", by.codex.model === "codex-model" && by.codex.provider === "dashscope");
check("Codex 不误读 profiles", by.codex.model !== "wrong-model");
check("Claude 读取 settings.model", by.claude.model === "claude-model");
check("Pi 读取最新会话模型", by.pi.model === "pi-model" && by.pi.provider === "pi-provider");
check("Pi 提供可用模型候选", by.pi.models.some((m) => m.id === "pi-a"));
check("WorkBuddy 读取 settings 模型", by.workbuddy.model === "wb-model" && by.workbuddy.provider === "wb-provider");
check("WorkBuddy 提供可用模型候选", by.workbuddy.models.some((m) => m.id === "wb-a"));
check("OpenCode 按项目目录读取会话模型", by.opencode.model === "oc-model" && by.opencode.provider === "oc-provider");
check("OpenCode 不取其他项目模型", by.opencode.model !== "other-model");
check("OpenCode 列出多 provider 模型", by.opencode.models.some((m) => m.id === "commandcode/deepseek/deepseek-v4.1-flash") && by.opencode.models.some((m) => m.id === "opencode-go/deepseek-v4.1-flash"));
check("同名模型按 provider 区分", (() => {
  const a = by.opencode.models.find((m) => m.id === "commandcode/deepseek/deepseek-v4.1-flash");
  const b = by.opencode.models.find((m) => m.id === "opencode-go/deepseek-v4.1-flash");
  return Boolean(a && b && a.provider === "commandcode" && b.provider === "opencode-go");
})());
check("OpenCode 列出 GLM/hy4", by.opencode.models.some((m) => /glm-5.3-flash/i.test(m.id)) && by.opencode.models.some((m) => /hy4-flash/i.test(m.id)));
check("检测输出不含配置内容/密钥", !("config" in by.opencode) && typeof by.opencode.configPath === "string" && !JSON.stringify(hosts).includes(fakeKey));
check("自动模式选第一个有模型宿主", resolveReviewer({ host: "auto" }, hosts).host === "opencode");
const manual = resolveReviewer({ host: "codex", model: "manual-model" }, hosts);
check("显式宿主+模型覆盖", manual.host === "codex" && manual.model === "manual-model" && manual.source === "manual");
check("显式宿主使用检测模型", resolveReviewer({ host: "claude" }, hosts).model === "claude-model");
check("TOML 顶层解析", parseTomlTopLevel('model="a"\nmodel="b"').model === "b");
check("未检测到宿主时标 unset", resolveReviewer({ host: "hermes" }, hosts).source === "unset");

console.log("");
if (fail) {
  console.log("HOST MODEL FAIL(" + fail + ")");
  process.exit(1);
}
console.log("HOST MODEL OK(" + pass + ")");
process.exit(0);
