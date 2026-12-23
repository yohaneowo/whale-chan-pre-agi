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

REPO = Path(__file__).resolve().parents[2]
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

    def run_main(self, *args, getter=None, token="fake-token", now_ms=NOW):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hd.main(list(args), home=self.home, token_reader=lambda: token,
                           getter=getter or (lambda _t, _p: (_ for _ in ()).throw(OSError("offline"))),
                           now_ms=now_ms)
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
        code, out = self.run_main("off", GROUP_A[0])
        self.assertEqual(code, 0)
        self.assertIn("本来就没勾", out)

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


if __name__ == "__main__":
    unittest.main()
