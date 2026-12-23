"""心跳在哪里开口：列出会话、对指定会话开或关「投递」，以及放回／检查／拿掉专注模式（VM 上用 root 跑）。

2026-12-19 主人决定回到心跳插件原作者的预设：心跳只在主人勾了「投递」的会话开口，没勾就完全不说话。
勾选存在心跳插件自己的 bindings.json（跟插件设定页「会话」那一栏是同一份；插件每一拍都重读，不用重启）。
这个指令只是帮忙看清楚每个会话是哪个频道，并照插件设定页的规则改那份档：
  - 开：有纪录就把 deliver 设成 true（observe 不动）；没纪录就新增一笔 deliver: true、observe: false。
  - 关：同一个会话的每一笔都处理：observe 是 true 的只把 deliver 设成 false，其他的整笔拿掉
    （跟设定页两个都取消时一样）；写完读回来确认这个会话没有任何一笔 deliver 还是真值，才算关好。
  - 全部关（上线搬迁用）：只留 observe 是 true 的（deliver 设成 false，同一个会话只留一笔），其他的都拿掉。
名单有问题（某一笔不是物件、sessionId 不合格、deliver 或 observe 不是 true/false、同一个会话不只一笔）时，
心跳把整份当成不可信、在任何地方都不开口（审查第 4 轮 M1，规则跟 heartbeat-sessions.mjs 的 bindingsProblems
一样）；list 会明讲哪里有问题，on 不改（先修好），off 与 off-all 照样能关。

用法（VM 上用 root；同一时间只由一个人操作，不要同时用插件自己的设定页或 CLI 改名单）：
  python3 heartbeat_deliver.py list [--no-names]
  python3 heartbeat_deliver.py on  <频道 ID|session-…>
  python3 heartbeat_deliver.py off <频道 ID|session-…>
  python3 heartbeat_deliver.py off-all
  python3 heartbeat_deliver.py quiet-on [到期时间（UTC），例如 2027-12-31T16:00Z；省略就是这个] [--min-hours 小时]
  python3 heartbeat_deliver.py quiet-check [--min-hours 小时]
  python3 heartbeat_deliver.py quiet-off
  python3 heartbeat_deliver.py beat-idle
开关只接受 list 印出来的完整频道 ID 或会话 ID：不接受编号（两次指令之间有新会话，编号会位移，勾到别的会话）。
on 只接受真的存在的会话：桥接绑着的 Discord 频道，或宿主工作区登记、没封存的网页会话（审查第 2 轮 M3：
打错一码的 ID 以前也会「勾选成功」）。off 遇到名单里本来就没有的会话会明讲、回 3，不改名单；名单里有、
会话已经不在的旧纪录照样能 off 掉。
频道名称用 bot 凭证向 Discord 查（只读 GET，不送任何讯息；凭证不印出来）；查不到就只印频道 ID。
--no-names 完全不连 Discord。

专注模式（focus.json）：心跳插件每一拍开头都读 heartbeat-discord-go/focus.json，until（UTC epoch 毫秒的
JSON 数字）还没到就整拍跳过（记成 silent / focus-mode），连 social runtime 都不叫；旧版 release 不看投递名单，
退回旧版前一定要先 quiet-on。
quiet-check 只在「插件一定读得成专注中、而且还剩够久」时回 0（审查第 2 轮 High），否则回 4：
  - 是普通档案（不是连结、目录或别的东西）、只有一个名字、不超过 4 KB；
  - 拥有者与群组是服务身分（dsh）、模式 0600；从根目录到所在目录，每一层 dsh 都进得去；
  - 内容是严格的 JSON（NaN、Infinity 这类非标准写法、重复的键都不收）、UTF-8、顶层是物件，
    只有 until、via、minutes、since 这几个键：until 是整数，via 是字串，minutes、since 是有限的数字
    （插件读 via 用 String()、读 minutes 用 Number()，其他型别可能让插件整个读失败、当成没有专注）；
  - until 离现在至少还有 --min-hours 小时（预设 168 小时＝7 天，远大于整个上线流程）。
quiet-on 用服务身分（dsh）写一份新的（不沿用旧档的拥有者），写完用同一套检查读回来才回报成功；期限要
至少还有 --min-hours 小时。quiet-off 拿掉并确认已经拿掉。
beat-idle：看心跳日志（logs/heartbeat.jsonl）最后一次 beat_start 后面有没有这一拍的结束纪录；有（或根本没跑过）
回 0，还在跑回 5。切换版本前用：专注模式只挡还没开始的拍，已经开始的那一拍要等它跑完。

改名单与写专注模式都是原子换档（写暂存档再改名），档案模式固定 0600；名单的拥有者与群组照原档（没有原档就照
所在目录），专注模式一律是服务身分 dsh。改名单时从读档到换档全程持有 bindings.json.lock 这把锁（审查第 4 轮 M2：两个人同时改会互相盖掉），
锁只管这个指令自己；插件的设定页与 CLI 不认这把锁，所以不要同时用它们改。
"""

