"""heartbeat_deliver.py：列出会话、开关投递（照心跳插件设定页的规则改它自己的 bindings.json）、专注模式。"""

import contextlib
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import heartbeat_deliver as hd
import port_heartbeat_chat as ph

REPO = Path(__file__).resolve().parents[2]
# 服务身分：Linux 上用跑测试的这个使用者（正式机是 dsh）；Windows 没有 uid，拥有者、模式、目录不查。
IDENTITY = None if os.name == "nt" else (os.getuid(), os.getgid(), set(os.getgroups()) | {os.getgid()})
HOUR = 3_600_000
# 基准外挂（…-l74a）的 dist，用它自己的 readFocusState 验证（本机副本不进 git；找不到就跳过那几个测试）。
PLUGIN_DIST = Path(os.environ.get("HB_PLUGIN_DIST") or (
    REPO.parent / "release-copies" / "leftovers-74a8fde" / "web" / "node_modules" / "@kanadego" / "dsh-heartbeat" / "dist"))
GROUP_A = ("1100000000000000101", "session-00000000-0000-4000-8000-000000000001")
GROUP_B = ("1100000000000000102", "session-00000000-0000-4000-8000-000000000002")
DM = ("1100000000000000103", "session-00000000-0000-4000-8000-000000000003")
# 文件里的专注模式期限：2027-12-31T16:00Z。
UNTIL = 1830268800000
NOW = 1797724800000  # 2026-12-19T00:00Z


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class Base(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.files = hd.paths(self.home)
        write(self.files["bridge"], {"version": 1, "channels": {c: s for c, s in (GROUP_B, DM, GROUP_A)}})
        write(self.files["scopes"], {GROUP_A[1]: "group", GROUP_B[1]: "group", DM[1]: "owner-1100000000000000999"})
        # 正式机现况：只有主人私讯勾着投递、没开观察。
        write(self.files["bindings"], {"bindings": [
            {"sessionId": DM[1], "deliver": True, "observe": False, "addedAt": "2026-11-24T12:43:00.000Z"}]})

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)

    def run_main(self, *args, getter=None, token="fake-token", now_ms=NOW, identity=IDENTITY):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hd.main(list(args), home=self.home, token_reader=lambda: token,
                           getter=getter or (lambda _t, _p: (_ for _ in ()).throw(OSError("offline"))),
                           now_ms=now_ms, identity=identity)
        return code, out.getvalue()

    def bindings(self):
        return json.loads(self.files["bindings"].read_text(encoding="utf-8"))["bindings"]

    def set_rows(self, rows):
        write(self.files["bindings"], {"bindings": rows})


class List(Base):
    def test_list_shows_channels_sorted_with_names_kind_switches_and_both_ids(self):
        calls = []

        def getter(token, path):
            calls.append((token, path))
            return {
                f"/channels/{GROUP_A[0]}": {"name": "大肥魚的魚缸", "guild_id": "1100000000000000201"},
                f"/channels/{GROUP_B[0]}": {"name": "閒聊", "guild_id": "1100000000000000201"},
                f"/channels/{DM[0]}": {"type": 1},
                "/guilds/1100000000000000201": {"name": "測試伺服器"},
            }[path]

        code, out = self.run_main("list", getter=getter)
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertIn("#大肥魚的魚缸（測試伺服器）", lines[1])
        self.assertIn(f"频道 ID {GROUP_A[0]}   会话 ID {GROUP_A[1]}", lines[2])
        self.assertIn("#閒聊（測試伺服器）", lines[3])
        self.assertIn(f"频道 ID {GROUP_B[0]}   会话 ID {GROUP_B[1]}", lines[4])
        self.assertIn("私讯（主人）", lines[5])
        self.assertIn("☑", lines[5])
        self.assertNotIn("☑", lines[1])
        self.assertIn("勾了投递的 1 个", out)
        self.assertIn("不接受编号", lines[0])
        self.assertIn("专注模式（focus.json）：没有", out)
        # 伺服器名称只查一次；凭证不印出来。
        self.assertEqual(sum(1 for _t, p in calls if p.startswith("/guilds/")), 1)
        self.assertNotIn("fake-token", out)

    def test_list_without_names_never_calls_discord(self):
        def getter(_token, _path):
            raise AssertionError("--no-names 不应连 Discord")

        code, out = self.run_main("list", "--no-names", getter=getter)
        self.assertEqual(code, 0)
        self.assertIn(f"频道 {GROUP_A[0]}", out)
        # 查不到名称也照样列出来。
        code, out = self.run_main("list")
        self.assertIn(f"频道 {GROUP_B[0]}（伺服器名称查不到）", out)

    def test_missing_bindings_file_means_nothing_checked(self):
        self.files["bindings"].unlink()
        code, out = self.run_main("list", "--no-names")
        self.assertIn("勾了投递的 0 个", out)
        self.run_main("on", GROUP_B[0])
        self.assertEqual([b["sessionId"] for b in self.bindings()], [GROUP_B[1]])

    def test_bindings_outside_discord_are_listed(self):
        web = "session-00000000-0000-4000-8000-0000000000aa"
        hd.set_deliver(self.files, web, True, now="t")
        _code, out = self.run_main("list", "--no-names")
        self.assertIn(web, out)
        self.assertIn("不是 Discord 频道的会话", out)


