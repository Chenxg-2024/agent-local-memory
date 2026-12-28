// Author: Ansel · Chen
// mermaid-flowchart-standard v4: single source flow.json -> Mermaid topology + node table + exec plan + check report.
// CLI:
//   node check-flowchart.mjs --source flow.json --out <dir> --strict [--base <dir>]
//   node check-flowchart.mjs --source flow.json --verify-out <dir> --strict [--base <dir>]
//   node check-flowchart.mjs --source flow.json --strict [--base <dir>]
//   node check-flowchart.mjs --template
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const NODE_FIELDS = [
  'id', 'kind', 'group', 'name', 'desc',
  'actor', 'role', 'trigger', 'entry', 'inputs', 'hostFallback',
  'anchor', 'command', 'permissions', 'budget', 'idempotency',
  'outputs', 'decision', 'assertions', 'evidence', 'userPrompt',
  'state', 'recovery', 'errors', 'termination',
  'gate', 'tests', 'requirements', 'validation', 'risks', 'scope', 'retention', 'perfBaseline', 'views',
];
export const CORE_FIELDS = ['id', 'kind', 'group', 'name', 'desc', 'actor', 'role', 'views'];
export const OPTIONAL_NODE_FIELDS = ['refs', 'inputSchema', 'outputSchema', 'userQuotes', 'lease', 'stateRef'];

export const NODE_LABELS = {
  id: '节点ID', kind: '节点类型', group: '分组', name: '节点名称', desc: '功能描述',
  actor: '执行者/责任方', role: '角色', trigger: '触发时机', entry: '入口条件', inputs: '输入/前置依赖', hostFallback: '宿主能力/降级',
  anchor: '锚点', command: '命令/工具/参数', permissions: '权限/授权/数据边界', budget: '超时/预算/并发', idempotency: '幂等/锁/去重',
  outputs: '输出/产物路径', decision: '判断条件', assertions: '客观断言/验收标准', evidence: '证据/日志/trace位置', userPrompt: '用户可见提示/文案',
  state: '状态持久化位置', recovery: '恢复点/备份/回滚', errors: '错误码/重试/回退/降级/升级', termination: '终止/取消/完成定义',
  gate: '人工门禁/拍板', tests: '关联测试/验收用例ID', requirements: '关联需求/spec/缺陷', validation: '自动校验', risks: '假设/风险/未决问题', scope: '作用域', retention: '保留参数引用', perfBaseline: '性能基线', views: '用户视图/agent视图',
  refs: '引用文件/测试', inputSchema: '输入契约', outputSchema: '输出契约', userQuotes: '用户原话支持项', lease: '租约/心跳/接管', stateRef: '状态机引用',
};

export const EDGE_FIELDS = ['id', 'from', 'to', 'label', 'type'];
export const EDGE_LABELS = { id: '边ID', from: '起点', to: '终点', label: '条件', type: '类型', condition: '条件表达式', priority: '优先级', timeoutMs: '超时', evidence: '证据' };

const KINDS = new Set(['start', 'end', 'action', 'decision', 'fork', 'join']);
const ROLES = new Set(['user', 'master', 'worker', 'reviewer', 'system']);
const EDGE_TYPES = new Set(['normal', 'error', 'parallel', 'join']);
const JOIN_POLICIES = new Set(['all', 'any', 'quorum']);
const FLOW_STATUS = new Set(['draft', 'review', 'active']);
const REVIEW_STATUS = new Set(['draft', 'review', 'signed']);
const GATE_TYPES = new Set(['none', 'user', 'seven-elements', 'glm-review']);
const ARBITERS = new Set(['master', 'user', 'glm']);

export function canonicalJson(value) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(value));
}
export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function nonEmptyString(v) { return typeof v === 'string' && v.trim().length > 0; }
function nonEmptyStringArray(v) { return Array.isArray(v) && v.length > 0 && v.every(nonEmptyString); }
function stringArray(v) { return Array.isArray(v) && v.every(nonEmptyString); }

