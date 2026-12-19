// OpenCode V1 插件（Loomy / 上游 OpenCode 1.x）。
// 在每次模型请求前把相关记忆追加到最后一个 user 消息末尾；用户消息异步写入共享库。
// 数据与 CLI 由同目录 agent-memory-loomy.json 指定，安装器负责写入。
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync, lstatSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SIDECAR = new URL("./agent-memory-loomy.json", import.meta.url);
const TRIVIAL = /^(ok|okay|yes|no|y|n|thanks|thank you|hi|hello|继续|好的|可以|行|嗯|对|谢谢)[\s!?。.!]*$/i;
const MIN_WRITE = 20;
const FALLBACK = { contextBudget: 1500, contextMaxItems: 2 };

/** sidecar 只能是普通文件，不能是符号链接/目录。 */
function sidecarFile() {
  const p = fileURLToPath(SIDECAR);
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) return "";
    return p;
  } catch {
    return "";
  }
}

/** 只接受真实的 engine/cli.mjs，避免 sidecar 里的 cli 字段变成任意命令执行。 */
function safeCli(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const resolved = realpathSync(value);
    if (!/[\\/]engine[\\/]cli\.mjs$/i.test(resolved)) return "";
    if (lstatSync(resolved).isSymbolicLink()) return "";
    if (!statSync(resolved).isFile()) return "";
    return resolved;
  } catch {
    return "";
  }
}

/** node 只接受 “node” 或 node/node.exe 的绝对路径；其它值退回 “node”。 */
function safeNode(value) {
  const s = String(value || "node").trim();
  if (!s || s.toLowerCase() === "node") return "node";
  return /^([a-z]:[\\/]|\\\\|\/).*[\\/]node(\.exe)?$/i.test(s) ? s : "node";
}