class Switch(Base):
    def test_on_by_channel_or_session_then_off(self):
        self.assertEqual(self.run_main("on", GROUP_A[0])[0], 0)
        self.assertEqual(self.run_main("on", GROUP_B[1])[0], 0)
        rows = {b["sessionId"]: b for b in self.bindings()}
        self.assertEqual(rows[GROUP_A[1]]["deliver"], True)
        self.assertEqual(rows[GROUP_A[1]]["observe"], False)
        self.assertTrue(rows[GROUP_A[1]]["addedAt"].endswith("Z"))
        self.assertEqual(rows[GROUP_B[1]]["deliver"], True)
        # 关：两个都关的整笔拿掉（跟插件设定页一样）。
        self.assertEqual(self.run_main("off", GROUP_A[1])[0], 0)
        self.assertNotIn(GROUP_A[1], {b["sessionId"] for b in self.bindings()})
        # 名单里已经没有它：明讲，回 3，不改（审查第 2 轮 M3）。
        before = self.files["bindings"].read_bytes()
        code, out = self.run_main("off", GROUP_A[0])
        self.assertEqual(code, 3)
        self.assertIn("名单里没有这个会话", out)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_numbers_are_refused(self):
        before = self.files["bindings"].read_bytes()
        for args in [("on", "1"), ("on", "2"), ("off", "3"), ("off", "0001")]:
            code, out = self.run_main(*args)
            self.assertEqual(code, 3, args)
            self.assertIn("不接受编号", out)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_new_session_with_smaller_id_between_two_commands_does_not_shift_the_target(self):
        # 审查第 4 轮 H3：主人看 list 想勾乙；两次指令之间，ID 比较小、原本没绑的频道甲让她回了话，桥接多了一个会话。
        _code, out = self.run_main("list", "--no-names")
        self.assertIn(GROUP_B[0], out)
        older = ("1100000000000000050", "session-00000000-0000-4000-8000-000000000050")
        write(self.files["bridge"], {"version": 1, "channels": {
            c: s for c, s in (GROUP_B, DM, GROUP_A, older)}})
        # 照旧的编号（以前乙是第 2 个，现在第 2 个变成甲）：拒绝，什么都不改。
        before = self.files["bindings"].read_bytes()
        self.assertEqual(self.run_main("on", "2")[0], 3)
        self.assertEqual(self.files["bindings"].read_bytes(), before)
        # 用完整的频道 ID：勾到的是乙，不是新冒出来的那个。
        self.assertEqual(self.run_main("on", GROUP_B[0])[0], 0)
        rows = {b["sessionId"]: b for b in self.bindings()}
        self.assertEqual(rows[GROUP_B[1]]["deliver"], True)
        self.assertNotIn(older[1], rows)
        self.assertNotIn(GROUP_A[1], rows)
        # 关也一样只认完整 ID。
        self.assertEqual(self.run_main("off", GROUP_B[1])[0], 0)
        self.assertNotIn(GROUP_B[1], {b["sessionId"] for b in self.bindings()})

    def test_off_keeps_observe(self):
        self.set_rows([{"sessionId": DM[1], "deliver": True, "observe": True, "addedAt": "x"}])
        self.run_main("off", DM[0])
        self.assertEqual(self.bindings(), [{"sessionId": DM[1], "deliver": False, "observe": True, "addedAt": "x"}])
        self.run_main("on", DM[0])
        self.assertEqual(self.bindings(), [{"sessionId": DM[1], "deliver": True, "observe": True, "addedAt": "x"}])

    def test_off_all_for_migration(self):
        self.set_rows([
            {"sessionId": DM[1], "deliver": True, "observe": False},
            {"sessionId": GROUP_A[1], "deliver": True, "observe": True},
            {"sessionId": "session-00000000-0000-4000-8000-00000000000f", "deliver": False, "observe": False}])
        code, out = self.run_main("off-all")
        self.assertEqual(code, 0)
        self.assertIn("原本勾着 2 笔", out)
        self.assertEqual(self.bindings(), [{"sessionId": GROUP_A[1], "deliver": False, "observe": True}])
        code, out = self.run_main("list", "--no-names")
        self.assertIn("勾了投递的 0 个（心跳在任何地方都不开口）", out)

    def test_bad_target_changes_nothing(self):
        before = self.files["bindings"].read_bytes()
        for spec in ["9", "1100000000000009999", "everyone", "session-x"]:
            code, out = self.run_main("on", spec)
            self.assertEqual(code, 3, spec)
            self.assertIn("没有改", out)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_unreadable_bindings_is_left_alone(self):
        for raw in [json.dumps({"bindings": "oops"}), "{not json"]:
            self.files["bindings"].write_text(raw, encoding="utf-8")
            for args in [("on", GROUP_A[0]), ("off", GROUP_A[0]), ("off-all",), ("list", "--no-names")]:
                code, _out = self.run_main(*args)
                self.assertEqual(code, 3, (raw, args))
            self.assertEqual(self.files["bindings"].read_text(encoding="utf-8"), raw)

    @unittest.skipIf(os.name == "nt", "权限要在 Linux 上看")
    def test_written_file_is_always_0600(self):
        os.chmod(self.files["bindings"], 0o640)
        self.run_main("on", GROUP_A[0])
        self.assertEqual(self.files["bindings"].stat().st_mode & 0o777, 0o600)
        self.files["bindings"].unlink()
        self.run_main("on", GROUP_A[0])
        self.assertEqual(self.files["bindings"].stat().st_mode & 0o777, 0o600)