function checkString(errors, owner, key, value) {
  if (!nonEmptyString(value)) errors.push(`${owner}.${key} 必须是非空字符串`);
}
function checkStringArray(errors, owner, key, value) {
  if (!nonEmptyStringArray(value)) errors.push(`${owner}.${key} 必须是非空字符串数组`);
}
function checkGate(errors, node) {
  if (!isObject(node.gate)) { errors.push(`节点 ${node.id}.gate 必须是对象 {type,note}`); return; }
  if (!GATE_TYPES.has(node.gate.type)) errors.push(`节点 ${node.id}.gate.type 必须是 none/user/seven-elements/glm-review`);
  checkString(errors, `节点 ${node.id}.gate`, 'note', node.gate.note);
  if (node.gate.type === 'seven-elements') {
    if (!nonEmptyStringArray(node.userQuotes)) errors.push(`节点 ${node.id} gate.type=seven-elements 时必须提供非空 userQuotes 数组`);
  }
}
function checkRetention(errors, retention) {
  if (!isObject(retention)) { errors.push('retention 必须是对象'); return; }
  // T409：保留参数仅支持预设 7/30/90/365、forever、off（confirmedMemory 不允许 off）；hostSession 强制 never。
  const ALLOWED_RETENTION_DAYS = [7, 30, 90, 365];
  // T409 r2 P3-4：未知键与引擎一致报错（UNKNOWN_RETENTION_KEY）。
  const ALLOWED_KEYS = ['goalSupportDays', 'taskEventDays', 'handoffDays', 'rawSnapshotDays', 'auditDays', 'confirmedMemory', 'hostSession'];
  for (const k of Object.keys(retention)) if (!ALLOWED_KEYS.includes(k)) errors.push(`retention 未知键: ${k}`);
  const dayOr = (key, value, allowOff) => {
    if (value === 'forever') return;
    if (allowOff && value === 'off') return;
    if (typeof value === 'number' && Number.isInteger(value) && ALLOWED_RETENTION_DAYS.includes(value)) return;
    errors.push(`retention.${key} 必须是 7/30/90/365、forever${allowOff ? '、off' : ''}`);
  };
  for (const k of ['goalSupportDays', 'taskEventDays', 'handoffDays', 'rawSnapshotDays', 'auditDays']) dayOr(k, retention[k], true);
  dayOr('confirmedMemory', retention.confirmedMemory, false);
  if (retention.hostSession !== 'never') errors.push('retention.hostSession 必须为 never（ALM 只记录，不删除宿主会话）');
}
function checkStateMachines(errors, list) {
  if (!Array.isArray(list)) { errors.push('stateMachines 必须是数组'); return; }
  const seen = new Set();
  list.forEach((sm, i) => {
    const owner = `stateMachines[${i}]`;
    if (!isObject(sm)) { errors.push(`${owner} 必须是对象`); return; }
    checkString(errors, owner, 'id', sm.id);
    if (sm.id && seen.has(sm.id)) errors.push(`stateMachines.id 重复: ${sm.id}`);
    if (sm.id) seen.add(sm.id);
    checkStringArray(errors, owner, 'states', sm.states);
    if (Array.isArray(sm.states) && new Set(sm.states).size !== sm.states.length) errors.push(`${owner}.states 不能重复`);
    if (!nonEmptyString(sm.initial) || !Array.isArray(sm.states) || !sm.states.includes(sm.initial)) errors.push(`${owner}.initial 必须在 states 中`);
    if (!Array.isArray(sm.transitions)) { errors.push(`${owner}.transitions 必须是数组`); return; }
    sm.transitions.forEach((tr, j) => {
      const t = `${owner}.transitions[${j}]`;
      if (!isObject(tr)) { errors.push(`${t} 必须是对象`); return; }
      if (Array.isArray(sm.states) && !sm.states.includes(tr.from)) errors.push(`${t}.from 不在 states 中`);
      if (Array.isArray(sm.states) && !sm.states.includes(tr.to)) errors.push(`${t}.to 不在 states 中`);
      checkString(errors, t, 'event', tr.event);
      checkString(errors, t, 'guard', tr.guard);
    });
  });
}
function checkLease(errors, node, roles) {
  if (!isObject(node.lease)) { errors.push(`节点 ${node.id}.lease 必须是对象 {holder,heartbeatMs,timeoutMs,takeover}`); return; }
  checkString(errors, `节点 ${node.id}.lease`, 'holder', node.lease.holder);
  for (const k of ['heartbeatMs', 'timeoutMs']) {
    if (!Number.isInteger(node.lease[k]) || node.lease[k] <= 0) errors.push(`节点 ${node.id}.lease.${k} 必须是正整数`);
  }
  if (Number.isInteger(node.lease.heartbeatMs) && Number.isInteger(node.lease.timeoutMs) && node.lease.timeoutMs <= node.lease.heartbeatMs) {
    errors.push(`节点 ${node.id}.lease.timeoutMs 必须大于 heartbeatMs`);
  }
  checkString(errors, `节点 ${node.id}.lease`, 'takeover', node.lease.takeover);
  if (roles && Array.isArray(roles.workers) && nonEmptyString(node.lease.holder) && !roles.workers.includes(node.lease.holder)) {
    errors.push(`节点 ${node.id}.lease.holder 不在 roles.workers: ${node.lease.holder}`);
  }
}
function checkRefs(errors, node, baseDir) {
  if (node.refs === undefined) return;
  if (!isObject(node.refs)) { errors.push(`节点 ${node.id} refs 必须是对象`); return; }
  for (const k of ['files', 'tests']) {
    if (node.refs[k] === undefined) continue;
    if (!stringArray(node.refs[k])) { errors.push(`节点 ${node.id} refs.${k} 必须是字符串数组`); continue; }
    if (!baseDir) continue;
    const base = path.resolve(baseDir);
    for (const rel of node.refs[k]) {
      const abs = path.resolve(base, rel);
      const relative = path.relative(base, abs);
      if (relative === '..' || relative.startsWith('..' + path.sep)) errors.push(`节点 ${node.id} refs.${k} 越出 base: ${rel}`);
      else if (!fs.existsSync(abs)) errors.push(`节点 ${node.id} refs.${k} 文件不存在: ${rel}`);
    }
  }
}

