// 1.5.3：P6 轮次索引 → P5 摘要+证据；待验证状态与清理。
// 只由 capture 写 P5/P6；P4+ 由 autodistill 升级。
import { createHash } from "node:crypto";
import { redactText } from "./redact.mjs";

const DAY = 86400000;
const NOISE_RE = /^(ok|okay|好的|收到|谢谢|继续|嗯|是的|完成|done|thanks)[。！!.\s]*$/i;
const TOOL_RE = /^(>|#|\$|PS |C:\\|\/usr\/|\/home\/|```)/;

export function textHash(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

export function qualityScore(text) {
  const t = String(text || "").trim();
  if (t.length < 24) return 0;
  let score = 2;
  if (t.length >= 60) score += 1;
  if (t.length >= 120) score += 1;
  if (/(必须|不要|默认|规定|规则|要求|以后|记住|禁止|只能|应该)/.test(t)) score += 2;
  if (/(我喜欢|我用|我要求|我的|本机|项目|端口|流程|命令)/.test(t)) score += 1;
  if (/(TODO|FIXME|临时|待定|进度|完成度)/i.test(t)) score -= 2;
  if (/(sk-|api[_-]?key|password|密码|身份证|手机号)/i.test(t)) score -= 3;
  return Math.max(0, Math.min(10, score));
}

export function summarize(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const sentences = clean.split(/(?<=[。！？.!?])\s*/).filter(Boolean);
  const first = sentences[0] || clean;
  const last = sentences.length > 1 ? sentences[sentences.length - 1] : "";
  const merged = (first + (last && last !== first ? " … " + last : "")).slice(0, 200);
  return merged;
}

export function evidenceOf(text, mode = "balanced") {
  const safe = redactText(String(text || ""), mode).text.replace(/\s+/g, " ").trim();
  if (safe.length <= 300) return safe;
  return safe.slice(0, 220) + " … " + safe.slice(-70);
}

/** 捕获一轮：写 P6 索引 + P5 摘要/证据。 */
export async function captureTurn(mem, { text, sessionID = "", turn = 0, source = "capture", v7Bridge = null, projectId = "", projectDir = "" } = {}) {
  const raw = String(text || "").trim();
  if (!raw) return { ok: false, reason: "empty" };
  if (raw.length < 24 || NOISE_RE.test(raw) || TOOL_RE.test(raw)) {
    return { ok: false, reason: "noise-or-tool" };
  }
  const score = qualityScore(raw);
  if (score < 3) return { ok: false, reason: "low-score", score };
  if (v7Bridge && typeof v7Bridge.captureTurn === "function") {
    return await v7Bridge.captureTurn({ text: raw, sessionID, turn, source, mem, projectId: projectId || (mem && mem.pid) || "legacy-default", projectDir });
  }
  const hash = textHash(raw);
  const p6 = await mem.add({
    text: `[P6 索引] session=${sessionID || "-"} turn=${turn} hash=${hash}`,
    title: `P6 索引 ${hash.slice(0, 8)}`,
    kind: "note",
    priority: 6,
    tags: ["p6", "index"],
    ephemeral: true,
    expiresAt: Date.now() + 7 * DAY,
    source,
  });
  const summary = summarize(raw);
  const evidence = evidenceOf(raw);
  const p5 = await mem.add({
    text: `摘要：${summary}\n证据：${evidence}`,
    title: "P5 · " + summary.slice(0, 40),
    kind: "note",
    priority: 5,
    tags: ["p5", "pending"],
    ephemeral: true,
    expiresAt: Date.now() + 30 * DAY,
    source,
  });
  return { ok: true, p6Id: p6 && p6.id, p5Id: p5 && p5.id, score, status: "pending", hash };
}

/** P5 待验证：accept → P4；reject → 7 天后删除。 */
export async function verifyP5(mem, id, accept = false) {
  const rec = mem.store && mem.store.map ? mem.store.map.get(String(id || "")) : null;
  if (!rec || Number(rec.priority) !== 5) return { ok: false, error: "不是 P5 记录：" + id };
  if (accept) {
    const r = await mem.updateRecord(id, {
      priority: 4,
      tags: [...new Set([...(rec.tags || []), "p4", "promoted"])],
      ephemeral: false,
      expiresAt: 0,
    });
    return { ok: Boolean(r && r.ok), id, status: "promoted", error: r && r.error };
  }
  const r = await mem.updateRecord(id, {
    tags: [...new Set([...(rec.tags || []), "p5", "rejected"])],
    expiresAt: Date.now() + 7 * DAY,
  });
  return { ok: Boolean(r && r.ok), id, status: "rejected", error: r && r.error };
}

/** 清理过期临时条目。
 *  - P6 索引、P5 摘要沿用原 TTL 清理（含 pending / 自动捕获 P5）；
 *  - P4 只清理带 auto-capture 标签且 ephemeral 且已过期的自动捕获条目；普通 P4 / tool 记录一律不删；
 *  - 带 legacy-low 的旧归档跳过；dryRun=true 只统计不删除。 */
export async function cleanupExpired(mem, now = Date.now(), options = {}) {
  const dryRun = options && options.dryRun === true;
  try {
    if (mem && mem.store && typeof mem.store.refresh === "function") mem.store.refresh(true);
  } catch {}
  let removed = 0;
  let wouldRemove = 0;
  const ids = [];
  for (const [id, rec] of mem.store.map.entries()) {
    if (!id.startsWith("mem:") || !rec || typeof rec !== "object") continue;
    const p = Number(rec.priority);
    if (p !== 4 && p !== 5 && p !== 6) continue;
    // 1.5.12 B 方案：旧 P7–P9 迁 P6 的记录带 legacy-low，保留作索引/归档，不受 TTL 清理。
    const tags = Array.isArray(rec.tags) ? rec.tags : [];
    if (tags.includes("legacy-low")) continue;
    const isAuto = tags.some((t) => String(t).toLowerCase() === "auto-capture");
    if (p === 4 && !(rec.ephemeral === true && isAuto)) continue;
    if (Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now) {
      wouldRemove++;
      ids.push(id);
      if (!dryRun) {
        await mem.forget(id);
        removed++;
      }
    }
  }
  if (dryRun) return { ok: true, dryRun: true, removed: 0, wouldRemove, ids: ids.slice(0, 20) };
  return { ok: true, removed, wouldRemove: removed, ids: ids.slice(0, 20) };
}

export async function captureStatus(mem) {
  let p5 = 0;
  let p6 = 0;
  let pending = 0;
  for (const rec of mem.store.map.values()) {
    if (!rec || typeof rec !== "object") continue;
    if (Number(rec.priority) === 5) {
      p5++;
      if ((rec.tags || []).includes("pending")) pending++;
    }
    if (Number(rec.priority) === 6) p6++;
  }
  return { ok: true, p5, p6, pending };
}
