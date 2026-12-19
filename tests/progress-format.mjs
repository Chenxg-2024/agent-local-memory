// progress-format 纯函数测试：模板、15 列、pass 条件、统计、detail 汇总。
// 运行：node tests/progress-format.mjs
import {
  PROGRESS_COLUMNS,
  PROGRESS_HEADER,
  renderProgressTemplate,
  parseProgress,
  validateProgress,
  rollupDetail,
} from "../engine/progress-format.mjs";

let total = 0;
let failed = 0;
const failedNames = [];
function check(name, ok, detail) {
  total++;
  if (!ok) {
    failed++;
    failedNames.push(name);
  }
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : "  :: " + detail}`,
  );
}

const SEPARATOR = `|${PROGRESS_COLUMNS.map(() => "---").join("|")}|`;
const DETAIL_FILE = "docs/progress-detail-demo.md";
const REVIEW = "✔ 复核:ses_test001@2026-12-07T12:00:00+08:00";

function rowLine(fields = {}) {
  const cells = [
    fields.task ?? "T1 示例任务",
    fields.criteria ?? "命令退出码为 0",
    fields.plan ?? "✔",
    fields.test ?? "✔",
    fields.selfCheck ?? "✔",
    fields.accept ?? "✔",
    fields.review ?? REVIEW,
    fields.initialPass ?? "pass",
    fields.reworkReason ?? "",
    fields.reworkTest ?? "",
    fields.reworkAccept ?? "",
    fields.reworkPass ?? "",
    fields.evidence ?? `detail:${DETAIL_FILE}#task-demo；node tests/demo.mjs → exit 0`,
    fields.startedAt ?? "2026-12-07T10:00:00+08:00",
    fields.finishedAt ?? "2026-12-07T11:00:00+08:00",
  ];
  return `| ${cells.join(" | ")} |`;
}

function statsFor(rows) {
  let pass = 0;
  let rework = 0;
  let blocked = 0;
  for (const row of rows) {
    const initialPass = row.initialPass === undefined ? "pass" : row.initialPass;
    const reason = String(row.reworkReason || "");
    if (initialPass === "pass" || row.reworkPass === "pass") {
      pass++;
    } else if (/阻塞/.test(reason)) {
      blocked++;
    } else if (reason.trim() !== "") {
      rework++;
    }
  }
  return { total: rows.length, pass, rework, blocked };
}

function makeDoc(rows, statOverrides = {}) {
  const stats = { ...statsFor(rows), ...statOverrides };
  const table = [PROGRESS_HEADER, SEPARATOR, ...rows.map(rowLine)].join("\n");
  let doc = renderProgressTemplate("进度格式测试项目").replace(
    `${PROGRESS_HEADER}\n${SEPARATOR}`,
    table,
  );
  doc = doc.replace(/- 任务总数：\d+/, `- 任务总数：${stats.total}`);
  doc = doc.replace(/- 当前 pass：\d+/, `- 当前 pass：${stats.pass}`);
  doc = doc.replace(/- 返工中：\d+/, `- 返工中：${stats.rework}`);
  doc = doc.replace(/- 阻塞：\d+/, `- 阻塞：${stats.blocked}`);
  return doc;
}

function makeDetail(rows) {
  return [
    "## 分支任务",
    "",
    PROGRESS_HEADER,
    SEPARATOR,
    ...rows.map(rowLine),
    "",
  ].join("\n");
}

console.log("=== 1. 15 列常量 ===");
const expectedColumns =
  "任务描述|过关标准|计划|测试|自检|验收|复核|初盘通过标识|复盘原因|复盘测试|复盘验收|复盘通过标识|证据/备注|开始执行时间|完成时间";
check("PROGRESS_COLUMNS 长度 = 15", PROGRESS_COLUMNS.length === 15, String(PROGRESS_COLUMNS.length));
check(
  "15 列名称与顺序精确",
  PROGRESS_COLUMNS.join("|") === expectedColumns,
  PROGRESS_COLUMNS.join("|"),
);
check(
  "PROGRESS_HEADER 是规范 Markdown 表头",
  PROGRESS_HEADER === `| ${PROGRESS_COLUMNS.join(" | ")} |`,
  PROGRESS_HEADER,
);

