"""心跳在哪里开口：列出会话、对指定会话开或关「投递」（VM 上用 root 跑）。

2026-12-19 主人决定回到心跳插件原作者的预设：心跳只在主人勾了「投递」的会话开口，没勾就完全不说话。
勾选存在心跳插件自己的 bindings.json（跟插件设定页「会话」那一栏是同一份；插件每一拍都重读，不用重启）。
这个指令只是帮忙看清楚每个会话是哪个频道，并照插件设定页的规则改那份档：
  - 开：有纪录就把 deliver 设成 true（observe 不动）；没纪录就新增一笔 deliver: true、observe: false。
  - 关：observe 是 true 的只把 deliver 设成 false；两个都关的整笔拿掉（跟设定页两个都取消时一样）。
  - 全部关（上线搬迁用）：每一笔的 deliver 都设成 false，observe 不动；两个都关的拿掉。

用法（VM 上用 root）：
  python3 heartbeat_deliver.py list [--no-names]
  python3 heartbeat_deliver.py on  <编号|频道 ID|session-…>
  python3 heartbeat_deliver.py off <编号|频道 ID|session-…>
  python3 heartbeat_deliver.py off-all
编号是 list 印出来的那个（照频道 ID 排序，所以同一组会话编号不会变）。
频道名称用 bot 凭证向 Discord 查（只读 GET，不送任何讯息；凭证不印出来）；查不到就只印频道 ID。
--no-names 完全不连 Discord。
"""

