// MCP 工具定义（stdio 与 HTTP 两种传输共用）
import { openMemory } from "./memory-engine.mjs";
import { checkMemoryWrite } from "./memory-gate.mjs";
import { createExplicitHandoff } from "./handoff.mjs";
import { isGlobalNonP0, GLOBAL_NON_P0_ERROR } from "./priority-policy.mjs";
import { skillSearch, skillGet, auditSkillEvent } from "./skill-recall.mjs";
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
    description: "列出最近的记忆条目（分域计数）。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "project", "global"] },
        limit: { type: "number" },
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
    description: "查询插件自有 Skill 库（只返回元数据，不返回正文）。scope: global|project；项目级按 projectDir 解析当前项目。",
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
    description: "读取插件自有 Skill 正文（≤200 行；超出截断并返回 path）。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        projectDir: { type: "string" },
      },
      required: ["name"],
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
        return textResult(await m.search(args.query, { scope: args.scope || "all", limit: args.limit || 20 }));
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
        return textResult(await m.list({ scope: args.scope || "all", limit: args.limit || 20 }));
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
        if (r.ok === false) return errorResult("SKILL_NOT_ACTIVE", r.error);
        auditSkillEvent(m.dataDir, {
          event: "get",
          agent: agentName || "mcp",
          project: m.pid,
          name: r.name,
          truncated: r.truncated === true,
        });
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