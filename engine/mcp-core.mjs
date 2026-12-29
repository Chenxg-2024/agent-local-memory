// MCP 工具定义（stdio 与 HTTP 两种传输共用）
import { openMemory } from "./memory-engine.mjs";
import { checkMemoryWrite } from "./memory-gate.mjs";
import { createExplicitHandoff } from "./handoff.mjs";
import { isGlobalNonP0, GLOBAL_NON_P0_ERROR } from "./priority-policy.mjs";
import { skillSearch, skillGet, recallSkills, renderSkillCard, skillCallMode, auditSkillEvent } from "./skill-recall.mjs";
import { resolve, relative, isAbsolute } from "node:path";
import { VERSION } from "./version.mjs";

export const TOOLS = [
  {
    name: "memory_search",
    description: "按关键词+语义检索本机持久记忆（跨会话、跨 agent 共享）。scope: all|project|global（默认 all）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词或问题" },
        scope: { type: "string", enum: ["all", "project", "global"] },
        limit: { type: "number", description: "返回条数（默认 20）" },
        kind: { type: "string", enum: ["note", "user", "tool", "fact"], description: "可选：按类型过滤；kind=tool 时包含工具流水(tool-log)" },
        includeToolLog: { type: "boolean", description: "可选：包含工具调用流水(tool-log)；默认不含" },
        projectDir: { type: "string", description: "可选：指定项目目录" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_add",
    description: "写入一条记忆。默认本项目；scope=global 写全局域；kind=fact 表示不衰减的长期事实。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        title: { type: "string" },
        kind: { type: "string", enum: ["note", "user", "tool", "fact"] },
        scope: { type: "string", enum: ["project", "global"] },
        tags: { type: "array", items: { type: "string" } },
        priority: { type: "number", minimum: 2, maximum: 4, description: "P2–P4；P0/P1 走候选，P5/P6 走 capture" },
        allowGlobalNonP0: { type: "boolean", description: "显式确认写入全局非 P0（默认拒绝：全局只留 P0）" },
        q1: { type: "boolean", description: "Q1：下次新开对话没有它会做错吗？" },
        q2: { type: "boolean", description: "Q2：从现有文件/系统完全查不到吗？" },
        q3: { type: "boolean", description: "Q3：30 天后仍成立吗？" },
        toolLog: { type: "boolean", description: "仅 kind=tool：默认 false=普通工具记录（可见、不自动到期）；true=写入工具流水审计（A 层+tool-log 标签+30 天 TTL，默认搜索/召回/统计不含）" },
        projectDir: { type: "string" },
      },
      required: ["text", "q1", "q2", "q3"],
    },
  },
  {
    name: "memory_handoff",
    description:
      "显式交接一条项目对话结论给后续会话（note/P4/临时/项目域，1–4000 字符；不按 autoConclusionMaxChars 裁剪；受内容/脱敏闸门限制；TTL 内同项目同文本幂等返回已有 id 与 deduped:true）。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 4000, description: "要交接的结论文本（1–4000 字符）" },
        projectDir: { type: "string", description: "可选：指定项目目录（默认当前项目）" },
      },
      required: ["text"],
    },
  },
  {
    name: "memory_list",
    description: "列出最近的记忆条目（分域计数；默认不含工具流水 tool-log，kind=tool 或 includeToolLog=true 可含）。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"] },
        limit: { type: "number" },
        kind: { type: "string", enum: ["note", "user", "tool", "fact"], description: "可选：按类型过滤；kind=tool 时包含工具流水(tool-log)" },
        includeToolLog: { type: "boolean", description: "可选：包含工具调用流水(tool-log)；默认不含" },
        projectDir: { type: "string" },
      },
    },
  },
  {
    name: "memory_forget",
    description: "移除指定 id 的记忆（mem: 开头）。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, projectDir: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "memory_stats",
    description: "分域计数、向量状态、当前参数、数据文件路径。",
    inputSchema: { type: "object", properties: { projectDir: { type: "string" } } },
  },
  {
    name: "memory_config",
    description:
      "查看/修改参数（isolate/hotWindow/factMax/globalMax/globalPriorityMax/globalWeight/halfLifeDays/contextBudget/contextMaxItems/rulesBudget/hookInjectEvery/cacheTtlMs/trimBatch/redact/suggestRepeats/habitMin/autoGui/autoCapture/autoConclusion/conversationRoots）。apply 改参、clear 恢复。",
    inputSchema: {
      type: "object",
      properties: {
        apply: { type: "object" },
        clear: { type: "boolean" },
        projectDir: { type: "string" },
      },
    },
  },
  {
    name: "memory_digest",
    description: "把 top-N 记忆写成项目根 MEMORY.md 的标记块（幂等），供其他 agent 直接读取。",
    inputSchema: {
      type: "object",
      properties: {
        maxItems: { type: "number" },
        filePath: { type: "string" },
        projectDir: { type: "string" },
      },
    },
  },
  {
    name: "skill_search",
    description: "查询 ALM 自带 Skill 库（仅 active 且开启的条目；关闭/删除的查不到；只返回元数据，不返回正文）。返回库内目录、附件/脚本绝对路径与调用提示；取正文用 skill_get。scope: global|project；项目级按 projectDir 解析当前项目。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        level: { type: "string", enum: ["p0", "p1", "p2"] },
        scope: { type: "string", enum: ["global", "project"] },
        limit: { type: "number", description: "默认 20，最多 20" },
        projectDir: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "skill_get",
    description: "读取 ALM 自带 Skill 正文（仅 active 且开启；关闭/删除的取不到；≤200 行，超出截断并返回 path）。同时返回库内目录、附件/脚本绝对路径与调用提示。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        projectDir: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "memory_skill_recall",
    description: "ALM 自带 Skill 主动查询（显式调用才返回；不调用不注入/不显示）：P0 常驻索引已自动注入不依赖本工具；P1 调用本工具才返回卡片（关闭/删除的查不到；P2 默认不召回，includeP2=true 才含）。返回卡片含摘要/触发词/加载方式、库内目录与脚本路径。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "当前任务/用户文本（关键词）" },
        limit: { type: "number", description: "返回卡片数（默认 3，最多 20）" },
        includeP2: { type: "boolean", description: "是否包含 P2（默认 false）" },
        projectDir: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "memory_skill_read",
    description: "ALM 自带 Skill 按需读取正文（仅 active 且开启；关闭/删除的取不到；≤200 行，超出截断并返回 path）。同时返回库内目录、附件/脚本绝对路径与调用提示。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        maxLines: { type: "number", description: "最多返回行数（默认 200）" },
        projectDir: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "memory_goal_get",
    description: "显式返回最新 /goal 块（explicit-mcp 宿主按需调用、每次幂等返回最新块，不宣称自动每轮注入；auto-hook 宿主可查；无活动目标返回 active=false）。",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "宿主类型（opencode/codex/workbuddy/pi/loomy/hermes/generic-mcp/shell），默认 generic-mcp" },
        projectDir: { type: "string" },
      },
    },
  },
  {
    name: "memory_goal_ask",
    description: "目标达成后主动验收询问：将 active 目标置为 awaiting_acceptance（停注入），返回绑定 goalId/revision 的验收询问文本（模型据此向用户提问）。",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string", description: "可选：必须匹配当前活动目标" },
        actor: { type: "string", description: "发起询问方（默认 assistant）" },
        projectDir: { type: "string" },
      },
    },
  },
  {
    name: "memory_goal_complete",
    description: "验收确认后 goal_complete：校验明确肯定语义+当前 goalId+revision+已询问 → accepted/停止注入/归档（归档前写快照，accepted 审计保留）。模糊/反问/否定/子命令不算确认。",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string" },
        revision: { type: "number" },
        text: { type: "string", description: "用户验收回复原文（如 验收合格/达成目标/通过/可以了）" },
        actor: { type: "string", description: "用户授权通道标识（user:cli / user:mcp 等）" },
        userConfirmed: { type: "boolean", description: "默认 true；显式 false 时拒绝" },
        userConfirmToken: { type: "string", description: "非用户通道（MCP）执行需用户通道签发的一次性确认令牌（issueUserConfirmToken；同用户授权通道凭据）" },
        projectDir: { type: "string" },
      },
      required: ["goalId", "revision", "text", "actor"],
    },
  },
  {
    name: "memory_goal_cancel",
    description: "取消目标（任一宿主会话/CLI/MCP 可发）：携带 goalId+actor，经 master/账本入口校验归属与用户授权后代写 cancel_requested（层 A 围栏 ≤10s 立即生效），无分支时直接终态 canceled（不归档 accepted）；无权限/不匹配拒绝并审计。",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string" },
        revision: { type: "number" },
        actor: { type: "string", description: "用户授权通道标识（user:cli / user:mcp 等）" },
        reason: { type: "string" },
        sessionId: { type: "string" },
        host: { type: "string" },
        userConfirmToken: { type: "string", description: "非用户通道（MCP）执行需用户通道签发的一次性确认令牌" },
        projectDir: { type: "string" },
      },
      required: ["goalId", "actor"],
    },
  },
  {
    name: "memory_goal_reopen",
    description: "误接受恢复 goal_reopen：用户发“撤销验收/重开目标”后按归档前快照恢复为 Active（原 accepted 审计保留、revision+1、重新注入）。",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string" },
        actor: { type: "string", description: "用户授权通道标识（user:cli / user:mcp 等）" },
        text: { type: "string", description: "用户原文（撤销验收/重开目标 等）" },
        reason: { type: "string" },
        userConfirmToken: { type: "string", description: "非用户通道（MCP）执行需用户通道签发的一次性确认令牌" },
        projectDir: { type: "string" },
      },
      required: ["goalId", "actor", "text"],
    },
  },
  {
    name: "memory_goal_resume",
    description: "验收询问后用户回复否定/继续（如“还没有，继续做第三步”“未达成”）→ 清除 acceptanceAsked、回到 active 继续执行（重新注入目标块）；模糊/反问不处理。",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string" },
        revision: { type: "number" },
        text: { type: "string", description: "用户否定/继续回复原文（必填，需匹配否定/继续语义）" },
        reason: { type: "string" },
        actor: { type: "string", description: "调用方声明（仅记 actorDeclaredBy）" },
        userConfirmToken: { type: "string", description: "非用户通道（MCP）执行需用户通道签发的一次性 resume 令牌" },
        projectDir: { type: "string" },
      },
      required: ["goalId", "text"],
    },
  },
];

