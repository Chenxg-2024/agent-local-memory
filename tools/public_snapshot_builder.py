# Author: Ansel · Chen
"""1.6.0-fixed-r2 T106 public snapshot builder (Python CLI; rules from public-snapshot-rules.json)."""
import hashlib
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RULES_PATH = os.path.join(HERE, "public-snapshot-rules.json")
# 盘符绝对路径：前面不能是字母/数字/+./-（避免命中 https:// 中的 s://），且盘符后不是双斜杠。
LOCAL_PATH_RE = re.compile(r"(?<![A-Za-z0-9+.\-])[A-Za-z]:[\\/](?![\\/])[^\s\"'<>|)]*")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_rules():
    with open(RULES_PATH, "r", encoding="utf-8") as f:
        rules = json.load(f)
    policy_rel = rules.get("policyFile")
    if policy_rel:
        policy_path = os.path.normpath(os.path.join(os.path.dirname(HERE), policy_rel))
        if os.path.isfile(policy_path):
            with open(policy_path, "r", encoding="utf-8") as f:
                policy = json.load(f)
            rules["skip"] = list(rules.get("skip", [])) + list(policy.get("skip", []))
            rules["replacements"] = list(policy.get("replacements", [])) + list(rules.get("replacements", []))
            rules["policyLoaded"] = True
        else:
            rules["policyLoaded"] = False
    return rules


def excluded(rel, skip):
    return any(rel == x or rel.startswith(x + "/") for x in skip)


ALLOW_EXTRA_EXT = {".exe", ".stdout", ".lock", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".woff", ".woff2", ".ttf", ".otf", ".onnx", ".bin", ".dll", ".node", ".wasm"}


ALLOW_DOT_DIRS = {".github", ".codebuddy-plugin"}
ALLOW_DOT_FILES = {".gitignore", ".gitattributes", ".releaserc.json", ".editorconfig"}


def is_hidden_dir(rel: str) -> bool:
    for part in [p for p in rel.split("/") if p]:
        if part.startswith(".") and part not in ALLOW_DOT_DIRS:
            return True
    return False


def is_sensitive(rel: str) -> bool:
    parts = [p for p in rel.split("/") if p]
    for i, part in enumerate(parts):
        if not part.startswith("."):
            continue
        if i == len(parts) - 1:
            if part not in ALLOW_DOT_FILES:
                return True
        elif part not in ALLOW_DOT_DIRS:
            return True
    return False


def clean_local_paths(text: str) -> str:
    return LOCAL_PATH_RE.sub("<local-path>", text)


def redact_with(text: str, repls) -> str:
    for r in repls:
        text = text.replace(r["from"], r["to"])
    return text


