#!/usr/bin/env python3
"""Builds the webOS IPK and the Homebrew Channel repository files.

No ares-cli / Node.js needed: an IPK is an `ar` archive holding
debian-binary, control.tar.gz and data.tar.gz, laid out the way
`ares-package` produces it.

    python3 tools/build.py                  # dist/<id>_<version>_all.ipk + manifest
    python3 tools/build.py --repo owner/name

Outputs:
    dist/<id>_<version>_all.ipk
    dist/<id>.manifest.json      upload to the GitHub release
    repo/apps.json               commit; add its raw URL in Homebrew Channel
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import sys
import tarfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_REPO = "darkonline/ha-webos"
SKIP = {".DS_Store", "Thumbs.db"}


def load(path):
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        return json.load(f)


def add_tree(tar, src_dir, dest_prefix, mtime, added_dirs):
    """Adds src_dir under ./dest_prefix, creating parent directory entries."""
    parts = dest_prefix.strip("/").split("/")
    for i in range(1, len(parts) + 1):
        add_dir(tar, "/".join(parts[:i]) + "/", mtime, added_dirs)
    for base, dirs, files in os.walk(src_dir):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "data")
        rel = os.path.relpath(base, src_dir)
        dest_base = dest_prefix if rel == "." else dest_prefix + "/" + rel.replace(os.sep, "/")
        add_dir(tar, dest_base + "/", mtime, added_dirs)
        for name in sorted(files):
            if name in SKIP or name.startswith("."):
                continue
            add_file(tar, os.path.join(base, name), dest_base + "/" + name, mtime)


def add_dir(tar, arcname, mtime, added_dirs):
    if arcname in added_dirs:
        return
    added_dirs.add(arcname)
    info = tarfile.TarInfo(arcname)
    info.type = tarfile.DIRTYPE
    info.mode = 0o755
    info.mtime = mtime
    info.uname = info.gname = "root"
    tar.addfile(info)


def add_bytes(tar, arcname, data, mtime, mode=0o644):
    info = tarfile.TarInfo(arcname)
    info.size = len(data)
    info.mode = mode
    info.mtime = mtime
    info.uname = info.gname = "root"
    tar.addfile(info, io.BytesIO(data))


def add_file(tar, path, arcname, mtime):
    with open(path, "rb") as f:
        data = f.read()
    mode = 0o755 if os.access(path, os.X_OK) and not path.endswith((".js", ".json", ".png", ".css", ".html")) else 0o644
    add_bytes(tar, arcname, data, mtime, mode)


def targz(build, mtime):
    raw = io.BytesIO()
    with gzip.GzipFile(fileobj=raw, mode="wb", mtime=mtime) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tar:
            build(tar)
    return raw.getvalue()


def ar_member(name, data, mtime):
    header = (
        name.ljust(16)[:16]
        + str(mtime).ljust(12)
        + "0".ljust(6)
        + "0".ljust(6)
        + "100644".ljust(8)
        + str(len(data)).ljust(10)
        + "`\n"
    ).encode("ascii")
    out = header + data
    if len(data) % 2:
        out += b"\n"
    return out


def dir_size(path):
    total = 0
    for base, _, files in os.walk(path):
        for f in files:
            total += os.path.getsize(os.path.join(base, f))
    return total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", DEFAULT_REPO))
    ap.add_argument("--out", default=os.path.join(ROOT, "dist"))
    args = ap.parse_args()

    appinfo = load("app/appinfo.json")
    spkg = load("service/package.json")
    services = load("service/services.json")
    app_id = appinfo["id"]
    version = appinfo["version"]
    service_id = spkg["name"]

    problems = []
    if spkg.get("version") != version:
        problems.append(f"service/package.json version {spkg.get('version')} != appinfo {version}")
    if services.get("id") != service_id or not service_id.startswith(app_id + "."):
        problems.append("service id must equal package.json name and start with the app id")
    for f in ("icon", "largeIcon"):
        if not os.path.exists(os.path.join(ROOT, "app", appinfo[f])):
            problems.append(f"missing app/{appinfo[f]} (run: gjs -m tools/render-icons.js)")
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 1

    mtime = int(os.environ.get("SOURCE_DATE_EPOCH", time.time()))
    packageinfo = {
        "id": app_id,
        "version": version,
        "app": app_id,
        "services": [service_id],
    }

    def build_data(tar):
        added = set()
        add_tree(tar, os.path.join(ROOT, "app"), f"usr/palm/applications/{app_id}", mtime, added)
        add_tree(tar, os.path.join(ROOT, "service"), f"usr/palm/services/{service_id}", mtime, added)
        add_dir(tar, "usr/palm/packages/", mtime, added)
        add_dir(tar, f"usr/palm/packages/{app_id}/", mtime, added)
        add_bytes(tar, f"usr/palm/packages/{app_id}/packageinfo.json",
                  (json.dumps(packageinfo, indent=2) + "\n").encode(), mtime)

    data_tgz = targz(build_data, mtime)
    installed_kb = (dir_size(os.path.join(ROOT, "app")) + dir_size(os.path.join(ROOT, "service"))) // 1024 + 1

    control = (
        f"Package: {app_id}\n"
        f"Version: {version}\n"
        "Section: misc\n"
        "Priority: optional\n"
        "Architecture: all\n"
        f"Installed-Size: {installed_kb}\n"
        f"Maintainer: {args.repo.split('/')[0]} <https://github.com/{args.repo}>\n"
        f"Description: {appinfo['title']}\n"
        "webOS-Package-Format-Version: 2\n"
        "webOS-Packager-Version: x.y.x\n"
    ).encode()

    def build_control(tar):
        add_bytes(tar, "control", control, mtime)

    control_tgz = targz(build_control, mtime)

    ipk = (
        b"!<arch>\n"
        + ar_member("debian-binary", b"2.0\n", mtime)
        + ar_member("control.tar.gz", control_tgz, mtime)
        + ar_member("data.tar.gz", data_tgz, mtime)
    )

    os.makedirs(args.out, exist_ok=True)
    ipk_name = f"{app_id}_{version}_all.ipk"
    ipk_path = os.path.join(args.out, ipk_name)
    with open(ipk_path, "wb") as f:
        f.write(ipk)
    sha = hashlib.sha256(ipk).hexdigest()

    gh = f"https://github.com/{args.repo}"
    raw = f"https://raw.githubusercontent.com/{args.repo}/main"
    release = f"{gh}/releases/download/v{version}"
    manifest = {
        "id": app_id,
        "version": version,
        "type": "web",
        "title": appinfo["title"],
        "appDescription": appinfo.get("appDescription", ""),
        "iconUri": f"{raw}/assets/icon-256.png",
        "sourceUrl": gh,
        "rootRequired": False,
        "ipkUrl": f"{release}/{ipk_name}",
        "ipkHash": {"sha256": sha},
        "ipkSize": len(ipk),
    }
    manifest_name = f"{app_id}.manifest.json"
    with open(os.path.join(args.out, manifest_name), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")

    repo_index = {
        "paging": {"page": 1, "count": 1, "maxPage": 1, "itemsTotal": 1, "prevUrl": None, "nextUrl": None},
        "packages": [{
            "id": app_id,
            "title": appinfo["title"],
            "iconUri": manifest["iconUri"],
            "manifestUrl": f"{release}/{manifest_name}",
            "manifest": manifest,
            "pool": "main",
            "category": "utility",
            "requirements": {"webosRelease": ">=3.0"},
            "shortDescription": "Home Assistant client: your dashboards, TV state sensors and notifications",
            "fullDescriptionUrl": f"{raw}/repo/description.html",
        }],
    }
    os.makedirs(os.path.join(ROOT, "repo"), exist_ok=True)
    with open(os.path.join(ROOT, "repo", "apps.json"), "w", encoding="utf-8") as f:
        json.dump(repo_index, f, indent=2, ensure_ascii=False)
        f.write("\n")

    print(f"{ipk_path}  {len(ipk)} bytes  sha256 {sha}")
    print(f"{os.path.join(args.out, manifest_name)}")
    print(f"{os.path.join(ROOT, 'repo', 'apps.json')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
