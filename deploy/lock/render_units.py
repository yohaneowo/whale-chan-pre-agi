"""日记本上锁：把 units/ 里的范本填好写到目标目录（正式环境与沙盒共用同一份范本）。

用法：python3 render_units.py <输出目录> NAME=dsh-tools SOCKET=... HOST_GROUP=dsh HOST_UNIT=dsh.service TOOLS_USER=dsh-tools
      LOCK_DIR=... LAUNCHER=... TOOLS_HOME=... WORKSPACES=... PRIVATE_PATHS=...
输出：<NAME>.socket、<NAME>@.service、<NAME>.slice。少一个变数、或范本里还留着 @…@ 就停下。
"""

import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent / "units"
KEYS = ["NAME", "SOCKET", "HOST_GROUP", "HOST_UNIT", "TOOLS_USER", "LOCK_DIR", "LAUNCHER", "TOOLS_HOME", "WORKSPACES", "PRIVATE_PATHS"]
SOURCES = {"dsh-tools.socket": ".socket", "dsh-tools@.service": "@.service", "dsh-tools.slice": ".slice"}


def render(values, templates=HERE):
    missing = [k for k in KEYS if not values.get(k)]
    if missing:
        raise SystemExit(f"少了：{' '.join(missing)}")
    bad = [k for k, v in values.items() if "\n" in v]
    if bad:
        raise SystemExit(f"不能有换行：{' '.join(bad)}")
    out = {}
    for src, suffix in SOURCES.items():
        text = (templates / src).read_text(encoding="utf-8")
        for key in KEYS:
            text = text.replace(f"@{key}@", values[key])
        left = re.findall(r"@[A-Z_]+@", text)
        if left:
            raise SystemExit(f"{src} 还有没填的：{' '.join(left)}")
        out[values["NAME"] + suffix] = text
    return out


def main(argv):
    target = Path(argv[0])
    values = dict(arg.split("=", 1) for arg in argv[1:])
    for name, text in render(values).items():
        (target / name).write_text(text, encoding="utf-8")
        print("写好", target / name)


if __name__ == "__main__":
    main(sys.argv[1:])
