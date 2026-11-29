"""日记本上锁：从现行 release 做出新 release（VM 上用 root 跑）。

跟上一次部署一样，release 有仓库里没有的补丁，所以不能用仓库重建：只在现行 release 的复本上做这几件事，
任何一个接点对不上就整个停下、一个档都不写：

1. dsh-social-runtime/ 多两个档：tools-lock.mjs、tools-lock-core.mjs（上锁的外挂）；
2. dsh-social-runtime/package.json 的 exports 多 "./tools-lock"；
3. web/cordis.patch.yml 最后加上：sandbox 的 runnerCommand 指到 run.py（不带 socket）、停用原本的 fs-sandbox、
   载入 tools-lock（每个可见范围的帐号、socket、工作区、/tmp，与心跳会话借用的工作区）；
4. 顺便：回忆守门员的判断原本用 ctx.logger.info 印（正式宿主上看不到），改成写到 stdout（进 journal）。
   那一行只有讯息编号、要不要翻、是不是明确在问、花了几毫秒，没有内文。
5. 第 1 轮审查：附件与动图（High 2，与依可见范围分工作区）
   - gif-tools.mjs 整个换成仓库的（现行 release 的这个档要跟审过的基准一字不差，用 sha256 核对）；
   - discord-tools.mjs 只换三段（import、附件把关、discordTools 开头）与结尾一行，每一段换之前都核对
     现行 release 的那一段跟审过的基准一字不差（sha256）。

用法：
  python3 build_lock_release.py stage <旧 release 目录> <新目录> <仓库的 deploy/social> [--lock-dir D] [--srv S]
        [--run-dir R] [--tmp-base T] [--group-user U] [--owner-user U] [--heartbeat-from H]
      只做一份复本（沙盒用，不写 MANIFEST、不上锁）。
  python3 build_lock_release.py release <新 release 名字> <仓库的 deploy/social> [同上的选项]
      照 freeze.py 的规矩从 current 做出真正的 release（MANIFEST、唯读），核对只差这 7 个档。不会切换过去。
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path("/opt/dsh/heartbeat-trust-db2df")
LOCK_DIR = "/opt/dsh/vendor/dsh-tools-lock-0.2.0"
PYTHON = "/usr/bin/python3"
# 正式环境的配置：可见范围、帐号、工作区、各自的 /tmp（主机上）、心跳会话借用的工作区。
LAYOUT = {
    "srv": "/srv/dsh",
    "run_dir": "/run/dsh-tools",
    "tmp_base": "/var/lib/dsh-tools-tmp",
    "group_user": "dsh-tools",
    "owner_user": "dsh-tools-owner",
    "heartbeat_from": "/var/lib/dsh/.dsh/heartbeat-discord-go",
}
PLUGIN_FILES = ("tools-lock.mjs", "tools-lock-core.mjs")
# 整个换掉的档：现行 release 的要跟审过的基准一样（sha256）。
REPLACED = {"gif-tools.mjs": "930a03958dd9c1b352012df5c56b284769c7948b70ee71e8b70d4e0ed1266d88"}
# discord-tools.mjs 换掉的段落：(开头, 结尾, 结尾算不算在段落里, 现行 release 那一段的 sha256)。
DISCORD_REGIONS = [
    ("import {\n\tappendFileSync,", "import { gifToolkit } from './gif-tools.mjs';\n", True,
     "b76ef20781cc7527138b9004a86ad543f59842776c452cee9d70704041f92b0f"),
    ("// 附件不经过文字的机密遮蔽", "const id = { type: 'string'", False,
     "f1db2179517c357ec2569f9a70ba568b5dc1ac6a364374e65dbfc5ad5edc0398"),
]
DISCORD_HEAD = ("export function discordTools(runtime, localize, redact = (text) => text) {",
                "\treturn DEFINITIONS.map((definition) => ({\n",
                "2d223c90a354ae03bf4c7bbd12671f9c1190b5e286c39d612d8edce02cbcd991")
DISCORD_HEAD_NEW_END = "\tconst tools = DEFINITIONS.map((definition) => ({\n"
DISCORD_TAIL_OLD = "\t}));\n}\n"
DISCORD_TAIL_NEW = "\t}));\n\treturn tools.map(withExec);\n}\n"
SOCIAL = "web/node_modules/dsh-social-runtime"
CHANGED = sorted([
    "web/cordis.patch.yml",
    f"{SOCIAL}/package.json",
    f"{SOCIAL}/index.mjs",
    f"{SOCIAL}/discord-tools.mjs",
    *[f"{SOCIAL}/{name}" for name in (*PLUGIN_FILES, *REPLACED)],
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


def sha(data):
    return hashlib.sha256(data.encode("utf-8") if isinstance(data, str) else data).hexdigest()


def region(text, start, end, inclusive, name):
    if text.count(start) != 1:
        raise Mismatch(f"{name}：找不到（或不只一个）段落开头 {start[:40]!r}")
    a = text.index(start)
    b = text.find(end, a)
    if b < 0:
        raise Mismatch(f"{name}：找不到段落结尾 {end[:40]!r}")
    return a, b + (len(end) if inclusive else 0)


def patch_discord_tools(old, new):
    """现行 release 的 discord-tools.mjs（old）只换掉审过的那几段，换成仓库版（new）的同一段。"""
    out = old
    for start, end, inclusive, expected in DISCORD_REGIONS:
        a, b = region(out, start, end, inclusive, "discord-tools.mjs（现行）")
        if sha(out[a:b]) != expected:
            raise Mismatch(f"discord-tools.mjs：现行 release 的这一段跟审过的不一样：{start[:30]!r}")
        c, d = region(new, start, end, inclusive, "discord-tools.mjs（仓库）")
        out = out[:a] + new[c:d] + out[b:]
    start, end, expected = DISCORD_HEAD
    a, b = region(out, start, end, True, "discord-tools.mjs（现行）")
    if sha(out[a:b]) != expected:
        raise Mismatch("discord-tools.mjs：现行 release 的 discordTools 开头跟审过的不一样")
    c, d = region(new, start, DISCORD_HEAD_NEW_END, True, "discord-tools.mjs（仓库）")
    out = out[:a] + new[c:d] + out[b:]
    if not out.endswith(DISCORD_TAIL_OLD) or out.count(DISCORD_TAIL_OLD) != 1:
        raise Mismatch("discord-tools.mjs：现行 release 的结尾对不上")
    if not new.endswith(DISCORD_TAIL_NEW):
        raise Mismatch("discord-tools.mjs：仓库版的结尾对不上")
    return out[:-len(DISCORD_TAIL_OLD)] + DISCORD_TAIL_NEW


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


def layout_config(layout):
    srv, tmp, run_dir = layout["srv"], layout["tmp_base"], layout["run_dir"]
    classes = [
        {"name": "group", "socket": f"{run_dir}/group.sock", "roots": [f"{srv}/discord", f"{srv}/heartbeat"],
         "tmp": f"{tmp}/group", "group": layout["group_user"]},
        {"name": "owner", "socket": f"{run_dir}/owner.sock", "roots": [f"{srv}/owner"],
         "tmp": f"{tmp}/owner", "group": layout["owner_user"]},
    ]
    remaps = [{"from": layout["heartbeat_from"], "class": "group", "workspace": f"{srv}/heartbeat"}]
    return classes, remaps


def patch_cordis(text, lock_dir=LOCK_DIR, layout=None):
    layout = {**LAYOUT, **(layout or {})}
    for marker in ("tools-lock", "id: sandbox\n", "id: fs-sandbox\n", "runnerCommand"):
        if marker in text:
            raise Mismatch(f"cordis.patch.yml：已经有 {marker.strip()}")
    if not text.endswith("\n") or "- id: social-runtime\n" not in text or "groupTools:" not in text:
        raise Mismatch("cordis.patch.yml：跟现行 release 的格式对不上")
    cmd = runner(lock_dir)
    classes, remaps = layout_config(layout)
    # JSON 是 YAML 的子集：清单与物件写成一行 JSON，不用自己处理缩排与引号。
    block = (
        "- id: sandbox\n"
        "  config:\n"
        "    runnerCommand:\n" + yaml_list(cmd, 4) +
        "    runnerFailureSignatures:\n" + yaml_list(["dsh-tools-run:"], 4) +
        "- id: fs-sandbox\n"
        "  disabled: true\n"
        "- insert:\n"
        "  - id: tools-lock\n"
        "    name: dsh-social-runtime/tools-lock\n"
        "    config:\n"
        "      runner:\n" + yaml_list(cmd, 6) +
        f"      classes: {json.dumps(classes, ensure_ascii=False)}\n"
        f"      remaps: {json.dumps(remaps, ensure_ascii=False)}\n"
    )
    return text + block


def stage(old, new, files, lock_dir=LOCK_DIR, layout=None):
    """在 new（不存在的目录）做一份打好补丁的复本。先全部算好再写，对不上就什么都不写。"""
    old, new, files = Path(old), Path(new), Path(files)
    if new.exists():
        raise Mismatch(f"{new} 已经存在")
    social = Path(SOCIAL)
    texts = {
        "web/cordis.patch.yml": patch_cordis((old / "web/cordis.patch.yml").read_text(encoding="utf-8"), lock_dir, layout),
        str(social / "package.json"): patch_package((old / social / "package.json").read_text(encoding="utf-8")),
        str(social / "index.mjs"): patch_gate_log((old / social / "index.mjs").read_text(encoding="utf-8")),
        str(social / "discord-tools.mjs"): patch_discord_tools(
            (old / social / "discord-tools.mjs").read_text(encoding="utf-8"),
            (files / "discord-tools.mjs").read_text(encoding="utf-8")),
    }
    for name in PLUGIN_FILES:
        if (old / social / name).exists():
            raise Mismatch(f"{name} 已经在 release 里")
        texts[str(social / name)] = (files / name).read_text(encoding="utf-8")
    for name, expected in REPLACED.items():
        if sha((old / social / name).read_bytes()) != expected:
            raise Mismatch(f"{name}：现行 release 的这个档跟审过的不一样")
        texts[str(social / name)] = (files / name).read_text(encoding="utf-8")
    shutil.copytree(old, new, symlinks=True)
    os.chmod(new, 0o755)
    for rel, text in texts.items():
        target = new / rel
        os.chmod(target.parent, 0o755)
        if target.exists():
            os.chmod(target, 0o644)
            target.unlink()
        target.write_text(text, encoding="utf-8", newline="\n")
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
    layout = {}
    flags = {"--lock-dir": "lock_dir", "--srv": "srv", "--run-dir": "run_dir", "--tmp-base": "tmp_base",
             "--group-user": "group_user", "--owner-user": "owner_user", "--heartbeat-from": "heartbeat_from"}
    for flag, key in flags.items():
        if flag in args:
            i = args.index(flag)
            if key == "lock_dir":
                kw[key] = args[i + 1]
            else:
                layout[key] = args[i + 1]
            del args[i:i + 2]
    if layout:
        kw["layout"] = layout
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