export function textResult(obj) {
  return {
    content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
  };
}

export function errorResult(code, reason) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, code, reason }, null, 2) }],
  };
}

/** 创建分发上下文：一个默认实例 + 按 projectDir 懒加载的实例表。 */
export function createDispatcher({ projectDir, dataDir, agent } = {}) {
  const baseProjectDir = projectDir || ".";
  const agentName = typeof agent === "string" && agent.trim() ? agent.trim().toLowerCase() : "";
  const base = openMemory({ projectDir: baseProjectDir, dataDir });
  const pools = new Map();
  const MAX_POOLS = 32;
  function memFor(args) {
    const pd = args && typeof args.projectDir === "string" ? args.projectDir : "";
    if (!pd) return base;
    if (pools.has(pd)) {
      const hit = pools.get(pd);
      pools.delete(pd);
      pools.set(pd, hit);
      return hit;
    }
    if (pools.size >= MAX_POOLS) {
      const oldest = pools.keys().next().value;
      const old = pools.get(oldest);
      try {
        if (old && typeof old.flush === "function") old.flush();
      } catch {}
      pools.delete(oldest);
    }
    pools.set(pd, openMemory({ projectDir: pd, dataDir }));
    return pools.get(pd);
  }
  async function callTool(name, args) {
    const m = memFor(args || {});
    try {
      if (m.store && typeof m.store.refresh === "function") m.store.refresh(true);
    } catch {}
    try {
      if (name === "memory_search") {
        return textResult(await m.search(args.query, { scope: args.scope || "all", limit: args.limit || 20, kind: args.kind || undefined, includeToolLog: args.includeToolLog === true || args.kind === "tool" }));
      }
      if (name === "memory_add") {
        const gate = checkMemoryWrite({
          text: args.text,
          kind: args.kind || "note",
          tags: args.tags,
          q1: args.q1 === true,
          q2: args.q2 === true,
          q3: args.q3 === true,
        });
        if (!gate.ok) return errorResult(gate.code, gate.reason);
        const pr = args.priority === undefined || args.priority === null ? undefined : Number(args.priority);
        if (pr !== undefined && (!Number.isFinite(pr) || pr < 2 || pr > 4)) {
          return errorResult("MCP_PRIORITY", "priority 只允许 2–4；P0/P1 走候选，P5/P6 走 capture");
        }
        // 1.5.12 B 方案：全局只留 P0——scope=global 且非 P0 默认拒绝，显式 allowGlobalNonP0=true 才放行。
        const addScope = args.scope === "global" ? "global" : "project";
        if (isGlobalNonP0(addScope, pr) && args.allowGlobalNonP0 !== true) {
          return errorResult("MCP_GLOBAL_NON_P0", GLOBAL_NON_P0_ERROR);
        }
        const r = await m.add({
          text: args.text,
          title: args.title,
          kind: args.kind,
          scope: addScope,
          tags: args.tags,
          priority: pr,
          source: agentName || "mcp",
          // T304 P2-1：手动 MCP 写入 kind=tool 默认普通记录；显式 toolLog:true 才写工具流水审计。
          ...(args.kind === "tool" ? { toolLog: args.toolLog === true } : {}),
        });
        m.flush();
        return textResult(r);
      }
      if (name === "memory_handoff") {
        const r = await createExplicitHandoff(m, { text: args.text, source: "mcp" });
        m.flush();
        if (!r.ok) return errorResult(r.code || "HANDOFF_REJECTED", r.reason || "handoff rejected");
        return textResult(r);
      }
      if (name === "memory_list") {
        return textResult(await m.list({ scope: args.scope || "all", limit: args.limit || 20, kind: args.kind || undefined, includeToolLog: args.includeToolLog === true || args.kind === "tool" }));
      }
      if (name === "memory_forget") {
        const r = await m.forget(args.id);
        m.flush();
        return textResult(r);
      }
      if (name === "memory_stats") {
        return textResult(await m.stats());
      }
      if (name === "memory_config") {
        const r = await m.config({ apply: args.apply, clear: args.clear === true });
        m.flush();
        return textResult(r);
      }
      if (name === "memory_digest") {
        let filePath;
        if (typeof args.filePath === "string" && args.filePath) {
          const root = resolve(baseProjectDir);
          const target = resolve(root, args.filePath);
          const rel = relative(root, target);
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
            throw new Error("filePath 必须位于默认项目目录内: " + root);
          }
          filePath = target;
        }
        // 摘要固定写默认项目目录：不接受 projectDir，避免把写入引到任意目录。
        return textResult(await base.digest({ maxItems: args.maxItems, filePath }));
      }
      if (name === "skill_search") {
        const items = skillSearch(m.dataDir, args.query || "", {
          level: args.level,
          scope: args.scope,
          projectId: m.pid,
          limit: args.limit || 20,
        });
        auditSkillEvent(m.dataDir, {
          event: "search",
          agent: agentName || "mcp",
          project: m.pid,
          query: String(args.query || ""),
          count: items.length,
        });
        return textResult({ items });
      }
      if (name === "skill_get") {
        const r = skillGet(m.dataDir, args.name, { projectId: m.pid });
        if (!r) return errorResult("SKILL_NOT_FOUND", "找不到 skill: " + args.name);
        if (r.ok === false) return errorResult(r.disabled ? "SKILL_DISABLED" : "SKILL_NOT_ACTIVE", r.error);
        auditSkillEvent(m.dataDir, {
          event: "get",
          agent: agentName || "mcp",
          project: m.pid,
          name: r.name,
          truncated: r.truncated === true,
        });
        return textResult(r);
      }
      if (name === "memory_skill_recall") {
        const prompt = String(args.prompt || "").trim();
        if (!prompt) return errorResult("SKILL_PROMPT", "prompt 不能为空");
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 3));
        const hits = recallSkills(m.dataDir, prompt, { projectId: m.pid, limit, includeP2: args.includeP2 === true });
        const items = hits.map((h) => ({
          id: h.skill.id,
          name: h.skill.name,
          level: h.skill.level,
          scope: h.skill.scope,
          score: h.score,
          signals: h.signals,
          callMode: skillCallMode(h.skill),
          summary: String(h.skill.whenToUse || h.skill.description || "").replace(/\s+/g, " ").trim().slice(0, 120),
          skillDir: h.skillDir || "",
          scripts: h.scripts || [],
          callHint: h.callHint || "",
          card: renderSkillCard(h),
        }));
        auditSkillEvent(m.dataDir, {
          event: "recall",
          agent: agentName || "mcp",
          project: m.pid,
          query: prompt,
          count: items.length,
        });
        return textResult({ items, indexAlwaysInjected: true });
      }
      if (name === "memory_skill_read") {
        const maxLines = Math.max(1, Math.min(500, Number(args.maxLines) || 200));
        const r = skillGet(m.dataDir, args.name, { projectId: m.pid, maxLines });
        if (!r) return errorResult("SKILL_NOT_FOUND", "找不到 skill: " + args.name);
        if (r.ok === false) return errorResult(r.disabled ? "SKILL_DISABLED" : "SKILL_NOT_ACTIVE", r.error);
        auditSkillEvent(m.dataDir, {
          event: "read",
          agent: agentName || "mcp",
          project: m.pid,
          name: r.name,
          truncated: r.truncated === true,
        });
        return textResult(r);
      }
      if (name === "memory_goal_get") {
        const { loadActiveGoal, explicitGoalGet } = await import("./goal-runtime.mjs");
        const goal = await loadActiveGoal(m);
        const host = String(args.host || "generic-mcp").toLowerCase();
        const rb = await m.recurrenceBlock();
        const r = explicitGoalGet({ goal, host, recurrenceBlock: rb });
        return textResult(r);
      }
      if (name === "memory_goal_ask") {
        const gl = await import("./goal-lifecycle.mjs");
        const r = await gl.askAcceptance(m, { goalId: String(args.goalId || ""), actor: String(args.actor || "assistant"), now: Date.now() });
        return textResult(r);
      }
      if (name === "memory_goal_complete") {
        const gl = await import("./goal-lifecycle.mjs");
        // T404 r2 P2-2：MCP 非用户通道：actor 由传输层推导为 mcp:agent；args.actor 仅记 actorDeclaredBy；须携带用户通道签发的 userConfirmToken。
        const r = await gl.completeGoal(m, { goalId: String(args.goalId || ""), revision: Number(args.revision), actor: "mcp:agent", declaredActor: String(args.actor || ""), userConfirmToken: String(args.userConfirmToken || ""), userConfirmed: args.userConfirmed !== false, text: String(args.text || ""), now: Date.now() });
        return textResult(r);
      }
      if (name === "memory_goal_cancel") {
        const gl = await import("./goal-lifecycle.mjs");
        const r = await gl.cancelGoal(m, { goalId: String(args.goalId || ""), revision: args.revision == null ? undefined : Number(args.revision), actor: "mcp:agent", declaredActor: String(args.actor || ""), userConfirmToken: String(args.userConfirmToken || ""), issuedBy: { sessionId: String(args.sessionId || ""), host: String(args.host || "generic-mcp"), channel: "mcp" }, reason: String(args.reason || ""), now: Date.now() });
        return textResult(r);
      }
      if (name === "memory_goal_reopen") {
        const gl = await import("./goal-lifecycle.mjs");
        const r = await gl.reopenGoal(m, { goalId: String(args.goalId || ""), actor: "mcp:agent", declaredActor: String(args.actor || ""), userConfirmToken: String(args.userConfirmToken || ""), userConfirmed: true, text: String(args.text || ""), reason: String(args.reason || ""), now: Date.now() });
        return textResult(r);
      }
      if (name === "memory_goal_resume") {
        const gl = await import("./goal-lifecycle.mjs");
        // T404 r4 P3-2：MCP 非用户通道 actor=mcp:agent；args.actor 仅声明；需用户通道签发的 resume 令牌；text 必填匹配否定/继续语义。
        const r = await gl.resumeAcceptance(m, { goalId: String(args.goalId || ""), revision: args.revision == null ? undefined : Number(args.revision), actor: "mcp:agent", declaredActor: String(args.actor || ""), userConfirmToken: String(args.userConfirmToken || ""), text: String(args.text || ""), reason: String(args.reason || ""), now: Date.now() });
        return textResult(r);
      }
      return textResult({ error: "未知工具: " + name });
    } finally {
      if (m !== base) m.flush();
    }
  }
  function syncAll() {
    base.flush();
    for (const m of pools.values()) m.flush();
  }
  return { callTool, syncAll, base, projectDir: baseProjectDir };
}

/** 处理一条 JSON-RPC 消息。返回响应对象；通知类返回 null。 */
export async function handleMessage(msg, dispatcher) {
  const id = msg.id;
  const method = msg.method;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-memory", version: VERSION },
      },
    };
  }
  if (method === "notifications/initialized" || method === "initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    try {
      const result = await dispatcher.callTool(name, args);
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(err && err.message ? err.message : err) },
      };
    }
  }
  if (id !== undefined && id !== null) {
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
  }
  return null;
}