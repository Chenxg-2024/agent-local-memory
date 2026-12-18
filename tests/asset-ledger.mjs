// 1.5.0 资产台账：模板/解析/校验/查重测试。
// 运行：node tests/asset-ledger.mjs
import {
  ASSET_COLUMNS,
  VALIDITY,
  renderLedgerTemplate,
  parseLedger,
  validateLedger,
  checkDuplicateAsset,
} from "../engine/asset-ledger.mjs";
import { archiveLedger } from "../engine/governance.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const caseIdx = process.argv.indexOf("--case");
const caseName = caseIdx >= 0 ? process.argv[caseIdx + 1] : "";
if (caseName) {
  let caseFail = 0;
  const ck = (name, ok, detail) => {
    console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
    if (!ok) caseFail++;
  };
  const header =
    "| 序号 | 资产名称 | 资产类型 | 时间（定稿或创建） | 更新时间 | 版本 | 有效性 | 内容说明 | 功能作用 | 关键词命中 | 位置 | 备注 |";
  const sep = "|---|---|---|---|---|---|---|---|---|---|---|---|";
  const base = `# 资产台账

${header}
${sep}
| A-0001 | 资产台账 | 台账 | 2026-12-09 | 2026-12-09 | v1 | 生效 | x | x | x | docs/资产台账.md | x |

## 变更记录

| 时间 | 序号 | 变更类型 | 旧版本 | 新版本 | 原因 | 操作者/会话 |
|---|---|---|---|---|---|---|
`;
  if (caseName === "temp-delete") {
    const r1 = validateLedger(base + "| 2026-12-09 | A-0002 | 删除 | v1 | - | 临时件清理 | test |\n");
    ck("临时件删行允许", r1.ok === true && r1.stats.tempDeleted === 1, JSON.stringify({ ok: r1.ok, errors: r1.errors, temp: r1.stats.tempDeleted }));
    const r2 = validateLedger(base + "| 2026-12-09 | A-0002 | 删除 | v1 | - | 普通删除 | test |\n");
    ck("普通删除仍需保留原行", r2.ok === false, JSON.stringify({ ok: r2.ok, errors: r2.errors }));
  } else if (caseName === "archive") {
    const dir = mkdtempSync(join(tmpdir(), "alm-archive-"));
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "资产台账.md"), renderLedgerTemplate(), "utf8");
    const r = archiveLedger({ project: dir, now: new Date("2026-12-09T10:00:00Z") });
    ck("归档成功", r.ok === true, JSON.stringify(r));
    ck("归档文件存在", r.ok === true && existsSync(r.archive));
    ck("归档哈希为 64 位", r.ok === true && /^[0-9a-f]{64}$/.test(r.hash));
    rmSync(dir, { recursive: true, force: true });
  } else {
    ck("未知 case", false, caseName);
  }
  console.log(caseFail ? "ASSET LEDGER CASE FAIL" : "ASSET LEDGER CASE OK");
  process.exit(caseFail ? 1 : 0);
}

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};

const ISO = "2026-12-07T13:00:00+08:00";
const CHANGE_COLUMNS = ["时间", "序号", "变更类型", "旧版本", "新版本", "原因", "操作者/会话"];

function cell(value) {
  return String(value == null ? "" : value)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, "<br>");
}

function table(columns, rows) {
  return [
    "| " + columns.join(" | ") + " |",
    "|" + columns.map(() => "---").join("|") + "|",
    ...rows.map((row) => "| " + columns.map((col) => cell(row[col])).join(" | ") + " |"),
  ].join("\n");
}

function asset(overrides = {}) {
  return {
    "序号": "A-0002",
    "资产名称": "示例脚本",
    "资产类型": "脚本",
    "时间（定稿或创建）": ISO,
    "更新时间": ISO,
    "版本": "v1.0.0",
    "有效性": "生效",
    "内容说明": "用于测试的示例脚本",
    "功能作用": "验证台账校验逻辑",
    "关键词命中": "测试;脚本;台账",
    "位置": "scripts/example.mjs",
    "备注": "",
    ...overrides,
  };
}