class BrokenList(Base):
    """审查第 4 轮 M1：重复或半坏的名单，list、on、off 用同一套规则（跟 social runtime 一样）。"""

    def test_duplicate_first_true_then_false(self):
        # 插件找第一笔（真）；以前 list 看最后一笔，印成没勾。
        self.set_rows([{"sessionId": GROUP_B[1], "deliver": True, "observe": False},
                       {"sessionId": GROUP_B[1], "deliver": False, "observe": False}])
        code, out = self.run_main("list", "--no-names")
        self.assertEqual(code, 0)
        self.assertIn("⚠ 名单有问题", out)
        self.assertIn(f"第 2 笔跟前面的会话重复：{GROUP_B[1]}", out)
        self.assertIn("重复", out.splitlines()[3])
        self.assertIn("实际勾了投递的 0 个", out)
        # on 不改（先修好）。
        before = self.files["bindings"].read_bytes()
        code, out = self.run_main("on", GROUP_A[0])
        self.assertEqual(code, 3)
        self.assertEqual(self.files["bindings"].read_bytes(), before)
        # off 处理这个会话的每一笔：两笔都拿掉，读回来没有真值。
        code, out = self.run_main("off", GROUP_B[0])
        self.assertEqual(code, 0)
        self.assertEqual(self.bindings(), [])
        _code, out = self.run_main("list", "--no-names")
        self.assertNotIn("⚠", out)

    def test_duplicate_both_true_off_turns_off_every_record(self):
        # 以前 off 只拿掉第一笔，第二笔还是真，却回报成功。
        self.set_rows([{"sessionId": GROUP_B[1], "deliver": True, "observe": False},
                       {"sessionId": GROUP_B[1], "deliver": True, "observe": True}])
        code, out = self.run_main("off", GROUP_B[1])
        self.assertEqual(code, 0, out)
        self.assertEqual(self.bindings(), [{"sessionId": GROUP_B[1], "deliver": False, "observe": True}])
        self.assertNotIn("名单还有别的问题", out)

    def test_null_after_the_matching_record(self):
        self.set_rows([{"sessionId": GROUP_B[1], "deliver": True, "observe": False}, None])
        code, out = self.run_main("list", "--no-names")
        self.assertIn("第 2 笔不是物件", out)
        self.assertIn("实际勾了投递的 0 个", out)
        code, out = self.run_main("off", GROUP_B[0])
        self.assertEqual(code, 0)
        self.assertEqual(self.bindings(), [None])
        self.assertIn("名单还有别的问题", out)
        # off-all 整理成合格的名单。
        self.assertEqual(self.run_main("off-all")[0], 0)
        self.assertEqual(self.bindings(), [])

    def test_string_deliver_is_shown_as_unknown_and_off_removes_it(self):
        self.set_rows([{"sessionId": GROUP_B[1], "deliver": "true", "observe": False}])
        _code, out = self.run_main("list", "--no-names")
        self.assertIn("第 1 笔的 deliver 不是 true/false", out)
        self.assertTrue(out.splitlines()[3].lstrip().startswith("?"))
        code, _out = self.run_main("off", GROUP_B[0])
        self.assertEqual(code, 0)
        self.assertEqual(self.bindings(), [])

    def test_off_all_cleans_any_broken_list(self):
        self.set_rows([
            {"sessionId": GROUP_B[1], "deliver": True, "observe": True},
            {"sessionId": GROUP_B[1], "deliver": "yes", "observe": True},
            None, "x", {"sessionId": "bad", "deliver": True, "observe": True},
            {"sessionId": DM[1], "deliver": 1, "observe": "maybe"}])
        code, out = self.run_main("off-all")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.bindings(), [{"sessionId": GROUP_B[1], "deliver": False, "observe": True}])
        self.assertEqual(hd.bindings_problems(self.bindings()), [])

    @unittest.skipUnless(shutil.which("node"), "要 node")
    def test_same_rules_as_social_runtime(self):
        cases = [
            [],
            [{"sessionId": GROUP_B[1], "deliver": True, "observe": False, "addedAt": "x"}],
            {"bindings": []},
            [[], {"sessionId": 3, "deliver": True}, {"sessionId": DM[1], "deliver": 1},
             {"sessionId": DM[1], "deliver": True}],
            [{"sessionId": GROUP_B[1], "deliver": True}, None],
            [{"sessionId": GROUP_B[1], "deliver": True, "observe": None}],
            [{"sessionId": "session-x", "deliver": False}, {"sessionId": GROUP_A[1]}],
        ]
        module = (REPO / "deploy" / "social" / "heartbeat-sessions.mjs").as_uri()
        script = ("import { bindingsProblems } from " + json.dumps(module) + ";\n"
                  "const cases = JSON.parse(process.argv[1]);\n"
                  "console.log(JSON.stringify(cases.map((rows) => bindingsProblems(rows))));\n")
        out = subprocess.run(["node", "--input-type=module", "-e", script, json.dumps(cases)],
                             capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(json.loads(out.stdout), [hd.bindings_problems(rows) for rows in cases])


class Lock(Base):
    """审查第 4 轮 M2：两个指令同时改名单，后写的不能用旧快照把已经关掉的又打开。"""

    def test_concurrent_on_and_off_all_are_serialized(self):
        self.set_rows([{"sessionId": GROUP_A[1], "deliver": True, "observe": False}])
        paused, resume = threading.Event(), threading.Event()
        real_save = hd.save_bindings
        first = []

        def slow_save(path, data):
            if not first:
                first.append(1)
                paused.set()  # A（on 乙）读完名单、写回之前停住
                resume.wait(5)
            real_save(path, data)

        results = {}
        with mock.patch.object(hd, "save_bindings", slow_save):
            a = threading.Thread(target=lambda: results.setdefault("a", hd.set_deliver(self.files, GROUP_B[1], True)))
            a.start()
            self.assertTrue(paused.wait(5))
            b = threading.Thread(target=lambda: results.setdefault("b", hd.off_all(self.files)))
            b.start()
            b.join(0.5)
            self.assertTrue(b.is_alive(), "off-all 要等 on 写完才读名单")
            resume.set()
            a.join(5)
            b.join(5)
        self.assertFalse(a.is_alive() or b.is_alive())
        # off-all 在 on 之后读：甲、乙都关掉，甲没有被旧快照打开。
        self.assertEqual(self.bindings(), [])
        self.assertEqual(results["b"], 2)

    def test_lock_held_elsewhere_refuses_after_timeout(self):
        with hd.locked(self.files["bindings"]):
            with mock.patch.object(hd, "LOCK_TIMEOUT", 0.2):
                done = {}
                t = threading.Thread(target=lambda: done.setdefault("code", self.run_main("on", GROUP_A[0])))
                t.start()
                t.join(5)
        code, out = done["code"]
        self.assertEqual(code, 3)
        self.assertIn("等不到锁", out)
        self.assertNotIn(GROUP_A[1], {b["sessionId"] for b in self.bindings()})


class Quiet(Base):
    """审查第 4 轮 H2：退回旧版前放回专注模式（focus.json），until 是 UTC epoch 毫秒的 JSON 数字。"""

    def focus(self):
        return json.loads(self.files["focus"].read_text(encoding="utf-8"))

    def test_quiet_on_writes_a_json_number_the_plugin_reads_as_valid(self):
        code, out = self.run_main("quiet-on")
        self.assertEqual(code, 0, out)
        raw = self.files["focus"].read_text(encoding="utf-8")
        self.assertRegex(raw, r'"until": 1830268800000[,}]')
        self.assertEqual(self.focus()["until"], UNTIL)
        self.assertIsInstance(self.focus()["until"], int)
        self.assertTrue(self.focus()["via"].startswith("ops-quiet-"))
        self.assertIn("2028-01-01 00:00（台湾时间）", out)
        self.assertIn("2027-12-31T16:00:00Z", out)
        self.assertEqual(self.run_main("quiet-check")[0], 0)
        _code, out = self.run_main("list", "--no-names")
        self.assertIn("专注模式（focus.json）：有效，到 2028-01-01 00:00", out)
        if os.name != "nt":
            self.assertEqual(self.files["focus"].stat().st_mode & 0o777, 0o600)

    def test_quiet_on_with_other_until(self):
        code, out = self.run_main("quiet-on", "2027-06-30T16:00Z")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.focus()["until"], 1814371200000)

    def test_quiet_on_refuses_bad_or_past_until(self):
        for spec in ["2027-12-31T16:00", "2027-12-31", "2027-13-01T00:00Z", "2026-12-18T00:00Z",
                     "2026-12-19T00:30Z"]:
            code, out = self.run_main("quiet-on", spec)
            self.assertEqual(code, 3, spec)
            self.assertFalse(self.files["focus"].exists(), spec)

    def test_quiet_check_rejects_what_the_plugin_cannot_read(self):
        # 以前文件里的写法：不加引号不是 JSON；加了引号插件读成 NaN。都是无效。
        for raw in ['{"until": 2027-12-31T16:00Z, "via": "ops"}', '{"until": "2027-12-31T16:00Z"}',
                    '{"until": 1797724700000}', '[]', '{"via": "ops"}']:
            self.files["focus"].write_text(raw, encoding="utf-8")
            code, out = self.run_main("quiet-check")
            self.assertEqual(code, 4, raw)
            self.assertIn("专注模式无效", out)
            _code, out = self.run_main("list", "--no-names")
            self.assertIn("插件读成无效或已过期", out)
        self.files["focus"].unlink()
        self.assertEqual(self.run_main("quiet-check")[0], 4)

    def test_quiet_off_removes_it(self):
        self.run_main("quiet-on")
        code, out = self.run_main("quiet-off")
        self.assertEqual(code, 0)
        self.assertFalse(self.files["focus"].exists())
        code, out = self.run_main("quiet-off")
        self.assertIn("本来就没有", out)

    def test_doc_example_is_what_the_plugin_reads_as_valid(self):
        doc = (REPO / "deploy" / "dsh" / "heartbeat-in-chat.md").read_text(encoding="utf-8")
        examples = re.findall(r'`(\{"until": [^`]*\})`', doc)
        self.assertTrue(examples, "文件里要有一个可以照抄的 focus.json 范例")
        for example in examples:
            self.files["focus"].write_text(example, encoding="utf-8")
            self.assertEqual(hd.focus_until(self.files, NOW), UNTIL, example)

    @unittest.skipUnless(shutil.which("node"), "要 node")
    def test_reading_matches_the_plugin_number_rule(self):
        values = [UNTIL, str(UNTIL), "2027-12-31T16:00Z", None, True, "", " 1830268800000 ", "1e15", "0x10",
                  [], {}, 1.5]
        script = ("const values = JSON.parse(process.argv[1]);\n"
                  "console.log(JSON.stringify(values.map((v) => { const n = Number(v);"
                  " return Number.isFinite(n) ? n : null; })));\n")
        out = subprocess.run(["node", "-e", script, json.dumps(values)], capture_output=True, text=True,
                             encoding="utf-8")
        self.assertEqual(out.returncode, 0, out.stderr)
        expected = json.loads(out.stdout)
        got = [hd.js_number(v) for v in values]
        for value, want, have in zip(values, expected, got):
            if want is None:
                self.assertFalse(have == have and abs(have) != float("inf"), value)
            else:
                self.assertEqual(have, want, value)



