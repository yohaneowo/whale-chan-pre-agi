"""日记本上锁：工作区的权限（备份、套用、还原）。VM 上用 root 跑，只用标准函式库（不用装 acl 套件）。

她的 bash 依可见范围改用不同的工具帐号以后（群聊 dsh-tools、主人私讯 dsh-tools-owner），每个帐号只碰得到自己的工作区：
- 工作区里每个档案与资料夹加一条「这个工作区的帐号可以读写」与「dsh 可以读写」的 ACL；别的帐号的条目一个都不加；
- 资料夹加预设 ACL：以后谁新建的档，dsh 与这个工作区的帐号都读写得到（不看 dsh.service 的 UMask=0077）；
- 工作区本身「其他人」的权限拿掉（别的可见范围的帐号连进去都不行）；
- /srv/dsh 本身只让各工具帐号进得去、看得到清单（r-x），不能改。
dsh 的家目录（记忆、私讯、人物卡、日记、原文帐本、会话、金钥）完全不动：工具帐号本来就打不开。

第 1 轮审查 High 4：她的 bash 写得到工作区，随时可能把档或资料夹换成捷径（symlink）。所以这里一律不跟随捷径：
从 / 开始一层一层开（每一层 O_NOFOLLOW），或照已经开好的资料夹往下走（os.fwalk），改权限都对「开好的那个档」做
（fchmod、fchown、fsetxattr）；中间有捷径、或类型跟记录的不一样，就跳过那一笔。还原只碰备份里记录过的路径本身，
加上备份之后才在工作区里出现、而且是工具帐号自己建的档（也一样不跟随捷径）。
#86 第 9 条：备份里没有的路径，以前一律改回 dsh 的 0600／0700（连 dsh 自己后来建的、别的帐号的、多个名字的档都改）；
现在只改工具帐号建的、只有一个名字的档与资料夹，其他一律不碰。

用法：
  python3 perms.py backup  <备份.json> [--single /srv/dsh] <目录…>
                                                     记下每个档的拥有者、权限与 ACL（--single 只记那一个、不往下走）
  python3 perms.py apply   --host-user dsh --class dsh-tools=/srv/dsh/discord:/srv/dsh/heartbeat
                           --class dsh-tools-owner=/srv/dsh/owner --traverse /srv/dsh
  python3 perms.py restore <备份.json> --host-user dsh [--tools-user dsh-tools …] [<工作目录…>]
                                                     照备份还原；备份之后才出现、工具帐号建的档改回 dsh 的、只有拥有者能读写
                                                     （--tools-user 不给就用 dsh-tools 与 dsh-tools-owner，找不到的略过）
  python3 perms.py show <路径…>                       印出 ACL（给人核对）
"""

import base64
import errno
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
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
O_NOCTTY = getattr(os, "O_NOCTTY", 0)
DIR_FLAGS = os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC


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
    """资料夹的预设 ACL：拥有者与命名的帐号都 rwx，群组与其他人都没有。"""
    return encode([(USER_OBJ, 7, UNDEFINED), *[(USER, 7, uid) for uid in named],
                   (GROUP_OBJ, 0, UNDEFINED), (MASK, 7, UNDEFINED), (OTHER, 0, UNDEFINED)])


# —— 不跟随捷径地开档 ——

def open_nofollow(path, kind):
    """从 / 开始一层一层开 path（每一层都 O_NOFOLLOW）；kind 是 dir 或 file。
    回传开好的 fd；中间有捷径、不存在、或最后那一层的类型不对，回 None。"""
    if not isinstance(path, str) or not path.startswith("/"):
        return None
    parts = [p for p in path.split("/") if p]
    if any(p in (".", "..") for p in parts):
        return None
    fd = os.open("/", DIR_FLAGS)
    try:
        for i, name in enumerate(parts):
            last = i == len(parts) - 1
            flags = FILE_FLAGS if last and kind == "file" else DIR_FLAGS
            try:
                nxt = os.open(name, flags, dir_fd=fd)
            except OSError:
                return None
            os.close(fd)
            fd = nxt
        info = os.fstat(fd)
        if (kind == "dir") != stat.S_ISDIR(info.st_mode) or (kind == "file" and not stat.S_ISREG(info.st_mode)):
            return None
        out, fd = fd, None
        return out
    finally:
        if fd is not None:
            os.close(fd)


