// 1.5.0：巡检配置测试。默认关闭、模型未定、无网络调用。
import { PATROL_DEFAULTS, normalizePatrolConfig, runPatrol } from "../engine/patrol.mjs";
import { readPatrolConfig, savePatrolConfig } from "../engine/patrol-config.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

check("默认关闭/无模型", PATROL_DEFAULTS.enabled === false && PATROL_DEFAULTS.provider === "off" && PATROL_DEFAULTS.model === "");
const d = normalizePatrolConfig({});
check("空配置归一化关闭", d.ok && d.config.enabled === false && d.config.provider === "off" && d.config.model === "");

const off = await runPatrol({ config: {} });
check("关闭时跳过且不调用模型", off.ok && off.skipped === true && off.code === "PATROL_OFF");

const bad = normalizePatrolConfig({ provider: "cloud" });
check("非法 provider 拒绝", bad.ok === false && bad.code === "PATROL_PROVIDER_INVALID");

const noModel = await runPatrol({ config: { enabled: true, provider: "api" } });
check("启用但无模型失败", noModel.ok === false && noModel.code === "PATROL_MODEL_REQUIRED");

const noCall = await runPatrol({ config: { enabled: true, provider: "api", model: "some-model" } });
check("无模型调用器失败", noCall.ok === false && noCall.code === "PATROL_MODEL_NOT_CONFIGURED");

let called = 0;
const ok = await runPatrol({
  config: { enabled: true, provider: "api", model: "some-model" },
  modelCall: async () => {
    called++;
    return "{}";
  },
  checks: async () => ({ findings: [{ code: "X" }] }),
});
check("配置齐全才执行", ok.ok && ok.code === "PATROL_OK" && ok.findings.length === 1 && called === 0);

const local = await runPatrol({ config: { enabled: true, provider: "local-prefilter", model: "smollm2-135m" }, checks: async () => ({ findings: [] }) });
check("本地预筛可运行", local.ok && local.code === "PATROL_OK");

// 配置持久化：默认关闭、无模型；保存/读取；非法值不写盘
const dir = mkdtempSync(tmpdir() + "/am-patrol-");
const cfg0 = readPatrolConfig(dir);
check("配置默认关闭/无模型", cfg0.enabled === false && cfg0.provider === "off" && cfg0.model === "");
const saved = savePatrolConfig(dir, { enabled: true, provider: "api", model: "test-model" });
check("配置保存成功", saved.ok && saved.config.enabled === true && saved.config.model === "test-model");
const cfg1 = readPatrolConfig(dir);
check("配置读取一致", cfg1.enabled === true && cfg1.provider === "api" && cfg1.model === "test-model");
const badCfg = savePatrolConfig(dir, { provider: "cloud" });
check("非法配置不写盘", badCfg.ok === false && (readPatrolConfig(dir).provider === "api"));
const offCfg = savePatrolConfig(dir, { enabled: false });
check("配置可关闭", offCfg.ok && readPatrolConfig(dir).enabled === false);

console.log(fail ? "PATROL FAIL(" + fail + ")" : "PATROL OK");
process.exit(fail ? 1 : 0);
