// 1.5.3：P1 项目规则候选（仅项目级）；复用 remember 候选表。
import { confirmRememberCandidate, listRememberCandidates, rejectRememberCandidate } from "./remember.mjs";

export async function listP1Candidates(mem) {
  const r = await listRememberCandidates(mem);
  const candidates = (r.candidates || []).filter((x) => x.scope === "project");
  return { ok: true, count: candidates.length, candidates };
}

export async function confirmP1Candidate(mem, id) {
  const r = await listRememberCandidates(mem);
  const row = (r.candidates || []).find((x) => x.id === id);
  if (!row) return { ok: false, error: "找不到 P1 候选：" + id };
  if (row.scope !== "project") return { ok: false, error: "该候选不是项目级 P1" };
  return confirmRememberCandidate(mem, id);
}

export async function rejectP1Candidate(mem, id) {
  return rejectRememberCandidate(mem, id);
}