function change(overrides = {}) {
  return {
    "时间": ISO,
    "序号": "A-0002",
    "变更类型": "新增",
    "旧版本": "-",
    "新版本": "v1.0.0",
    "原因": "新增测试资产",
    "操作者/会话": "测试",
    ...overrides,
  };
}

const SELF = asset({
  "序号": "A-0001",
  "资产名称": "资产台账",
  "资产类型": "台账",
  "内容说明": "本项目全部资产的唯一登记与变更追溯台账",
  "功能作用": "统一登记、校验、查重与删除追溯",
  "关键词命中": "资产;台账;校验;唯一性",
  "位置": "docs/资产台账.md",
  "备注": "台账自身",
});

const SELF_CHANGE = change({ "序号": "A-0001", "原因": "建立台账基线" });

function ledger(assets, changes) {
  return [
    "# 资产台账",
    "",
    table(ASSET_COLUMNS, assets),
    "",
    "## 变更记录",
    "",
    table(CHANGE_COLUMNS, changes),
    "",
  ].join("\n");
}

function validLedger(extraAssets = [], extraChanges = []) {
  return ledger([SELF, ...extraAssets], [SELF_CHANGE, ...extraChanges]);
}

// ── 常量与模板 ──────────────────────────────────────────────────────

const EXPECTED_COLUMNS = [
  "序号",
  "资产名称",
  "资产类型",
  "时间（定稿或创建）",
  "更新时间",
  "版本",
  "有效性",
  "内容说明",
  "功能作用",
  "关键词命中",
  "位置",
  "备注",
];
check("ASSET_COLUMNS 为精确 12 列", JSON.stringify(ASSET_COLUMNS) === JSON.stringify(EXPECTED_COLUMNS), ASSET_COLUMNS.join(" | "));
check("VALIDITY 为六值", JSON.stringify(VALIDITY) === JSON.stringify(["生效", "待核", "已否决待处置", "历史归档", "已清理", "临时"]), VALIDITY.join("/"));

const template = renderLedgerTemplate();
check(
  "模板含 12 列资产表头",
  template.includes("| " + ASSET_COLUMNS.join(" | ") + " |"),
  "12 列表头",
);
check(
  "模板含 ## 变更记录 与 7 列表头",
  template.includes("## 变更记录") &&
    template.includes("| 时间 | 序号 | 变更类型 | 旧版本 | 新版本 | 原因 | 操作者/会话 |"),
  "7 列表头",
);
check("模板可重复生成（纯函数）", renderLedgerTemplate() === template);
check("模板自带台账自身行", template.includes("| A-0001 | 资产台账 |"));
check("模板含变更记录 7 列表头", template.includes("| 时间 | 序号 | 变更类型 | 旧版本 | 新版本 | 原因 | 操作者/会话 |"));

const templateResult = validateLedger(template);
check("模板自身通过校验", templateResult.ok, templateResult.errors.join(" | "));
const crlfTemplate = "\uFEFF" + template.replace(/\n/g, "\r\n");
const crlfResult = validateLedger(crlfTemplate);
check("CRLF+BOM 台账可解析", crlfResult.ok, crlfResult.errors.join(" | "));
check("模板统计：3 行 3 变更（台账+AGENTS+progress）", templateResult.stats.rows === 3 && templateResult.stats.changes === 3, JSON.stringify(templateResult.stats));

// ── 解析 ────────────────────────────────────────────────────────────

const good = validLedger([asset()], [change()]);
const parsed = parseLedger(good);
check("解析资产行 2 条、变更 2 条", parsed.rows.length === 2 && parsed.changes.length === 2, `rows=${parsed.rows.length} changes=${parsed.changes.length}`);
check("解析错误为空", parsed.errors.length === 0, parsed.errors.join(" | "));
check(
  "解析行含全部 12 个精确字段",
  parsed.rows.every((row) => EXPECTED_COLUMNS.every((col) => Object.prototype.hasOwnProperty.call(row, col))),
);
check("解析变更行含 7 个精确字段", CHANGE_COLUMNS.every((col) => Object.prototype.hasOwnProperty.call(parsed.changes[0], col)));

