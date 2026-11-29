"""日记本上锁：工作目录的权限（备份、套用、还原）。VM 上用 root 跑，只用标准函式库（不用装 acl 套件）。

她的 bash 改用 dsh-tools 帐号以后，两个帐号要能共用工作目录（/srv/dsh/discord、/srv/dsh/owner）：
- 每个档案与资料夹加一条「dsh-tools 可以读写」的 ACL；
- 资料夹加预设 ACL：以后谁新建的档，dsh 与 dsh-tools 都读写得到（不看 dsh.service 的 UMask=0077）；
- /srv/dsh 本身只让 dsh-tools 进得去、看得到清单（r-x），不能改。
dsh 的家目录（记忆、私讯、人物卡、日记、原文帐本、会话、金钥）完全不动：dsh-tools 本来就打不开。

用法：
  python3 perms.py backup  <备份.json> [--single /srv/dsh] <目录…>
                                                     记下每个档的拥有者、权限与 ACL（--single 只记那一个、不往下走）
  python3 perms.py apply   --tools-user dsh-tools --host-user dsh --traverse /srv/dsh <工作目录…>
  python3 perms.py restore <备份.json> --host-user dsh [<工作目录…>]
                                                     照备份还原；备份之后才出现的档改回 dsh 的、只有拥有者能读写
  python3 perms.py show <路径…>                       印出 ACL（给人核对）
"""

import base64
import json
import os
import stat
import struct
import sys

try:  # 只在 Linux 用到
    import pwd
except ImportError:  # pragma: no cover
    pwd = None

ACCESS = "system.posix_acl_access"
DEFAULT = "system.posix_acl_default"
USER_OBJ, USER, GROUP_OBJ, GROUP, MASK, OTHER = 0x01, 0x02, 0x04, 0x08, 0x10, 0x20
UNDEFINED = 0xFFFFFFFF
VERSION = 2
ENTRY = struct.Struct("<HHI")


def encode(entries):
    """entries：[(tag, perm, id)]，照 tag、id 排好。"""
    entries = sorted(entries, key=lambda e: (e[0], e[2] if e[0] in (USER, GROUP) else 0))
    return struct.pack("<I", VERSION) + b"".join(ENTRY.pack(tag, perm, ident) for tag, perm, ident in entries)


