// jobs：并行度公式与有界并发
import { autoJobs, mapLimit } from "../engine/jobs.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

check("12 核 → 4", autoJobs({ cores: 12, items: 5000, freeMB: 8000 }) === 4, String(autoJobs({ cores: 12, items: 5000, freeMB: 8000 })));
check("6 核 → 2", autoJobs({ cores: 6, items: 5000, freeMB: 8000 }) === 2, String(autoJobs({ cores: 6, items: 5000, freeMB: 8000 })));
check("2 核 → 1", autoJobs({ cores: 2, items: 5000, freeMB: 8000 }) === 1, String(autoJobs({ cores: 2, items: 5000, freeMB: 8000 })));
check("小库强制 1", autoJobs({ cores: 12, items: 999, freeMB: 8000 }) === 1, String(autoJobs({ cores: 12, items: 999, freeMB: 8000 })));
check("低内存强制 1", autoJobs({ cores: 12, items: 5000, freeMB: 1024 }) === 1, String(autoJobs({ cores: 12, items: 5000, freeMB: 1024 })));

const seen = [];
const start = Date.now();
const out = await mapLimit([1, 2, 3, 4, 5, 6], 3, async (n) => {
  seen.push(n);
  await new Promise((r) => setTimeout(r, 30));
  return n * 2;
});
const ms = Date.now() - start;
check("mapLimit 保持顺序", JSON.stringify(out) === "[2,4,6,8,10,12]", JSON.stringify(out));
check("mapLimit 有界并发（约 2 轮）", ms >= 50 && ms < 200, ms + "ms");
check("mapLimit 处理全部", seen.length === 6, String(seen.length));

console.log(fail === 0 ? "\nJOBS OK" : "\nJOBS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);