const withExtraTable = [
  "# 资产台账",
  "",
  "## 统计",
  "",
  "| 指标 | 值 |",
  "|---|---|",
  "| 资产数 | 1 |",
  "",
  table(ASSET_COLUMNS, [SELF]),
  "",
  "## 变更记录",
  "",
  table(CHANGE_COLUMNS, [SELF_CHANGE]),
  "",
].join("\n");
const extraTableResult = validateLedger(withExtraTable);
check(
  "额外说明表格不干扰台账解析",
  extraTableResult.ok && extraTableResult.stats.rows === 1 && extraTableResult.stats.changes === 1,
  extraTableResult.errors.join(" | "),
);

// ── 合法台账 ────────────────────────────────────────────────────────

const goodResult = validateLedger(good);
check("合法台账 ok", goodResult.ok, goodResult.errors.join(" | "));
check("stats 行数/变更数", goodResult.stats.rows === 2 && goodResult.stats.changes === 2, JSON.stringify(goodResult.stats));
check(
  "stats 有效性计数与最后序号",
  goodResult.stats.byValidity["生效"] === 2 &&
    goodResult.stats.selfRegistered === true &&
    goodResult.stats.lastSequence === "A-0002",
  JSON.stringify(goodResult.stats),
);

const pendingAndTemp = validLedger(
  [
    asset({
      "序号": "A-0002",
      "资产名称": "待核资产",
      "有效性": "待核",
      "位置": "docs/pending.md",
      "关键词命中": "待核;独立",
      "功能作用": "等待核验",
    }),
    asset({
      "序号": "A-0003",
      "资产名称": "临时输出",
      "资产类型": "数据",
      "有效性": "临时",
      "位置": "output/tmp.txt",
      "关键词命中": "临时;独立",
      "功能作用": "临时输出物",
    }),
  ],
  [change({ "序号": "A-0002" }), change({ "序号": "A-0003" })],
);
const pendingAndTempResult = validateLedger(pendingAndTemp);
check(
  "待核/临时为合法有效性",
  pendingAndTempResult.ok &&
    pendingAndTempResult.stats.byValidity["待核"] === 1 &&
    pendingAndTempResult.stats.byValidity["临时"] === 1,
  pendingAndTempResult.errors.join(" | "),
);

// ── 坏有效性 ────────────────────────────────────────────────────────

const badValidity = validLedger([asset({ "有效性": "进行中" })], [change()]);
const badValidityResult = validateLedger(badValidity);
check(
  "坏有效性被拒",
  !badValidityResult.ok &&
    badValidityResult.errors.some((error) => error.includes("有效性") && error.includes("进行中")),
  badValidityResult.errors.join(" | "),
);

// ── 重复序号 / 名称 ─────────────────────────────────────────────────

const duplicateSeq = validLedger(
  [asset({ "序号": "A-0001", "资产名称": "另一资产", "位置": "docs/other.md", "关键词命中": "另一" })],
  [],
);
const duplicateSeqResult = validateLedger(duplicateSeq);
check(
  "重复序号被拒",
  !duplicateSeqResult.ok && duplicateSeqResult.errors.some((error) => error.includes("序号重复")),
  duplicateSeqResult.errors.join(" | "),
);

const zeroSeq = validLedger(
  [asset({ "序号": "A-0000", "资产名称": "零号资产", "位置": "docs/zero.md", "关键词命中": "零" })],
  [change({ "序号": "A-0000" })],
);
const zeroSeqResult = validateLedger(zeroSeq);
check(
  "A-0000 及非 A-0001 起序号被拒",
  !zeroSeqResult.ok &&
    zeroSeqResult.errors.some((error) => error.includes("A-0000") && error.includes("序号格式")),
  zeroSeqResult.errors.join(" | "),
);

const duplicateName = validLedger(
  [asset({ "序号": "A-0002", "资产名称": "资产台账", "位置": "docs/other.md", "关键词命中": "另一" })],
  [],
);
const duplicateNameResult = validateLedger(duplicateName);
check(
  "重复资产名称被拒",
  !duplicateNameResult.ok && duplicateNameResult.errors.some((error) => error.includes("资产名称重复")),
  duplicateNameResult.errors.join(" | "),
);

