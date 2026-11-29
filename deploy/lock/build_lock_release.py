"""日记本上锁：从现行 release 做出新 release（VM 上用 root 跑）。

跟上一次部署一样，release 有仓库里没有的补丁，所以不能用仓库重建：只在现行 release 的复本上做这几件事，
任何一个接点对不上就整个停下、一个档都不写：

1. dsh-social-runtime/ 多两个档：tools-lock.mjs、tools-lock-core.mjs（上锁的外挂）；
2. dsh-social-runtime/package.json 的 exports 多 "./tools-lock"；
3. web/cordis.patch.yml 最后加上：sandbox 的 runnerCommand 指到 run.py、停用原本的 fs-sandbox、载入 tools-lock；
4. 顺便：回忆守门员的判断原本用 ctx.logger.info 印（正式宿主上看不到），改成写到 stdout（进 journal）。
   那一行只有讯息编号、要不要翻、是不是明确在问、花了几毫秒，没有内文。

用法：
  python3 build_lock_release.py stage <旧 release 目录> <新目录> <放 tools-lock*.mjs 的目录> [--lock-dir D] [--socket S] [--tools-group G]
      只做一份复本（沙盒用，不写 MANIFEST、不上锁）。
  python3 build_lock_release.py release <新 release 名字> <放 tools-lock*.mjs 的目录> [同上的选项]
      照 freeze.py 的规矩从 current 做出真正的 release（MANIFEST、唯读），核对只差这 5 个档。不会切换过去。
"""

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path("/opt/dsh/heartbeat-trust-db2df")
LOCK_DIR = "/opt/dsh/vendor/dsh-tools-lock-0.1.0"
SOCKET = "/run/dsh-tools/tools.sock"
TOOLS_GROUP = "dsh-tools"
PYTHON = "/usr/bin/python3"
PLUGIN_FILES = ("tools-lock.mjs", "tools-lock-core.mjs")
CHANGED = sorted([
    "web/cordis.patch.yml",
    "web/node_modules/dsh-social-runtime/package.json",
    "web/node_modules/dsh-social-runtime/index.mjs",
    *[f"web/node_modules/dsh-social-runtime/{name}" for name in PLUGIN_FILES],
])

GATE_OLD = (
    "\t\t\tthis.ctx.logger?.info?.(\n"
    "\t\t\t\t`回忆守门员 #${source.messageId}：` +\n"
)
GATE_NEW = (
    "\t\t\t// 正式宿主上 logger.info 不会进 journal；这一行只有编号与判断，没有内文。\n"
    "\t\t\tprocess.stdout.write(\n"
    "\t\t\t\t`回忆守门员 #${source.messageId}：` +\n"
)
GATE_TAIL_OLD = "\t\t\t\t\t`，${Date.now() - started} ms`,\n\t\t\t);\n"
GATE_TAIL_NEW = "\t\t\t\t\t`，${Date.now() - started} ms\\n`,\n\t\t\t);\n"


class Mismatch(Exception):
    pass


def runner(lock_dir):
    return [PYTHON, "-I", "-S", f"{lock_dir}/run.py"]


def patch_gate_log(text):
    if text.count(GATE_OLD) != 1:
        raise Mismatch("index.mjs：回忆守门员那一行对不上（或已经改过）")
    start = text.index(GATE_OLD)
    tail = text.find(GATE_TAIL_OLD, start)
    if tail < 0 or tail - start > 600:
        raise Mismatch("index.mjs：回忆守门员那一行的结尾对不上")
    if "import process from 'node:process';" not in text:
        raise Mismatch("index.mjs：没有 import process")
    return text[:start] + GATE_NEW + text[start + len(GATE_OLD):tail] + GATE_TAIL_NEW + text[tail + len(GATE_TAIL_OLD):]


def patch_package(text):
    data = json.loads(text)
    exports = data.get("exports")
    if not isinstance(exports, dict) or "./tools-lock" in exports or exports.get(".") != "./index.mjs":
        raise Mismatch("package.json：exports 对不上（或已经有 tools-lock）")
    exports["./tools-lock"] = "./tools-lock.mjs"
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def yaml_list(items, indent):
    pad = " " * indent
    return "".join(f"{pad}- {quote(item)}\n" for item in items)


def quote(value):
    return "'" + value.replace("'", "''") + "'"