export function validateFlow(flow, options = {}) {
  const errors = [];
  const warnings = [];
  const baseDir = options.baseDir || '';
  const strict = options.strict === true;

  if (!isObject(flow)) return { ok: false, errors: ['flow.json 根必须是对象'], warnings };
  if (flow.schema !== 4) errors.push('schema 必须为 4');
  for (const k of ['flowId', 'name', 'version', 'owner', 'purpose', 'scope', 'nonGoals', 'entry']) checkString(errors, 'flow', k, flow[k]);
  if (nonEmptyString(flow.flowId) && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,32}$/.test(flow.flowId)) errors.push('flow.flowId 格式非法');
  if (!FLOW_STATUS.has(flow.status)) errors.push('flow.status 必须是 draft/review/active');
  if (!isObject(flow.roles)) errors.push('roles 必须是对象');
  else {
    for (const k of ['user', 'master', 'reviewer']) checkString(errors, 'roles', k, flow.roles[k]);
    if (!Array.isArray(flow.roles.workers) || !flow.roles.workers.every(nonEmptyString)) errors.push('roles.workers 必须是字符串数组');
  }
  if (!isObject(flow.groups) || !Object.keys(flow.groups).length) errors.push('groups 必须是非空对象');
  else for (const [k, v] of Object.entries(flow.groups)) if (!nonEmptyString(k) || !nonEmptyString(v)) errors.push('groups 的键/值必须是非空字符串');

  checkStringArray(errors, 'flow', 'externalSystems', flow.externalSystems);
  checkStringArray(errors, 'flow', 'exits', flow.exits);
  checkStringArray(errors, 'flow', 'specTasksTests', flow.specTasksTests);
  if (!Array.isArray(flow.changeLog) || !flow.changeLog.length) errors.push('flow.changeLog 必须是非空数组');
  else flow.changeLog.forEach((c, i) => {
    if (!isObject(c)) { errors.push(`flow.changeLog[${i}] 必须是对象`); return; }
    for (const k of ['version', 'date', 'note']) checkString(errors, `flow.changeLog[${i}]`, k, c[k]);
    if (nonEmptyString(c.date) && !/^\d{4}-\d{2}-\d{2}$/.test(c.date)) errors.push(`flow.changeLog[${i}].date 必须是 YYYY-MM-DD`);
  });
  if (!isObject(flow.review)) errors.push('review 必须是对象');
  else {
    if (!REVIEW_STATUS.has(flow.review.status)) errors.push('review.status 必须是 draft/review/signed');
    if (!Array.isArray(flow.review.reviewers) || !flow.review.reviewers.every(nonEmptyString)) errors.push('review.reviewers 必须是字符串数组');
    if (flow.review.signoff !== undefined && typeof flow.review.signoff !== 'string') errors.push('review.signoff 必须是字符串');
    if ((flow.status === 'active' || flow.review.status === 'signed') && !nonEmptyString(flow.review.signoff)) errors.push('flow.status=active 或 review.status=signed 时必须提供非空 review.signoff');
  }
  checkRetention(errors, flow.retention);
  checkStateMachines(errors, flow.stateMachines);
  if (!Array.isArray(flow.parallel)) errors.push('parallel 必须是数组');
  if (!Array.isArray(flow.nodes) || !flow.nodes.length) errors.push('nodes 必须是非空数组');
  if (!Array.isArray(flow.edges) || !flow.edges.length) errors.push('edges 必须是非空数组');

  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const nodeMap = new Map();
  const internalIds = new Set();
  const stateMachineMap = new Map((Array.isArray(flow.stateMachines) ? flow.stateMachines : []).map((sm) => [sm && sm.id, sm]));
  nodes.forEach((n, i) => {
    const owner = `nodes[${i}]`;
    if (!isObject(n)) { errors.push(`${owner} 必须是对象`); return; }
    if (!nonEmptyString(n.id)) { errors.push(`${owner}.id 必须是非空字符串`); return; }
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,32}$/.test(n.id)) errors.push(`节点 ID 格式非法: ${n.id}`);
    if (nodeMap.has(n.id)) errors.push(`节点 ID 重复: ${n.id}`);
    nodeMap.set(n.id, n);
    const internal = n.id.replace(/[^A-Za-z0-9]/g, '');
    if (!internal || internalIds.has(internal)) errors.push(`节点内部 ID 冲突: ${n.id}`);
    internalIds.add(internal);
    if (!KINDS.has(n.kind)) errors.push(`节点 ${n.id} kind 非法: ${n.kind}`);
    if (!ROLES.has(n.role)) errors.push(`节点 ${n.id} role 非法: ${n.role}`);
    if (flow.groups && !Object.prototype.hasOwnProperty.call(flow.groups, n.group)) errors.push(`节点 ${n.id} group 不在 groups: ${n.group}`);
    const isTerminal = n.kind === 'start' || n.kind === 'end';
    const required = isTerminal ? CORE_FIELDS : NODE_FIELDS;
    for (const f of required) {
      if (f === 'inputs' || f === 'outputs' || f === 'assertions' || f === 'evidence' || f === 'tests' || f === 'requirements' || f === 'risks') checkStringArray(errors, `节点 ${n.id}`, f, n[f]);
      else if (f === 'gate') checkGate(errors, n);
      else if (f === 'views') {
        if (!isObject(n.views)) errors.push(`节点 ${n.id}.views 必须是对象`);
        else {
          checkString(errors, `节点 ${n.id}.views`, 'user', n.views.user);
          checkString(errors, `节点 ${n.id}.views`, 'agent', n.views.agent);
          if (nonEmptyString(n.views.agent) && !viewsAgentPointsTo(n.views.agent, n.id)) errors.push(`节点 ${n.id}.views.agent 必须以 #${n.id} 精确指向该节点`);
        }
      } else if (f === 'id') { /* checked */ }
      else if (f === 'kind' || f === 'role' || f === 'group') { /* checked */ }
      else checkString(errors, `节点 ${n.id}`, f, n[f]);
    }
    if (!isTerminal) {
      if (!nonEmptyString(n.retention) || (n.retention !== '无' && !Object.prototype.hasOwnProperty.call(flow.retention || {}, n.retention))) errors.push(`节点 ${n.id}.retention 必须是“无”或 flow.retention 的键名`);
    }
    if (nameLength(n.name)) errors.push(`节点 ${n.id}.name 不能超过 80 字符`);
    if (n.gate !== undefined && isTerminal) checkGate(errors, n);
    if (n.views && isObject(n.views)) {
      if (nonEmptyString(n.views.agent) && !viewsAgentPointsTo(n.views.agent, n.id)) errors.push(`节点 ${n.id}.views.agent 必须以 #${n.id} 精确指向该节点`);
    }
    if (n.retention !== undefined && isTerminal && (!nonEmptyString(n.retention) || (n.retention !== '无' && !Object.prototype.hasOwnProperty.call(flow.retention || {}, n.retention)))) errors.push(`节点 ${n.id}.retention 必须是“无”或 flow.retention 的键名`);
    if (n.lease !== undefined) checkLease(errors, n, flow.roles);
    if (n.userQuotes !== undefined && !stringArray(n.userQuotes)) errors.push(`节点 ${n.id}.userQuotes 必须是字符串数组`);
    for (const f of OPTIONAL_NODE_FIELDS) {
      if (n[f] !== undefined && f !== 'refs' && f !== 'lease' && f !== 'stateRef' && f !== 'userQuotes') checkString(errors, `节点 ${n.id}`, f, n[f]);
    }
    const needStateRef = stateMachineMap.size > 0;
    if (needStateRef || n.stateRef !== undefined) {
      if (!isObject(n.stateRef)) errors.push(`节点 ${n.id}.stateRef 必须是对象 {machine,state}（存在 stateMachines 时必填）`);
      else {
        checkString(errors, `节点 ${n.id}.stateRef`, 'machine', n.stateRef.machine);
        checkString(errors, `节点 ${n.id}.stateRef`, 'state', n.stateRef.state);
        const sm = stateMachineMap.get(n.stateRef.machine);
        if (!sm) errors.push(`节点 ${n.id}.stateRef.machine 未找到: ${n.stateRef.machine}`);
        else if (Array.isArray(sm.states) && !sm.states.includes(n.stateRef.state)) errors.push(`节点 ${n.id}.stateRef.state 不在状态机 ${sm.id} 中`);
      }
    }
    checkRefs(errors, n, baseDir);
  });
  const usedGroups = new Set(nodes.filter(isObject).map((n) => n.group));
  if (isObject(flow.groups)) for (const g of Object.keys(flow.groups)) if (!usedGroups.has(g)) warnings.push(`groups.${g} 没有被任何节点使用`);

  const edgeMap = new Map();
  edges.forEach((e, i) => {
    const owner = `edges[${i}]`;
    if (!isObject(e)) { errors.push(`${owner} 必须是对象`); return; }
    for (const f of EDGE_FIELDS) checkString(errors, owner, f, e[f]);
    if (e.id && edgeMap.has(e.id)) errors.push(`边 ID 重复: ${e.id}`);
    if (e.id) edgeMap.set(e.id, e);
    if (!EDGE_TYPES.has(e.type)) errors.push(`边 ${e.id || i} type 非法: ${e.type}`);
    if (!nodeMap.has(e.from)) errors.push(`边 ${e.id || i} from 不存在: ${e.from}`);
    if (!nodeMap.has(e.to)) errors.push(`边 ${e.id || i} to 不存在: ${e.to}`);
    if (e.condition !== undefined && typeof e.condition !== 'string') errors.push(`边 ${e.id || i} condition 必须是字符串`);
    if (e.priority !== undefined && (typeof e.priority !== 'number' || !Number.isFinite(e.priority))) errors.push(`边 ${e.id || i} priority 必须是数字`);
    if (e.timeoutMs !== undefined && (!Number.isInteger(e.timeoutMs) || e.timeoutMs <= 0)) errors.push(`边 ${e.id || i} timeoutMs 必须是正整数`);
    if (e.evidence !== undefined && typeof e.evidence !== 'string') errors.push(`边 ${e.id || i} evidence 必须是字符串`);
  });

  const outgoing = new Map();
  const incoming = new Map();
  for (const id of nodeMap.keys()) { outgoing.set(id, []); incoming.set(id, []); }
  for (const e of edges) if (nodeMap.has(e.from) && nodeMap.has(e.to)) { outgoing.get(e.from).push(e); incoming.get(e.to).push(e); }
  const entryExists = nodeMap.has(flow.entry);
  if (!entryExists) errors.push(`entry 引用不存在节点: ${flow.entry}`);
  const entryNode = nodeMap.get(flow.entry);
  if (entryNode && entryNode.kind !== 'start') errors.push('entry 必须是 kind=start 的节点');
  if (Array.isArray(flow.exits)) {
    for (const x of flow.exits) {
      const n = nodeMap.get(x);
      if (!n) errors.push(`exits 引用不存在节点: ${x}`);
      else if (n.kind !== 'end') errors.push(`exit 节点必须是 kind=end: ${x}`);
    }
  }
  for (const [id, n] of nodeMap) {
    const outs = outgoing.get(id) || [];
    const ins = incoming.get(id) || [];
    if (n.kind === 'start' && ins.length) errors.push(`开始节点 ${id} 不能有入边`);
    if (n.kind === 'end') { if (outs.length) errors.push(`结束节点 ${id} 不能有出边`); }
    else if (outs.length === 0) errors.push(`非终态节点 ${id} 至少需要一条出边`);
    if (n.kind === 'decision') {
      if (outs.length < 2) errors.push(`判断节点 ${id} 至少需要两条出边`);
      const labels = outs.map((e) => String(e.label || '').trim()).filter(Boolean);
      if (labels.length < 2 || new Set(labels).size < 2) errors.push(`判断节点 ${id} 至少需要两条不同标签的出边`);
    }
  }
  if (entryExists) {
    const reachable = new Set();
    const stack = [flow.entry];
    while (stack.length) { const cur = stack.pop(); if (reachable.has(cur)) continue; reachable.add(cur); for (const e of outgoing.get(cur) || []) stack.push(e.to); }
    for (const id of nodeMap.keys()) if (!reachable.has(id)) errors.push(`节点从 entry 不可达: ${id}`);
  }
  const exits = (Array.isArray(flow.exits) ? flow.exits : []).filter((x) => nodeMap.has(x));
  if (exits.length) {
    const canReach = new Set(exits);
    const rev = new Map();
    for (const id of nodeMap.keys()) rev.set(id, []);
    for (const e of edges) if (nodeMap.has(e.from) && nodeMap.has(e.to)) rev.get(e.to).push(e.from);
    const q = [...canReach];
    while (q.length) { const cur = q.pop(); for (const prev of rev.get(cur) || []) if (!canReach.has(prev)) { canReach.add(prev); q.push(prev); } }
    for (const id of nodeMap.keys()) if (!canReach.has(id)) errors.push(`节点无法到达任何 exit: ${id}`);
  }

  const parallel = Array.isArray(flow.parallel) ? flow.parallel : [];
  const pSeen = new Set();
  const usedFork = new Set();
  const usedJoin = new Set();
  const usedBranch = new Set();
  // T407 前置（GLM T406 r2 P3-1）：全图并行分支归属（branchId → parallel 索引），用于跨域间接串联检查。
  const allBranchOwners = new Map();
  parallel.forEach((p, idx) => {
    if (!isObject(p) || !Array.isArray(p.branches)) return;
    for (const b of p.branches) if (nonEmptyString(b) && !allBranchOwners.has(b)) allBranchOwners.set(b, idx);
  });
  parallel.forEach((p, i) => {
    const owner = `parallel[${i}]`;
    if (!isObject(p)) { errors.push(`${owner} 必须是对象`); return; }
    checkString(errors, owner, 'id', p.id);
    if (p.id && pSeen.has(p.id)) errors.push(`parallel.id 重复: ${p.id}`);
    if (p.id) pSeen.add(p.id);
    const fork = nodeMap.get(p.forkNode);
    const join = nodeMap.get(p.joinNode);
    if (!fork || fork.kind !== 'fork') errors.push(`${owner}.forkNode 必须是 fork 节点`);
    if (!join || join.kind !== 'join') errors.push(`${owner}.joinNode 必须是 join 节点`);
    if (nonEmptyString(p.forkNode)) {
      if (usedFork.has(p.forkNode)) errors.push(`${owner}.forkNode 被多个并行定义共用: ${p.forkNode}`);
      usedFork.add(p.forkNode);
      if ((outgoing.get(p.forkNode) || []).length < 2) errors.push(`${owner}.forkNode 至少需要两条出边`);
    }
    if (nonEmptyString(p.joinNode)) {
      if (usedJoin.has(p.joinNode)) errors.push(`${owner}.joinNode 被多个并行定义共用: ${p.joinNode}`);
      usedJoin.add(p.joinNode);
      if ((incoming.get(p.joinNode) || []).length < 2) errors.push(`${owner}.joinNode 至少需要两条入边`);
    }
    const branches = Array.isArray(p.branches) ? p.branches : [];
    if (!nonEmptyStringArray(branches) || branches.length < 2) errors.push(`${owner}.branches 至少两个节点`);
    if (new Set(branches).size !== branches.length) errors.push(`${owner}.branches 不能重复`);
    if (!JOIN_POLICIES.has(p.policy)) errors.push(`${owner}.policy 必须是 all/any/quorum`);
    if (p.policy === 'quorum' && (!Number.isInteger(p.quorum) || p.quorum < 1 || p.quorum > branches.length)) errors.push(`${owner}.quorum 必须是 1..branches.length 的整数`);
    if (p.quorum !== undefined && p.quorum !== null && (!Number.isInteger(p.quorum) || p.quorum < 1)) errors.push(`${owner}.quorum 必须是正整数或 null`);
    if (p.policy !== 'quorum' && p.quorum !== undefined && p.quorum !== null) warnings.push(`${owner}.policy=${p.policy} 时 quorum 应省略或为 null`);
    checkString(errors, owner, 'onPartialFailure', p.onPartialFailure);
    if (typeof p.cancelSiblings !== 'boolean') errors.push(`${owner}.cancelSiblings 必须是布尔值`);
    if (!isObject(p.arbitration)) errors.push(`${owner}.arbitration 必须是对象 {arbiter,escalation}`);
    else {
      if (!ARBITERS.has(p.arbitration.arbiter)) errors.push(`${owner}.arbitration.arbiter 必须是 master/user/glm`);
      checkString(errors, `${owner}.arbitration`, 'escalation', p.arbitration.escalation);
    }
    for (const b of branches) {
      if (usedBranch.has(b)) errors.push(`${owner}.branches 分支节点被多个并行定义共用: ${b}`);
      usedBranch.add(b);
      const bn = nodeMap.get(b);
      if (!bn) { errors.push(`${owner}.branches 引用不存在节点: ${b}`); continue; }
      if (bn.role !== 'worker') errors.push(`${owner}.branches 节点必须 role=worker: ${b}`);
      if (!bn.lease) errors.push(`${owner}.branches 节点必须提供 lease: ${b}`);
    }
    const canFrom = (startId, targetId) => {
      if (!nodeMap.has(startId) || !nodeMap.has(targetId)) return false;
      const seen = new Set(); const st = [startId];
      while (st.length) { const cur = st.pop(); if (cur === targetId) return true; if (seen.has(cur)) continue; seen.add(cur); for (const e of outgoing.get(cur) || []) st.push(e.to); }
      return false;
    };
    if (fork && join) {
      const branchSet = new Set(branches);
      for (const b of branches) {
        if (nodeMap.has(b)) {
          if (!canFrom(fork.id, b)) errors.push(`${owner} fork 到分支不可达: ${b}`);
          if (!canFrom(b, join.id)) errors.push(`${owner} 分支到 join 不可达: ${b}`);
        }
      }
      // 边级边界：fork 的每条出边必须落在 branches；join 的每条入边必须来自 branches。
      for (const e of outgoing.get(fork.id) || []) {
        if (!branchSet.has(e.to)) errors.push(`${owner} fork 出边终点不在 branches: ${e.to}（边 ${e.id}）`);
      }
      for (const e of incoming.get(join.id) || []) {
        if (!branchSet.has(e.from)) errors.push(`${owner} join 入边起点不在 branches: ${e.from}（边 ${e.id}）`);
      }
      // 分支不得绕过 join 直接到达任何 exit。
      const exitSet = new Set((Array.isArray(flow.exits) ? flow.exits : []).filter((x) => nodeMap.has(x)));
      const canReachExitAvoiding = (startId, avoidId) => {
        if (!nodeMap.has(startId)) return false;
        const seen = new Set(); const st = [startId];
        while (st.length) {
          const cur = st.pop();
          if (cur === avoidId) continue;
          if (exitSet.has(cur)) return true;
          if (seen.has(cur)) continue;
          seen.add(cur);
          for (const e of outgoing.get(cur) || []) st.push(e.to);
        }
        return false;
      };
      for (const b of branches) {
        if (nodeMap.has(b) && canReachExitAvoiding(b, join.id)) errors.push(`${owner} 分支可不经 join 到达 exit: ${b}`);
      }
      // T406/T407 前置：分支不得串联/不得跨域串联——分支间不得有直接边，也不得经其它节点（避开 join 汇合点）到达其它分支。
      // r2 P2-1：BFS 先跳过已访问节点（含起点自身）再判分支，避免回环回到起点时提前返回漏检；T407 前置：收集全部可达分支（多路径全报），并识别到达其它 parallel 分支的跨域串联；直接边已报目标不重复报间接。
      const indirectBranchReaches = (startId) => {
        const hits = new Set();
        if (!nodeMap.has(startId)) return hits;
        const seen = new Set();
        const queue = [];
        for (const e of outgoing.get(startId) || []) {
          if (e.to === join.id) continue;
          queue.push(e.to);
        }
        while (queue.length) {
          const cur = queue.shift();
          if (cur === join.id) continue;
          if (cur === startId || seen.has(cur)) continue;
          seen.add(cur);
          if (allBranchOwners.has(cur)) { hits.add(cur); continue; }
          for (const e of outgoing.get(cur) || []) {
            if (e.to !== join.id) queue.push(e.to);
          }
        }
        return hits;
      };
      for (const b of branches) {
        const directTargets = new Set();
        for (const e of outgoing.get(b) || []) {
          if (branchSet.has(e.to)) { directTargets.add(e.to); errors.push(`${owner} 分支不得串联（分支到分支直接边）: ${b} -> ${e.to}（边 ${e.id}）`); }
        }
        const hits = indirectBranchReaches(b);
        for (const target of hits) {
          if (target === b) continue;
          if (branchSet.has(target)) {
            if (!directTargets.has(target)) errors.push(`${owner} 分支不得串联（分支经其它节点到达另一分支，避开 join）: ${b} -> ${target}`);
          } else if (allBranchOwners.has(target) && allBranchOwners.get(target) !== i) {
            errors.push(`${owner} 分支不得跨域串联（分支经其它节点到达其它 parallel 的分支，避开 join）: ${b} -> ${target}（parallel[${allBranchOwners.get(target)}]）`);
          }
        }
      }
    }
    if (Array.isArray(flow.roles && flow.roles.workers) && branches.some((b) => nodeMap.get(b) && nodeMap.get(b).role === 'worker') && flow.roles.workers.length < 2) warnings.push('存在并行定义，但 roles.workers 少于 2 个，请确认是否刻意单 worker');
  });
  const forks = new Set(parallel.filter((p) => isObject(p)).map((p) => p.forkNode).filter(Boolean));
  const joins = new Set(parallel.filter((p) => isObject(p)).map((p) => p.joinNode).filter(Boolean));
  for (const [id, n] of nodeMap) {
    if (n.kind === 'fork' && !forks.has(id)) errors.push(`fork 节点未被任何 parallel[] 引用: ${id}`);
    if (n.kind === 'join' && !joins.has(id)) errors.push(`join 节点未被任何 parallel[] 引用: ${id}`);
  }

  if (strict && warnings.length) {
    for (const w of warnings) errors.push(`strict: ${w}`);
  }
  return { ok: errors.length === 0, errors, warnings };
}
function nameLength(name) { return typeof name === 'string' && name.length > 80; }
function viewsAgentPointsTo(value, id) {
  const suffix = '#' + id;
  return typeof value === 'string' && value.endsWith(suffix) && value.length >= suffix.length;
}