console.log("\n=== 2. 模板渲染 ===");
const template = renderProgressTemplate("进度格式测试项目");
check(
  "含 V7 标题",
  template.startsWith("# 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）"),
);
check(
  "含 PROGRESS-GUIDE 起止标记",
  template.includes("<!-- PROGRESS-GUIDE:BEGIN -->") &&
    template.includes("<!-- PROGRESS-GUIDE:END -->"),
);
check(
  "含基线与范围（项目已注入）",
  template.includes("## 基线与范围") && template.includes("- 项目：进度格式测试项目"),
);
check("含 A 基线与环境闸门", template.includes("## A 基线与环境闸门"));
check("含精确 15 列表头", template.includes(PROGRESS_HEADER));
check(
  "含统计四项",
  template.includes("- 任务总数：0") &&
    template.includes("- 当前 pass：0") &&
    template.includes("- 返工中：0") &&
    template.includes("- 阻塞：0"),
);
check("模板以换行结尾", template.endsWith("\n"));
const templateParsed = parseProgress(template);
check(
  "模板可解析：0 行、无结构错误",
  templateParsed.rows.length === 0 && templateParsed.errors.length === 0,
  JSON.stringify(templateParsed.errors),
);
const templateValid = validateProgress(template);
check("模板校验通过（统计 0 与空表一致）", templateValid.ok === true, JSON.stringify(templateValid.errors));

console.log("\n=== 3. 合法 pass ===");
const goodDoc = makeDoc([{ task: "T1 合法任务" }]);
const good = validateProgress(goodDoc);
check("合法 pass 校验通过", good.ok === true, JSON.stringify(good.errors));
const parsedGood = parseProgress(goodDoc);
check(
  "解析出 1 行且字段正确",
  parsedGood.rows.length === 1 &&
    parsedGood.rows[0].task === "T1 合法任务" &&
    parsedGood.rows[0].initialPass === "pass" &&
    parsedGood.rows[0].pass === true,
  JSON.stringify(
    parsedGood.rows[0] && {
      task: parsedGood.rows[0].task,
      initialPass: parsedGood.rows[0].initialPass,
    },
  ),
);
check(
  "重算统计 total=1 pass=1 rework=0 blocked=0",
  parsedGood.stats.total === 1 &&
    parsedGood.stats.pass === 1 &&
    parsedGood.stats.rework === 0 &&
    parsedGood.stats.blocked === 0,
  JSON.stringify(parsedGood.stats),
);
const markerOnlyDoc = makeDoc([
  { task: "T1b 复核列只写标记", review: "复核:ses_test002@2026-12-07T12:30:00Z" },
]);
check(
  "复核列只写 复核:<session>@<ISO> 也视为五维完成",
  validateProgress(markerOnlyDoc).ok === true,
  JSON.stringify(validateProgress(markerOnlyDoc).errors),
);

console.log("\n=== 4. 缺复核 / 验收空 / x ===");
const noReviewDoc = makeDoc([{ task: "T2 缺复核标记", review: "✔" }]);
const noReview = validateProgress(noReviewDoc);
check(
  "缺复核标记的 pass 被拒绝",
  noReview.ok === false && noReview.errors.some((e) => e.includes("复核")),
  JSON.stringify(noReview.errors),
);
const relaxed = validateProgress(noReviewDoc, { requireReview: false });
check(
  "requireReview=false 时同文档通过（五维仍全 ✔）",
  relaxed.ok === true,
  JSON.stringify(relaxed.errors),
);
const blankReview = validateProgress(makeDoc([{ task: "T2b 复核列为空", review: "" }]));
check(
  "复核列为空的 pass 被拒绝（五维不全）",
  blankReview.ok === false && blankReview.errors.some((e) => e.includes("复核")),
  JSON.stringify(blankReview.errors),
);

const emptyAccept = validateProgress(makeDoc([{ task: "T3 验收空", accept: "" }]));
check(
  "验收为空的 pass 被拒绝",
  emptyAccept.ok === false && emptyAccept.errors.some((e) => e.includes("验收")),
  JSON.stringify(emptyAccept.errors),
);

