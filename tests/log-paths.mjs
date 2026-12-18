// 1.5.6 A5：日志目录迁移（数据目录 logs/plugin）、旧路径兼容、导入文件落点。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSandbox,
  resolveDataDir,
  pluginLogDir,
  pluginLogFile,
  pluginImportPath,
  legacyPluginLogDir,
  migrateLegacyPluginFiles,
} from "../engine/paths.mjs";

const root = mkdtempSync(join(tmpdir(), "am-logpaths-"));
openSandbox(root);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

try {
  check("覆盖目录生效", pluginLogDir().toLowerCase() === join(root, "logs").toLowerCase(), pluginLogDir());
  check("日志文件在覆盖目录", pluginLogFile().toLowerCase() === join(root, "logs", "local-memory.log").toLowerCase(), pluginLogFile());
  check("导入文件在覆盖目录", pluginImportPath().toLowerCase() === join(root, "logs", "local-memory-import.jsonl").toLowerCase(), pluginImportPath());
  check("旧路径为系统 temp/opencode", legacyPluginLogDir().toLowerCase() === join(tmpdir(), "opencode").toLowerCase(), legacyPluginLogDir());
  check("旧路径不等于新路径", legacyPluginLogDir().toLowerCase() !== pluginLogDir().toLowerCase(), "");
  check("数据目录解析为沙箱", resolveDataDir().toLowerCase() === join(root, "data").toLowerCase(), resolveDataDir());

  const legacy = join(root, "legacy");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "local-memory-import.jsonl"), "{}\n");
  writeFileSync(join(legacy, "local-memory.log"), "line\n");
  const migrated = migrateLegacyPluginFiles({ legacyDir: legacy, targetDir: join(root, "logs") });
  check(
    "旧导入文件迁移",
    migrated.movedImport === true && existsSync(join(root, "logs", "local-memory-import.jsonl")),
    JSON.stringify(migrated),
  );
  check(
    "旧日志文件迁移",
    migrated.movedLog === true && existsSync(join(root, "logs", "local-memory.log")),
    "",
  );
  const again = migrateLegacyPluginFiles({ legacyDir: legacy, targetDir: join(root, "logs") });
  check("迁移幂等", again.movedImport === false && again.movedLog === false, JSON.stringify(again));
  const sandboxSkip = migrateLegacyPluginFiles();
  check("沙箱默认不碰真实旧目录", sandboxSkip.movedImport === false && sandboxSkip.movedLog === false, JSON.stringify(sandboxSkip));

  const logMod = await import("../engine/log.mjs");
  check(
    "log.mjs 默认落数据目录",
    logMod.defaultLogDir().toLowerCase() === join(resolveDataDir(), "logs", "engine").toLowerCase(),
    logMod.defaultLogDir(),
  );
  logMod.log({ category: "test", action: "write" });
  const engineFile = join(resolveDataDir(), "logs", "engine", "agent-memory.log");
  check("log.mjs 写入成功", existsSync(engineFile), "");
  writeFileSync(engineFile, Buffer.alloc(2048, 120));
  logMod.log({ category: "test", action: "rotate", maxBytes: 1024 });
  check("log.mjs 超限轮转", existsSync(engineFile + ".1"), "");
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("LOG PATHS OK(" + pass + ")");