function escapeLabel(s) {
  return String(s == null ? '' : s)
    .replace(/\r?\n/g, ' ')
    .replace(/\\/g, '＼')
    .replace(/"/g, '＂')
    .replace(/\|/g, '¦')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/#/g, '＃')
    .replace(/;/g, '；')
    .replace(/\s+/g, ' ')
    .trim();
}
function mermaidNodeId(id) { return 'n_' + String(id).replace(/[^A-Za-z0-9]/g, ''); }
function mdCell(v) {
  const s = Array.isArray(v) ? v.join('<br>') : (v && typeof v === 'object' ? JSON.stringify(v) : String(v == null ? '' : v));
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}
function displayValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if ('type' in v && 'note' in v) return `${v.type}（${v.note}）`;
    if ('machine' in v && 'state' in v) return `${v.machine} → ${v.state}`;
    if ('holder' in v) return `${v.holder}；心跳 ${v.heartbeatMs}ms；超时 ${v.timeoutMs}ms；接管 ${v.takeover}`;
    if ('arbiter' in v) return `${v.arbiter}；升级：${v.escalation}`;
  }
  return Array.isArray(v) ? v.join('；') : (v && typeof v === 'object' ? JSON.stringify(v) : String(v == null ? '' : v));
}

export function buildPlan(flow) {
  const nodes = flow.nodes || [];
  const edges = flow.edges || [];
  const next = {};
  for (const n of nodes) next[n.id] = [];
  for (const e of edges) {
    if (!next[e.from]) next[e.from] = [];
    next[e.from].push({ edgeId: e.id, to: e.to, label: e.label, type: e.type, condition: e.condition, priority: e.priority });
  }
  return { start: flow.entry, next, terminal: flow.exits || [] };
}