class Exists(Base):
    """审查第 2 轮 M3：格式对、但根本不存在的会话 ID 不能「勾选成功」。"""

    def typo(self):
        sid = GROUP_A[1]
        return sid[:-1] + ("0" if sid[-1] != "0" else "1")

    def write_workspace(self, ids, archived=()):
        write(self.files["workspace"], {"tables": {"workspaces": {"w1": {"sessionIds": list(ids)}}},
                                        "global": {"archivedSessionIds": list(archived)}})

    def test_on_unknown_session_id_is_refused_and_changes_nothing(self):
        typo = self.typo()
        before = self.files["bindings"].read_bytes()
        code, out = self.run_main("on", typo)
        self.assertEqual(code, 3, out)
        self.assertIn("找不到这个会话", out)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_off_unknown_session_id_says_it_is_not_in_the_list(self):
        typo = self.typo()
        before = self.files["bindings"].read_bytes()
        code, out = self.run_main("off", typo)
        self.assertEqual(code, 3, out)
        self.assertIn("名单里没有这个会话", out)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_off_still_clears_a_record_whose_session_is_gone(self):
        gone = self.typo()
        self.set_rows([{"sessionId": gone, "deliver": True, "observe": False},
                       {"sessionId": DM[1], "deliver": True, "observe": False}])
        code, out = self.run_main("off", gone)
        self.assertEqual(code, 0, out)
        self.assertIn("旧纪录", out)
        self.assertEqual([b["sessionId"] for b in self.bindings()], [DM[1]])

    def test_web_session_registered_in_the_workspace_can_be_turned_on(self):
        web = "session-00000000-0000-4000-8000-0000000000aa"
        archived = "session-00000000-0000-4000-8000-0000000000bb"
        # 封存名单的 ID 可能没有 session- 开头（插件两种都认）。
        self.write_workspace([web, archived], archived=[archived.removeprefix("session-")])
        code, out = self.run_main("on", web)
        self.assertEqual(code, 0, out)
        self.assertIn("网页会话", out)
        self.assertIn(web, {b["sessionId"] for b in self.bindings()})
        code, out = self.run_main("on", archived)
        self.assertEqual(code, 3, out)
        self.assertIn("找不到这个会话", out)
        self.assertNotIn(archived, {b["sessionId"] for b in self.bindings()})


