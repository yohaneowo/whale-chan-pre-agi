"""切换前把新 release 跟正式机当下的 current 逐项比对（审查第 2 轮 M6；VM 上用 root 跑，只读）。

以前文件里手打的 diff 只比普通档案，漏掉符号连结（release 根目录的 node_modules 就是连结）：两边连结指向
不同的地方，diff 照样说一样。这个指令两棵树都重扫一次：

  - 普通档案比 sha256 与「能不能执行」；符号连结比它指向哪里（连结本身，不跟过去）；目录也算一项
    （空目录、多出或少掉的目录都看得到）。release 根目录的 MANIFEST.json 不比（两边本来就不同）。
  - 其他种类（FIFO、装置档……）或任何一项读不到，就算扫描失败。
  - 只接受 port_heartbeat_chat.py 的 CHANGED 清单（7 个档）不同，而且那几项两边都要是普通档案；
    清单以外有任何一项不同、多了或少了，或任何一边扫描失败，都回 3（不要切换）。

用法：
  python3 compare_release.py <current 指向的 release 目录> <新 release 目录>
例如（在 /opt/dsh/heartbeat-trust-db2df）：
  python3 /root/compare_release.py "$(readlink -f current)" releases/<新名字>
回 0：只有 CHANGED 清单上的档不同（会列出是哪几个）；回 3：不要切换（会列出原因）；回 2：参数不对。
"""

import hashlib
import os
import stat
import sys
from pathlib import Path

from port_heartbeat_chat import CHANGED


class ScanError(Exception):
    pass


def describe(path):
    """一项的样子：普通档案 (file, sha256, 能不能执行)、连结 (link, 指向)、目录 (dir,)。其他种类算扫描失败。"""
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode):
        return ("link", os.readlink(path))
    if stat.S_ISDIR(info.st_mode):
        return ("dir",)
    if stat.S_ISREG(info.st_mode):
        digest = hashlib.sha256()
        with open(path, "rb") as stream:
            for block in iter(lambda: stream.read(1 << 20), b""):
                digest.update(block)
        return ("file", digest.hexdigest(), bool(info.st_mode & 0o111))
    raise ScanError(f"{path} 不是档案、目录或连结")


def scan(root):
    """{相对路径: 样子}。不跟着连结走；任何一项读不到就丢 ScanError。"""
    root = Path(root)
    try:
        if describe(root)[0] != "dir":
            raise ScanError(f"{root} 不是目录")
    except OSError as error:
        raise ScanError(f"{root} 读不到：{error}")
    found = {}
    pending = [root]
    while pending:
        directory = pending.pop()
        try:
            names = sorted(os.listdir(directory))
        except OSError as error:
            raise ScanError(f"{directory} 列不出来：{error}")
        for name in names:
            path = directory / name
            rel = path.relative_to(root).as_posix()
            if rel == "MANIFEST.json":
                continue
            try:
                found[rel] = describe(path)
            except OSError as error:
                raise ScanError(f"{path} 读不到：{error}")
            if found[rel][0] == "dir":
                pending.append(path)
    return found


def compare(current, new):
    """回传 (CHANGED 里不同的项, 问题清单)。问题清单是空的才可以切换。"""
    try:
        before, after = scan(current), scan(new)
    except ScanError as error:
        return [], [f"扫描失败：{error}"]
    differs = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
    problems = []
    for rel in differs:
        if rel not in CHANGED:
            if rel not in before:
                problems.append(f"新 release 多了：{rel}")
            elif rel not in after:
                problems.append(f"新 release 少了：{rel}")
            else:
                problems.append(f"不一样：{rel}（current {before[rel][0]}，新 {after[rel][0]}）")
    for rel in CHANGED:
        if (before.get(rel) or ("missing",))[0] != "file" or (after.get(rel) or ("missing",))[0] != "file":
            problems.append(f"改动清单上的 {rel} 两边要都是普通档案")
    return [k for k in differs if k in CHANGED], problems


def main(argv):
    if len(argv) != 2:
        print(__doc__)
        return 2
    current, new = (os.path.realpath(a) for a in argv)
    changed, problems = compare(current, new)
    print("current：", current)
    print("新 release：", new)
    if problems:
        print(f"不要切换（{len(problems)} 项问题）：")
        for line in problems[:40]:
            print("  -", line)
        if len(problems) > 40:
            print(f"  …还有 {len(problems) - 40} 项")
        return 3
    print(f"可以切换：只有改动清单上的 {len(changed)} 个档不同（清单共 {len(CHANGED)} 个）")
    for rel in changed:
        print("  ", rel)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
