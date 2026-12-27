#!/usr/bin/env python3
"""Syntax + ES5 compatibility check for all JavaScript in the project.

Old webOS TVs ship Chromium 38/53 and Node.js 0.12, so the code must stay
ES5. Syntax is checked with gjs (SpiderMonkey) when available, ES6+ features
with simple patterns (comments and strings are stripped first).
"""
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIRS = ["app/js", "app/webOSUserScripts", "service", "service/lib"]

ES6 = [
    (r"=>", "arrow function"),
    (r"\blet\s", "let"),
    (r"\bconst\s", "const"),
    (r"\bclass\s+[A-Z]", "class"),
    (r"\.\.\.[A-Za-z_\[]", "spread/rest"),
    (r"\basync\s+function\b|\bawait\s", "async/await"),
    (r"\bfor\s*\([^)]*\bof\b", "for...of"),
    (r"(?<!\bu)(?<!this)(?<!self)(?<!App)\.(includes|find|findIndex|startsWith|endsWith|padStart|repeat)\(", "ES2015+ method"),
    (r"Object\.(assign|values|entries)\(", "ES2015+ Object method"),
]


def strip(src):
    out, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        if src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            seg = src[i:(n if j < 0 else j + 2)]
            out.append("\n" * seg.count("\n"))
            i = n if j < 0 else j + 2
        elif c in "'\"`":
            if c == "`":
                out.append("`")
            j = i + 1
            while j < n and src[j] != c:
                j += 2 if src[j] == "\\" else 1
            out.append('""')
            i = j + 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def files():
    for d in DIRS:
        p = os.path.join(ROOT, d)
        if not os.path.isdir(p):
            continue
        for f in sorted(os.listdir(p)):
            if f.endswith(".js"):
                yield os.path.join(p, f)


def main():
    bad = 0
    gjs = shutil.which("gjs")
    for path in files():
        rel = os.path.relpath(path, ROOT)
        src = open(path, encoding="utf-8").read()
        code = strip(src)
        for lineno, line in enumerate(code.split("\n"), 1):
            for pat, what in ES6:
                if re.search(pat, line):
                    print(f"{rel}:{lineno}: ES6+ feature ({what}): {src.split(chr(10))[lineno-1].strip()[:90]}")
                    bad += 1
        if gjs:
            js = "try { new Function(%s); } catch (e) { print(e.lineNumber + ': ' + e.message); imports.system.exit(1); }" % json.dumps(src)
            r = subprocess.run([gjs, "-c", js], capture_output=True, text=True)
            if r.returncode != 0:
                print(f"{rel}: syntax error at line {r.stdout.strip() or r.stderr.strip()}")
                bad += 1
    for j in ["app/appinfo.json", "service/package.json", "service/services.json"]:
        try:
            json.load(open(os.path.join(ROOT, j), encoding="utf-8"))
        except Exception as e:  # noqa
            print(f"{j}: invalid JSON: {e}")
            bad += 1
    if not gjs:
        print("note: gjs not found, syntax not checked")
    print("OK" if not bad else f"{bad} problem(s)")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
