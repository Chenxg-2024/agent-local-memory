// Author: Ansel · Chen
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateFlow, generateArtifacts } from './check-flowchart.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'check-flowchart.mjs');

function node(id, kind, extra = {}) {
  const full = {
    id, kind, group: extra.group || 'S1', name: extra.name || id, desc: extra.desc || '测试节点',
    actor: extra.actor || 'ALM', role: extra.role || 'system', trigger: extra.trigger || '手动',
    entry: extra.entry || '无', inputs: extra.inputs || ['无'], hostFallback: extra.hostFallback || 'MCP 显式调用',
    anchor: extra.anchor || '无', command: extra.command || '无', permissions: extra.permissions || '只读',
    budget: extra.budget || '≤1s', idempotency: extra.idempotency || '幂等',
    outputs: extra.outputs || ['无'], decision: extra.decision || '无',
    assertions: extra.assertions || ['通过'], evidence: extra.evidence || ['日志'],
    userPrompt: extra.userPrompt || '无', state: extra.state || '无',
    recovery: extra.recovery || '无', errors: extra.errors || '失败重试',
    termination: extra.termination || '完成', gate: extra.gate || { type: 'none', note: '无' },
    tests: extra.tests || ['T-01'], requirements: extra.requirements || ['spec'],
    validation: extra.validation || 'check-flowchart --strict', risks: extra.risks || ['无'],
    scope: extra.scope || 'project', retention: extra.retention || '无',
    perfBaseline: extra.perfBaseline || '无', views: extra.views || { user: `图中 ${id}`, agent: `flow.exec.json#${id}` },
  };
  if (extra.stateRef) full.stateRef = extra.stateRef;
  if (extra.lease) full.lease = extra.lease;
  if (extra.userQuotes) full.userQuotes = extra.userQuotes;
  if (extra.refs) full.refs = extra.refs;
  return full;
}
function terminal(id, kind, extra = {}) {
  return {
    id, kind, group: extra.group || 'S1', name: extra.name || id, desc: extra.desc || '开始/结束',
    actor: extra.actor || 'ALM', role: extra.role || 'system',
    views: { user: `图中 ${id}`, agent: `flow.exec.json#${id}` },
    ...(extra.stateRef ? { stateRef: extra.stateRef } : {}),
  };
}
function baseFlow() {
  return {
    schema: 4, flowId: 'A', name: '最小示例', version: '4.0.0', status: 'draft', owner: 'Ansel · Chen',
    purpose: '演示单一源生成', scope: '最小可执行示例', nonGoals: '不实现调度器',
    roles: { user: '用户', master: 'ALM', workers: ['worker-1', 'worker-2'], reviewer: 'GLM' },
    groups: { S1: '开始与执行', S2: '收尾' },
    externalSystems: ['本地文件'], entry: 'START', exits: ['END'],
    specTasksTests: ['spec.md', 'tasks.md', 'tests/check-flowchart.test.mjs'],
    changeLog: [{ version: '4.0.0', date: '2026-12-27', note: '初始示例' }],
    review: { reviewers: ['GLM'], signoff: '', status: 'draft' },
    retention: { goalSupportDays: 30, taskEventDays: 30, handoffDays: 30, rawSnapshotDays: 7, auditDays: 7, confirmedMemory: 'forever', hostSession: 'never' },
    stateMachines: [{ id: 'task', initial: 'todo', states: ['todo', 'doing', 'done'], transitions: [{ from: 'todo', event: 'start', guard: '已授权', to: 'doing' }, { from: 'doing', event: 'finish', guard: '证据齐全', to: 'done' }] }],
    parallel: [],
    nodes: [
      node('START', 'start', { name: '开始', group: 'S1', stateRef: { machine: 'task', state: 'todo' } }),
      node('G-01', 'action', { name: '执行任务', group: 'S1', stateRef: { machine: 'task', state: 'doing' } }),
      node('END', 'end', { name: '结束', group: 'S2', stateRef: { machine: 'task', state: 'done' } }),
    ],
    edges: [
      { id: 'E-01', from: 'START', to: 'G-01', label: '启动', type: 'normal' },
      { id: 'E-02', from: 'G-01', to: 'END', label: '完成', type: 'normal' },
    ],
  };
}
function parallelFlow() {
  const flow = baseFlow();
  flow.stateMachines = [];
  flow.roles.workers = ['worker-1', 'worker-2'];
  flow.groups = { S1: '开始与并行', S2: '汇合与收尾' };
  const lease = (h) => ({ holder: h, heartbeatMs: 5000, timeoutMs: 15000, takeover: 'master' });
  flow.nodes = [
    terminal('START', 'start', { name: '开始' }),
    node('F-01', 'fork', { name: 'fork', role: 'master', group: 'S1' }),
    node('W-01', 'action', { name: 'worker A', role: 'worker', group: 'S1', lease: lease('worker-1') }),
    node('W-02', 'action', { name: 'worker B', role: 'worker', group: 'S1', lease: lease('worker-2') }),
    node('J-01', 'join', { name: 'join', role: 'master', group: 'S2' }),
    terminal('END', 'end', { name: '结束', group: 'S2' }),
  ];
  flow.edges = [
    { id: 'E-01', from: 'START', to: 'F-01', label: '启动', type: 'normal' },
    { id: 'E-02', from: 'F-01', to: 'W-01', label: '分支 A', type: 'parallel' },
    { id: 'E-03', from: 'F-01', to: 'W-02', label: '分支 B', type: 'parallel' },
    { id: 'E-04', from: 'W-01', to: 'J-01', label: '提交', type: 'join' },
    { id: 'E-05', from: 'W-02', to: 'J-01', label: '提交', type: 'join' },
    { id: 'E-06', from: 'J-01', to: 'END', label: '汇总', type: 'normal' },
  ];
  flow.parallel = [{
    id: 'P-01', forkNode: 'F-01', joinNode: 'J-01', branches: ['W-01', 'W-02'], policy: 'all', quorum: null,
    onPartialFailure: '标 blocked 并问用户', cancelSiblings: false,
    arbitration: { arbiter: 'master', escalation: '失败升级到用户七要素拍板' },
  }];
  return flow;
}
function runCli(args) { return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' }); }
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'flowchart-v4-')); }