def js_verdicts(texts):
    """照 social runtime 的读法：外挂交来的名单（port_heartbeat_chat 写进外挂的 socialDeliveryBindings，原文照用）
    交给 bindingsProblems。回传每份的结论："invalid" 或 "ok:<勾了投递的会话>"。None 代表没有档。"""
    module = (REPO / "deploy" / "social" / "heartbeat-sessions.mjs").as_uri()
    script = (
        "import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';\n"
        "import { bindingsProblems } from " + json.dumps(module) + ";\n"
        "const socialDeliveryFs = fs;\n"
        "const socialBindingsFile = (dir) => path.join(dir, 'bindings.json');\n"
        + ph.SOCIAL_DELIVERY_BINDINGS +
        "const guard = { assert: (p) => p };\n"
        "const out = [];\n"
        "for (const text of JSON.parse(process.argv[1])) {\n"
        "  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-bind-'));\n"
        "  if (text !== null) fs.writeFileSync(path.join(dir, 'bindings.json'), text);\n"
        "  let verdict;\n"
        "  try {\n"
        "    const rows = socialDeliveryBindings(guard, dir);\n"
        "    verdict = bindingsProblems(rows).length ? 'invalid'\n"
        "      : 'ok:' + rows.filter((b) => b.deliver === true).map((b) => b.sessionId).join(',');\n"
        "  } catch { verdict = 'invalid'; }\n"
        "  fs.rmSync(dir, { recursive: true, force: true });\n"
        "  out.push(verdict);\n"
        "}\n"
        "console.log(JSON.stringify(out));\n")
    result = subprocess.run(["node", "--input-type=module", "-e", script, json.dumps(texts)],
                            capture_output=True, text=True, encoding="utf-8")
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return json.loads(result.stdout)


class StrictList(Base):
    """审查第 2 轮 M4：Python 与 JS 对坏名单的结论要一样（整字串比对、严格 JSON、顶层结构）。"""

    TRAILING = GROUP_A[1] + "\n"

    def py_verdict(self, text):
        if text is None:
            self.files["bindings"].unlink(missing_ok=True)
        else:
            self.files["bindings"].write_bytes(text.encode("utf-8"))
        try:
            data = hd.load_bindings(self.files["bindings"])
        except hd.Refused:
            return "invalid"
        if hd.bindings_problems(data["bindings"]):
            return "invalid"
        return "ok:" + ",".join(b["sessionId"] for b in data["bindings"] if b.get("deliver") is True)

    def test_trailing_newline_in_session_id_makes_the_list_invalid(self):
        self.set_rows([{"sessionId": GROUP_B[1], "deliver": True, "observe": False},
                       {"sessionId": self.TRAILING, "deliver": True, "observe": False}])
        code, out = self.run_main("list", "--no-names")
        self.assertEqual(code, 0, out)
        self.assertIn("第 2 笔的 sessionId 不合格", out)
        self.assertIn("实际勾了投递的 0 个", out)
        before = self.files["bindings"].read_bytes()
        self.assertEqual(self.run_main("on", GROUP_A[0])[0], 3)
        self.assertEqual(self.files["bindings"].read_bytes(), before)

    def test_non_string_session_ids_are_listed_as_problems_not_a_crash(self):
        self.set_rows([{"sessionId": ["x"], "deliver": True}, {"sessionId": {"a": 1}, "deliver": True},
                       {"sessionId": 7, "deliver": True}])
        code, out = self.run_main("list", "--no-names")
        self.assertEqual(code, 0, out)
        for n in (1, 2, 3):
            self.assertIn(f"第 {n} 笔的 sessionId 不合格", out)
        self.assertIn("实际勾了投递的 0 个", out)
        self.assertEqual(self.run_main("off-all")[0], 0)
        self.assertEqual(self.bindings(), [])

    def test_raw_nan_or_wrong_top_level_is_left_alone(self):
        nan = ('{"bindings": [{"sessionId": "%s", "deliver": true, "observe": false, "n": NaN}]}' % GROUP_B[1])
        for raw in [nan, '{"bindings": "string"}', "[]", "{}", "null", '{"bindings": [], "x": Infinity}']:
            self.files["bindings"].write_text(raw, encoding="utf-8")
            for args in [("list", "--no-names"), ("on", GROUP_A[0]), ("off", GROUP_B[0]), ("off-all",)]:
                code, _out = self.run_main(*args)
                self.assertEqual(code, 3, (raw, args))
            self.assertEqual(self.files["bindings"].read_text(encoding="utf-8"), raw)

    @unittest.skipUnless(shutil.which("node"), "要 node")
    def test_python_and_javascript_reach_the_same_verdict(self):
        good = {"sessionId": GROUP_B[1], "deliver": True, "observe": False}
        texts = [
            None,
            json.dumps({"bindings": []}),
            json.dumps({"bindings": [good]}),
            json.dumps({"bindings": [good, {"sessionId": self.TRAILING, "deliver": True}]}),
            json.dumps({"bindings": [good, {"sessionId": ["x"], "deliver": True}]}),
            json.dumps({"bindings": [good, {"sessionId": {"a": 1}, "deliver": True}]}),
            '{"bindings": [{"sessionId": "%s", "deliver": true, "n": NaN}]}' % GROUP_B[1],
            '{"bindings": [{"sessionId": "%s", "deliver": true}], "x": -Infinity}' % GROUP_B[1],
            '{"bindings": "string"}',
            '{"bindings": {"0": %s}}' % json.dumps(good),
            "[]",
            "{}",
            "null",
            "",
            "\ufeff" + json.dumps({"bindings": [good]}),
            json.dumps({"bindings": [good, dict(good, deliver=False)]}),
            json.dumps({"bindings": [good, None]}),
            json.dumps({"bindings": [dict(good, sessionId=GROUP_B[1].upper())]}),
        ]
        expected = js_verdicts(texts)
        got = [self.py_verdict(text) for text in texts]
        for text, want, have in zip(texts, expected, got):
            self.assertEqual(have, want, text)
        # 报告点名的几项：两边都说不可信。
        for index in (3, 4, 5, 6, 8):
            self.assertEqual(got[index], "invalid", texts[index])
        self.assertEqual(got[1], "ok:")


