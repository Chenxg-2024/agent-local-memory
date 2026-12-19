// 1.5.1：记忆写入闸门纯函数测试。
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_MAX_CHARS, checkMemoryWrite, checkAutoCapture } from "../engine/memory-gate.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const Q = { q1: true, q2: true, q3: true };
const base = { ...Q, text: "长期稳定事实：跨项目复用同一套记忆口径。" };

const expectCode = (name, text, code) => {
  const r = checkMemoryWrite({ ...Q, text });
  check(name, r.ok === false && r.code === code, JSON.stringify(r));
};

const expectOk = (name, text, code) => {
  const r = checkMemoryWrite({ ...Q, text });
  check(name, r.ok === true && r.code === code, JSON.stringify(r));
};

check("上限常量 = 3000", MEMORY_MAX_CHARS === 3000, String(MEMORY_MAX_CHARS));

for (const key of ["q1", "q2", "q3"]) {
  const r = checkMemoryWrite({ ...base, [key]: false });
  check(key + "=false 拒绝", r.ok === false && r.code === "MEMORY_GATE_Q", JSON.stringify(r));
}

const missingQ = checkMemoryWrite({ text: base.text });
check("三问缺省拒绝", missingQ.ok === false && missingQ.code === "MEMORY_GATE_Q", JSON.stringify(missingQ));
const p9NoQ = checkMemoryWrite({ text: "P9 低价值条目内容测试", priority: 9 });
check("P5–P9 免三问", p9NoQ.ok === true, JSON.stringify(p9NoQ));
const p4NoQ = checkMemoryWrite({ text: "P4 明细条目内容测试", priority: 4 });
check("P4 仍需三问", p4NoQ.ok === false && p4NoQ.code === "MEMORY_GATE_Q", JSON.stringify(p4NoQ));

expectOk("普通长期事实通过", base.text, "MEMORY_OK");

const exact = "中".repeat(3000);
const r3000 = checkMemoryWrite({ ...Q, text: exact });
check("3000 汉字边界通过", r3000.ok === true && r3000.code === "MEMORY_OK", JSON.stringify(r3000));

expectCode("3001 汉字拒绝", "中".repeat(3001), "MEMORY_MAX");

const en3000 = checkMemoryWrite({ ...Q, text: "a".repeat(12000) });
check("英文 12000 字符边界通过", en3000.ok === true, JSON.stringify(en3000));

expectCode("英文 12001 字符拒绝", "a".repeat(12001), "MEMORY_MAX");

expectCode("进度词拒绝", "当前进度 80%，已完成 4/5", "MEMORY_STATE");
expectCode("完成度拒绝", "迁移完成度 60%", "MEMORY_STATE");
expectCode("待办拒绝", "待办：补齐安装器文档", "MEMORY_STATE");
expectCode("待拍板拒绝", "待拍板：是否切换模型", "MEMORY_STATE");
expectCode("下一步拒绝", "下一步：跑完整测试", "MEMORY_STATE");
expectCode("阻塞拒绝", "当前阻塞：等待外部服务", "MEMORY_STATE");
expectCode("返工拒绝", "该模块需要返工", "MEMORY_STATE");
expectCode("临时状态拒绝", "临时状态：先放这里", "MEMORY_STATE");

expectCode("单 .md 资产路径拒绝", "部署说明见 docs/deploy-guide.md", "MEMORY_ASSET");
expectCode("单 .mjs 资产路径拒绝", "入口在 engine/cli.mjs", "MEMORY_ASSET");
expectCode("单 .ps1 资产路径拒绝", "安装脚本 install.ps1 可以复用", "MEMORY_ASSET");
expectCode("单 .zip 资产路径拒绝", "构建产物 agent-memory.zip 已生成", "MEMORY_ASSET");
expectCode("strata.exe 资产路径拒绝", "保留 strata.exe 的具体路径", "MEMORY_ASSET");

expectCode("用户铁律标签拒绝", "[用户铁律] 必须使用中文", "MEMORY_LABEL");
expectCode("修订标签拒绝", "[2026-12-07 修订] 规则更新", "MEMORY_LABEL");
expectCode("补丁标签拒绝", "这是补丁：部署后替换", "MEMORY_LABEL");
expectCode("日期补丁标签拒绝", "2026-12-07 用户修订：规则更新", "MEMORY_LABEL");

expectCode("脚本位置描述拒绝", "脚本放在 tools 目录", "MEMORY_LOCATION");
expectCode("文档位置描述拒绝", "文档位置：docs 目录", "MEMORY_LOCATION");

