// 1.5.13 显式 handoff（memory handoff CLI 与 memory_handoff MCP 共用）
// 与自动结论共享同一记录类别（note/P4/ephemeral/project + auto-conclusion/auto-capture 标签），
// 但由用户/agent 显式提交：不按 autoConclusionMaxChars 裁剪（1–4000 字符），受 MEMORY_MAX_CHARS/checkAutoCapture 限制。
import { createHash } from "node:crypto";
import { checkAutoCapture } from "./memory-gate.mjs";
import { autoCaptureTtlDays } from "./auto-capture-policy.mjs";
import { AUTO_CONCLUSION_TAG, AUTO_CAPTURE_TAG, stripHandoffMarkers } from "./conversation-sync.mjs";

export const HANDOFF_MIN_CHARS = 1;
export const HANDOFF_MAX_CHARS = 4000;
const DAY_MS = 86400000;

function firstLine60(text) {
  const line =
    String(text == null ? "" : text)
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .find((l) => l.length > 0) || "对话结论";
  return line.length <= 60 ? line : line.slice(0, 59) + "…";
}

/**
 * 写入显式 handoff。
 * 幂等：同项目同文本 hash 在 TTL 内重复提交返回已有 id + deduped:true，不新建。
 */
export async function createExplicitHandoff(mem, opts = {}) {
  const source = String(opts.source || opts.host || "cli").trim().toLowerCase().slice(0, 32) || "cli";
  const now = Number.isFinite(Number(opts.now)) && Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const cleanText = stripHandoffMarkers(String(opts.text == null ? "" : opts.text)).trim();
  if (cleanText.length < HANDOFF_MIN_CHARS) {
    return { ok: false, code: "HANDOFF_EMPTY", reason: "显式 handoff 正文为空（须 1–4000 字符）", id: "" };
  }
  if (cleanText.length > HANDOFF_MAX_CHARS) {
    return {
      ok: false,
      code: "HANDOFF_TOO_LONG",
      reason: "显式 handoff 正文 " + cleanText.length + " 字符，超过上限 " + HANDOFF_MAX_CHARS + "（不按 autoConclusionMaxChars 裁剪）",
      id: "",
    };
  }
  let ropts = {};
  try {
    ropts = await mem.readOptions(source);
  } catch {
    ropts = {};
  }
  const ttlDays = autoCaptureTtlDays(ropts);
  const expiresAt = Math.round(now + ttlDays * DAY_MS);
  const tags = [AUTO_CONCLUSION_TAG, AUTO_CAPTURE_TAG, source];
  const gate = checkAutoCapture({
    text: cleanText,
    kind: "note",
    priority: 4,
    scope: "project",
    ephemeral: true,
    expiresAt,
    tags,
    maxTtlDays: ttlDays,
  });
  if (!gate.ok) {
    return { ok: false, code: gate.code || "HANDOFF_GATE", reason: gate.reason || "内容闸门拒绝", id: "" };
  }
  const hash = createHash("sha256").update(cleanText, "utf8").digest("hex").slice(0, 24);
  const syncKey = "handoff:" + hash;
  const pid = String(mem.pid || "");
  let all = [];
  try {
    all = await mem.dumpAll();
  } catch {
    all = [];
  }
  const findExisting = () =>
    (Array.isArray(all) ? all : []).find((r) => {
      if (!r || typeof r !== "object") return false;
      if (r.scope !== "project" || String(r.projectID || "") !== pid) return false;
      if (Number(r.expiresAt) > 0 && Number(r.expiresAt) <= now) return false;
      if (r.disabled === true) return false;
      const tagsRaw = Array.isArray(r.tags) ? r.tags : [];
      if (!tagsRaw.some((t) => String(t).toLowerCase() === AUTO_CONCLUSION_TAG)) return false;
      const origin = r.origin && typeof r.origin === "object" ? r.origin : {};
      if (origin.syncKey === syncKey) return true;
      return r.captureKind === AUTO_CONCLUSION_TAG && String(r.text || "").trim() === cleanText;
    });
  const existing = findExisting();
  if (existing) {
    return {
      ok: true,
      id: existing.id,
      deduped: true,
      expiresAt: Number(existing.expiresAt) || expiresAt,
      ttlDays,
      chars: cleanText.length,
      source,
    };
  }
  const payload = {
    text: cleanText,
    title: firstLine60(cleanText),
    kind: "note",
    scope: "project",
    priority: 4,
    ephemeral: true,
    sourceKind: "explicit-handoff",
    expiresAt,
    tags,
    source,
    captureKind: AUTO_CONCLUSION_TAG,
    origin: {
      host: source,
      sessionKey: "",
      turnKey: "",
      viaHandoff: false,
      syncKey,
      capturedAt: now,
      turnTs: now,
    },
    ts: now,
  };
  let r = await mem.add({ ...payload, dedupeKey: "handoff-" + hash });
  if (r && r.skipped) {
    const old = r.record || null;
    const oldAlive = old && Number(old.expiresAt) > now && old.disabled !== true;
    if (oldAlive) {
      return {
        ok: true,
        id: r.id || old.id,
        deduped: true,
        expiresAt: Number(old.expiresAt) || expiresAt,
        ttlDays,
        chars: cleanText.length,
        source,
      };
    }
    // 旧同键记录已过期/停用：换唯一键新建（不覆盖旧记录，旧记录按 TTL 清理）
    r = await mem.add({ ...payload, dedupeKey: "handoff-" + hash + "-" + String(now) });
  }
  if (!r || r.skipped) {
    return r && r.id
      ? { ok: true, id: r.id, deduped: true, expiresAt, ttlDays, chars: cleanText.length, source }
      : { ok: false, code: "HANDOFF_WRITE_FAILED", reason: "写入失败", id: "" };
  }
  return {
    ok: true,
    id: r.id,
    deduped: false,
    expiresAt,
    ttlDays,
    chars: cleanText.length,
    source,
  };
}