class StrictQuiet(Base):
    """审查第 2 轮 High：quiet-check 只在「插件一定读得成专注中、而且还剩够久」时回 0。"""

    def put(self, raw):
        self.files["focus"].parent.mkdir(parents=True, exist_ok=True)
        if self.files["focus"].is_dir():
            self.files["focus"].rmdir()
        self.files["focus"].write_bytes(raw.encode("utf-8") if isinstance(raw, str) else raw)
        if os.name != "nt":
            os.chmod(self.files["focus"], 0o600)

    def check(self, *extra, now_ms=NOW, identity=IDENTITY):
        return self.run_main("quiet-check", *extra, now_ms=now_ms, identity=identity)

    def test_written_by_quiet_on_passes(self):
        self.assertEqual(self.run_main("quiet-on")[0], 0)
        code, out = self.check()
        self.assertEqual(code, 0, out)
        self.assertIn("要求至少 168 小时", out)

    def test_short_or_expired_deadline_returns_4(self):
        for until, extra in [(NOW + 5_000, ()), (NOW - 1, ()), (NOW, ()), (NOW + 100 * HOUR, ()),
                             (NOW + 2 * HOUR, ("--min-hours", "3"))]:
            self.put(json.dumps({"until": until, "via": "ops"}))
            code, out = self.check(*extra)
            self.assertEqual(code, 4, (until, extra, out))
            self.assertIn("专注模式无效", out)
        # 门槛可以调：剩 100 小时，要求 24 小时就过。
        self.put(json.dumps({"until": NOW + 100 * HOUR, "via": "ops"}))
        self.assertEqual(self.check("--min-hours", "24")[0], 0)
        # 预设门槛是文件写的 168 小时（7 天）。
        self.assertEqual(hd.DEFAULT_MIN_HOURS, 168)

    def test_what_python_reads_but_javascript_does_not(self):
        for raw in [
            '{"until": %d, "via": "ops", "minutes": NaN}' % UNTIL,     # JSON.parse 拒绝 NaN
            '{"until": %d, "since": Infinity}' % UNTIL,
            '{"until": %d, "via": {"toString": 1}}' % UNTIL,          # String(via) 拋错
            '{"until": %d, "via": {}}' % UNTIL,
            '{"until": %d, "via": ["x"]}' % UNTIL,
            '{"until": %d, "minutes": {"valueOf": 1, "toString": 1}}' % UNTIL,  # Number(minutes) 拋错
            '{"until": %d, "minutes": "5"}' % UNTIL,
            '{"until": %d, "until": 1}' % UNTIL,                      # 重复的键
            '{"until": %d, "extra": 1}' % UNTIL,
            '{"until": "%d"}' % UNTIL,
            '{"until": %d.0}' % UNTIL,
            '{"until": true}',
            '{"until": 99999999999999999999}',
            "\ufeff" + json.dumps({"until": UNTIL}),
            b'{"until": %d, "via": "\xff"}' % UNTIL,                  # 坏的 UTF-8
            "[]",
            "null",
            json.dumps({"until": UNTIL, "via": "x" * 5000}),           # 太大
        ]:
            self.put(raw)
            code, out = self.check()
            self.assertEqual(code, 4, (raw, out))

    def test_not_a_regular_file_returns_4(self):
        self.files["focus"].parent.mkdir(parents=True, exist_ok=True)
        self.files["focus"].mkdir()
        code, out = self.check()
        self.assertEqual(code, 4, out)
        self.assertIn("不是普通档案", out)
        # quiet-on 也换不掉目录：回 3，不会回报成功。
        self.assertEqual(self.run_main("quiet-on")[0], 3)
        self.files["focus"].rmdir()

    def test_symlink_returns_4(self):
        target = self.home / "elsewhere.json"
        target.write_text(json.dumps({"until": UNTIL}), encoding="utf-8")
        self.files["focus"].parent.mkdir(parents=True, exist_ok=True)
        try:
            os.symlink(target, self.files["focus"])
        except OSError:
            self.skipTest("这台机器不能建符号连结")
        code, out = self.check()
        self.assertEqual(code, 4, out)
        self.assertIn("不是普通档案", out)
        # quiet-on 换掉连结本身，写成普通档案。
        self.assertEqual(self.run_main("quiet-on")[0], 0)
        self.assertFalse(self.files["focus"].is_symlink())
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"until": UNTIL})

    def test_hard_link_returns_4(self):
        self.assertEqual(self.run_main("quiet-on")[0], 0)
        try:
            os.link(self.files["focus"], self.home / "twin.json")
        except OSError:
            self.skipTest("这台机器不能建硬连结")
        self.assertEqual(self.check()[0], 4)

    def fake_lstat(self, **changes):
        real = os.lstat
        focus = os.fspath(self.files["focus"])

        def lstat(path, *args, **kwargs):
            info = real(path, *args, **kwargs)
            if os.fspath(path) != focus:
                return info
            values = list(info)
            fields = {"st_mode": 0, "st_uid": 4, "st_gid": 5}
            for key, value in changes.items():
                values[fields[key]] = value
            return os.stat_result(values)
        return lstat

    def test_wrong_owner_or_mode_returns_4(self):
        # Windows 也跑得到：把 lstat 改成报 Linux 的拥有者与模式。
        self.assertEqual(self.run_main("quiet-on", identity=None)[0], 0)
        me = (1000, 1000, {1000})
        dirs = mock.patch.object(hd, "can_enter", lambda _info, _identity: True)
        cases = [({"st_mode": 0o100600, "st_uid": 1000, "st_gid": 1000}, 0, None),
                 ({"st_mode": 0o100644, "st_uid": 1000, "st_gid": 1000}, 4, "不是 600"),
                 ({"st_mode": 0o100640, "st_uid": 1000, "st_gid": 1000}, 4, "不是 600"),
                 ({"st_mode": 0o104600, "st_uid": 1000, "st_gid": 1000}, 4, "不是 600"),
                 ({"st_mode": 0o100600, "st_uid": 0, "st_gid": 1000}, 4, "不是服务身分"),
                 ({"st_mode": 0o100600, "st_uid": 1000, "st_gid": 0}, 4, "不是服务身分")]
        for changes, want, message in cases:
            with dirs, mock.patch.object(hd.os, "lstat", self.fake_lstat(**changes)):
                code, out = self.check(identity=me)
            self.assertEqual(code, want, (changes, out))
            if message:
                self.assertIn(message, out)

    def test_directory_the_service_cannot_enter_returns_4(self):
        me = (1000, 1000, {1000})
        info = lambda mode, uid=0, gid=0: os.stat_result((mode, 0, 0, 1, uid, gid, 0, 0, 0, 0))
        self.assertTrue(hd.can_enter(info(0o40755), me))
        self.assertTrue(hd.can_enter(info(0o40700, uid=1000), me))
        self.assertFalse(hd.can_enter(info(0o40700), me))
        self.assertFalse(hd.can_enter(info(0o40750, gid=5), me))
        self.assertTrue(hd.can_enter(info(0o40750, gid=1000), me))
        self.assertFalse(hd.can_enter(info(0o40644, uid=1000), me))
        self.assertTrue(hd.can_enter(info(0o40000), (0, 0, {0})))
        self.assertEqual(self.run_main("quiet-on", identity=None)[0], 0)
        lstat = self.fake_lstat(st_mode=0o100600, st_uid=1000, st_gid=1000)
        real_stat = os.stat
        walls = {os.path.realpath(self.files["focus"].parent)}

        def stat(path, *args, **kwargs):
            got = real_stat(path, *args, **kwargs)
            if os.fspath(path) in walls:
                return info(0o40700, uid=0)
            return os.stat_result((0o40755, *list(got)[1:]))
        with mock.patch.object(hd.os, "lstat", lstat), mock.patch.object(hd.os, "stat", stat):
            code, out = self.check(identity=me)
        self.assertEqual(code, 4, out)
        self.assertIn("进不去", out)

    def test_quiet_on_writes_as_the_service_identity_and_reads_back_strictly(self):
        seen = []
        real = hd.atomic_write
        with mock.patch.object(hd, "atomic_write", lambda path, text, owner=None: (seen.append(owner),
                                                                                    real(path, text))):
            self.assertEqual(self.run_main("quiet-on", identity=None)[0], 0)
            me = (4321, 4322, {4322})
            with mock.patch.object(hd, "check_focus_file", lambda *a, **k: UNTIL):
                self.assertEqual(self.run_main("quiet-on", identity=me)[0], 0)
        # 指定服务身分（不沿用旧档的拥有者）。
        self.assertEqual(seen, [None, (4321, 4322)])
        # 写完读回来不合严格检查就不回报成功。
        with mock.patch.object(hd, "atomic_write",
                               lambda path, text, owner=None: Path(path).write_text(
                                   text.replace("}", ', "minutes": NaN}'), encoding="utf-8")):
            code, out = self.run_main("quiet-on", identity=None)
        self.assertEqual(code, 3, out)
        # 期限不到门槛也不写。
        self.files["focus"].unlink()
        code, out = self.run_main("quiet-on", "2026-12-21T00:00Z")
        self.assertEqual(code, 3, out)
        self.assertFalse(self.files["focus"].exists())
        self.assertEqual(self.run_main("quiet-on", "2026-12-21T00:00Z", "--min-hours", "24")[0], 0)

    @unittest.skipIf(os.name == "nt", "拥有者与模式要在 Linux 上看")
    def test_linux_real_owner_and_mode(self):
        self.assertEqual(self.run_main("quiet-on")[0], 0)
        self.assertEqual(self.files["focus"].stat().st_mode & 0o7777, 0o600)
        self.assertEqual(self.check()[0], 0)
        os.chmod(self.files["focus"], 0o644)
        self.assertEqual(self.check()[0], 4)
        os.chmod(self.files["focus"], 0o600)
        other = (IDENTITY[0] + 1, IDENTITY[1], IDENTITY[2])
        self.assertEqual(self.check(identity=other)[0], 4)
        # 旧档模式错了，quiet-on 重写成 0600。
        os.chmod(self.files["focus"], 0o666)
        self.assertEqual(self.run_main("quiet-on")[0], 0)
        self.assertEqual(self.files["focus"].stat().st_mode & 0o7777, 0o600)
        # FIFO 不是普通档案。
        os.mkfifo(self.home / "pipe")
        os.replace(self.home / "pipe", self.files["focus"])
        self.assertEqual(self.check()[0], 4)

    @unittest.skipUnless(shutil.which("node") and PLUGIN_DIST.is_dir(), "要 node 与基准外挂的本机副本")
    def test_whatever_passes_the_plugin_reads_as_focus_mode(self):
        """用基准外挂自己的 readFocusState（与 createPathGuard）读：quiet-check 回 0 的每一份，外挂都读成专注中、
        期限一样、剩下的时间够；报告的两个重现（快到期、NaN／via 是物件）外挂读成没有专注，quiet-check 回 4。"""
        min_ms = hd.DEFAULT_MIN_HOURS * HOUR
        untils = [UNTIL, NOW + 5_000, NOW - 1, NOW + min_ms, NOW + min_ms - 1, '"%d"' % UNTIL, "%d.0" % UNTIL,
                  "true", "null", str(2 ** 53 + 2), "1e400"]
        vias = [None, '"ops"', "{}", '{"toString": 1}', "[1]", "5"]
        minutes = [None, "5", '"5"', "NaN", '{"valueOf": 1, "toString": 1}']
        extras = [None, '"x": 1', '"until": 1']
        texts = []
        for until in untils:
            for via in vias:
                for minute in minutes:
                    for extra in extras:
                        parts = [f'"until": {until}']
                        parts += [f'"via": {via}'] if via is not None else []
                        parts += [f'"minutes": {minute}'] if minute is not None else []
                        parts += [extra] if extra is not None else []
                        texts.append("{" + ", ".join(parts) + "}")
        texts += ["\ufeff" + json.dumps({"until": UNTIL}), "[]", "null", "", json.dumps({"until": UNTIL})]
        root = self.home / "cases"
        verdicts = []
        for n, text in enumerate(texts):
            folder = root / str(n)
            folder.mkdir(parents=True)
            (folder / "focus.json").write_text(text, encoding="utf-8")
            if os.name != "nt":
                os.chmod(folder / "focus.json", 0o600)
            try:
                verdicts.append(hd.check_focus_file({"focus": folder / "focus.json"}, NOW, min_ms, IDENTITY))
            except hd.Refused:
                verdicts.append(None)
        script = (
            "const [dist, root, count, now] = process.argv.slice(1);\n"
            "const { readFocusState } = await import(new URL('chunk-4OQXAHU5.js', dist));\n"
            "const { createPathGuard } = await import(new URL('chunk-KGOC6EX4.js', dist));\n"
            "const path = await import('node:path');\n"
            "const out = [];\n"
            "for (let n = 0; n < Number(count); n++) {\n"
            "  const dataDir = path.join(root, String(n));\n"
            "  out.push(readFocusState(createPathGuard(dataDir), { dataDir }, Number(now))?.until ?? null);\n"
            "}\n"
            "console.log(JSON.stringify(out));\n")
        result = subprocess.run(["node", "--input-type=module", "-e", script, PLUGIN_DIST.as_uri() + "/",
                                 str(root), str(len(texts)), str(NOW)],
                                capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)
        plugin = json.loads(result.stdout)
        passed = 0
        for text, ours, theirs in zip(texts, verdicts, plugin):
            if ours is not None:
                passed += 1
                self.assertEqual(theirs, ours, text)
                self.assertGreaterEqual(theirs - NOW, min_ms, text)
        self.assertGreater(passed, 0)
        # 报告的两个重现：外挂读成没有专注（或快到期），我们回 4。
        for text in ['{"until": %d}' % (NOW + 5_000), '{"until": %d, "minutes": NaN}' % UNTIL,
                     '{"until": %d, "via": {"toString": 1}}' % UNTIL]:
            index = texts.index(text) if text in texts else None
            if index is None:
                continue
            self.assertIsNone(verdicts[index], text)
            self.assertTrue(plugin[index] is None or plugin[index] - NOW < min_ms, text)