const xDoc = makeDoc([{ task: "T4 五维出现 x", plan: "x", initialPass: "" }]);
const xResult = validateProgress(xDoc);
check(
  "五维出现 x 被拒绝",
  xResult.ok === false &&
    xResult.errors.some((e) => e.includes("计划") && e.includes("✔")),
  JSON.stringify(xResult.errors),
);
const crossDoc = makeDoc([{ task: "T4b 五维出现 ✗", test: "✗", initialPass: "" }]);
check(
  "五维出现 ✗ 被拒绝",
  validateProgress(crossDoc).ok === false,
  JSON.stringify(validateProgress(crossDoc).errors),
);
const reviewXDoc = makeDoc([
  {
    task: "T4d 复核列带 x",
    review: "x 复核:ses_test003@2026-12-07T12:00:00+08:00",
  },
]);
const reviewX = validateProgress(reviewXDoc);
check(
  "复核列以 x 开头即使带标记也被拒绝",
  reviewX.ok === false && reviewX.errors.some((e) => e.includes("复核")),
  JSON.stringify(reviewX.errors),
);
const flagDoc = makeDoc([{ task: "T4c 非法通过标识", initialPass: "fail" }]);
const flagResult = validateProgress(flagDoc);
check(
  "通过标识出现 fail 被拒绝",
  flagResult.ok === false &&
    flagResult.errors.some((e) => e.includes("pass 或空")),
  JSON.stringify(flagResult.errors),
);