def patch_cordis(text, lock_dir=LOCK_DIR, socket=SOCKET, group=TOOLS_GROUP):
    for marker in ("tools-lock", "id: sandbox\n", "id: fs-sandbox\n", "runnerCommand"):
        if marker in text:
            raise Mismatch(f"cordis.patch.yml：已经有 {marker.strip()}")
    if not text.endswith("\n") or "- id: social-runtime\n" not in text or "groupTools:" not in text:
        raise Mismatch("cordis.patch.yml：跟现行 release 的格式对不上")
    cmd = runner(lock_dir)
    block = (
        "- id: sandbox\n"
        "  config:\n"
        "    runnerCommand:\n" + yaml_list([*cmd, "--socket", socket], 4) +
        "    runnerFailureSignatures:\n" + yaml_list(["dsh-tools-run:"], 4) +
        "- id: fs-sandbox\n"
        "  disabled: true\n"
        "- insert:\n"
        "  - id: tools-lock\n"
        "    name: dsh-social-runtime/tools-lock\n"
        "    config:\n"
        f"      socket: {quote(socket)}\n"
        "      runner:\n" + yaml_list(cmd, 6) +
        f"      toolsGroup: {quote(group)}\n"
    )
    return text + block


def stage(old, new, files, lock_dir=LOCK_DIR, socket=SOCKET, group=TOOLS_GROUP):
    """在 new（不存在的目录）做一份打好补丁的复本。先全部算好再写，对不上就什么都不写。"""
    old, new, files = Path(old), Path(new), Path(files)
    if new.exists():
        raise Mismatch(f"{new} 已经存在")
    social = Path("web/node_modules/dsh-social-runtime")
    texts = {
        "web/cordis.patch.yml": patch_cordis((old / "web/cordis.patch.yml").read_text(encoding="utf-8"), lock_dir, socket, group),
        str(social / "package.json"): patch_package((old / social / "package.json").read_text(encoding="utf-8")),
        str(social / "index.mjs"): patch_gate_log((old / social / "index.mjs").read_text(encoding="utf-8")),
    }
    for name in PLUGIN_FILES:
        if (old / social / name).exists():
            raise Mismatch(f"{name} 已经在 release 里")
        texts[str(social / name)] = (files / name).read_text(encoding="utf-8")
    shutil.copytree(old, new, symlinks=True)
    os.chmod(new, 0o755)
    for rel, text in texts.items():
        target = new / rel
        os.chmod(target.parent, 0o755)
        if target.exists():
            os.chmod(target, 0o644)
            target.unlink()
        target.write_text(text, encoding="utf-8")
    return sorted(texts)


def release(name, files, **kw):
    sys.path.insert(0, str(ROOT / "tools"))
    import freeze
    if not freeze.re.fullmatch(r"[a-z0-9-]{3,72}", name):
        raise Mismatch("名字不合 freeze.py 的规矩（小写、数字、-，3～72 字）")
    current = os.readlink(ROOT / "current")
    old = ROOT / current
    new = ROOT / "releases" / name
    if new.exists():
        raise Mismatch("新 release 已经存在")
    old_manifest = json.loads((old / "MANIFEST.json").read_bytes())
    if freeze.file_manifest(old) != old_manifest:
        raise Mismatch("现行 release 跟它的 MANIFEST 对不上")
    tmp = Path(tempfile.mkdtemp(prefix=".stage-", dir=ROOT / "releases"))
    tmp.rmdir()
    try:
        stage(old, tmp, files, **kw)
        (tmp / "MANIFEST.json").unlink()
        manifest = freeze.file_manifest(tmp)
        changed = sorted(k for k in set(manifest) | set(old_manifest) if manifest.get(k) != old_manifest.get(k))
        if changed != CHANGED:
            raise Mismatch(f"跟预期的差异不一样：{changed}")
        (tmp / "MANIFEST.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
        freeze.lock_tree(tmp)
        tmp.rename(new)
        freeze.fsync_dir(ROOT / "releases")
    except BaseException:
        if tmp.exists():
            for p in [*tmp.rglob("*"), tmp]:
                if not p.is_symlink() and p.is_dir():
                    os.chmod(p, 0o755)
            shutil.rmtree(tmp)
        raise
    if freeze.file_manifest(new) != json.loads((new / "MANIFEST.json").read_bytes()):
        raise Mismatch("新 release 写完以后跟 MANIFEST 对不上")
    if freeze.file_manifest(old) != old_manifest:
        raise Mismatch("现行 release 被动到了")
    print("新 release 做好了：", name, "（从", current, "）")
    for c in changed:
        print("  ", c, manifest[c]["sha256"][:16], "新增" if c not in old_manifest else "替换")
    print("MANIFEST sha256", freeze.digest(new / "MANIFEST.json"))


def options(args):
    kw = {}
    for flag, key in (("--lock-dir", "lock_dir"), ("--socket", "socket"), ("--tools-group", "group")):
        if flag in args:
            i = args.index(flag)
            kw[key] = args[i + 1]
            del args[i:i + 2]
    return kw


def main(argv):
    args = list(argv)
    kw = options(args)
    try:
        if args[:1] == ["stage"] and len(args) == 4:
            for rel in stage(args[1], args[2], args[3], **kw):
                print("改了", rel)
        elif args[:1] == ["release"] and len(args) == 3:
            release(args[1], args[2], **kw)
        else:
            print(__doc__)
            return 2
    except Mismatch as error:
        print("停下（没有写任何档）：", error)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