test('合法最小 flow 通过并生成四类产物，图里不嵌字段和表格', () => {
  const flow = baseFlow();
  const v = validateFlow(flow);
  assert.equal(v.ok, true, v.errors.join('; '));
  const a = generateArtifacts(flow);
  assert.match(a.mermaid, /flowchart TD/);
  assert.match(a.mermaid, /G-01 执行任务/);
  assert.doesNotMatch(a.mermaid, /【基础】|功能描述|\| 节点ID/);
  assert.match(a.nodeTable, /G-01/);
  const exec = JSON.parse(a.execJson);
  assert.equal(exec.sourceSha256, a.sourceSha256);
  assert.deepEqual(Object.keys(exec.plan).sort(), ['next', 'start', 'terminal']);
  assert.equal(Object.prototype.hasOwnProperty.call(exec.plan, 'order'), false);
  assert.equal(exec.plan.start, 'START');
  assert.equal(exec.plan.next['G-01'][0].to, 'END');
  assert.match(a.nodeTable, /禁止按任何遍历顺序施工/);
  assert.doesNotMatch(a.nodeTable, /^- order：/m);
});

test('start/end 只需核心字段，非终态缺字段失败', () => {
  const flow = baseFlow();
  flow.stateMachines = [];
  flow.nodes = [
    terminal('START', 'start', { group: 'S1' }),
    node('G-01', 'action', { name: '执行', group: 'S1' }),
    terminal('END', 'end', { group: 'S2' }),
  ];
  assert.equal(validateFlow(flow).ok, true, validateFlow(flow).errors.join('; '));
  delete flow.nodes[1].anchor;
  assert.ok(validateFlow(flow).errors.some((e) => e.includes('anchor')));
});

