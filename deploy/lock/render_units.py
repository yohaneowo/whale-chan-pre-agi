"""日记本上锁：把 units/ 里的范本填好写到目标目录（正式环境与沙盒共用同一份范本）。

每个可见范围（群聊、主人私讯）一组 socket 与服务，所有工具帐号共用一个有资源上限的 slice；dsh.service 一个 drop-in。

用法：
  python3 render_units.py budget                         照这台机器（/proc/meminfo、CPU 数）印出 slice 的数字（KEY=VAL）
  python3 render_units.py slice <输出目录> NAME=dsh-tools MEMORY_MAX_MB=… MEMORY_HIGH_MB=… TASKS_MAX=… CPU_QUOTA=…
  python3 render_units.py class <输出目录> NAME=dsh-tools CLASS=group SOCKET=… HOST_GROUP=dsh TOOLS_USER=… LOCK_DIR=…
                                 LAUNCHER=… TOOLS_HOME=… ROOTS="目录 目录" TMP=… PRIVATE_PATHS=… INSTANCE_MEMORY_MAX_MB=…
  python3 render_units.py dropin <输出档> GROUPS="群组 群组" TMP_BASE=…
输出：<NAME>.slice；<NAME>-<CLASS>.socket、<NAME>-<CLASS>@.service；drop-in 档。少一个变数、或范本里还留着 @…@ 就停下。
"""

import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent / "units"
SLICE_KEYS = ["NAME", "MEMORY_MAX_MB", "MEMORY_HIGH_MB", "TASKS_MAX", "CPU_QUOTA"]
CLASS_KEYS = ["NAME", "CLASS", "SOCKET", "HOST_GROUP", "TOOLS_USER", "LOCK_DIR", "LAUNCHER", "TOOLS_HOME", "ROOTS",
              "TMP", "PRIVATE_PATHS", "INSTANCE_MEMORY_MAX_MB"]
DROPIN_KEYS = ["GROUPS", "TMP_BASE"]
SAFE_NAME = re.compile(r"[a-z][a-z0-9-]{0,30}")


def budget(total_mb, cpus):
    """所有工具帐号加起来的上限：整台记忆体的 15%（至少 192M、最多 768M），单一连线 60%；CPU 给一半；不用 swap。
    整台 2 GiB、dsh 上限 1.4 GiB 时：工具 307M，dsh＋工具＋系统还塞得下（Krita 平常 600M 上下另计）。"""
    memory_max = max(192, min(768, int(total_mb * 0.15)))
    return {"MEMORY_MAX_MB": memory_max, "MEMORY_HIGH_MB": int(memory_max * 0.8),
            "INSTANCE_MEMORY_MAX_MB": int(memory_max * 0.6), "TASKS_MAX": 192,
            "CPU_QUOTA": f"{max(50, int(cpus) * 50)}%"}


def machine():
    total = 0
    with open("/proc/meminfo", encoding="ascii") as fh:
        for line in fh:
            if line.startswith("MemTotal:"):
                total = int(line.split()[1]) // 1024
    return budget(total, os.cpu_count() or 1)


def fill(src, values, keys):
    missing = [k for k in keys if not str(values.get(k, ""))]
    if missing:
        raise SystemExit(f"少了：{' '.join(missing)}")
    bad = [k for k, v in values.items() if "\n" in str(v)]
    if bad:
        raise SystemExit(f"不能有换行：{' '.join(bad)}")
    text = (HERE / src).read_text(encoding="utf-8")
    for key in keys:
        text = text.replace(f"@{key}@", str(values[key]))
    left = re.findall(r"@[A-Z_]+@", text)
    if left:
        raise SystemExit(f"{src} 还有没填的：{' '.join(left)}")
    return text


def render_slice(values):
    if not SAFE_NAME.fullmatch(values.get("NAME", "")):
        raise SystemExit("NAME 不合格")
    return fill("dsh-tools.slice", values, SLICE_KEYS)


def render_class(values):
    for key in ("NAME", "CLASS"):
        if not SAFE_NAME.fullmatch(values.get(key, "")):
            raise SystemExit(f"{key} 不合格")
    roots = str(values.get("ROOTS", "")).split()
    if not roots or not all(r.startswith("/") and r != "/" and ":" not in r for r in roots):
        raise SystemExit("ROOTS 要是绝对路径（空白隔开）")
    full = {**values, "ROOTS": " ".join(roots), "ROOTS_COLON": ":".join(roots)}
    keys = [*CLASS_KEYS, "ROOTS_COLON"]
    base = f"{values['NAME']}-{values['CLASS']}"
    return {f"{base}.socket": fill("dsh-tools-class.socket", full, keys),
            f"{base}@.service": fill("dsh-tools-class@.service", full, keys)}


def render_dropin(values):
    return fill("dsh-tools-lock.conf", values, DROPIN_KEYS)


def pairs(args):
    return dict(arg.split("=", 1) for arg in args)


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd = argv[0]
    if cmd == "budget":
        for key, value in machine().items():
            print(f"{key}={value}")
        return 0
    if cmd == "slice":
        target = Path(argv[1])
        values = {**{k: str(v) for k, v in machine().items()}, **pairs(argv[2:])}
        out = {f"{values['NAME']}.slice": render_slice(values)}
    elif cmd == "class":
        target = Path(argv[1])
        out = render_class(pairs(argv[2:]))
    elif cmd == "dropin":
        path = Path(argv[1])
        out = {path.name: render_dropin(pairs(argv[2:]))}
        target = path.parent
    else:
        print(__doc__)
        return 2
    for name, text in out.items():
        (target / name).write_text(text, encoding="utf-8")
        print("写好", target / name)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
