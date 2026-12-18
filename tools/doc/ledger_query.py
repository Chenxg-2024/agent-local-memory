#!/usr/bin/env python3
# 1.5.1 资产台账分片查询：禁止整读，单次输出 <= 150 行。
# 用法：
#   python -X utf8 tools/doc/ledger_query.py --project <dir> --list
#   python -X utf8 tools/doc/ledger_query.py --project <dir> --query <关键词>
#   python -X utf8 tools/doc/ledger_query.py --project <dir> --anchor "#脚本"
import argparse
import os
import sys

LEDGER_REL = os.path.join("docs", "资产台账.md")
MAX_LINES = 150


def read_ledger(project):
    path = os.path.join(project, LEDGER_REL)
    if not os.path.exists(path):
        raise SystemExit("台账不存在：" + path)
    with open(path, "r", encoding="utf-8") as f:
        return path, f.read().splitlines()


def split_row(line):
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|"):
        text = text[:-1]
    return [cell.strip() for cell in text.split("|")]


def is_asset_row(line):
    cells = split_row(line)
    return bool(cells) and len(cells) >= 12 and cells[0].startswith("A-")


def asset_rows(lines):
    rows = []
    header = None
    for i, line in enumerate(lines):
        if line.strip().startswith("| 序号 | 资产名称 |"):
            header = split_row(line)
            continue
        if header and is_asset_row(line):
            rows.append((i + 1, dict(zip(header, split_row(line)))))
    return rows


def print_rows(rows, limit=MAX_LINES):
    for lineno, row in rows[:limit]:
        print(
            "%s | %s | %s | %s | %s"
            % (
                row.get("序号", ""),
                row.get("资产名称", ""),
                row.get("资产类型", ""),
                row.get("有效性", ""),
                row.get("位置", ""),
            )
        )
    if len(rows) > limit:
        print("... 还有 %d 条，请用 --query/--anchor 缩小范围" % (len(rows) - limit))


def cmd_list(lines):
    rows = asset_rows(lines)
    by_type = {}
    for _, row in rows:
        key = row.get("资产类型", "") or "(空)"
        by_type[key] = by_type.get(key, 0) + 1
    print("分片统计（共 %d 条资产）" % len(rows))
    for key in sorted(by_type):
        print("- %s: %d" % (key, by_type[key]))
    print("提示：用 --query <关键词> 或 --anchor \"#<类型>\" 局部读取；单次输出 <= 150 行。")


def cmd_query(lines, keyword):
    needle = keyword.lower()
    rows = [
        (n, row)
        for n, row in asset_rows(lines)
        if needle in " ".join(str(v) for v in row.values()).lower()
    ]
    if not rows:
        print("未命中：" + keyword)
        return 1
    print_rows(rows)
    return 0


def cmd_anchor(lines, anchor):
    key = anchor.lstrip("#").strip()
    rows = [(n, row) for n, row in asset_rows(lines) if str(row.get("资产类型", "")) == key]
    if not rows:
        print("未命中分片：" + anchor)
        return 1
    print_rows(rows)
    return 0


def main():
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--project", default=os.getcwd())
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--query")
    parser.add_argument("--anchor")
    args = parser.parse_args()
    path, lines = read_ledger(args.project)
    print("台账：" + path)
    if args.list:
        cmd_list(lines)
        return 0
    if args.query:
        return cmd_query(lines, args.query)
    if args.anchor:
        return cmd_anchor(lines, args.anchor)
    print("请指定 --list / --query / --anchor")
    return 2


if __name__ == "__main__":
    sys.exit(main())