test('缺必填字段失败；判断节点出边不足失败；不可达节点失败', () => {
  const missing = baseFlow(); delete missing.nodes[1].anchor;
  assert.ok(validateFlow(missing).errors.some((e) => e.includes('anchor')));
  const dec = baseFlow(); dec.nodes[1] = node('D-01', 'decision', { name: '条件？', stateRef: { machine: 'task', state: 'doing' } });
  dec.edges = [{ id: 'E-01', from: 'START', to: 'D-01', label: '启动', type: 'normal' }, { id: 'E-02', from: 'D-01', to: 'END', label: '通过', type: 'normal' }];
  assert.ok(validateFlow(dec).errors.some((e) => e.includes('至少需要两条出边')));
  const unreachable = baseFlow(); unreachable.nodes.push(node('G-02', 'action', { name: '孤立节点', group: 'S2', stateRef: { machine: 'task', state: 'doing' } }));
  assert.ok(validateFlow(unreachable).errors.some((e) => e.includes('不可达')));
});

test('entry 悬空必须报错（P0-1）', () => {
  const flow = baseFlow(); flow.entry = 'STRAT';
  const v = validateFlow(flow);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('entry 引用不存在节点: STRAT')));
});

test('边端点不存在、内部 ID 冲突、gate seven-elements 缺 userQuotes、stateRef 引用错', () => {
  const edge = baseFlow(); edge.edges[0].to = 'NOPE';
  assert.ok(validateFlow(edge).errors.some((e) => e.includes('to 不存在')));
  const idc = baseFlow(); idc.nodes.push(node('G01', 'action', { name: 'ID 冲突', group: 'S2', stateRef: { machine: 'task', state: 'doing' } }));
  assert.ok(validateFlow(idc).errors.some((e) => e.includes('内部 ID 冲突')));
  const seven = baseFlow(); seven.nodes[1].gate = { type: 'seven-elements', note: '用户拍板' };
  assert.ok(validateFlow(seven).errors.some((e) => e.includes('userQuotes')));
  const badState = baseFlow(); badState.nodes[1].stateRef = { machine: 'task', state: 'unknown' };
  assert.ok(validateFlow(badState).errors.some((e) => e.includes('stateRef.state')));
});

test('并行 fork/join 完整校验：分支不足、非 worker、缺 lease、quorum、join 入度', () => {
  const flow = parallelFlow();
  assert.equal(validateFlow(flow).ok, true, validateFlow(flow).errors.join('; '));
  const short = parallelFlow(); short.parallel[0].branches = ['W-01'];
  assert.equal(validateFlow(short).ok, false);
  const notWorker = parallelFlow(); notWorker.nodes[2].role = 'system';
  assert.ok(validateFlow(notWorker).errors.some((e) => e.includes('role=worker')));
  const noLease = parallelFlow(); delete noLease.nodes[2].lease;
  assert.ok(validateFlow(noLease).errors.some((e) => e.includes('lease')));
  const quorum = parallelFlow(); quorum.parallel[0].policy = 'quorum'; quorum.parallel[0].quorum = 3;
  assert.ok(validateFlow(quorum).errors.some((e) => e.includes('quorum')));
  const dupBranch = parallelFlow(); dupBranch.parallel[0].branches = ['W-01', 'W-01'];
  assert.ok(validateFlow(dupBranch).errors.some((e) => e.includes('不能重复')));
  const joinIn = parallelFlow(); joinIn.edges = joinIn.edges.filter((e) => e.id !== 'E-05');
  assert.ok(validateFlow(joinIn).errors.some((e) => e.includes('join')));
});

