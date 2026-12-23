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
  python3 heartbeat_deliver.py quiet-on [到期时间（UTC），例如 2027-12-31T16:00Z；省略就是这个]
  python3 heartbeat_deliver.py quiet-check
  python3 heartbeat_deliver.py quiet-off
开关只接受 list 印出来的完整频道 ID 或会话 ID：不接受编号（两次指令之间有新会话，编号会位移，勾到别的会话）。
频道名称用 bot 凭证向 Discord 查（只读 GET，不送任何讯息；凭证不印出来）；查不到就只印频道 ID。
--no-names 完全不连 Discord。

专注模式（focus.json）：心跳插件每一拍开头都读 heartbeat-discord-go/focus.json，until（UTC epoch 毫秒的
JSON 数字）还没到就整拍跳过（记成 silent / focus-mode），连 social runtime 都不叫；旧版 release 不看投递名单，
退回旧版前一定要先 quiet-on。quiet-on 写入后照插件的读法读回来，确认是有效期限、拥有者跟所在目录一样
（dsh）、模式 0600 才回报成功；quiet-check 只检查（有效回 0，没有或无效回 4）；quiet-off 拿掉并确认已经拿掉。

改名单与写专注模式都是原子换档（写暂存档再改名），档案模式固定 0600，拥有者与群组照原档（没有原档就照所在
目录）。改名单时从读档到换档全程持有 bindings.json.lock 这把锁（审查第 4 轮 M2：两个人同时改会互相盖掉），
锁只管这个指令自己；插件的设定页与 CLI 不认这把锁，所以不要同时用它们改。
"""

import contextlib
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

DSH_HOME = Path("/var/lib/dsh/.dsh")
RUNTIME_ENV = Path("/run/dsh-secrets/runtime.env")
SESSION_ID = re.compile(r"^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)
CHANNEL_ID = re.compile(r"^\d{16,22}$")
TAIPEI = timezone(timedelta(hours=8))
# 第一件（2026-12-19）写的专注模式期限：2027-12-31T16:00Z（台湾时间 2028-01-01 00:00）。
DEFAULT_QUIET_UNTIL = "2027-12-31T16:00Z"
LOCK_TIMEOUT = 30


class Refused(Exception):
    pass


def paths(home):
    home = Path(home)
    return {
        "bindings": home / "heartbeat-discord-go" / "settings" / "bindings.json",
        "focus": home / "heartbeat-discord-go" / "focus.json",
        "bridge": home / "profiles" / "web" / "discord-bridge-state.json",
        "scopes": home / "social-runtime" / "session-scopes.json",
    }


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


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
        if not isinstance(sid, str) or not SESSION_ID.match(sid):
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


def atomic_write(path, text):
    """原子写入：写暂存档、fsync、改名。模式固定 0600；拥有者与群组照原档（没有原档就照所在目录）。"""
    path = Path(path)
    if not path.parent.is_dir():
        raise Refused(f"{path.parent} 不存在")
    reference = path if path.exists() else path.parent
    info = reference.stat()
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + "-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        if hasattr(os, "chown") and os.geteuid() == 0:
            os.chown(temporary, info.st_uid, info.st_gid)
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


def show(files, get=None, now_ms=None):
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
    extra = [b for b in data["bindings"] if not (isinstance(b, dict) and b.get("sessionId") in known)]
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
    lines.append(focus_line(files, now_ms))
    return "\n".join(lines)


def resolve(files, spec):
    """只认完整的频道 ID 或会话 ID（审查第 4 轮 H3：编号会因为新会话位移）。回传 (会话 ID, 是不是桥接里的频道)。"""
    rows = sessions(files)
    spec = str(spec).strip()
    if CHANNEL_ID.match(spec):
        for row in rows:
            if row["channelId"] == spec:
                return row["sessionId"], True
        raise Refused(f"频道 {spec} 没有绑定的会话（她还没在那里说过话？先跑 list 看）")
    if SESSION_ID.match(spec):
        return spec, any(row["sessionId"] == spec for row in rows)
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
            return False, problems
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
            if not isinstance(sid, str) or not SESSION_ID.match(sid) or sid in seen:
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
    if isinstance(value, (int, float)):
        return float(value)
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
    """照插件 readFocusState 的读法：期限还没到就回传 epoch 毫秒，否则（没有档、读不懂、过期）回传 None。"""
    try:
        parsed = json.loads(Path(files["focus"]).read_text(encoding="utf-8"))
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


def focus_line(files, now_ms=None):
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    until = focus_until(files, now_ms)
    if until is not None:
        return f"专注模式（focus.json）：有效，到 {when(until)}——这段期间心跳整拍跳过，不管名单"
    if Path(files["focus"]).exists():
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


def check_focus_file(files, now_ms, expected=None):
    """写完或检查时用：插件会读成有效期限，拥有者跟所在目录一样、模式 0600。回传期限（epoch 毫秒）。"""
    path = Path(files["focus"])
    until = focus_until(files, now_ms)
    if until is None:
        raise Refused(f"{path} 插件读不成有效期限（没有档、读不懂、until 不是数字或已经过期）")
    if expected is not None and int(until) != expected:
        raise Refused(f"{path} 读回来的期限是 {int(until)}，不是刚写的 {expected}")
    info, parent = path.stat(), path.parent.stat()
    if os.name != "nt":
        if (info.st_mode & 0o777) != 0o600:
            raise Refused(f"{path} 的模式是 {info.st_mode & 0o777:o}，不是 600")
        if (info.st_uid, info.st_gid) != (parent.st_uid, parent.st_gid):
            raise Refused(f"{path} 的拥有者跟所在目录（dsh）不一样，dsh 可能读不到")
    return until


def quiet_on(files, until_text=DEFAULT_QUIET_UNTIL, now_ms=None):
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    until = parse_until(until_text)
    if until <= now_ms + 3_600_000:
        raise Refused(f"期限 {until_text} 已经过了或不到一小时，插件很快就会当它不存在")
    stamp = datetime.fromtimestamp(now_ms / 1000, TAIPEI).strftime("%Y%m%d")
    atomic_write(files["focus"], json.dumps({"until": until, "via": f"ops-quiet-{stamp}"}))
    return check_focus_file(files, now_ms, until)


def quiet_off(files):
    path = Path(files["focus"])
    existed = path.exists()
    path.unlink(missing_ok=True)
    if path.exists():
        raise Refused(f"{path} 拿不掉")
    return existed


def main(argv, home=DSH_HOME, token_reader=discord_token, getter=discord_get, now_ms=None):
    files = paths(home)
    args = list(argv)
    try:
        if args[:1] == ["list"] and args[1:] in ([], ["--no-names"]):
            token = None if args[1:] else token_reader()
            print(show(files, (lambda path: getter(token, path)) if token else None, now_ms))
        elif args[:1] in (["on"], ["off"]) and len(args) == 2:
            session_id, bound = resolve(files, args[1])
            note = "" if bound else "（不是桥接里的 Discord 频道；确认这个会话 ID 没打错）"
            changed, problems = set_deliver(files, session_id, args[0] == "on")
            if args[0] == "on":
                print("已勾选投递：", session_id, note, "（下一拍起心跳可以在这里开口，不用重启）")
            else:
                print("已取消投递（这个会话的每一笔都关了）：" if changed else "本来就没勾：", session_id)
                if problems:
                    print("⚠ 名单还有别的问题，心跳仍在任何地方都不开口：" + "；".join(problems[:5]))
        elif args == ["off-all"]:
            print(f"全部取消投递（原本勾着 {off_all(files)} 笔）；心跳在任何地方都不开口，直到再勾选")
        elif args[:1] == ["quiet-on"] and len(args) in (1, 2):
            until = quiet_on(files, *args[1:], now_ms=now_ms)
            print(f"专注模式写好了，插件读成有效期限：到 {when(until)}；心跳每一拍都会整拍跳过（旧版、新版都一样）")
        elif args == ["quiet-check"]:
            until = check_focus_file(files, time.time() * 1000 if now_ms is None else now_ms)
            print(f"专注模式有效：到 {when(until)}")
        elif args == ["quiet-off"]:
            existed = quiet_off(files)
            print("专注模式拿掉了（下一拍起心跳照名单开口）" if existed else "本来就没有专注模式")
        else:
            print(__doc__)
            return 2
    except Refused as error:
        print("没有改：" if args[:1] != ["quiet-check"] else "专注模式无效：", error)
        return 4 if args[:1] == ["quiet-check"] else 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