// ── 删除语义 ────────────────────────────────────────────────────────

const deletedWithoutRecord = validLedger([asset({ "有效性": "历史归档" })], []);
const deletedWithoutRecordResult = validateLedger(deletedWithoutRecord);
check(
  "删除标记但缺变更记录被拒",
  !deletedWithoutRecordResult.ok &&
    deletedWithoutRecordResult.errors.some((error) => error.includes("A-0002") && error.includes("删除记录")),
  deletedWithoutRecordResult.errors.join(" | "),
);

const deleteRecordButActive = validLedger([asset()], [change({ "变更类型": "删除" })]);
const deleteRecordButActiveResult = validateLedger(deleteRecordButActive);
check(
  "有删除记录但原行未标记被拒",
  !deleteRecordButActiveResult.ok &&
    deleteRecordButActiveResult.errors.some((error) => error.includes("A-0002") && error.includes("原行有效性")),
  deleteRecordButActiveResult.errors.join(" | "),
);

const properDelete = validLedger(
  [asset({ "有效性": "已否决待处置" })],
  [change({ "变更类型": "删除" })],
);
const properDeleteResult = validateLedger(properDelete);
check("原行标记 + 删除记录通过", properDeleteResult.ok, properDeleteResult.errors.join(" | "));

const removedRow = ledger([SELF], [SELF_CHANGE, change({ "变更类型": "删除" })]);
const removedRowResult = validateLedger(removedRow);
check(
  "删除后直接移除原行被拒",
  !removedRowResult.ok &&
    removedRowResult.errors.some((error) => error.includes("A-0002") && error.includes("不存在")),
  removedRowResult.errors.join(" | "),
);

const reusedSeq = validLedger(
  [asset({ "有效性": "历史归档" })],
  [
    change({ "变更类型": "新增" }),
    change({ "变更类型": "删除" }),
    change({ "变更类型": "新增" }),
  ],
);
const reusedSeqResult = validateLedger(reusedSeq);
check(
  "删除后复用序号被拒",
  !reusedSeqResult.ok && reusedSeqResult.errors.some((error) => error.includes("序号复用")),
  reusedSeqResult.errors.join(" | "),
);

const doubleAdd = validLedger([asset()], [change(), change()]);
const doubleAddResult = validateLedger(doubleAdd);
check(
  "同一序号重复新增被拒",
  !doubleAddResult.ok && doubleAddResult.errors.some((error) => error.includes("新增记录")),
  doubleAddResult.errors.join(" | "),
);

// ── 缺变更记录 / 台账自身缺失 ───────────────────────────────────────

const missingChanges = ["# 资产台账", "", table(ASSET_COLUMNS, [SELF]), ""].join("\n");
const missingChangesResult = validateLedger(missingChanges);
check(
  "缺变更记录被拒",
  !missingChangesResult.ok && missingChangesResult.errors.some((error) => error.includes("变更记录")),
  missingChangesResult.errors.join(" | "),
);

const missingSelf = ledger([asset()], [change()]);
const missingSelfResult = validateLedger(missingSelf);
check(
  "台账自身缺失被拒",
  !missingSelfResult.ok && missingSelfResult.errors.some((error) => error.includes("台账自身")),
  missingSelfResult.errors.join(" | "),
);

const wrongSelfName = ledger([{ ...SELF, "资产名称": "项目账本" }], [SELF_CHANGE]);
const wrongSelfNameResult = validateLedger(wrongSelfName);
check(
  "台账自身名称错误被拒",
  !wrongSelfNameResult.ok && wrongSelfNameResult.errors.some((error) => error.includes("台账自身")),
  wrongSelfNameResult.errors.join(" | "),
);

// ── 路径 ────────────────────────────────────────────────────────────