test('边类型渲染为不同箭头；并行 plan 两条分支边并保留 join', () => {
  const flow = parallelFlow();
  const a = generateArtifacts(flow);
  assert.match(a.mermaid, /==>\|"分支 A"\|/);
  assert.match(a.mermaid, /==>\|"提交"\|/);
  const p = JSON.parse(a.execJson).plan;
  assert.equal(Object.prototype.hasOwnProperty.call(p, 'order'), false);
  assert.deepEqual(p.next['F-01'].map((e) => e.to).sort(), ['W-01', 'W-02']);
  assert.equal(p.next['F-01'].every((e) => e.type === 'parallel'), true);
  assert.equal(p.next['J-01'][0].to, 'END');
  assert.equal(p.next['J-01'][0].type, 'normal');
  const err = baseFlow();
  err.nodes.push(node('G-02', 'action', { name: '异常出口', group: 'S2', stateRef: { machine: 'task', state: 'doing' } }));
  err.edges = [
    { id: 'E-01', from: 'START', to: 'G-01', label: '启动', type: 'normal' },
    { id: 'E-02', from: 'G-01', to: 'END', label: '完成', type: 'normal' },
    { id: 'E-03', from: 'G-01', to: 'G-02', label: '失败', type: 'error' },
    { id: 'E-04', from: 'G-02', to: 'END', label: '收尾', type: 'normal' },
  ];
  assert.match(generateArtifacts(err).mermaid, /-\.->\|"失败"\|/);
});

test('retention 与评审门禁校验', () => {
  const flow = baseFlow(); flow.retention.hostSession = 'delete';
  assert.ok(validateFlow(flow).errors.some((e) => e.includes('hostSession')));
  const ret = baseFlow(); ret.nodes[1].retention = 'missingKey';
  assert.ok(validateFlow(ret).errors.some((e) => e.includes('retention')));
  const active = baseFlow(); active.status = 'active'; active.review.status = 'signed'; active.review.signoff = '';
  assert.ok(validateFlow(active).errors.some((e) => e.includes('signoff')));
});

test('状态机重复状态/未知状态失败', () => {
  const dup = baseFlow(); dup.stateMachines[0].states.push('todo');
  assert.ok(validateFlow(dup).errors.some((e) => e.includes('不能重复')));
  const unk = baseFlow(); unk.stateMachines[0].transitions[0].to = 'unknown';
  assert.ok(validateFlow(unk).errors.some((e) => e.includes('to 不在 states')));
});

test('--strict 把 warning 升级为错误', () => {
  const flow = baseFlow(); flow.groups.S9 = '未使用分组';
  const loose = validateFlow(flow);
  assert.equal(loose.ok, true);
  assert.ok(loose.warnings.some((w) => w.includes('没有被任何节点使用')));
  const strict = validateFlow(flow, { strict: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => e.includes('strict:')));
  const dir = tmpDir(); const file = path.join(dir, 'flow.json');
  fs.writeFileSync(file, JSON.stringify(flow, null, 2));
  const r = runCli(['--source', file, '--strict']);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /strict:/);
});

test('refs + --base 检查存在；缺文件校验失败', () => {
  const dir = tmpDir();
  const flow = baseFlow(); flow.nodes[1].refs = { files: ['present.txt'], tests: [] };
  fs.writeFileSync(path.join(dir, 'present.txt'), 'ok');
  assert.equal(validateFlow(flow, { baseDir: dir }).ok, true);
  flow.nodes[1].refs.files = ['missing.txt'];
  assert.ok(validateFlow(flow, { baseDir: dir }).errors.some((e) => e.includes('文件不存在')));
});