class BeatIdle(Base):
    """切换前确认旧版没有一拍正在进行（专注模式只挡还没开始的拍）。"""

    def log(self, *rows):
        self.files["log"].parent.mkdir(parents=True, exist_ok=True)
        self.files["log"].write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    def ts(self, ms):
        return hd.datetime.fromtimestamp(ms / 1000, hd.timezone.utc).isoformat().replace("+00:00", "Z")

    def test_states(self):
        self.assertEqual(self.run_main("beat-idle")[0], 3)  # 没有日志：看不出来
        start = {"ts": self.ts(NOW - 60_000), "event": "beat_start", "trigger": "interval"}
        cases = [
            ([], 0),
            ([start, {"ts": self.ts(NOW), "event": "silent", "result": "no-target", "reason": "no-target"}], 0),
            ([start, {"event": "delivered", "result": "discord-sent"}], 0),
            ([start, {"event": "beat_error", "error": "x"}], 0),
            ([start, {"event": "beat_aborted", "stage": "x"}], 0),
            ([start], 5),
            # 一拍进行中，下一个定时到了只写 focus-mode：不算这一拍结束。
            ([start, {"event": "silent", "reason": "focus-mode", "until": "2027-12-31T16:00:00.000Z"}], 5),
            ([{"event": "beat_start"}, {"event": "silent", "result": "gated"}, start], 5),
            ([dict(start, ts=self.ts(NOW - hd.BEAT_STALE_MS - 1))], 0),
        ]
        for rows, want in cases:
            self.log(*rows)
            code, out = self.run_main("beat-idle")
            self.assertEqual(code, want, (rows, out))
        self.files["log"].write_text(json.dumps(start) + "\nnot json\n", encoding="utf-8")
        self.assertEqual(self.run_main("beat-idle")[0], 5)


if __name__ == "__main__":
    unittest.main()