def decode(blob):
    (version,) = struct.unpack_from("<I", blob)
    if version != VERSION:
        raise ValueError("ACL 版本不对")
    return [ENTRY.unpack_from(blob, 4 + i * ENTRY.size) for i in range((len(blob) - 4) // ENTRY.size)]


def bits(mode, shift):
    return (mode >> shift) & 7


def access_acl(mode, named):
    """在现有权限上加命名使用者的条目；mask 取群组与命名条目的联集（跟 setfacl 一样）。"""
    group = bits(mode, 3)
    mask = group
    for _uid, perm in named:
        mask |= perm
    return encode([(USER_OBJ, bits(mode, 6), UNDEFINED), *[(USER, perm, uid) for uid, perm in named],
                   (GROUP_OBJ, group, UNDEFINED), (MASK, mask, UNDEFINED), (OTHER, bits(mode, 0), UNDEFINED)])


def default_acl(named):
    """资料夹的预设 ACL：拥有者与两个帐号都 rwx，群组与其他人都没有。"""
    return encode([(USER_OBJ, 7, UNDEFINED), *[(USER, 7, uid) for uid in named],
                   (GROUP_OBJ, 0, UNDEFINED), (MASK, 7, UNDEFINED), (OTHER, 0, UNDEFINED)])


def xattr(path, name):
    try:
        return os.getxattr(path, name, follow_symlinks=False)
    except OSError:
        return None


def walk(roots):
    for root in roots:
        yield root
        for parent, dirs, files in os.walk(root):
            for name in dirs + files:
                yield os.path.join(parent, name)


def record(path):
    info = os.lstat(path)
    row = {"path": path, "mode": stat.S_IMODE(info.st_mode), "uid": info.st_uid, "gid": info.st_gid,
           "type": "dir" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode)
           else "link" if stat.S_ISLNK(info.st_mode) else "other"}
    if row["type"] in ("dir", "file"):
        for key, name in (("access", ACCESS), ("default", DEFAULT)):
            blob = xattr(path, name)
            row[key] = base64.b64encode(blob).decode() if blob else None
    return row


def backup(out, roots, singles=()):
    rows = [record(p) for p in singles] + [record(p) for p in walk(roots)]
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump({"roots": roots, "rows": rows}, fh, ensure_ascii=False)
    print(f"备份 {len(rows)} 笔 → {out}")


def apply(tools, host, traverse, roots):
    tools_uid = pwd.getpwnam(tools).pw_uid
    host_uid = pwd.getpwnam(host).pw_uid
    changed = 0
    for path in traverse:
        mode = stat.S_IMODE(os.lstat(path).st_mode)
        os.setxattr(path, ACCESS, access_acl(mode, [(tools_uid, 5)]), follow_symlinks=False)
        changed += 1
    for path in walk(roots):
        info = os.lstat(path)
        mode = stat.S_IMODE(info.st_mode)
        if stat.S_ISDIR(info.st_mode):
            os.setxattr(path, ACCESS, access_acl(mode, [(tools_uid, 7), (host_uid, 7)]), follow_symlinks=False)
            os.setxattr(path, DEFAULT, default_acl([tools_uid, host_uid]), follow_symlinks=False)
        elif stat.S_ISREG(info.st_mode):
            perm = 7 if mode & 0o100 else 6
            os.setxattr(path, ACCESS, access_acl(mode, [(tools_uid, perm), (host_uid, perm)]), follow_symlinks=False)
        else:
            continue
        changed += 1
    print(f"套用 {changed} 笔（{tools} 可以读写工作目录，{host} 读写得到 {tools} 新建的档）")


def restore(src, host, roots):
    data = json.load(open(src, encoding="utf-8"))
    host_pw = pwd.getpwnam(host)
    known = set()
    for row in data["rows"]:
        path = row["path"]
        known.add(path)
        if not os.path.lexists(path) or row["type"] not in ("dir", "file"):
            continue
        for key, name in (("access", ACCESS), ("default", DEFAULT)):
            if row.get(key):
                os.setxattr(path, name, base64.b64decode(row[key]), follow_symlinks=False)
            else:
                try:
                    os.removexattr(path, name, follow_symlinks=False)
                except OSError:
                    pass
        os.chown(path, row["uid"], row["gid"], follow_symlinks=False)
        os.chmod(path, row["mode"])
    extra = 0
    for path in walk(roots or data["roots"]):
        if path in known or not os.path.lexists(path):
            continue
        info = os.lstat(path)
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            continue
        for name in (ACCESS, DEFAULT):
            try:
                os.removexattr(path, name, follow_symlinks=False)
            except OSError:
                pass
        os.chown(path, host_pw.pw_uid, host_pw.pw_gid, follow_symlinks=False)
        os.chmod(path, 0o700 if stat.S_ISDIR(info.st_mode) else 0o600 | (stat.S_IMODE(info.st_mode) & 0o100))
        extra += 1
    print(f"还原 {len(known)} 笔；备份之后新增的 {extra} 笔改回 {host} 的、只有拥有者能读写")


def show(paths):
    tag = {USER_OBJ: "user::", USER: "user:", GROUP_OBJ: "group::", GROUP: "group:", MASK: "mask::", OTHER: "other::"}
    for path in paths:
        print(path, oct(stat.S_IMODE(os.lstat(path).st_mode)))
        for key, name in (("access", ACCESS), ("default", DEFAULT)):
            blob = xattr(path, name)
            if blob:
                parts = []
                for t, perm, ident in decode(blob):
                    who = "" if ident == UNDEFINED else (pwd.getpwuid(ident).pw_name if t == USER else str(ident))
                    parts.append(f"{tag[t]}{who}:{'r' if perm & 4 else '-'}{'w' if perm & 2 else '-'}{'x' if perm & 1 else '-'}")
                print(f"  {key}: {' '.join(parts)}")


def option(args, name, default=None):
    if name in args:
        i = args.index(name)
        value = args[i + 1]
        del args[i:i + 2]
        return value
    return default


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd, args = argv[0], list(argv[1:])
    if cmd == "backup":
        singles = []
        while "--single" in args:
            singles.append(option(args, "--single"))
        backup(args[0], args[1:], singles)
    elif cmd == "apply":
        tools = option(args, "--tools-user", "dsh-tools")
        host = option(args, "--host-user", "dsh")
        traverse = []
        while "--traverse" in args:
            traverse.append(option(args, "--traverse"))
        apply(tools, host, traverse, args)
    elif cmd == "restore":
        host = option(args, "--host-user", "dsh")
        restore(args[0], host, args[1:])
    elif cmd == "show":
        show(args)
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