export function generateArtifacts(flow) {
  const sourceSha = sha256(canonicalJson(flow));
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];

  const mermaidLines = [
    `%% generated from flow.json by mermaid-flowchart-standard v4; do not edit; sourceSha256=${sourceSha}`,
    'flowchart TD',
  ];
  const groupKeys = Object.keys(flow.groups || {});
  groupKeys.forEach((g, gi) => {
    const gid = `sg_${gi + 1}`;
    mermaidLines.push(`  subgraph ${gid}["${escapeLabel(flow.groups[g])}"]`);
    nodes.filter((n) => n.group === g).forEach((n) => {
      const nid = mermaidNodeId(n.id);
      const label = escapeLabel(`${n.id} ${n.name}`);
      if (n.kind === 'start' || n.kind === 'end') mermaidLines.push(`    ${nid}(["${label}"])`);
      else if (n.kind === 'decision') mermaidLines.push(`    ${nid}{"${label}"}`);
      else if (n.kind === 'fork' || n.kind === 'join') mermaidLines.push(`    ${nid}{{"${label}"}}`);
      else mermaidLines.push(`    ${nid}["${label}"]`);
    });
    mermaidLines.push('  end');
  });
  edges.forEach((e) => {
    const arrow = e.type === 'error' ? '-.->' : (e.type === 'parallel' || e.type === 'join' ? '==>' : '-->');
    mermaidLines.push(`  ${mermaidNodeId(e.from)} ${arrow}|"${escapeLabel(e.label)}"| ${mermaidNodeId(e.to)}`);
  });
  const mermaid = mermaidLines.join('\n') + '\n';

  const lines = [];
  lines.push(`# 流程图节点表：${flow.name}`);
  lines.push('');
  lines.push(`<!-- generated from flow.json by mermaid-flowchart-standard v4; do not edit; sourceSha256=${sourceSha} -->`);
  lines.push('');
  lines.push('## 节点总表');
  lines.push('');
  lines.push('| 节点ID | 类型 | 分组 | 名称 | 功能描述 | 执行者/角色 | 锚点 | 命令 | 断言 | 证据 | 失败/错误 | 测试 | 作用域 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  nodes.forEach((n) => {
    lines.push('| ' + [n.id, n.kind, n.group, n.name, n.desc, `${n.actor}/${n.role}`, n.anchor, n.command, n.assertions, n.evidence, n.errors, n.tests, n.scope].map(mdCell).join(' | ') + ' |');
  });
  lines.push('');
  lines.push('## 边表');
  lines.push('');
  lines.push('| 边ID | 起点 | 终点 | 条件 | 类型 | 条件表达式 | 优先级 | 超时 | 证据 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  edges.forEach((e) => {
    lines.push('| ' + [e.id, e.from, e.to, e.label, e.type, e.condition, e.priority, e.timeoutMs, e.evidence].map(mdCell).join(' | ') + ' |');
  });
  lines.push('');
  lines.push('## 并行定义');
  lines.push('');
  if (!Array.isArray(flow.parallel) || !flow.parallel.length) lines.push('- 无');
  else {
    lines.push('| ID | fork | join | 分支 | 策略 | quorum | 部分失败 | 取消兄弟分支 | 仲裁 |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    flow.parallel.forEach((p) => lines.push('| ' + [p.id, p.forkNode, p.joinNode, p.branches, p.policy, p.quorum, p.onPartialFailure, p.cancelSiblings, displayValue(p.arbitration)].map(mdCell).join(' | ') + ' |'));
  }
  lines.push('');
  lines.push('## 状态机');
  lines.push('');
  if (!Array.isArray(flow.stateMachines) || !flow.stateMachines.length) lines.push('- 无');
  else {
    flow.stateMachines.forEach((sm) => {
      lines.push(`### ${sm.id}`);
      lines.push(`- 初始状态：${sm.initial}`);
      lines.push(`- 状态：${(sm.states || []).join('、')}`);
      lines.push('| 从 | 事件 | 守卫 | 到 |');
      lines.push('|---|---|---|---|');
      (sm.transitions || []).forEach((tr) => lines.push(`| ${mdCell(tr.from)} | ${mdCell(tr.event)} | ${mdCell(tr.guard)} | ${mdCell(tr.to)} |`));
      lines.push('');
    });
  }
  lines.push('');
  lines.push('## 执行计划（派生）');
  lines.push('');
  const plan = buildPlan(flow);
  lines.push(`- start：${plan.start}`);
  lines.push(`- terminal：${plan.terminal.join('、')}`);
  lines.push('- 执行规则：从 start 开始，按当前节点查 next 选边；禁止按任何遍历顺序施工；并行/汇合语义见 parallel[]。');
  lines.push('- next：');
  for (const [id, list] of Object.entries(plan.next)) {
    if (!list.length) continue;
    lines.push(`  - ${id} → ${list.map((e) => `${e.edgeId}:${e.to}（${e.label}/${e.type}）`).join('；')}`);
  }
  lines.push('');
  lines.push('## 保留参数（ALM 只记录，hostSession 不删除宿主会话）');
  lines.push('');
  lines.push('| 参数 | 值 |');
  lines.push('|---|---|');
  Object.entries(flow.retention || {}).forEach(([k, v]) => lines.push(`| ${mdCell(k)} | ${mdCell(v)} |`));
  lines.push('');
  lines.push('## 完整节点字段');
  lines.push('');
  nodes.forEach((n) => {
    lines.push(`### ${n.id} ${n.name}`);
    for (const f of [...NODE_FIELDS, ...OPTIONAL_NODE_FIELDS]) {
      if (n[f] === undefined) continue;
      const val = f === 'views' && isObject(n.views) ? `用户：${n.views.user}；agent：${n.views.agent}` : displayValue(n[f]);
      lines.push(`- ${NODE_LABELS[f] || f}：${val}`);
    }
    lines.push('');
  });
  const nodeTable = lines.join('\n');

  const exec = {
    schema: 4,
    sourceSha256: sourceSha,
    generatedBy: 'mermaid-flowchart-standard-v4',
    plan,
    flow: {
      flowId: flow.flowId, name: flow.name, version: flow.version, status: flow.status, owner: flow.owner,
      purpose: flow.purpose, scope: flow.scope, nonGoals: flow.nonGoals, entry: flow.entry, exits: flow.exits,
      roles: flow.roles, groups: flow.groups, externalSystems: flow.externalSystems, specTasksTests: flow.specTasksTests,
      changeLog: flow.changeLog, review: flow.review, retention: flow.retention,
    },
    nodes: flow.nodes, edges: flow.edges, parallel: flow.parallel, stateMachines: flow.stateMachines,
  };
  const execJson = JSON.stringify(exec, null, 2) + '\n';
  return { sourceSha256: sourceSha, mermaid, nodeTable, execJson, plan };
}

function loadJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function parseArgs(argv) {
  const args = { source: '', out: '', verifyOut: '', strict: false, base: '', template: false, help: false, missing: '' };
  const take = (i, opt) => {
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) { args.missing = `${opt} 缺少值`; return ''; }
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source') { args.source = take(i, a); if (!args.missing) i++; }
    else if (a === '--out') { args.out = take(i, a); if (!args.missing) i++; }
    else if (a === '--verify-out') { args.verifyOut = take(i, a); if (!args.missing) i++; }
    else if (a === '--base') { args.base = take(i, a); if (!args.missing) i++; }
    else if (a === '--strict') args.strict = true;
    else if (a === '--template') args.template = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else args.unknown = a;
  }
  return args;
}

function stripBom(s) {
  return s.length && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
function normText(s) {
  return stripBom(String(s == null ? '' : s)).replace(/\r\n/g, '\n');
}
function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.template) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    try { process.stdout.write(fs.readFileSync(path.join(here, '..', 'template.md'), 'utf8')); return 0; }
    catch (e) { console.log('FAIL 读取 template.md 失败: ' + (e && e.message)); return 1; }
  }
  if (args.help || args.unknown || args.missing) {
    console.log(args.missing ? `FAIL ${args.missing}` : (args.unknown ? `FAIL unknown option: ${args.unknown}` : '用法：node check-flowchart.mjs --source flow.json [--out <dir> | --verify-out <dir>] [--base <dir>] [--strict] | --template'));
    return (args.unknown || args.missing) ? 2 : 0;
  }
  if (args.out && args.verifyOut) { console.log('FAIL --out 与 --verify-out 不能同时使用'); return 2; }
  if (!args.source) { console.log('FAIL 缺少 --source flow.json'); return 2; }
  let flow;
  try { flow = loadJson(args.source); } catch (e) { console.log(JSON.stringify({ ok: false, errors: ['读取/解析源失败: ' + (e && e.message)], warnings: [] }, null, 2)); return 1; }
  const v = validateFlow(flow, { baseDir: args.base, strict: args.strict });
  const report = {
    ok: v.ok, errors: v.errors, warnings: v.warnings, flowId: flow.flowId,
    counts: { nodes: Array.isArray(flow.nodes) ? flow.nodes.length : 0, edges: Array.isArray(flow.edges) ? flow.edges.length : 0, parallel: Array.isArray(flow.parallel) ? flow.parallel.length : 0, stateMachines: Array.isArray(flow.stateMachines) ? flow.stateMachines.length : 0 },
    generated: ['flow.mmd', 'flow.nodes.md', 'flow.exec.json', 'flow.check.json'],
  };
  if (!v.ok) { console.log(JSON.stringify(report, null, 2)); return 1; }
  const artifacts = generateArtifacts(flow);
  report.sourceSha256 = artifacts.sourceSha256;
  const expected = {
    'flow.mmd': artifacts.mermaid,
    'flow.nodes.md': artifacts.nodeTable,
    'flow.exec.json': artifacts.execJson,
    'flow.check.json': JSON.stringify(report, null, 2) + '\n',
  };
  if (args.verifyOut) {
    const dir = path.resolve(args.verifyOut);
    const mismatches = [];
    for (const [name, text] of Object.entries(expected)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) { mismatches.push(`${name}: 缺失`); continue; }
      const got = fs.readFileSync(file, 'utf8');
      if (normText(got) !== normText(text)) mismatches.push(`${name}: 与 flow.json 生成结果不一致（疑似手改或过期）`);
    }
    report.verifyOut = { ok: mismatches.length === 0, mismatches };
    if (mismatches.length) { report.ok = false; report.errors = mismatches; console.log(JSON.stringify(report, null, 2)); return 1; }
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  if (args.out) {
    const out = path.resolve(args.out);
    fs.mkdirSync(out, { recursive: true });
    for (const [name, text] of Object.entries(expected)) fs.writeFileSync(path.join(out, name), text, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

function realPath(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}
export function isMainPath(argv1, metaUrl) {
  if (!argv1) return false;
  const a = realPath(argv1);
  const b = realPath(fileURLToPath(metaUrl));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
if (isMainPath(process.argv[1], import.meta.url)) process.exit(main());