const pathCases = [
  ["盘符路径", "C:/work/scripts/example.mjs", "绝对路径"],
  ["路径中夹带盘符", "docs/C:/temp/file.md", "盘符"],
  ["POSIX 绝对路径", "/home/example/scripts/example.mjs", "绝对路径"],
  ["反斜杠路径", "docs\\资产台账.md", "POSIX"],
  ["越出项目根", "../outside.mjs", ".."],
  ["相对用户名路径", "Users/Example/scripts/example.mjs", "用户名"],
  ["home 用户名路径", "home/alice/scripts/example.mjs", "用户名"],
];
for (const [name, position, keyword] of pathCases) {
  const result = validateLedger(validLedger([asset({ "位置": position })], [change()]));
  check(
    "位置拒绝 " + name,
    !result.ok && result.errors.some((error) => error.includes(keyword)),
    result.errors.join(" | "),
  );
}

const usernameOpt = validLedger([asset({ "位置": "docs/alice/private.md" })], [change()]);
const usernameOptResult = validateLedger(usernameOpt, { username: "alice" });
check(
  "opts.username 用户名路径被拒",
  !usernameOptResult.ok && usernameOptResult.errors.some((error) => error.includes("用户名")),
  usernameOptResult.errors.join(" | "),
);

// ── 结构错误 ────────────────────────────────────────────────────────

const brokenHeader = [
  "# 资产台账",
  "",
  "| 序号 | 资产名称 | 资产类型 |",
  "|---|---|---|",
  "| A-0001 | 资产台账 | 台账 |",
  "",
  "## 变更记录",
  "",
  table(CHANGE_COLUMNS, [SELF_CHANGE]),
].join("\n");
const brokenHeaderParsed = parseLedger(brokenHeader);
const brokenHeaderResult = validateLedger(brokenHeader);
check(
  "错误表头/缺 12 列被拒",
  !brokenHeaderResult.ok &&
    brokenHeaderParsed.errors.some(
      (error) => error.includes("资产台账表头") || error.includes("缺少资产台账表"),
    ),
  brokenHeaderParsed.errors.join(" | "),
);

const brokenColumn = validLedger().replace("| A-0001 | 资产台账 | 台账 |", "| A-0001 | 资产台账 |");
const brokenColumnParsed = parseLedger(brokenColumn);
check(
  "列数不足被解析器报告",
  brokenColumnParsed.errors.some((error) => error.includes("列")),
  brokenColumnParsed.errors.join(" | "),
);

// ── 查重函数 ────────────────────────────────────────────────────────

const rows = [SELF, asset()];

const sameName = checkDuplicateAsset(rows, { "资产名称": "资产台账", "位置": "docs/new.md" });
check(
  "查重：名称相同",
  sameName.duplicate && sameName.matches.some((match) => match.reasons.includes("名称相同")),
  JSON.stringify(sameName.matches.map((match) => match.reasons)),
);
check(
  "查重：命中项可直接读取行字段且保留元数据",
  sameName.matches[0] &&
    sameName.matches[0]["资产名称"] === "资产台账" &&
    sameName.matches[0].row === SELF &&
    Object.keys(sameName.matches[0]).length === 12 &&
    sameName.matches[0].reasons.includes("名称相同"),
  JSON.stringify(Object.keys(sameName.matches[0] || {})),
);

const englishRows = [
  {
    seq: "A-0002",
    name: "英文脚本",
    keywords: "测试;脚本",
    purpose: "英文测试",
    position: "scripts/en.mjs",
    hash: "en-hash",
  },
];
const englishDup = checkDuplicateAsset(englishRows, { name: "英文脚本", position: "scripts/en2.mjs" });
check("查重支持英文别名字段", englishDup.duplicate, JSON.stringify(englishDup.matches.map((match) => match.reasons)));

const samePosition = checkDuplicateAsset(rows, { "资产名称": "新名字", "位置": "scripts/example.mjs" });
check(
  "查重：位置相同",
  samePosition.duplicate && samePosition.matches.some((match) => match.reasons.includes("位置相同")),
  JSON.stringify(samePosition.matches.map((match) => match.reasons)),
);

