// 1.5.0：巡检配置与执行骨架。默认关闭；不写死任何模型。
export const PATROL_DEFAULTS = Object.freeze({
  enabled: false,
  provider: "off",
  host: "auto",
  model: "",
  reviewerProvider: "",
  mode: "report",
});

const PROVIDERS = new Set(["off", "api", "local-prefilter", "agent"]);
const MODES = new Set(["report", "fix-format"]);

/** 归一化巡检配置；非法 provider/mode 直接拒绝，不做静默回退。 */
export function normalizePatrolConfig(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const provider = String(src.provider || "off").toLowerCase();
  const mode = String(src.mode || "report").toLowerCase();
  if (!PROVIDERS.has(provider)) return { ok: false, code: "PATROL_PROVIDER_INVALID", config: { ...PATROL_DEFAULTS } };
  if (!MODES.has(mode)) return { ok: false, code: "PATROL_MODE_INVALID", config: { ...PATROL_DEFAULTS } };
  const enabled = src.enabled === true && provider !== "off";
  const host = typeof src.host === "string" && src.host.trim() ? src.host.trim() : "auto";
  const model = typeof src.model === "string" ? src.model.trim() : "";
  const reviewerProvider = typeof src.reviewerProvider === "string" ? src.reviewerProvider.trim() : "";
  return { ok: true, code: "OK", config: { enabled, provider, host, model, reviewerProvider, mode } };
}

/**
 * 运行巡检。没有配置模型时绝不调用网络/模型。
 * @param {{root?:string, config?:object, modelCall?:Function, checks?:Function}} input
 */
export async function runPatrol(input = {}) {
  const normalized = normalizePatrolConfig(input.config || {});
  if (!normalized.ok) return { ok: false, code: normalized.code, findings: [], config: normalized.config };
  const cfg = normalized.config;
  if (!cfg.enabled || cfg.provider === "off") {
    return { ok: true, skipped: true, code: "PATROL_OFF", findings: [], config: cfg };
  }
  // 1.5.5：agent 通道不调用模型、不执行 checks；提示改用 CLI 生成任务。
  if (cfg.provider === "agent") {
    return {
      ok: false,
      skipped: false,
      code: "PATROL_AGENT_TASK_REQUIRED",
      findings: [],
      config: cfg,
      nextCommand: "memory patrol task --json",
    };
  }
  if (!cfg.model) return { ok: false, code: "PATROL_MODEL_REQUIRED", findings: [], config: cfg };
  if (cfg.provider === "api" && typeof input.modelCall !== "function") {
    return { ok: false, code: "PATROL_MODEL_NOT_CONFIGURED", findings: [], config: cfg };
  }
  const deterministic = typeof input.checks === "function" ? await input.checks({ root: input.root || "", config: cfg }) : { findings: [] };
  const findings = Array.isArray(deterministic && deterministic.findings) ? deterministic.findings : [];
  return { ok: true, skipped: false, code: "PATROL_OK", findings, config: cfg };
}