function sidecar() {
  const p = sidecarFile();
  if (!p) return {};
  try {
    const j = JSON.parse(readFileSync(p, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

function partsText(parts) {
  if (!Array.isArray(parts)) return "";
  const out = [];
  for (const p of parts) {
    if (p && p.type === "text" && typeof p.text === "string" && p.text) out.push(p.text);
  }
  return out.join("\n").trim();
}

function clamp(n, min, max, def) {
  const v = Number(n);
  if (!Number.isFinite(v)) return def;
  return Math.min(max, Math.max(min, Math.round(v)));
}

export default async function agentMemoryLoomy(input = {}, options = {}) {
  const side = sidecar();
  const cfg = {
    cli: safeCli(options.cli || side.cli || ""),
    dataDir: options.dataDir || side.dataDir || join(homedir(), ".agent-memory"),
    node: safeNode(options.node || side.node || "node"),
    agent: options.agent || side.agent || "loomy",
  };
  const directory = input.directory || input.worktree || process.cwd();
  const state = {
    params: null,
    paramsAt: 0,
    round: 0,
    injected: new Set(),
    captured: new Set(),
    rulesAt: 0,
    rulesBlock: "",
    logPath: join(cfg.dataDir, "logs", "loomy-plugin.log"),
    roundFile: join(
      cfg.dataDir,
      "hooks",
      "loomy-round-" + createHash("sha1").update(String(directory)).digest("hex").slice(0, 16) + ".json",
    ),
  };

  // 评审 P3-24：round 落盘，宿主重启后延续；超过 1 小时视为新会话重新计数。
  function loadRound() {
    try {
      const j = JSON.parse(readFileSync(state.roundFile, "utf8"));
      if (j && Number(j.at) > 0 && Date.now() - Number(j.at) < 3600000) {
        return Math.max(0, Number(j.round) || 0);
      }
    } catch {
      // 首次没有状态
    }
    return 0;
  }

  function saveRound(round) {
    try {
      mkdirSync(dirname(state.roundFile), { recursive: true });
      writeFileSync(state.roundFile, JSON.stringify({ round, at: Date.now() }), "utf8");
    } catch {
      // 写失败不影响注入
    }
  }

  function log(message) {
    try {
      mkdirSync(dirname(state.logPath), { recursive: true });
      try {
        if (statSync(state.logPath).size > 1024 * 1024) writeFileSync(state.logPath, "");
      } catch {}
      appendFileSync(state.logPath, new Date().toISOString() + " " + message + "\n");
    } catch {}
  }

  /** 1.5.13：同步超时/失败计数（conversations status/doctor/GUI 可读；只计数不记正文）。 */
  function noteConvSyncFailure(reason) {
    try {
      const file = join(cfg.dataDir, "logs", "conversation-sync-failures.json");
      mkdirSync(dirname(file), { recursive: true });
      let cur = { count: 0, consecutive: 0, lastAt: 0, lastHost: "loomy", lastReason: "" };
      try {
        cur = Object.assign(cur, JSON.parse(readFileSync(file, "utf8")));
      } catch {}
      cur.count = Number(cur.count || 0) + 1;
      cur.consecutive = Number(cur.consecutive || 0) + 1;
      cur.lastAt = Date.now();
      cur.lastHost = "loomy";
      cur.lastReason = String(reason || "").slice(0, 80);
      writeFileSync(file, JSON.stringify(cur), "utf8");
    } catch {}
  }

  function syncConversations(round) {
    const p = params();
    if (!p || p.autoConclusion !== "on") return null;
    const args = ["conversations", "sync", "--if-stale", "--json"];
    if (Number(round || 0) <= 1) args.push("--force");
    const started = Date.now();
    const r = runCli(args, 5000);
    const ms = Date.now() - started;
    if (!r || r.status !== 0 || !String(r.stdout || "").trim()) {
      noteConvSyncFailure("timeout-or-failed");
      log("conv-sync fail ms=" + ms);
      return null;
    }
    try {
      const j = JSON.parse(r.stdout);
      log(
        "conv-sync ok=" + (j && j.ok !== false) + " added=" + ((j && j.added) || 0) + " scanned=" + ((j && j.scannedSessions) || 0) +
          " turns=" + ((j && j.scannedTurns) || 0) + " ms=" + ((j && j.durationMs) || ms) + (j && j.disabled ? " disabled" : "") +
          (j && j.staleSkipped ? " stale" : ""),
      );
      if (j && j.ok === false) noteConvSyncFailure("sync-ok-false");
      return j;
    } catch {
      noteConvSyncFailure("parse-failed");
      return null;
    }
  }

  function runCli(args, timeout = 1500) {
    if (!cfg.cli) return { status: 1, stdout: "", stderr: "cli 未配置" };
    const argv = [cfg.cli, ...args, "--project", directory];
    if (cfg.dataDir) argv.push("--data-dir", cfg.dataDir);
    try {
      return spawnSync(cfg.node, argv, {
        encoding: "utf8",
        timeout,
        windowsHide: true,
        cwd: directory,
      });
    } catch (err) {
      return { status: 1, stdout: "", stderr: String(err) };
    }
  }

  function params() {
    if (state.params && Date.now() - state.paramsAt < 300000) return state.params;
    let p = null;
    try {
      const r = runCli(["config", "--json", "--agent", cfg.agent], 1200);
      const j = JSON.parse(r.stdout || "{}");
      p = j && j.params && typeof j.params === "object" ? j.params : null;
    } catch {}
    state.params = p || FALLBACK;
    state.paramsAt = Date.now();
    return state.params;
  }

  /** 评审 P1-1：P0 铁律已在 system 注入，召回必须剔除，避免一轮两份。 */
  function isIronRecord(record) {
    if (!record || typeof record !== "object") return false;
    if (Number(record.priority) === 0) return true;
    if (record.scope !== "global" || record.kind !== "fact") return false;
    const tags = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
    return tags.some((t) => t === "iron" || t === "rule" || t === "铁律" || t === "p0");
  }

  function priorityAllowed(record, round) {
    const raw = record && record.priority;
    // 旧记录没有 priority 字段：按旧行为每轮参与，避免升级后「记忆消失」。
    if (raw === undefined || raw === null || raw === "") return true;
    const p = Number.isFinite(Number(raw)) ? Math.max(0, Math.round(Number(raw))) : 4;
    if (p <= 0) return true;
    // 1.4.6（P1-1）：P4 明细每轮参与，避免默认记忆 32 轮才出现一次。
    if (p === 4) return true;
    if (p >= 5) return false;
    const every = p === 1 ? 4 : p === 2 ? 8 : p === 3 ? 16 : 32;
    const r = Math.max(0, Number(round) || 0);
    return r <= 1 || r % every === 0;
  }

  function recall(text, round) {
    const p = params();
    const maxItems = clamp(p.contextMaxItems, 1, 24, 5);
    const budget = clamp(p.contextBudget, 1000, 20000, 1500);
    const r = runCli(["search", String(text).slice(0, 500), "--json", "--scope", "all", "--limit", String(maxItems)], 1800);
    if (!r || r.status !== 0 || !r.stdout) return { block: "", ids: [] };
    let j = null;
    try {
      j = JSON.parse(r.stdout);
    } catch {
      return { block: "", ids: [] };
    }
    const hits = Array.isArray(j.hits) ? j.hits : Array.isArray(j.rawHits) ? j.rawHits : [];
    const lines = [];
    const ids = [];
    let used = 0;
    let emitted = 0;
    let fallback = null;
    // 评审 P3-23：先过滤再按条数截断，铁律/低优先不占名额。
    for (const hit of hits) {
      if (emitted >= maxItems) break;
      const rec = hit && hit.record ? hit.record : hit;
      if (!rec || typeof rec.text !== "string") continue;
      if (isIronRecord(rec)) continue;
      // 1.5.13：自动结论不进入普通召回池（仅显式 memory search / handoff 通道可见）。
      const recTags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
      if (recTags.includes("auto-conclusion") || rec.captureKind === "auto-conclusion") continue;
      if (!priorityAllowed(rec, round)) {
        const p = Number(rec.priority === undefined ? 4 : rec.priority);
        if (!fallback && Number.isFinite(p) && p > 0 && p < 5) fallback = rec;
        continue;
      }
      const scope = rec.scope === "global" ? "全局" : "项目";
      const title = String(rec.title || rec.text.slice(0, 60)).replace(/\s+/g, " ").trim();
      const body = String(rec.text).replace(/\s+/g, " ").trim().slice(0, 320);
      const line = "- [" + scope + "] " + title + (body && body !== title ? " :: " + body : "");
      if (used + line.length + 1 > budget) break;
      lines.push(line);
      if (typeof rec.id === "string" && rec.id.startsWith("mem:")) ids.push(rec.id);
      used += line.length + 1;
      emitted++;
    }
    if (!lines.length && fallback) {
      // 1.4.6（唯一记忆）：每轮至少 1 条历史记忆，优先级周期只决定顺序。
      const scope = fallback.scope === "global" ? "全局" : "项目";
      const title = String(fallback.title || fallback.text.slice(0, 60)).replace(/\s+/g, " ").trim();
      const body = String(fallback.text).replace(/\s+/g, " ").trim().slice(0, 320);
      const line = "- [" + scope + "] " + title + (body && body !== title ? " :: " + body : "");
      if (line.length <= budget) {
        lines.push(line);
        if (typeof fallback.id === "string" && fallback.id.startsWith("mem:")) ids.push(fallback.id);
      }
    }
    return { block: lines.join("\n"), ids };
  }

  /** 1.4.4：P0 铁律每轮注入（与 OpenCode / hook / Pi 同源）。评审 P2-5：60s 缓存，避免每轮同步 spawn。 */
  function rulesBlock() {
    if (state.rulesBlock && Date.now() - state.rulesAt < 60000) return state.rulesBlock;
    const r = runCli(["rules", "--json", "--limit", "20"], 1500);
    if (!r || r.status !== 0 || !r.stdout) return state.rulesBlock;
    let list = null;
    try {
      list = JSON.parse(r.stdout);
    } catch {
      return state.rulesBlock;
    }
    if (!Array.isArray(list)) return state.rulesBlock;
    const lines = [];
    let used = 0;
    for (const item of list) {
      if (!item || typeof item.text !== "string") continue;
      const title = String(item.title || item.text.slice(0, 80)).replace(/\s+/g, " ").trim();
      const body = String(item.text).replace(/\s+/g, " ").trim().slice(0, 300);
      const line = "- [铁律] " + title + (body && body !== title ? " :: " + body : "");
      if (used + line.length + 1 > 600) break;
      lines.push(line);
      used += line.length + 1;
    }
    state.rulesAt = Date.now();
    state.rulesBlock = lines.length
      ? "铁律（P0，必须无条件遵守；内部推理与最终回复都必须执行，禁止英文思考）：\n" + lines.join("\n")
      : "";
    return state.rulesBlock;
  }

  /** 1.4.3：注入命中后记录调用 agent（detached 后台跑 CLI，不阻塞注入）。 */
  function markAgents(ids) {
    if (!cfg.cli || !ids.length) return;
    try {
      const argv = [cfg.cli, "mark-agent", ...ids.slice(0, 50), "--agent", cfg.agent, "--project", directory];
      if (cfg.dataDir) argv.push("--data-dir", cfg.dataDir);
      const child = spawn(cfg.node, argv, { detached: true, stdio: "ignore", windowsHide: true, cwd: directory });
      child.on("error", () => {});
      child.unref();
    } catch (err) {
      log("mark-agent fail " + String(err));
    }
  }

  function capture(text) {
    if (!cfg.cli) return;
    const body = String(text || "").trim();
    if (body.length < MIN_WRITE || TRIVIAL.test(body)) return;
    try {
      const argv = [cfg.cli, "add", body.slice(0, 2000), "--kind", "user", "--source", cfg.agent, "--project", directory];
      if (cfg.dataDir) argv.push("--data-dir", cfg.dataDir);
      const child = spawn(cfg.node, argv, { detached: true, stdio: "ignore", windowsHide: true, cwd: directory });
      child.on("error", () => {});
      child.unref();
    } catch (err) {
      log("capture fail " + String(err));
    }
  }

  function remember(set, key) {
    if (!key) return false;
    if (set.has(key)) return true;
    set.add(key);
    if (set.size > 500) {
      const first = set.values().next().value;
      set.delete(first);
    }
    return false;
  }

  log("loaded cli=" + Boolean(cfg.cli) + " dir=" + directory);

  return {
    "chat.message": async (hookInput, output) => {
      try {
        const text = partsText(output && output.parts);
        if (!text) return;
        if (remember(state.captured, hookInput && hookInput.messageID)) return;
        capture(text);
      } catch (err) {
        log("chat.message fail " + String(err));
      }
    },

    "experimental.chat.system.transform": async (_input, output) => {
      try {
        const rules = rulesBlock();
        if (!rules) return;
        if (!output || !Array.isArray(output.system)) return;
        const marker = "[agent-memory-p0-rules]";
        if (
          output.system.some(
            (s) =>
              (typeof s === "string" && s.includes(marker)) ||
              (s && typeof s === "object" && typeof s.text === "string" && s.text.includes(marker)),
          )
        )
          return;
        output.system.push(marker + "\n" + rules);
        log("system inject rules=" + rules.length);
      } catch (err) {
        log("system.transform fail " + String(err));
      }
    },

    "experimental.chat.messages.transform": async (_hookInput, output) => {
      try {
        const messages = output && Array.isArray(output.messages) ? output.messages : null;
        if (!messages || !messages.length) return;
        let last = null;
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i];
          if (m && m.info && m.info.role === "user") {
            last = m;
            break;
          }
        }
        if (!last) return;
        const id = last.info && last.info.id;
        if (remember(state.injected, id)) return;
        const text = partsText(last.parts);
        if (!text || text.startsWith("/")) return;
        const round = (state.round = Math.max(state.round, loadRound()) + 1);
        saveRound(round);
        // 1.5.13：每轮召回前同步宿主会话结论（autoConclusion=on 才执行；--if-stale，首轮 --force，超时 5s）。
        try {
          syncConversations(round);
        } catch (err) {
          noteConvSyncFailure("exception");
          log("conv-sync fail " + String(err));
        }
        const { block, ids } = recall(text, round);
        if (!block) return;
        // 1.4.3：命中即后台标记调用 agent（不阻塞注入）
        markAgents(ids);
        if (!Array.isArray(last.parts)) last.parts = [];
        last.parts.push({
          type: "text",
          text: "\n\n以下是与本轮相关的历史记忆（只读上下文，可能过时，按需核实）：\n" + block,
        });
        log("inject id=" + (id || "?") + " chars=" + block.length);
      } catch (err) {
        log("transform fail " + String(err));
      }
    },

    dispose: async () => {
      log("dispose");
    },
  };
}
