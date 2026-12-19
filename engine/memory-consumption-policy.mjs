// 1.5.13 第一组确定性修复（A-0540 P1/W1）：记忆消费统一策略。
// 纯函数、无 IO、无模型调用；作为普通召回、handoff、蒸馏取材与通道审计的唯一口径。
import { priorityAllowed } from "./priority-policy.mjs";

const VERIFICATION_VALUES = new Set(["user-confirmed", "auto-unverified", "unverified", "legacy-unverified"]);
const SOURCE_VALUES = new Set([
  "user-manual",
  "manual-import",
  "auto-capture",
  "auto-conclusion",
  "explicit-handoff",
  "tool-log",
  "distilled",
  "legacy",
]);

function lcTags(rec) {
  return Array.isArray(rec && rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
}

export function hasTag(rec, tag) {
  const t = String(tag || "").toLowerCase();
  return !!t && lcTags(rec).includes(t);
}

export function isExplicitHandoffRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const sk = String(rec.sourceKind || "").toLowerCase();
  if (sk === "explicit-handoff") return true;
  if (sk && SOURCE_VALUES.has(sk)) return false;
  const origin = rec.origin && typeof rec.origin === "object" ? rec.origin : {};
  if (String(origin.syncKey || "").startsWith("handoff:")) return true;
  return String(rec.id || "").startsWith("mem:handoff-");
}

export function isAutoConclusionRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (isExplicitHandoffRecord(rec)) return false;
  if (lcTags(rec).includes("auto-conclusion")) return true;
  return String(rec.captureKind || "").toLowerCase() === "auto-conclusion";
}

export function isAutoCaptureRecord(rec) {
  return hasTag(rec, "auto-capture") || isExplicitHandoffRecord(rec);
}

export function isAutoDerivedRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const tags = lcTags(rec);
  if (tags.some((t) => t === "distilled" || t === "auto-conclusion" || t === "auto-capture")) return true;
  const sk = String(rec.sourceKind || rec.captureKind || "").toLowerCase();
  return sk === "auto-capture" || sk === "auto-conclusion" || sk === "distilled" || sk === "explicit-handoff" || sk === "tool-log";
}

export function isSuperseded(rec) {
  return !!(rec && typeof rec.supersededBy === "string" && rec.supersededBy.trim());
}

/**
 * 读时 verification 推导（不原地回填）：
 * - 显式合法值优先；
 * - 历史 distilled 记录默认 legacy-unverified（保留召回、可作阶梯来源，产物只进未确认候选）；
 * - 自动通道（auto-conclusion / auto-capture / tool）默认 auto-unverified（按通道矩阵各自允许范围）；
 * - 其余人工事实/手工导入默认 user-confirmed。
 */
export function verificationOf(rec) {
  if (!rec || typeof rec !== "object") return "user-confirmed";
  const raw = String(rec.verification || "").toLowerCase();
  if (VERIFICATION_VALUES.has(raw)) return raw;
  if (hasTag(rec, "distilled")) return "legacy-unverified";
  if (isAutoConclusionRecord(rec) || isAutoCaptureRecord(rec) || rec.kind === "tool") return "auto-unverified";
  return "user-confirmed";
}

export function sourceKindOf(rec) {
  if (!rec || typeof rec !== "object") return "user-manual";
  if (isExplicitHandoffRecord(rec)) return "explicit-handoff";
  const raw = String(rec.sourceKind || rec.captureKind || "").toLowerCase();
  if (SOURCE_VALUES.has(raw)) return raw;
  if (hasTag(rec, "distilled")) return "distilled";
  if (isAutoConclusionRecord(rec)) return rec.captureKind === "auto-conclusion" ? "auto-conclusion" : "auto-conclusion";
  if (hasTag(rec, "auto-capture")) return "auto-capture";
  if (rec.kind === "tool") return "tool-log";
  return rec.source && /import/i.test(String(rec.source)) ? "manual-import" : "user-manual";
}

export function isIron(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (Number(rec.priority) === 0) return true;
  if (rec.scope !== "global" || rec.kind !== "fact") return false;
  const tags = lcTags(rec);
  return tags.some((t) => t === "iron" || t === "rule" || t === "铁律" || t === "p0");
}

export function isExpiredRecord(rec, now = Date.now()) {
  return !!(rec && rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now);
}

