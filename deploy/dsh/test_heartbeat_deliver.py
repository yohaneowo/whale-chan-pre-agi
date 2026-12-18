"""heartbeat_deliver.py：列出会话、开关投递，照心跳插件设定页的规则改它自己的 bindings.json。"""

import contextlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import heartbeat_deliver as hd

GROUP_A = ("1100000000000000101", "session-00000000-0000-4000-8000-000000000001")
GROUP_B = ("1100000000000000102", "session-00000000-0000-4000-8000-000000000002")
DM = ("1100000000000000103", "session-00000000-0000-4000-8000-000000000003")


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class HeartbeatDeliver(unittest.TestCase):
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

    def run_main(self, *args, getter=None, token="fake-token"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hd.main(list(args), home=self.home, token_reader=lambda: token,
                           getter=getter or (lambda _t, _p: (_ for _ in ()).throw(OSError("offline"))))
        return code, out.getvalue()

    def bindings(self):
        return json.loads(self.files["bindings"].read_text(encoding="utf-8"))["bindings"]

    def test_list_shows_channels_sorted_with_names_kind_and_switches(self):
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
        self.assertIn("#閒聊（測試伺服器）", lines[2])
        self.assertIn("私讯（主人）", lines[3])
        self.assertIn("☑", lines[3])
        self.assertNotIn("☑", lines[1])
        self.assertIn("勾了投递的 1 个", out)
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

    def test_on_by_number_channel_or_session_then_off(self):
        self.assertEqual(self.run_main("on", "1")[0], 0)  # 编号 1 = 照频道 ID 排序的第一个（GROUP_A）
        self.assertEqual(self.run_main("on", GROUP_B[0])[0], 0)
        rows = {b["sessionId"]: b for b in self.bindings()}
        self.assertEqual(rows[GROUP_A[1]]["deliver"], True)
        self.assertEqual(rows[GROUP_A[1]]["observe"], False)
        self.assertTrue(rows[GROUP_A[1]]["addedAt"].endswith("Z"))
        self.assertEqual(rows[GROUP_B[1]]["deliver"], True)
        # 关：两个都关的整笔拿掉（跟插件设定页一样）。
        self.assertEqual(self.run_main("off", GROUP_A[1])[0], 0)
        self.assertNotIn(GROUP_A[1], {b["sessionId"] for b in self.bindings()})
        code, out = self.run_main("off", GROUP_A[1])
        self.assertEqual(code, 0)
        self.assertIn("本来就没勾", out)

    def test_off_keeps_observe(self):
        write(self.files["bindings"], {"bindings": [
            {"sessionId": DM[1], "deliver": True, "observe": True, "addedAt": "x"}]})
        self.run_main("off", "3")
        self.assertEqual(self.bindings(), [{"sessionId": DM[1], "deliver": False, "observe": True, "addedAt": "x"}])
        self.run_main("on", "3")
        self.assertEqual(self.bindings(), [{"sessionId": DM[1], "deliver": True, "observe": True, "addedAt": "x"}])

    def test_off_all_for_migration(self):
        write(self.files["bindings"], {"bindings": [
            {"sessionId": DM[1], "deliver": True, "observe": False},
            {"sessionId": GROUP_A[1], "deliver": True, "observe": True},
            {"sessionId": "session-00000000-0000-4000-8000-00000000000f", "deliver": False, "observe": False}]})
        code, out = self.run_main("off-all")
        self.assertEqual(code, 0)
        self.assertIn("原本勾着 2 个", out)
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
        self.files["bindings"].write_text(json.dumps({"bindings": "oops"}), encoding="utf-8")
        code, _out = self.run_main("on", "1")
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(self.files["bindings"].read_text(encoding="utf-8")), {"bindings": "oops"})

    def test_missing_bindings_file_means_nothing_checked(self):
        self.files["bindings"].unlink()
        code, out = self.run_main("list", "--no-names")
        self.assertIn("勾了投递的 0 个", out)
        self.run_main("on", "2")
        self.assertEqual([b["sessionId"] for b in self.bindings()], [GROUP_B[1]])

    def test_bindings_outside_discord_are_listed(self):
        web = "session-00000000-0000-4000-8000-0000000000aa"
        hd.set_deliver(self.files, web, True, now="t")
        _code, out = self.run_main("list", "--no-names")
        self.assertIn(web, out)
        self.assertIn("不是 Discord 频道的会话", out)


if __name__ == "__main__":
    unittest.main()