import json
import os
import re
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DSH_HOME = Path("/var/lib/dsh/.dsh")
RUNTIME_ENV = Path("/run/dsh-secrets/runtime.env")
SESSION_ID = re.compile(r"^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)
CHANNEL_ID = re.compile(r"^\d{16,22}$")


class Refused(Exception):
    pass


def paths(home):
    home = Path(home)
    return {
        "bindings": home / "heartbeat-discord-go" / "settings" / "bindings.json",
        "bridge": home / "profiles" / "web" / "discord-bridge-state.json",
        "scopes": home / "social-runtime" / "session-scopes.json",
    }


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def load_bindings(path):
    data = read_json(path, {"bindings": []})
    rows = data.get("bindings") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise Refused(f"{path} 的格式看不懂（没有 bindings 清单），不动它")
    return {**data, "bindings": rows}


def save_bindings(path, data):
    """照插件的写法（JSON、两格缩排）原子写入；档案的拥有者与权限照原本的（没有原档就照所在目录）。"""
    path = Path(path)
    reference = path if path.exists() else path.parent
    info = reference.stat()
    fd, temporary = tempfile.mkstemp(prefix=".bindings-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(json.dumps(data, indent=2, ensure_ascii=False))
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        if hasattr(os, "chown") and os.geteuid() == 0:
            os.chown(temporary, info.st_uid, info.st_gid)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def sessions(files):
    """桥接绑定的 Discord 会话（照频道 ID 排序），加上 bindings 里有、但不是 Discord 频道的会话。"""
    channels = read_json(files["bridge"], {}).get("channels", {}) or {}
    scopes = read_json(files["scopes"], {}) or {}
    rows = []
    for channel_id in sorted(channels, key=lambda c: (len(c), c)):
        session_id = str(channels[channel_id])
        scope = str(scopes.get(session_id, ""))
        rows.append({"channelId": str(channel_id), "sessionId": session_id,
                     "dm": scope.startswith("owner-"), "group": scope == "group"})
    return rows


def discord_token(env_file=RUNTIME_ENV):
    try:
        for line in Path(env_file).read_text(encoding="utf-8").splitlines():
            if line.startswith("DSH_DISCORD_TOKEN="):
                return line.split("=", 1)[1].strip()
    except OSError:
        return None
    return None


def discord_get(token, path):
    request = urllib.request.Request("https://discord.com/api/v10" + path, headers={
        "Authorization": "Bot " + token,
        "User-Agent": "DiscordBot (heartbeat-deliver, 1.0)",
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=10) as response:
        return json.load(response)


def names(rows, get):
    """{频道 ID: (频道名称, 伺服器名称)}；查不到的就不放。"""
    guilds, out = {}, {}
    for row in rows:
        try:
            channel = get(f"/channels/{row['channelId']}")
        except Exception:
            continue
        guild_name = None
        guild_id = channel.get("guild_id")
        if guild_id:
            if guild_id not in guilds:
                try:
                    guilds[guild_id] = get(f"/guilds/{guild_id}").get("name")
                except Exception:
                    guilds[guild_id] = None
            guild_name = guilds[guild_id]
        out[row["channelId"]] = (channel.get("name"), guild_name)
    return out


def describe(row, found):
    channel_name, guild_name = found.get(row["channelId"], (None, None))
    if row["dm"]:
        return "私讯（主人）"
    where = f"#{channel_name}" if channel_name else f"频道 {row['channelId']}"
    return f"{where}（{guild_name or '伺服器名称查不到'}）" if row["group"] else f"{where}（范围不明）"


def show(files, get=None):
    data = load_bindings(files["bindings"])
    by_id = {str(b.get("sessionId")): b for b in data["bindings"]}
    rows = sessions(files)
    found = names(rows, get) if get else {}
    lines = ["编号  投递  观察  种类  会话 / 频道"]
    for index, row in enumerate(rows, 1):
        binding = by_id.get(row["sessionId"], {})
        lines.append(f"{index:>4}  {'☑' if binding.get('deliver') is True else '☐':^4}  "
                     f"{'☑' if binding.get('observe') is True else '☐':^4}  "
                     f"{'私讯' if row['dm'] else '群聊' if row['group'] else '不明'}  "
                     f"{describe(row, found)}  {row['channelId']}  {row['sessionId']}")
    known = {row["sessionId"] for row in rows}
    extra = [b for b in data["bindings"] if str(b.get("sessionId")) not in known]
    for binding in extra:
        lines.append(f"   -  {'☑' if binding.get('deliver') is True else '☐':^4}  "
                     f"{'☑' if binding.get('observe') is True else '☐':^4}  其他  "
                     f"（不是 Discord 频道的会话）  {binding.get('sessionId')}")
    on = sum(1 for b in data["bindings"] if b.get("deliver") is True)
    lines.append(f"共 {len(rows)} 个 Discord 会话；勾了投递的 {on} 个"
                 + ("（心跳在任何地方都不开口）" if on == 0 else ""))
    return "\n".join(lines)


def resolve(files, spec):
    rows = sessions(files)
    spec = str(spec).strip()
    if spec.isdigit() and len(spec) <= 4:
        index = int(spec)
        if not 1 <= index <= len(rows):
            raise Refused(f"没有编号 {spec}（先跑 list 看编号）")
        return rows[index - 1]["sessionId"]
    if CHANNEL_ID.match(spec):
        for row in rows:
            if row["channelId"] == spec:
                return row["sessionId"]
        raise Refused(f"频道 {spec} 没有绑定的会话（她还没在那里说过话？）")
    if SESSION_ID.match(spec):
        return spec
    raise Refused("要给 list 里的编号、频道 ID 或 session-… 会话 ID")


def set_deliver(files, session_id, deliver, now=None):
    data = load_bindings(files["bindings"])
    found = next((b for b in data["bindings"] if str(b.get("sessionId")) == session_id), None)
    if deliver:
        if found:
            found["deliver"] = True
        else:
            data["bindings"].append({"sessionId": session_id, "deliver": True, "observe": False,
                                     "addedAt": now or datetime.now(timezone.utc).isoformat(
                                         timespec="milliseconds").replace("+00:00", "Z")})
    elif found:
        if found.get("observe") is True:
            found["deliver"] = False
        else:
            data["bindings"].remove(found)
    else:
        return False
    save_bindings(files["bindings"], data)
    return True


def off_all(files):
    data = load_bindings(files["bindings"])
    before = sum(1 for b in data["bindings"] if b.get("deliver") is True)
    kept = []
    for binding in data["bindings"]:
        if binding.get("observe") is True:
            kept.append({**binding, "deliver": False})
    if before or len(kept) != len(data["bindings"]):
        save_bindings(files["bindings"], {**data, "bindings": kept})
    return before


def main(argv, home=DSH_HOME, token_reader=discord_token, getter=discord_get):
    files = paths(home)
    args = list(argv)
    try:
        if args[:1] == ["list"] and args[1:] in ([], ["--no-names"]):
            token = None if args[1:] else token_reader()
            print(show(files, (lambda path: getter(token, path)) if token else None))
        elif args[:1] in (["on"], ["off"]) and len(args) == 2:
            session_id = resolve(files, args[1])
            changed = set_deliver(files, session_id, args[0] == "on")
            if args[0] == "on":
                print("已勾选投递：", session_id, "（下一拍起心跳可以在这里开口，不用重启）")
            else:
                print("已取消投递：" if changed else "本来就没勾：", session_id)
        elif args == ["off-all"]:
            print(f"全部取消投递（原本勾着 {off_all(files)} 个）；心跳在任何地方都不开口，直到再勾选")
        else:
            print(__doc__)
            return 2
    except Refused as error:
        print("没有改：", error)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