test('CLI --out 生成四文件，--verify-out 通过，手改后 --verify-out 失败', () => {
  const dir = tmpDir();
  const flow = baseFlow();
  const src = path.join(dir, 'flow.json');
  const out = path.join(dir, 'out');
  fs.writeFileSync(src, JSON.stringify(flow, null, 2));
  const r1 = runCli(['--source', src, '--out', out, '--strict']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(JSON.parse(r1.stdout).ok, true);
  for (const f of ['flow.mmd', 'flow.nodes.md', 'flow.exec.json', 'flow.check.json']) assert.equal(fs.existsSync(path.join(out, f)), true, f);
  const r2 = runCli(['--source', src, '--verify-out', out, '--strict']);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(JSON.parse(r2.stdout).verifyOut.ok, true);
  fs.appendFileSync(path.join(out, 'flow.mmd'), '\n%% hand edit\n');
  const r3 = runCli(['--source', src, '--verify-out', out, '--strict']);
  assert.notEqual(r3.status, 0);
  assert.match(r3.stdout, /不一致/);
});

test('并行域边级逃逸：fork 多出边、join 流入非分支、分支绕过 join 均失败', () => {
  const extraFork = parallelFlow();
  extraFork.nodes.push(node('G-09', 'action', { name: '域外旁支', role: 'master', group: 'S2', lease: { holder: 'worker-1', heartbeatMs: 5000, timeoutMs: 15000, takeover: 'master' } }));
  extraFork.edges.push({ id: 'E-07', from: 'F-01', to: 'G-09', label: '域外分支', type: 'parallel' });
  extraFork.edges.push({ id: 'E-08', from: 'G-09', to: 'END', label: '绕过汇合', type: 'normal' });
  assert.ok(validateFlow(extraFork).errors.some((e) => e.includes('fork 出边终点不在 branches')));

  const extraJoin = parallelFlow();
  extraJoin.nodes.push(node('G-10', 'action', { name: '靠 join 收编的域外节点', role: 'master', group: 'S2' }));
  extraJoin.edges.push({ id: 'E-09', from: 'W-01', to: 'G-10', label: '域外中转', type: 'normal' });
  extraJoin.edges.push({ id: 'E-10', from: 'G-10', to: 'J-01', label: '汇入', type: 'join' });
  assert.ok(validateFlow(extraJoin).errors.some((e) => e.includes('join 入边起点不在 branches')));

  const bypass = parallelFlow();
  bypass.edges.push({ id: 'E-11', from: 'W-01', to: 'END', label: '提前结束', type: 'normal' });
  assert.ok(validateFlow(bypass).errors.some((e) => e.includes('分支可不经 join 到达 exit')));
});

test('未定义 parallel 的 fork/join 节点失败；views.agent 必须精确指向节点', () => {
  const orphan = parallelFlow(); orphan.parallel = [];
  const v = validateFlow(orphan);
  assert.ok(v.errors.some((e) => e.includes('fork 节点未被任何 parallel[] 引用')));
  const agent = baseFlow(); agent.nodes[1].views.agent = 'flow.exec.json#G-01x';
  assert.ok(validateFlow(agent).errors.some((e) => e.includes('views.agent')));
});

test('文件布局与 SKILL 声明一致（本地最终目录）', () => {
  const root = path.join(HERE, '..');
  const expected = ['SKILL.md', 'template.md', 'MIGRATION-v3-v4.md', 'REVIEW-v4.md', 'scripts/check-flowchart.mjs', 'scripts/check-flowchart.test.mjs', 'examples/minimal.flow.json'];
  for (const rel of expected) assert.equal(fs.existsSync(path.join(root, rel)), true, rel);
  const skill = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');
  for (const name of ['SKILL.md', 'template.md', 'MIGRATION-v3-v4.md', 'REVIEW-v4.md', 'scripts/check-flowchart.mjs', 'scripts/check-flowchart.test.mjs', 'examples/minimal.flow.json']) assert.ok(skill.includes(name), name);
});

test('CLI 经目录联接/符号链接调用仍执行（isMain realpath）', (t) => {
  const dir = tmpDir();
  const link = path.join(dir, 'skill-link');
  try { fs.symlinkSync(path.join(HERE, '..'), link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch { t.skip('当前环境不可创建目录链接'); return; }
  const linkedScript = path.join(link, 'scripts', 'check-flowchart.mjs');
  const r = spawnSync(process.execPath, [linkedScript, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /用法：/);
});

test('CLI 失败返回非 0：entry 悬空；--template 输出模板；examples 通过', () => {
  const dir = tmpDir();
  const flow = baseFlow(); flow.entry = 'NOPE';
  const src = path.join(dir, 'flow.json');
  fs.writeFileSync(src, JSON.stringify(flow, null, 2));
  const bad = runCli(['--source', src, '--strict']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /entry 引用不存在节点/);
  const tpl = runCli(['--template']);
  assert.equal(tpl.status, 0);
  assert.match(tpl.stdout, /v4 模板/);
  const example = path.join(HERE, '..', 'examples', 'minimal.flow.json');
  const ex = runCli(['--source', example, '--strict']);
  assert.equal(ex.status, 0, ex.stdout + ex.stderr);
  assert.equal(JSON.parse(ex.stdout).ok, true);
});