def kind_of(mode):
    return "dir" if stat.S_ISDIR(mode) else "file" if stat.S_ISREG(mode) else "link" if stat.S_ISLNK(mode) else "other"


def walk(roots):
    """照已经开好的资料夹往下走（不跟随捷径）。每一项回传 (path, kind, fd 或 None, info)；
    dir 与 file 才有 fd（呼叫的人用完不用关，这里会关）。root 本身也算一项。"""
    for root in roots:
        top = open_nofollow(root, "dir")
        if top is None:
            continue
        try:
            yield root, "dir", top, os.fstat(top)
            for dirpath, dirnames, filenames, dirfd in os.fwalk(".", dir_fd=top, follow_symlinks=False):
                base = root if dirpath == "." else os.path.join(root, dirpath[2:])
                for name in dirnames + filenames:
                    path = os.path.join(base, name)
                    try:
                        info = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
                    except OSError:
                        continue
                    kind = kind_of(info.st_mode)
                    fd = None
                    if kind in ("dir", "file"):
                        try:
                            fd = os.open(name, DIR_FLAGS if kind == "dir" else FILE_FLAGS, dir_fd=dirfd)
                        except OSError:
                            continue
                        now = os.fstat(fd)
                        if (now.st_dev, now.st_ino) != (info.st_dev, info.st_ino):
                            os.close(fd)
                            continue
                    try:
                        yield path, kind, fd, info
                    finally:
                        if fd is not None:
                            os.close(fd)
        finally:
            os.close(top)


def xattr(fd, name):
    try:
        return os.getxattr(fd, name)
    except OSError:
        return None


def remove_xattr(fd, name):
    try:
        os.removexattr(fd, name)
    except OSError as error:
        if error.errno not in (errno.ENODATA, getattr(errno, "ENOATTR", errno.ENODATA), errno.ENOTSUP):
            raise


def record(path, kind, fd, info):
    row = {"path": path, "mode": stat.S_IMODE(info.st_mode), "uid": info.st_uid, "gid": info.st_gid, "type": kind}
    if fd is not None:
        for key, name in (("access", ACCESS), ("default", DEFAULT)):
            blob = xattr(fd, name)
            row[key] = base64.b64encode(blob).decode() if blob else None
    return row


def backup(out, roots, singles=()):
    rows = []
    for path in singles:
        fd = open_nofollow(path, "dir")
        if fd is None:
            raise SystemExit(f"{path} 不是资料夹（或中间有捷径），停下")
        try:
            rows.append(record(path, "dir", fd, os.fstat(fd)))
        finally:
            os.close(fd)
    rows += [record(*item) for item in walk(roots)]
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump({"roots": list(roots), "rows": rows}, fh, ensure_ascii=False)
    print(f"备份 {len(rows)} 笔 → {out}")


def apply_classes(classes, host_uid, traverse):
    """classes：[(工具帐号 uid, [工作区目录…])]。traverse：各工具帐号都要进得去、看得到清单的上层目录。"""
    changed = 0
    everyone = [(uid, 5) for uid, _roots in classes]
    for path in traverse:
        fd = open_nofollow(path, "dir")
        if fd is None:
            raise SystemExit(f"{path} 不是资料夹（或中间有捷径），停下")
        try:
            os.setxattr(fd, ACCESS, access_acl(stat.S_IMODE(os.fstat(fd).st_mode), everyone))
        finally:
            os.close(fd)
        changed += 1
    for uid, roots in classes:
        for root in roots:
            fd = open_nofollow(root, "dir")
            if fd is None:
                raise SystemExit(f"{root} 不是资料夹（或中间有捷径），停下")
            try:
                os.fchmod(fd, stat.S_IMODE(os.fstat(fd).st_mode) & ~0o007)
            finally:
                os.close(fd)
        for _path, kind, fd, _info in walk(roots):
            if fd is None:
                continue
            mode = stat.S_IMODE(os.fstat(fd).st_mode)
            if kind == "dir":
                os.setxattr(fd, ACCESS, access_acl(mode, [(uid, 7), (host_uid, 7)]))
                os.setxattr(fd, DEFAULT, default_acl([uid, host_uid]))
            else:
                perm = 7 if mode & 0o100 else 6
                os.setxattr(fd, ACCESS, access_acl(mode, [(uid, perm), (host_uid, perm)]))
            changed += 1
    return changed