const pointer = checkMemoryWrite({ ...Q, text: "AGENTS.md / progress.md / docs/资产台账.md" });
check("治理指针允许", pointer.ok === true && pointer.code === "MEMORY_POINTER_OK", JSON.stringify(pointer));

const pointerDesc = checkMemoryWrite({ ...Q, text: "项目治理入口：AGENTS.md、progress.md、docs/资产台账.md" });
check("带说明的治理指针允许", pointerDesc.ok === true && pointerDesc.code === "MEMORY_POINTER_OK", JSON.stringify(pointerDesc));

const pointerSee = checkMemoryWrite({ ...Q, text: "项目治理指针见 AGENTS.md" });
check("见治理指针允许", pointerSee.ok === true && pointerSee.code === "MEMORY_POINTER_OK", JSON.stringify(pointerSee));

expectCode("指针夹带其他资产拒绝", "AGENTS.md / docs/review.md", "MEMORY_ASSET");

const empty = checkMemoryWrite({ ...Q, text: "   " });
check("空文本拒绝", empty.ok === false && empty.code === "MEMORY_EMPTY", JSON.stringify(empty));

const noInput = checkMemoryWrite();
check("无输入拒绝", noInput.ok === false && noInput.code === "MEMORY_EMPTY", JSON.stringify(noInput));

const AUTO = {
  text: "用户提到：先记住这个上下文。",
  kind: "note",
  priority: 5,
  ephemeral: true,
  expiresAt: Date.now() + 86400000,
  tags: ["auto-capture"],
};
const autoOk = checkAutoCapture(AUTO);
check("autoCapture 合法临时笔记通过", autoOk.ok === true && autoOk.code === "AUTOCAPTURE_OK", JSON.stringify(autoOk));

const autoCode = (name, patch, code) => {
  const r = checkAutoCapture({ ...AUTO, ...patch });
  check(name, r.ok === false && r.code === code, JSON.stringify(r));
};
const autoOk4 = checkAutoCapture({ ...AUTO, priority: 4 });
check("autoCapture P4（默认捕获）允许", autoOk4.ok === true && autoOk4.code === "AUTOCAPTURE_OK", JSON.stringify(autoOk4));
autoCode("autoCapture fact 拒绝", { kind: "fact" }, "AUTOCAPTURE_KIND");
autoCode("autoCapture user 拒绝", { kind: "user" }, "AUTOCAPTURE_KIND");
autoCode("autoCapture P0 拒绝", { priority: 0 }, "AUTOCAPTURE_PRIORITY");
autoCode("autoCapture P3 拒绝", { priority: 3 }, "AUTOCAPTURE_PRIORITY");
autoCode("autoCapture 非 ephemeral 拒绝", { ephemeral: false }, "AUTOCAPTURE_EPHEMERAL");
autoCode("autoCapture global 拒绝", { scope: "global" }, "AUTOCAPTURE_SCOPE");
autoCode("autoCapture 缺标签拒绝", { tags: [] }, "AUTOCAPTURE_TAG");
autoCode("autoCapture 过期拒绝", { expiresAt: Date.now() - 1000 }, "AUTOCAPTURE_TTL");
autoCode("autoCapture 8 天 TTL 拒绝", { expiresAt: Date.now() + 8 * 86400000 }, "AUTOCAPTURE_TTL");
autoCode("autoCapture 进度内容拒绝", { text: "当前进度 80%，已完成 4/5" }, "MEMORY_STATE");
autoCode("autoCapture 资产路径拒绝", { text: "入口在 engine/cli.mjs" }, "MEMORY_ASSET");
autoCode("autoCapture 治理指针拒绝", { text: "AGENTS.md / progress.md / docs/资产台账.md" }, "AUTOCAPTURE_POINTER");

// 评审 P1-1：自动通道仍然拦截——CLI 是 checkMemoryWrite 的真实调用方
const cliDir = mkdtempSync(join(tmpdir(), "am-gate-cli-"));
const cli = spawnSync(
  process.execPath,
  [
    "engine/cli.mjs",
    "add",
    "保留 strata.exe 的具体路径",
    "--q-all",
    "--data-dir",
    join(cliDir, "data"),
    "--project",
    join(cliDir, "proj"),
  ],
  { cwd: root, encoding: "utf8" },
);
check(
  "CLI 资产路径仍拒绝（自动通道未放宽）",
  cli.status !== 0 && /MEMORY_ASSET/.test(String(cli.stdout || "") + String(cli.stderr || "")),
  "exit=" + cli.status + " out=" + String(cli.stdout || "").trim().slice(0, 120),
);

console.log(fail ? "MEMORY GATE FAIL(" + fail + ")" : "MEMORY GATE OK");
process.exit(fail ? 1 : 0);