/** 普通召回（OpenCode 插件 / hook-bridge 两条路径共用）。 */
export function ordinaryRecallEligible(rec, { now = Date.now(), isNoise = null } = {}) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.disabled === true) return false;
  if (String(rec.text || "").trim() === "") return false;
  if (isIron(rec)) return false;
  if (typeof isNoise === "function" && isNoise(rec)) return false;
  if (rec.kind === "tool" || rec.kind === "user") return false;
  if (isExplicitHandoffRecord(rec)) return false;
  if (isAutoConclusionRecord(rec)) return false;
  if (isSuperseded(rec)) return false;
  if (rec.candidateStatus === "unconfirmed") return false;
  if (verificationOf(rec) === "unverified") return false;
  if (isExpiredRecord(rec, now)) return false;
  return priorityAllowed(rec);
}

/** 首轮/继续前文 handoff 通道（仅 auto-conclusion / 显式 handoff 同类记录）。 */
export function handoffEligible(rec, { now = Date.now(), excludeSessionKey = "" } = {}) {
  if (!rec || typeof rec !== "object") return false;
  if (!(isExplicitHandoffRecord(rec) || isAutoConclusionRecord(rec))) return false;
  if (rec.disabled === true) return false;
  if (isSuperseded(rec)) return false;
  if (rec.candidateStatus === "unconfirmed") return false;
  if (verificationOf(rec) === "unverified") return false;
  if (isExpiredRecord(rec, now)) return false;
  const origin = rec.origin && typeof rec.origin === "object" ? rec.origin : {};
  if (origin.viaHandoff === true) return false;
  if (excludeSessionKey) {
    const ex = String(excludeSessionKey).trim();
    if (ex && (String(rec.source || "") === ex || String(origin.sessionKey || "") === ex)) return false;
  }
  return true;
}

/**
 * 蒸馏取材：只接受主库记录（候选区不参与）；只接受已确认或 legacy 精确值，禁止 tag 子串匹配。
 * level=3: P4→P3 来源；level=2: P3→P2 来源；level=1: P2→P1 来源；level=0: P1→P0 候选来源。
 */
export function distillIntakeEligible(rec, { level } = {}) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.disabled === true) return false;
  if (isSuperseded(rec)) return false;
  if (rec.candidateStatus === "unconfirmed") return false;
  const v = verificationOf(rec);
  if (v !== "user-confirmed" && v !== "legacy-unverified") return false;
  const tags = lcTags(rec);
  const hasDistilled = tags.includes("distilled");
  if (level === 3) {
    if (Number(rec.priority) !== 4) return false;
    if (rec.kind === "tool" || rec.kind === "user") return false;
    if (rec.ephemeral === true) return false;
    if (isAutoCaptureRecord(rec) || isAutoConclusionRecord(rec)) return false;
    if (String(rec.text || "").length < 24) return false;
    return true;
  }
  if (level === 2) {
    const kindOk = rec.kind === "note" || (v === "legacy-unverified" && rec.kind === "fact");
    return Number(rec.priority) === 3 && hasDistilled && kindOk && String(rec.text || "").length > 0;
  }
  if (level === 1) {
    return Number(rec.priority) === 2 && hasDistilled && rec.kind === "fact" && String(rec.text || "").length > 0;
  }
  if (level === 0) {
    return Number(rec.priority) === 1 && hasDistilled && rec.kind === "fact" && String(rec.text || "").length > 0;
  }
  return false;
}

/** 校验可选的写入元数据（供 memory-engine add/addFast 保留；非法值不落库）。 */
export function sanitizeVerificationMeta(input = {}) {
  const out = {};
  const rawV = String(input.verification || "").toLowerCase();
  if (VERIFICATION_VALUES.has(rawV)) out.verification = rawV;
  const rawSk = String(input.sourceKind || "").toLowerCase();
  if (SOURCE_VALUES.has(rawSk)) out.sourceKind = rawSk;
  if (Array.isArray(input.sourceRefs)) {
    const refs = input.sourceRefs.filter((x) => typeof x === "string" && x.trim() && x.length <= 240).slice(0, 20);
    if (refs.length) out.sourceRefs = refs;
  }
  // 1.5.13：用户确认元数据（仅用户显式确认/改级流程写入 user:cli 或 user:gui，必须为合法 ISO 时间）。
  const rawBy = String(input.confirmedBy || "").trim();
  if (rawBy === "user:cli" || rawBy === "user:gui") out.confirmedBy = rawBy;
  const rawAt = typeof input.confirmedAt === "string" ? input.confirmedAt.trim() : "";
  if (rawAt && rawAt.length <= 40 && !Number.isNaN(Date.parse(rawAt))) out.confirmedAt = rawAt;
  return out;
}