def apply(host, classes, traverse):
    host_uid = pwd.getpwnam(host).pw_uid
    resolved = [(pwd.getpwnam(user).pw_uid, roots) for user, roots in classes]
    changed = apply_classes(resolved, host_uid, traverse)
    names = "、".join(f"{user}：{' '.join(roots)}" for user, roots in classes)
    print(f"套用 {changed} 笔（{names}；{host} 读写得到工具帐号新建的档）")


def restore_one(fd, row):
    for key, name in (("access", ACCESS), ("default", DEFAULT)):
        if key == "default" and row["type"] != "dir":
            continue
        if row.get(key):
            os.setxattr(fd, name, base64.b64decode(row[key]))
        else:
            remove_xattr(fd, name)
    os.fchown(fd, row["uid"], row["gid"])
    os.fchmod(fd, row["mode"])


DEFAULT_TOOLS_USERS = ("dsh-tools", "dsh-tools-owner")


def tools_uids_of(names):
    out = set()
    for name in names:
        try:
            out.add(pwd.getpwnam(name).pw_uid)
        except KeyError:
            pass
    return out


def restore(src, host, roots, tools_uids=None):
    with open(src, encoding="utf-8") as fh:
        data = json.load(fh)
    host_pw = pwd.getpwnam(host)
    if tools_uids is None:
        tools_uids = tools_uids_of(DEFAULT_TOOLS_USERS)
    tools_uids = set(tools_uids)
    known = set()
    skipped = 0
    for row in data["rows"]:
        path = row["path"]
        known.add(path)
        if row["type"] not in ("dir", "file"):
            continue
        fd = open_nofollow(path, row["type"])
        if fd is None:  # 不在了、换成捷径了、或类型变了：不碰
            skipped += 1
            continue
        try:
            restore_one(fd, row)
        finally:
            os.close(fd)
    extra = 0
    left = 0
    for path, kind, fd, _info in walk(roots or data["roots"]):
        if path in known or fd is None:
            continue
        now = os.fstat(fd)
        # 备份里没有的：只改工具帐号自己建的、只有一个名字的（多个名字的档可能是外面某个档的另一个名字）。
        if now.st_uid not in tools_uids or (kind == "file" and now.st_nlink != 1):
            left += 1
            continue
        mode = stat.S_IMODE(now.st_mode)
        restore_one(fd, {"type": kind, "uid": host_pw.pw_uid, "gid": host_pw.pw_gid, "access": None, "default": None,
                         "mode": 0o700 if kind == "dir" else 0o600 | (mode & 0o100)})
        extra += 1
    print(f"还原 {len(known)} 笔（其中 {skipped} 笔不在了或换成捷径，没有碰）；备份之后工具帐号新增的 {extra} 笔改回 {host} 的、"
          f"只有拥有者能读写；备份里没有、也不是工具帐号建的 {left} 笔没有碰")


def show(paths):
    tag = {USER_OBJ: "user::", USER: "user:", GROUP_OBJ: "group::", GROUP: "group:", MASK: "mask::", OTHER: "other::"}
    for path in paths:
        print(path, oct(stat.S_IMODE(os.lstat(path).st_mode)))
        for key, name in (("access", ACCESS), ("default", DEFAULT)):
            try:
                blob = os.getxattr(path, name, follow_symlinks=False)
            except OSError:
                blob = None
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
        host = option(args, "--host-user", "dsh")
        classes = []
        while "--class" in args:
            user, _, roots = option(args, "--class").partition("=")
            classes.append((user, [r for r in roots.split(":") if r]))
        traverse = []
        while "--traverse" in args:
            traverse.append(option(args, "--traverse"))
        if not classes or args or not all(roots for _user, roots in classes):
            print(__doc__)
            return 2
        apply(host, classes, traverse)
    elif cmd == "restore":
        host = option(args, "--host-user", "dsh")
        users = []
        while "--tools-user" in args:
            users.append(option(args, "--tools-user"))
        restore(args[0], host, args[1:], tools_uids_of(users) if users else None)
    elif cmd == "show":
        show(args)
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
