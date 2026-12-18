// 1.5.3：grillme + 七要素决策简报。只做模板/校验，不调模型。
export const SEVEN = Object.freeze([
  "是什么",
  "为什么现在处理",
  "多严重，排在什么位置",
  "方案有哪些",
  "利弊怎么权衡",
  "我的建议和理由",
  "还没确定的事",
]);

export const TRIGGERS = Object.freeze([
  "grill",
  "grillme",
  "盘问",
  "七要素",
  "决策简报",
  "把所有疑问",
  "要拍板",
  "方案有疑问",
  "评审方案",
]);

export function shouldTrigger(text, { auto = "suggest" } = {}) {
  const t = String(text || "");
  const explicit = TRIGGERS.some((k) => t.toLowerCase().includes(k.toLowerCase()));
  if (explicit) return { trigger: true, mode: auto === "force" ? "force" : "explicit", explicit: true };
  const scene = /(方案|评审|设计)/.test(t) && /(选择|范围|资源|风险|待定|未决|哪个)/.test(t);
  if (scene && auto !== "off") return { trigger: true, mode: "scene", explicit: false };
  return { trigger: false, mode: "none", explicit: false };
}

export function validateQuestion(q) {
  const errors = [];
  if (!q || typeof q !== "object") return { ok: false, errors: ["题目为空"] };
  if (!String(q.title || "").trim()) errors.push("缺少题目");
  if (!String(q.what || "").trim()) errors.push("缺七要素：是什么");
  if (!String(q.why || "").trim()) errors.push("缺七要素：为什么现在处理");
  if (!String(q.severity || "").trim()) errors.push("缺七要素：严重程度");
  if (!Array.isArray(q.options) || q.options.length < 2) errors.push("方案至少 2 档");
  if (!String(q.tradeoff || "").trim()) errors.push("缺七要素：利弊");
  if (!String(q.recommend || "").trim()) errors.push("缺七要素：建议");
  if (!String(q.open || "").trim()) errors.push("缺七要素：未定事项");
  if (q.options && q.options.length > 5) errors.push("方案最多 5 档");
  return { ok: errors.length === 0, errors };
}

export function validateBrief({ questions = [], decisions = [] } = {}) {
  const errors = [];
  if (!Array.isArray(questions) || !questions.length) errors.push("没有疑问");
  if (questions.length > 10) errors.push("题数超过 10");
  for (const q of questions) errors.push(...validateQuestion(q).errors);
  if (!Array.isArray(decisions) || decisions.length === 0) errors.push("缺少拍板事项");
  if (decisions.length > 5) errors.push("拍板事项超过 5 条");
  return { ok: errors.length === 0, errors, questionCount: questions.length, decisionCount: decisions.length };
}

export function renderBrief({ topic = "", questions = [], decisions = [] } = {}) {
  const lines = [];
  lines.push("# 决策简报：" + (topic || "待定"));
  lines.push("");
  lines.push("> 需要你拍板；以下每题按七要素列出，拍板事项在最后。");
  questions.forEach((q, i) => {
    lines.push("");
    lines.push(`## Q${i + 1}. ${q.title || ""}`);
    lines.push("");
    lines.push("1. **是什么**：" + (q.what || ""));
    lines.push("2. **为什么现在处理**：" + (q.why || ""));
    lines.push("3. **多严重，排在什么位置**：" + (q.severity || ""));
    lines.push("4. **方案有哪些**：");
    for (const o of q.options || []) lines.push("   - " + o);
    lines.push("5. **利弊怎么权衡**：" + (q.tradeoff || ""));
    lines.push("6. **我的建议和理由**：" + (q.recommend || ""));
    lines.push("7. **还没确定的事**：" + (q.open || ""));
  });
  lines.push("");
  lines.push("## 需要你拍板的事项");
  lines.push("");
  decisions.forEach((d, i) => lines.push(`${i + 1}. ${d}`));
  return lines.join("\n");
}