import contextlib
import json
import math
import os
import re
import stat
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

DSH_HOME = Path("/var/lib/dsh/.dsh")
RUNTIME_ENV = Path("/run/dsh-secrets/runtime.env")
# 一律用 fullmatch（审查第 2 轮 M4：re.match 加 $ 会放过结尾的换行，JS 不会）。
SESSION_ID = re.compile(r"session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
CHANNEL_ID = re.compile(r"[0-9]{16,22}")
TAIPEI = timezone(timedelta(hours=8))
# 第一件（2026-12-19）写的专注模式期限：2027-12-31T16:00Z（台湾时间 2028-01-01 00:00）。
DEFAULT_QUIET_UNTIL = "2027-12-31T16:00Z"
LOCK_TIMEOUT = 30
# 心跳插件以哪个身分跑（dsh.service 的 User=）。专注模式档要由它拥有、它读得到。
SERVICE_USER = "dsh"
# quiet-check／quiet-on 要求专注模式至少还剩多久（小时）：7 天，远大于整个上线流程（做 release、比对、
# 切换、重启、确认第一拍，正常一两个小时），中途停下查问题也够用。
DEFAULT_MIN_HOURS = 168
FOCUS_KEYS = {"until", "via", "minutes", "since"}
FOCUS_MAX_BYTES = 4096
# 一拍最久多久：插件的看门狗 45 分钟（BEAT_WATCHDOG_MS），social runtime 一拍最多 2 分钟。超过 60 分钟还没有
# 结束纪录，就是那一拍已经不在了（例如中途重启），不会再开口。
BEAT_STALE_MS = 60 * 60_000
# 一拍结束时会写的纪录：scoped 路线的结果（silent／delivered 带 result）、出错、被取消、看门狗、插件关掉。
BEAT_END_EVENTS = {"delivered", "beat_error", "beat_aborted", "beat_watchdog", "orchestrator_disposed"}


class Refused(Exception):
    pass


def paths(home):
    home = Path(home)
    return {
        "bindings": home / "heartbeat-discord-go" / "settings" / "bindings.json",
        "focus": home / "heartbeat-discord-go" / "focus.json",
        "bridge": home / "profiles" / "web" / "discord-bridge-state.json",
        "scopes": home / "social-runtime" / "session-scopes.json",
        "workspace": home / "storages" / "workspace.json",
        "log": home / "heartbeat-discord-go" / "logs" / "heartbeat.jsonl",
    }


def _no_constant(name):
    raise ValueError(f"不是标准 JSON：{name}")


def strict_json(text):
    """标准 JSON（审查第 2 轮 M4／High）：Python 预设接受 NaN、Infinity、-Infinity，JS 的 JSON.parse 不接受。"""
    return json.loads(text, parse_constant=_no_constant)


def read_json(path, default):
    """照 Node 的 readFileSync(…, "utf8") + JSON.parse：坏的 UTF-8 换成 U+FFFD，非标准写法不收。"""
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return default
    return strict_json(raw.decode("utf-8", errors="replace"))


# ---- 名单 ----

def bindings_problems(rows):
    """跟 heartbeat-sessions.mjs 的 bindingsProblems 同一套规则；回传问题清单（空的就是合格）。"""
    if not isinstance(rows, list):
        return ["名单不是清单"]
    problems, seen = [], set()
    for n, row in enumerate(rows, 1):
        if not isinstance(row, dict):
            problems.append(f"第 {n} 笔不是物件")
            continue
        sid = row.get("sessionId")
        if not isinstance(sid, str) or not SESSION_ID.fullmatch(sid):
            problems.append(f"第 {n} 笔的 sessionId 不合格")
            continue
        if not isinstance(row.get("deliver"), bool):
            problems.append(f"第 {n} 笔的 deliver 不是 true/false")
        if "observe" in row and not isinstance(row["observe"], bool):
            problems.append(f"第 {n} 笔的 observe 不是 true/false")
        if sid in seen:
            problems.append(f"第 {n} 笔跟前面的会话重复：{sid}")
        seen.add(sid)
    return problems


def load_bindings(path):
    try:
        data = read_json(path, {"bindings": []})
    except ValueError:
        raise Refused(f"{path} 不是合格的 JSON，不动它（心跳读不懂这份名单时一律不开口）")
    rows = data.get("bindings") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise Refused(f"{path} 的格式看不懂（没有 bindings 清单），不动它")
    return {**data, "bindings": rows}


def records(data, session_id):
    return [b for b in data["bindings"] if isinstance(b, dict) and b.get("sessionId") == session_id]


def atomic_write(path, text, owner=None):
    """原子写入：写暂存档、fsync、改名。模式固定 0600；拥有者与群组是 owner＝(uid, gid)，
    没给就照原档（没有原档就照所在目录）。"""
    path = Path(path)
    if not path.parent.is_dir():
        raise Refused(f"{path.parent} 不存在")
    if owner is None:
        reference = path if path.exists() else path.parent
        info = reference.stat()
        owner = (info.st_uid, info.st_gid)
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + "-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        if hasattr(os, "chown") and os.geteuid() == 0:
            os.chown(temporary, *owner)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def save_bindings(path, data):
    """照插件的写法（JSON、两格缩排）。"""
    atomic_write(path, json.dumps(data, indent=2, ensure_ascii=False))


@contextlib.contextmanager
def locked(path, timeout=None):
    """从读名单到换档全程持有 <名单>.lock（审查第 4 轮 M2）。等不到就停下，不改。"""
    lock = Path(str(path) + ".lock")
    if not lock.parent.is_dir():
        raise Refused(f"{lock.parent} 不存在")
    fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        if hasattr(os, "chown") and os.geteuid() == 0:
            info = lock.parent.stat()
            os.chown(lock, info.st_uid, info.st_gid)
        deadline = time.monotonic() + (LOCK_TIMEOUT if timeout is None else timeout)
        while True:
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise Refused("另一个指令正在改名单（等不到锁），这次没有改；确认没有人同时在改再试")
                time.sleep(0.05)
        try:
            yield
        finally:
            if os.name == "nt":
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def sessions(files):
    """桥接绑定的 Discord 会话（照频道 ID 排序）。"""
    try:
        bridge = read_json(files["bridge"], {})
        scopes = read_json(files["scopes"], {}) or {}
    except ValueError:
        raise Refused(f"{files['bridge']} 或 {files['scopes']} 不是合格的 JSON，看不出有哪些会话")
    channels = (bridge.get("channels", {}) if isinstance(bridge, dict) else {}) or {}
    if not isinstance(channels, dict) or not isinstance(scopes, dict):
        raise Refused(f"{files['bridge']} 或 {files['scopes']} 的格式看不懂，看不出有哪些会话")
    rows = []
    for channel_id in sorted(channels, key=lambda c: (len(c), c)):
        session_id = str(channels[channel_id])
        scope = str(scopes.get(session_id, ""))
        rows.append({"channelId": str(channel_id), "sessionId": session_id,
                     "dm": scope.startswith("owner-"), "group": scope == "group"})
    return rows


def web_sessions(files):
    """宿主工作区登记、没封存的会话（插件读 storages/workspace.json 的规则：tables.workspaces 的 sessionIds，
    减掉 global.archivedSessionIds；封存名单的 ID 可能没有 session- 开头）。读不到就当成没有。"""
    try:
        data = read_json(files["workspace"], {})
    except ValueError:
        return set()
    if not isinstance(data, dict):
        return set()
    archived = (data.get("global") or {}).get("archivedSessionIds") if isinstance(data.get("global"), dict) else None
    archived = {str(x) for x in archived} if isinstance(archived, list) else set()
    tables = data.get("tables") if isinstance(data.get("tables"), dict) else {}
    workspaces = tables.get("workspaces") if isinstance(tables.get("workspaces"), dict) else {}
    found = set()
    for workspace in workspaces.values():
        ids = workspace.get("sessionIds") if isinstance(workspace, dict) else None
        for raw in ids if isinstance(ids, list) else []:
            sid = str(raw)
            if SESSION_ID.fullmatch(sid) and sid not in archived and sid.removeprefix("session-") not in archived:
                found.add(sid)
    return found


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


def marks(found_records, key):
    """一个会话的投递或观察显示成什么：☑／☐；不只一笔写「重复」；值不是 true/false 写「?」。"""
    if len(found_records) > 1:
        return "重复"
    value = found_records[0].get(key) if found_records else False
    if key == "observe" and found_records and key not in found_records[0]:
        value = False
    if not isinstance(value, bool):
        return "?"
    return "☑" if value else "☐"


def show(files, get=None, now_ms=None, identity=lambda: None):
    data = load_bindings(files["bindings"])
    problems = bindings_problems(data["bindings"])
    rows = sessions(files)
    found = names(rows, get) if get else {}
    lines = ["投递  观察  种类  会话（开关用下一行的完整频道 ID 或会话 ID，不接受编号）"]
    for row in rows:
        mine = records(data, row["sessionId"])
        lines.append(f"{marks(mine, 'deliver'):^4}  {marks(mine, 'observe'):^4}  "
                     f"{'私讯' if row['dm'] else '群聊' if row['group'] else '不明'}  {describe(row, found)}")
        lines.append(f"                  频道 ID {row['channelId']}   会话 ID {row['sessionId']}")
    known = {row["sessionId"] for row in rows}
    # sessionId 可能不是字串（阵列、物件）：不能拿去查集合（审查第 2 轮 M4：以前在这里拋 TypeError）。
    extra = [b for b in data["bindings"]
             if not (isinstance(b, dict) and isinstance(b.get("sessionId"), str) and b["sessionId"] in known)]
    shown_extra = set()
    for binding in extra:
        sid = binding.get("sessionId") if isinstance(binding, dict) else None
        if isinstance(sid, str) and sid in shown_extra:
            continue
        mine = records(data, sid) if isinstance(sid, str) else [binding] if isinstance(binding, dict) else []
        if isinstance(sid, str):
            shown_extra.add(sid)
        lines.append(f"{marks(mine, 'deliver') if mine else '?':^4}  {marks(mine, 'observe') if mine else '?':^4}  "
                     f"其他  （不是 Discord 频道的会话）")
        lines.append(f"                  会话 ID {sid if isinstance(sid, str) else json.dumps(binding, ensure_ascii=False)[:80]}")
    if problems:
        lines.append("⚠ 名单有问题，心跳把整份当成不可信：现在在任何地方都不开口（宁可不说），直到修好。")
        lines.extend(f"  - {problem}" for problem in problems)
        lines.append("  修法：off <ID> 会处理同一个会话的每一笔纪录；off-all 全部关掉并整理成合格的名单。")
        lines.append(f"共 {len(rows)} 个 Discord 会话；名单不可信，实际勾了投递的 0 个")
    else:
        on = sum(1 for b in data["bindings"] if b.get("deliver") is True)
        lines.append(f"共 {len(rows)} 个 Discord 会话；勾了投递的 {on} 个"
                     + ("（心跳在任何地方都不开口）" if on == 0 else ""))
    try:
        who = identity()
    except Refused:
        who = None
    lines.append(focus_line(files, now_ms, who))
    return "\n".join(lines)


def resolve(files, spec):
    """只认完整的频道 ID 或会话 ID（审查第 4 轮 H3：编号会因为新会话位移）。
    回传 (会话 ID, 在哪里："discord"／"web"／None＝桥接与工作区都找不到)。"""
    rows = sessions(files)
    spec = str(spec).strip()
    if CHANNEL_ID.fullmatch(spec):
        for row in rows:
            if row["channelId"] == spec:
                return row["sessionId"], "discord"
        raise Refused(f"频道 {spec} 没有绑定的会话（她还没在那里说过话？先跑 list 看）")
    if SESSION_ID.fullmatch(spec):
        if any(row["sessionId"] == spec for row in rows):
            return spec, "discord"
        return spec, "web" if spec in web_sessions(files) else None
    if spec.isdigit():
        raise Refused("不接受编号（两次指令之间有新会话，编号会位移、勾到别的会话）；"
                      "请给 list 印出来的完整频道 ID 或会话 ID")
    raise Refused("要给 list 印出来的完整频道 ID（16～22 位数字）或会话 ID（session-…）")


def truthy_left(data, session_id):
    return [b for b in records(data, session_id) if b.get("deliver")]


def set_deliver(files, session_id, deliver, now=None):
    """开或关一个会话。回传 (有没有改, 名单剩下的问题)。"""
    path = files["bindings"]
    with locked(path):
        data = load_bindings(path)
        problems = bindings_problems(data["bindings"])
        mine = records(data, session_id)
        if deliver:
            if problems:
                raise Refused("名单有问题，心跳现在整份不信（" + "；".join(problems[:3])
                              + "）。先用 off／off-all 整理好再开")
            if mine:
                mine[0]["deliver"] = True
            else:
                data["bindings"].append({"sessionId": session_id, "deliver": True, "observe": False,
                                         "addedAt": now or datetime.now(timezone.utc).isoformat(
                                             timespec="milliseconds").replace("+00:00", "Z")})
            save_bindings(path, data)
            return True, []
        if not mine:
            raise Refused(f"名单里没有这个会话：{session_id}（本来就不会在这里开口；ID 打错的话请对照 list）")
        kept = []
        for binding in data["bindings"]:
            if binding in mine:
                if binding.get("observe") is True:
                    kept.append({**binding, "deliver": False})
            else:
                kept.append(binding)
        save_bindings(path, {**data, "bindings": kept})
        after = load_bindings(path)
        if truthy_left(after, session_id):
            raise Refused(f"写完读回来，{session_id} 还有 deliver 是真值的纪录；没有关好，请先 off-all 再看 list")
        return True, bindings_problems(after["bindings"])


def off_all(files):
    """全部关掉。回传原本勾着（deliver 是真值）的笔数。"""
    path = files["bindings"]
    with locked(path):
        data = load_bindings(path)
        before = sum(1 for b in data["bindings"] if isinstance(b, dict) and b.get("deliver"))
        kept, seen = [], set()
        for binding in data["bindings"]:
            if not isinstance(binding, dict) or binding.get("observe") is not True:
                continue
            sid = binding.get("sessionId")
            if not isinstance(sid, str) or not SESSION_ID.fullmatch(sid) or sid in seen:
                continue
            seen.add(sid)
            kept.append({**binding, "deliver": False})
        if kept != data["bindings"]:
            save_bindings(path, {**data, "bindings": kept})
        after = load_bindings(path)
        left = [b for b in after["bindings"] if not isinstance(b, dict) or b.get("deliver")]
        if left or bindings_problems(after["bindings"]):
            raise Refused("写完读回来名单还不对（还有勾着或不合格的纪录）；请看 list")
        return before


# ---- 专注模式（focus.json）----

def js_number(value):
    """照 JavaScript 的 Number()（插件用 Number(parsed.until) 读期限）。"""
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if value is None:
        return 0.0
    if isinstance(value, int):
        try:
            return float(value)
        except OverflowError:
            return math.inf if value > 0 else -math.inf
    if isinstance(value, float):
        return value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return 0.0
        prefixed = re.fullmatch(r"0([xXoObB])([0-9a-fA-F]+)", text)
        if prefixed:
            try:
                return float(int(prefixed.group(2), {"x": 16, "o": 8, "b": 2}[prefixed.group(1).lower()]))
            except ValueError:
                return math.nan
        if re.fullmatch(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?", text):
            return float(text)
        return math.inf if text in ("Infinity", "+Infinity") else -math.inf if text == "-Infinity" else math.nan
    if isinstance(value, list):
        # Number([]) 是 0，Number([x]) 照 x 的字串；其他都是 NaN。
        if not value:
            return 0.0
        if len(value) == 1 and not isinstance(value[0], (list, dict)):
            return js_number("" if value[0] is None else str(value[0]).lower()
                             if isinstance(value[0], bool) else str(value[0]))
    return math.nan


def focus_until(files, now_ms):
    """照插件 readFocusState 的读法估计（只给 list 显示用）：期限还没到就回传 epoch 毫秒，否则回传 None。
    插件另外会因为 via、minutes 读不成字串或数字而整个读失败；上线与退版只信 check_focus_file。"""
    try:
        parsed = strict_json(Path(files["focus"]).read_bytes().decode("utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    until = js_number(parsed.get("until"))
    if not math.isfinite(until) or until <= now_ms:
        return None
    return until


def when(ms):
    moment = datetime.fromtimestamp(ms / 1000, timezone.utc)
    return (f"{moment.astimezone(TAIPEI):%Y-%m-%d %H:%M}（台湾时间）／"
            f"{moment:%Y-%m-%dT%H:%M:%SZ}，epoch 毫秒 {int(ms)}")


def focus_line(files, now_ms=None, identity=None):
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    try:
        until = check_focus_file(files, now_ms, 0, identity)
        return f"专注模式（focus.json）：有效，到 {when(until)}——这段期间心跳整拍跳过，不管名单"
    except Refused as error:
        why = str(error)
    if focus_until(files, now_ms) is not None:
        return ("专注模式（focus.json）：插件现在可能读成有效，但不合 quiet-check 的严格检查（" + why
                + "）；上线或退版前要 quiet-on 重写")
    if os.path.lexists(files["focus"]):
        return "专注模式（focus.json）：有档案但插件读成无效或已过期——心跳照名单开口"
    return "专注模式（focus.json）：没有——心跳照名单开口"


def parse_until(text):
    """UTC 的到期时间（例如 2027-12-31T16:00Z）→ epoch 毫秒。只接受带 Z 的 UTC 写法，免得时区弄错。"""
    match = re.fullmatch(r"(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z", str(text).strip())
    if not match:
        raise Refused("到期时间要写成 UTC，例如 2027-12-31T16:00Z（结尾的 Z 不能省）")
    day, hour, minute, second = match.groups()
    try:
        moment = datetime.fromisoformat(f"{day}T{hour}:{minute}:{second or '00'}+00:00")
    except ValueError:
        raise Refused(f"到期时间不是合法的日期：{text}")
    return int(moment.timestamp() * 1000)


def service_identity(name=SERVICE_USER):
    """服务身分 (uid, gid, 所属的群组)。没有 pwd（Windows）回 None：拥有者、模式、目录那几项只在 Linux 上查。"""
    try:
        import pwd
    except ImportError:
        return None
    try:
        info = pwd.getpwnam(name)
    except KeyError:
        raise Refused(f"找不到服务身分 {name}（dsh.service 用哪个使用者跑？）")
    return info.pw_uid, info.pw_gid, set(os.getgrouplist(name, info.pw_gid))


def can_enter(info, identity):
    """identity 能不能进这个目录（照 owner／group／other 的 x 位；root 都能进）。"""
    uid, _gid, groups = identity
    if uid == 0:
        return True
    if info.st_uid == uid:
        return bool(info.st_mode & stat.S_IXUSR)
    if info.st_gid in groups:
        return bool(info.st_mode & stat.S_IXGRP)
    return bool(info.st_mode & stat.S_IXOTH)


def _unique_pairs(pairs):
    keys = [key for key, _value in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError("有重复的键")
    return dict(pairs)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def check_focus_file(files, now_ms, min_ms, identity, expected=None):
    """插件一定读得成专注中、而且至少还剩 min_ms 毫秒，才回传期限（epoch 毫秒）；否则丢 Refused（审查第 2 轮 High）。
    identity 是服务身分 (uid, gid, 群组)；None（Windows）就不查拥有者、模式与目录。"""
    path = Path(files["focus"])
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        raise Refused(f"{path} 不存在")
    if not stat.S_ISREG(info.st_mode):
        raise Refused(f"{path} 不是普通档案（是连结、目录或别的东西）")
    if info.st_nlink != 1:
        raise Refused(f"{path} 有 {info.st_nlink} 个名字（硬连结），不收")
    if info.st_size > FOCUS_MAX_BYTES:
        raise Refused(f"{path} 太大（{info.st_size} 位元组）")
    if identity is not None:
        uid, gid, _groups = identity
        if (info.st_mode & 0o7777) != 0o600:
            raise Refused(f"{path} 的模式是 {info.st_mode & 0o7777:o}，不是 600")
        if (info.st_uid, info.st_gid) != (uid, gid):
            raise Refused(f"{path} 的拥有者是 {info.st_uid}:{info.st_gid}，不是服务身分 {SERVICE_USER}（{uid}:{gid}）")
        real = Path(os.path.realpath(path.parent))
        for directory in [real, *real.parents]:
            entry = os.stat(directory)
            if not stat.S_ISDIR(entry.st_mode) or not can_enter(entry, identity):
                raise Refused(f"{SERVICE_USER} 进不去 {directory}，插件读不到 {path.name}")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except OSError as error:
        raise Refused(f"{path} 打不开：{error.strerror or error}")
    try:
        opened = os.fstat(fd)
        if (not stat.S_ISREG(opened.st_mode)
                or (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino)):
            raise Refused(f"{path} 检查的时候被换掉了")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(FOCUS_MAX_BYTES + 1)
    finally:
        os.close(fd)
    try:
        parsed = json.loads(raw.decode("utf-8"), parse_constant=_no_constant, object_pairs_hook=_unique_pairs)
    except (UnicodeDecodeError, ValueError) as error:
        raise Refused(f"{path} 不是严格的 JSON（{error}）")
    if not isinstance(parsed, dict):
        raise Refused(f"{path} 的顶层不是物件")
    extra = sorted(set(parsed) - FOCUS_KEYS)
    if extra:
        raise Refused(f"{path} 有不认得的键：{'、'.join(extra)[:80]}")
    until = parsed.get("until")
    if not isinstance(until, int) or isinstance(until, bool) or not 0 < until < 2 ** 53:
        raise Refused(f"{path} 的 until 不是 epoch 毫秒的整数（ISO 字串、带引号的数字插件都读不成）")
    if "via" in parsed and not isinstance(parsed["via"], str):
        raise Refused(f"{path} 的 via 不是字串（插件读 via 可能整个失败、当成没有专注）")
    for key in ("minutes", "since"):
        if key in parsed and not _is_number(parsed[key]):
            raise Refused(f"{path} 的 {key} 不是数字（插件读 {key} 可能整个失败、当成没有专注）")
    if expected is not None and until != expected:
        raise Refused(f"{path} 读回来的期限是 {until}，不是刚写的 {expected}")
    if until - now_ms < min_ms:
        left = max(until - now_ms, 0) / 3_600_000
        raise Refused(f"{path} 的期限只剩 {left:.2f} 小时，不到要求的 {min_ms / 3_600_000:g} 小时"
                      "（已经过期或快到期；先 quiet-on 重写一份）")
    return until


def quiet_on(files, until_text=DEFAULT_QUIET_UNTIL, now_ms=None, identity=None,
             min_ms=DEFAULT_MIN_HOURS * 3_600_000):
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    until = parse_until(until_text)
    if until - now_ms < min_ms:
        raise Refused(f"期限 {until_text} 离现在不到 {min_ms / 3_600_000:g} 小时（要更短的期限就加 --min-hours）")
    stamp = datetime.fromtimestamp(now_ms / 1000, TAIPEI).strftime("%Y%m%d")
    # 用服务身分写（审查第 2 轮 High：以前照旧档的拥有者，旧档拥有者错了就一直错）。
    atomic_write(files["focus"], json.dumps({"until": until, "via": f"ops-quiet-{stamp}"}),
                 owner=identity[:2] if identity else None)
    return check_focus_file(files, now_ms, min_ms, identity, expected=until)


def quiet_off(files):
    path = Path(files["focus"])
    existed = os.path.lexists(path)
    path.unlink(missing_ok=True)
    if os.path.lexists(path):
        raise Refused(f"{path} 拿不掉")
    return existed


class Busy(Refused):
    pass


def iso_ms(text):
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def beat_idle(files, now_ms):
    """最后一次 beat_start 后面有没有这一拍的结束纪录。回传 (状态, beat_start 的时间)；还在跑就丢 Busy。
    状态："never"（日志里没有 beat_start）、"ended"（有结束纪录）、"stale"（超过 BEAT_STALE_MS 还没结束，
    那一拍已经不在了）。专注模式是在一拍开头读的，所以专注模式生效以前就开始的那一拍要等它跑完。"""
    path = Path(files["log"])
    try:
        lines = path.read_bytes().decode("utf-8", errors="replace").splitlines()
    except FileNotFoundError:
        raise Refused(f"找不到心跳日志 {path}，看不出有没有一拍在跑")
    start, ended = None, False
    for line in lines:
        try:
            row = strict_json(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        event = row.get("event")
        if event == "beat_start":
            start, ended = row, False
        elif start is not None and (event in BEAT_END_EVENTS or (event == "silent" and "result" in row)):
            ended = True
    if start is None:
        return "never", None
    started = iso_ms(start.get("ts"))
    if ended:
        return "ended", started
    if started is not None and now_ms - started >= BEAT_STALE_MS:
        return "stale", started
    raise Busy(f"最后一次 beat_start（{start.get('ts')}）还没有结束纪录：旧版那一拍还在跑，"
               "等它结束（最多约 45 分钟）再切换")


def take_min_hours(args):
    """从参数里拿掉 --min-hours N，回传 (剩下的参数, 毫秒)。"""
    args = list(args)
    if "--min-hours" not in args:
        return args, DEFAULT_MIN_HOURS * 3_600_000
    at = args.index("--min-hours")
    try:
        hours = float(args[at + 1])
    except (IndexError, ValueError):
        raise Refused("--min-hours 后面要接小时数，例如 --min-hours 168")
    if not math.isfinite(hours) or hours < 0:
        raise Refused("--min-hours 要是 0 以上的小时数")
    del args[at:at + 2]
    return args, hours * 3_600_000


_UNSET = object()


def main(argv, home=DSH_HOME, token_reader=discord_token, getter=discord_get, now_ms=None, identity=_UNSET):
    files = paths(home)
    args = list(argv)
    now = time.time() * 1000 if now_ms is None else now_ms
    command = args[:1]
    try:
        who = (lambda: service_identity() if identity is _UNSET else identity)
        if command == ["list"] and args[1:] in ([], ["--no-names"]):
            token = None if args[1:] else token_reader()
            print(show(files, (lambda path: getter(token, path)) if token else None, now_ms, who))
        elif command in (["on"], ["off"]) and len(args) == 2:
            session_id, where = resolve(files, args[1])
            if args[0] == "on" and where is None:
                raise Refused(f"找不到这个会话：{session_id}（桥接绑着的 Discord 频道、宿主工作区登记的网页会话里都没有；"
                              "确认 ID 没打错，先跑 list 看）")
            _changed, problems = set_deliver(files, session_id, args[0] == "on")
            if args[0] == "on":
                note = "（网页会话）" if where == "web" else ""
                print("已勾选投递：", session_id, note, "（下一拍起心跳可以在这里开口，不用重启）")
            else:
                gone = "（这个会话已经不在桥接或工作区里，清掉的是旧纪录）" if where is None else ""
                print("已取消投递（这个会话的每一笔都关了）：", session_id, gone)
                if problems:
                    print("⚠ 名单还有别的问题，心跳仍在任何地方都不开口：" + "；".join(problems[:5]))
        elif args == ["off-all"]:
            print(f"全部取消投递（原本勾着 {off_all(files)} 笔）；心跳在任何地方都不开口，直到再勾选")
        elif command in (["quiet-on"], ["quiet-check"]):
            rest, min_ms = take_min_hours(args[1:])
            if command == ["quiet-on"] and len(rest) <= 1:
                until = quiet_on(files, *rest, now_ms=now, identity=who(), min_ms=min_ms)
                print(f"专注模式写好了，插件读成有效期限：到 {when(until)}；心跳每一拍都会整拍跳过（旧版、新版都一样）")
            elif command == ["quiet-check"] and not rest:
                until = check_focus_file(files, now, min_ms, who())
                print(f"专注模式有效：到 {when(until)}（还剩 {(until - now) / 3_600_000:.1f} 小时，"
                      f"要求至少 {min_ms / 3_600_000:g} 小时）")
            else:
                print(__doc__)
                return 2
        elif args == ["quiet-off"]:
            existed = quiet_off(files)
            print("专注模式拿掉了（下一拍起心跳照名单开口）" if existed else "本来就没有专注模式")
        elif args == ["beat-idle"]:
            state, started = beat_idle(files, now)
            if state == "never":
                print("心跳日志里没有 beat_start：没有一拍在跑")
            elif state == "ended":
                print(f"最后一次 beat_start（{when(started) if started else '时间读不懂'}）已经有结束纪录：没有一拍在跑")
            else:
                print(f"最后一次 beat_start（{when(started)}）超过 {BEAT_STALE_MS // 60_000} 分钟没有结束纪录："
                      "那一拍已经不在了（例如中途重启），不会再开口")
        else:
            print(__doc__)
            return 2
    except Busy as error:
        print("心跳还在跑：", error)
        return 5
    except (Refused, OSError) as error:
        print("专注模式无效：" if command == ["quiet-check"] else "没有改：", error)
        return 4 if command == ["quiet-check"] else 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