def build(source: str, out: str, manifest: str = "", dry_run: bool = False):
    rules = load_rules()
    skip = rules.get("skip", [])
    text_exts = {x.lower() for x in rules.get("textExtensions", [])}
    repls = rules.get("replacements", [])
    src = os.path.abspath(source)
    dst = os.path.abspath(out)
    if not source or not os.path.isdir(src):
        raise RuntimeError("source missing")
    if not out or dst == src or dst.startswith(src + os.sep) or src.startswith(dst + os.sep):
        raise RuntimeError("separate out dir required (not inside source)")
    if not dry_run:
        if os.path.isdir(dst):
            shutil.rmtree(dst)
        elif os.path.exists(dst):
            raise RuntimeError("out path exists and is not a directory")
        os.makedirs(dst, exist_ok=True)
    files = []
    excluded_list = []
    redactions = []
    for root, dirs, names in os.walk(src):
        dirs.sort()
        for d in list(dirs):
            absd = os.path.join(root, d)
            rel = os.path.relpath(absd, src).replace("\\", "/")
            if excluded(rel, skip) or is_hidden_dir(rel) or os.path.islink(absd):
                excluded_list.append(rel)
                dirs.remove(d)
        for name in sorted(names):
            absf = os.path.join(root, name)
            rel = os.path.relpath(absf, src).replace("\\", "/")
            if excluded(rel, skip) or is_sensitive(rel) or os.path.islink(absf):
                excluded_list.append(rel)
                continue
            ext_part = os.path.splitext(rel)[1].lower()
            if ext_part and ext_part not in text_exts and ext_part not in ALLOW_EXTRA_EXT:
                excluded_list.append(rel)
                continue
            with open(absf, "rb") as f:
                raw = f.read()
            source_sha = sha256(raw)
            output = raw
            changed = 0
            if os.path.splitext(rel)[1].lower() in text_exts:
                text = raw.decode("utf-8", errors="replace")
                before = text
                for r in repls:
                    n = text.count(r["from"])
                    if n:
                        text = text.replace(r["from"], r["to"])
                        changed += n
                if rules.get("redactLocalPaths"):
                    path_hits = len(LOCAL_PATH_RE.findall(text))
                    new_text = clean_local_paths(text)
                    if new_text != text:
                        changed += max(1, path_hits)
                        text = new_text
                if text != before:
                    output = text.encode("utf-8")
                    redactions.append({"path": rel, "count": changed})
            dest = os.path.join(dst, *rel.split("/"))
            if not dry_run:
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with open(dest, "wb") as f:
                    f.write(output)
            files.append({"path": rel, "bytes": len(output), "sha256": sha256(output), "sourceSha256": source_sha, "redacted": changed})
    data = {
        "schema": 1,
        "generator": "tools/build-public-snapshot.mjs+public_snapshot_builder.py",
        "rules": {"skip": [redact_with(x, repls) for x in skip], "neverCopySensitive": True, "policyLoaded": bool(rules.get("policyLoaded"))},
        "counts": {"files": len(files), "excluded": len(excluded_list), "redactions": sum(r["count"] for r in redactions)},
        "files": files,
        "excluded": sorted(redact_with(x, repls) for x in excluded_list),
        "redactions": redactions,
    }
    mpath = os.path.abspath(manifest) if manifest else os.path.join(dst, "manifest.json")
    if not dry_run:
        os.makedirs(os.path.dirname(mpath), exist_ok=True)
        with open(mpath, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
    return {"ok": True, "out": dst, "manifest": mpath, "counts": data["counts"]}


def verify(out: str, manifest: str = ""):
    rules = load_rules()
    repls = rules.get("replacements", [])
    text_exts = {x.lower() for x in rules.get("textExtensions", [])}
    dst = os.path.abspath(out)
    mpath = os.path.abspath(manifest) if manifest else os.path.join(dst, "manifest.json")
    with open(mpath, "r", encoding="utf-8") as f:
        data = json.load(f)
    bad = 0
    issues = []
    expected = {str(row.get("path", "")) for row in data.get("files", [])}
    try:
        expected.add(os.path.relpath(mpath, dst).replace("\\", "/"))
    except Exception:
        pass
    actual = set()
    for root, dirs, names in os.walk(dst):
        for d in list(dirs):
            absd = os.path.join(root, d)
            if os.path.islink(absd):
                actual.add(os.path.relpath(absd, dst).replace("\\", "/"))
                dirs.remove(d)
        for name in names:
            absf = os.path.join(root, name)
            actual.add(os.path.relpath(absf, dst).replace("\\", "/"))
    for extra in sorted(actual - expected):
        bad += 1
        issues.append({"path": extra, "why": "extra"})
    for row in data.get("files", []):
        absf = os.path.join(dst, *row["path"].split("/"))
        if not os.path.isfile(absf):
            bad += 1
            issues.append({"path": row["path"], "why": "missing"})
            continue
        with open(absf, "rb") as f:
            raw = f.read()
        if sha256(raw) != row.get("sha256"):
            bad += 1
            issues.append({"path": row["path"], "why": "sha"})
        if os.path.splitext(row["path"])[1].lower() not in text_exts:
            continue
        text = raw.decode("utf-8", errors="replace")
        if any(r["from"] in text for r in repls):
            bad += 1
            issues.append({"path": row["path"], "why": "token"})
        if clean_local_paths(text) != text:
            bad += 1
            issues.append({"path": row["path"], "why": "local-path"})
    return {"ok": bad == 0, "bad": bad, "issues": issues[:20], "files": len(data.get("files", [])), "manifest": mpath}


if __name__ == "__main__":
    args = sys.argv[1:]
    flags = {}
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            k = a[2:]
            if i + 1 < len(args) and not args[i + 1].startswith("--"):
                flags[k] = args[i + 1]
                i += 2
            else:
                flags[k] = True
                i += 1
        else:
            i += 1
    src = flags.get("source", os.path.dirname(HERE))
    out = flags.get("out")
    if not out:
        print("usage: python tools/public_snapshot_builder.py --source <src> --out <snapshot> [--manifest <path>] [--dry-run]")
        sys.exit(2)
    try:
        if flags.get("verify"):
            res = verify(out, flags.get("manifest", ""))
            print(json.dumps(res, ensure_ascii=False, indent=2))
            sys.exit(0 if res["ok"] else 1)
        print(json.dumps(build(src, out, flags.get("manifest", ""), bool(flags.get("dry-run"))), ensure_ascii=False, indent=2))
    except Exception as e:
        print("build-public-snapshot FAIL: " + str(e))
        sys.exit(1)