console.log("\n=== 5. 统计一致性 ===");
const totalMismatch = validateProgress(makeDoc([{ task: "T5 统计测试" }], { total: 2 }));
check(
  "统计任务总数不符被拒绝",
  totalMismatch.ok === false &&
    totalMismatch.errors.some(
      (e) => e.includes("统计不符") && e.includes("任务总数"),
    ),
  JSON.stringify(totalMismatch.errors),
);
const passMismatch = validateProgress(makeDoc([{ task: "T5b 统计测试" }], { pass: 0 }));
check(
  "统计当前 pass 不符被拒绝",
  passMismatch.ok === false &&
    passMismatch.errors.some((e) => e.includes("当前 pass")),
  JSON.stringify(passMismatch.errors),
);
const missingStats = validateProgress(makeDoc([{ task: "T5c" }]).replace(/## 统计[\s\S]*$/, ""));
check(
  "缺统计段被拒绝",
  missingStats.ok === false && missingStats.errors.some((e) => e.includes("统计")),
  JSON.stringify(missingStats.errors),
);

const reworkDoc = makeDoc([
  { task: "T6 返工中", initialPass: "", reworkReason: "复核未通过，返工中" },
]);
const reworkResult = validateProgress(reworkDoc);
check(
  "未 pass 且有复盘原因计为返工中",
  reworkResult.ok === true && reworkResult.stats.rework === 1,
  JSON.stringify({ stats: reworkResult.stats, errors: reworkResult.errors }),
);
const blockedDoc = makeDoc([
  { task: "T7 阻塞", initialPass: "", reworkReason: "阻塞：等待外部服务" },
]);
const blockedResult = validateProgress(blockedDoc);
check(
  "复盘原因标记阻塞计为阻塞",
  blockedResult.ok === true && blockedResult.stats.blocked === 1,
  JSON.stringify({ stats: blockedResult.stats, errors: blockedResult.errors }),
);

const reworkPassDoc = makeDoc([
  {
    task: "T8 复盘通过",
    accept: "",
    initialPass: "",
    reworkReason: "验收未达标，返工后复测",
    reworkTest: "✔",
    reworkAccept: "✔",
    reworkPass: "pass",
  },
]);
const reworkPassResult = validateProgress(reworkPassDoc);
check(
  "复盘 pass 合法（初盘验收空、复盘验收 ✔）",
  reworkPassResult.ok === true,
  JSON.stringify(reworkPassResult.errors),
);

console.log("\n=== 6. detail 汇总 ===");
const mainDoc = makeDoc([
  {
    task: "T9 主表汇总任务",
    evidence: `detail:${DETAIL_FILE}#task-demo；node tests/demo.mjs → exit 0`,
  },
]);
const detailOk = makeDetail([
  { task: "D1 detail 任务", evidence: "node tests/detail.mjs → exit 0" },
]);
const rollupOk = rollupDetail(mainDoc, [{ file: DETAIL_FILE, markdown: detailOk }]);
check(
  "主 pass + detail 全 pass 汇总成功",
  rollupOk.ok === true,
  JSON.stringify(rollupOk.errors),
);
const rollupMap = rollupDetail(mainDoc, { [DETAIL_FILE]: detailOk });
check(
  "details 传对象映射也支持",
  rollupMap.ok === true,
  JSON.stringify(rollupMap.errors),
);
const rollupMapped = rollupDetail(
  mainDoc,
  new Map([[`detail:\`${DETAIL_FILE}#task-demo\``, detailOk]]),
);
check(
  "details 传 Map 且名称带前缀/反引号/锚点也支持",
  rollupMapped.ok === true,
  JSON.stringify(rollupMapped.errors),
);
const noAnchorMain = makeDoc([
  {
    task: "T9b 无锚点引用",
    evidence: `detail:${DETAIL_FILE}；node tests/demo.mjs → exit 0`,
  },
]);
const rollupNoAnchor = rollupDetail(noAnchorMain, [{ file: DETAIL_FILE, markdown: detailOk }]);
check(
  "detail 引用无 #task 锚点也可识别",
  rollupNoAnchor.ok === true,
  JSON.stringify(rollupNoAnchor.errors),
);

const detailFail = makeDetail([{ task: "D2 未通过", initialPass: "" }]);
const rollupFail = rollupDetail(mainDoc, [{ file: DETAIL_FILE, markdown: detailFail }]);
check(
  "detail 内存在未 pass 行时汇总失败",
  rollupFail.ok === false && rollupFail.errors.some((e) => e.includes("未 pass")),
  JSON.stringify(rollupFail.errors),
);
const rollupMissing = rollupDetail(mainDoc, []);
check(
  "主 pass 引用的 detail 不存在时失败",
  rollupMissing.ok === false &&
    rollupMissing.errors.some((e) => e.includes("不存在")),
  JSON.stringify(rollupMissing.errors),
);
const noRefDoc = makeDoc([
  { task: "T10 未引用 detail", evidence: "node tests/x.mjs → exit 0" },
]);
const rollupNoRef = rollupDetail(noRefDoc, []);
check(
  "主 pass 未引用 detail 时失败",
  rollupNoRef.ok === false &&
    rollupNoRef.errors.some((e) => e.includes("未引用 detail")),
  JSON.stringify(rollupNoRef.errors),
);
const detailNoReview = makeDetail([{ task: "D3 缺复核", review: "✔" }]);
const rollupNoReview = rollupDetail(mainDoc, [
  { file: DETAIL_FILE, markdown: detailNoReview },
]);
check(
  "detail pass 行缺复核标记时汇总失败",
  rollupNoReview.ok === false &&
    rollupNoReview.errors.some((e) => e.includes("复核")),
  JSON.stringify(rollupNoReview.errors),
);

console.log("\n=== 7. 结构边界 ===");
const badHeaderDoc = renderProgressTemplate().replaceAll(
  PROGRESS_HEADER,
  PROGRESS_HEADER.replace("| 复核 |", "| 复核X |"),
);
check(
  "表头被改动后解析报错",
  parseProgress(badHeaderDoc).errors.some((e) => e.includes("表头")),
  JSON.stringify(parseProgress(badHeaderDoc).errors),
);
const wrongColumnsDoc = [
  "## 错误列数",
  "",
  PROGRESS_HEADER,
  SEPARATOR,
  "| 少列任务 | 标准 | ✔ |",
  "",
].join("\n");
check(
  "任务行列数不等于 15 时报错",
  parseProgress(wrongColumnsDoc).errors.some((e) => e.includes("列数")),
  JSON.stringify(parseProgress(wrongColumnsDoc).errors),
);
const escapedPipeDoc = makeDoc([
  {
    task: "T11 管道字符",
    evidence: "node tests/a.mjs → exit 0；日志含 a\\|b",
  },
]);
const escapedPipe = parseProgress(escapedPipeDoc);
check(
  "证据中的转义竖线不破坏 15 列",
  escapedPipe.rows.length === 1 && escapedPipe.rows[0].evidence.includes("a|b"),
  JSON.stringify({ errors: escapedPipe.errors, evidence: escapedPipe.rows[0]?.evidence }),
);
const multiDoc = makeDoc([{ task: "T12 主表任务" }]) + "\n" + makeDetail([{ task: "D4 分支任务" }]);
const multiParsed = parseProgress(multiDoc);
check(
  "多表合并解析为 2 行",
  multiParsed.rows.length === 2,
  String(multiParsed.rows.length),
);

console.log("\n================ 汇总 ================");
console.log(`总计 ${total} 项，失败 ${failed} 项`);
if (failed > 0) {
  console.log("失败清单：");
  for (const name of failedNames) console.log("  - " + name);
}
console.log(failed > 0 ? "PROGRESS-FORMAT FAIL" : "PROGRESS-FORMAT OK");
process.exit(failed > 0 ? 1 : 0);