const sameFunction = checkDuplicateAsset(rows, {
  "资产名称": "另一个脚本",
  "关键词命中": "台账;测试",
  "功能作用": "验证台账校验逻辑",
  "位置": "scripts/other.mjs",
});
check(
  "查重：关键词重叠 + 功能说明相同",
  sameFunction.duplicate &&
    sameFunction.matches.some((match) => match.reasons.includes("关键词重叠且功能说明相同")),
  JSON.stringify(sameFunction.matches.map((match) => match.reasons)),
);

const sameFunctionNoKeyword = checkDuplicateAsset(rows, {
  "资产名称": "第三个脚本",
  "关键词命中": "完全无关",
  "功能作用": "验证台账校验逻辑",
  "位置": "scripts/third.mjs",
});
check("查重：功能相同但关键词不重叠不判重", !sameFunctionNoKeyword.duplicate, JSON.stringify(sameFunctionNoKeyword.matches));

const sameSeqUpdate = checkDuplicateAsset(rows, {
  "序号": "A-0002",
  "资产名称": "示例脚本（改名）",
  "位置": "programfiles/renamed.mjs",
});
check("查重：更新同序号不判重", !sameSeqUpdate.duplicate, JSON.stringify(sameSeqUpdate.matches));

const cleanAsset = checkDuplicateAsset(rows, {
  "资产名称": "全新资产",
  "关键词命中": "发布",
  "功能作用": "打包发布",
  "位置": "output/new.zip",
});
check("查重：无重复返回 false", !cleanAsset.duplicate && cleanAsset.matches.length === 0, JSON.stringify(cleanAsset));

const files = [
  { path: "scripts/example.mjs", hash: "abc123" },
  { path: "scripts/copy.mjs", hash: "abc123" },
];
const sameHash = checkDuplicateAsset(
  rows,
  { "资产名称": "拷贝脚本", "位置": "scripts/copy.mjs" },
  { files },
);
check(
  "查重：内容哈希相同",
  sameHash.duplicate && sameHash.matches.some((match) => match.reasons.includes("内容哈希相同")),
  JSON.stringify(sameHash.matches.map((match) => match.reasons)),
);

const hashLedger = validLedger(
  [
    asset({ "序号": "A-0002", "资产名称": "脚本甲", "位置": "scripts/a.mjs" }),
    asset({
      "序号": "A-0003",
      "资产名称": "脚本乙",
      "位置": "scripts/b.mjs",
      "关键词命中": "乙;独立",
      "功能作用": "另一项功能",
    }),
  ],
  [change({ "序号": "A-0002" }), change({ "序号": "A-0003" })],
);
const hashLedgerResult = validateLedger(hashLedger, {
  files: [
    { path: "scripts/a.mjs", hash: "samehash" },
    { path: "scripts/b.mjs", hash: "samehash" },
    { path: "docs/资产台账.md", hash: "selfhash" },
  ],
});
check(
  "校验：files 内容哈希重复被拒",
  !hashLedgerResult.ok && hashLedgerResult.errors.some((error) => error.includes("内容哈希")),
  hashLedgerResult.errors.join(" | "),
);
check("校验：重复统计为 1 对", hashLedgerResult.stats.duplicates === 1, JSON.stringify(hashLedgerResult.stats));

const duplicatePositionLedger = validLedger(
  [
    asset({ "序号": "A-0002", "资产名称": "脚本甲", "位置": "scripts/shared.mjs" }),
    asset({
      "序号": "A-0003",
      "资产名称": "脚本乙",
      "位置": "scripts/shared.mjs",
      "关键词命中": "乙",
      "功能作用": "乙功能",
    }),
  ],
  [change({ "序号": "A-0002" }), change({ "序号": "A-0003" })],
);
const duplicatePositionResult = validateLedger(duplicatePositionLedger);
check(
  "校验：同位置新建/移动被拒",
  !duplicatePositionResult.ok && duplicatePositionResult.errors.some((error) => error.includes("位置相同")),
  duplicatePositionResult.errors.join(" | "),
);

// ── 汇总 ────────────────────────────────────────────────────────────

console.log("");
console.log(fail ? `ASSET LEDGER FAIL(${fail} failed / ${pass + fail} total)` : `ASSET LEDGER OK(${pass}/${pass} passed)`);
process.exit(fail ? 1 : 0);
