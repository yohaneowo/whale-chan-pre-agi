"""port_leftovers.py（#86）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
真的 release 副本由 leftovers-repro.mjs、typing-hang-repro.mjs、memory-rules-repro.mjs 在 VM 上跑。
"""

import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path

import port_leftovers as pl

REPO = Path(__file__).resolve().parents[2]


def write(path, text):
    path.write_bytes(text.encode("utf-8"))  # 照原样写（Windows 的 write_text 会把换行改掉）


def fake_release(root):
    social = root / pl.SOCIAL
    plugin = root / pl.PLUGIN
    social.mkdir(parents=True)
    plugin.mkdir(parents=True)
    for name in pl.REPLACED:
        write(social / name, f"// 旧版 {name}\n")
    join = lambda pairs: "\n// ----\n".join(old for old, _new in pairs) + "\n"
    write(social / "krita-tools.mjs", join(pl.KRITA))
    write(social / "bridge.mjs", join(pl.BRIDGE))
    discord = (pl.OJOU_OLD_START + "async function waitForOjousama() {\n" + pl.OJOU_OLD_END
               + join(pl.DISCORD))
    write(social / "discord-tools.mjs", discord)
    write(plugin / "gateway-scopes.mjs", join(pl.GATEWAY))
    write(plugin / "index.js", join(pl.INDEX))
    write(plugin / "natural-participation.mjs", join(pl.PARTICIPATION))


class PortLeftovers(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.old = self.tmp / "old"
        fake_release(self.old)
        self.saved = dict(pl.REPLACED)
        for name in pl.REPLACED:
            pl.REPLACED[name] = hashlib.sha256(f"// 旧版 {name}\n".encode()).hexdigest()

    def tearDown(self):
        pl.REPLACED.clear()
        pl.REPLACED.update(self.saved)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_every_joint_is_patched(self):
        changed = pl.stage(self.old, self.tmp / "new", REPO)
        self.assertEqual(sorted(changed), pl.CHANGED)
        new = self.tmp / "new"
        krita = (new / pl.SOCIAL / "krita-tools.mjs").read_text(encoding="utf-8")
        self.assertIn("progressPost(turn)", krita)
        self.assertIn("export function kritaLatest", krita)
        self.assertIn("budget()", krita)
        # 第 1 轮审查：记下的版本带时间、贴过的标成贴过、之后又画过标成旧稿。
        self.assertIn("at: Date.now()", krita)
        self.assertIn("turn.latest.posted = true", krita)
        self.assertIn("turn.latest.stale = true", krita)
        discord = (new / pl.SOCIAL / "discord-tools.mjs").read_text(encoding="utf-8")
        self.assertIn("export function ojousamaReplies", discord)
        self.assertIn("listableChannels(rows", discord)
        self.assertIn("沒有新的話就不用再回文字", discord)
        self.assertNotIn("再回的文字不會送出", discord)
        # 第 1 轮审查：问大小姐的回答要绑这次发问（讨论串或挂回覆），核对来源；列频道用当次 REST 的权限。
        self.assertIn("/channels/${channelId}/threads", discord)
        self.assertIn("mode = 'bound'", discord)
        self.assertNotIn("publicChannel", discord)
        self.assertRegex(discord, r"return listableChannels\(rows, \{\s+guild,")
        self.assertIn("staleVisibility(", discord)
        gateway = (new / pl.PLUGIN / "gateway-scopes.mjs").read_text(encoding="utf-8")
        self.assertIn("coalescedRequest(", gateway)
        self.assertNotIn("AbortSignal.timeout(3_000)", gateway)
        index = (new / pl.PLUGIN / "index.js").read_text(encoding="utf-8")
        self.assertIn("socialReadInside(path, roots", index)
        self.assertNotIn("answeredByTool", index)
        self.assertIn("participation.toolTexts?.(message.channel_id, message.id)", index)
        self.assertIn("socialRepeatsToolText(prepared.text, ", index)
        self.assertIn("participation.recordToolMessage(channelId, messageId, sentId, content)", index)
        participation = (new / pl.PLUGIN / "natural-participation.mjs").read_text(encoding="utf-8")
        self.assertIn("toolTexts(channelId, messageId)", participation)
        bridge = (new / pl.SOCIAL / "bridge.mjs").read_text(encoding="utf-8")
        self.assertIn("latest: (messageId) => kritaLatest(runtime, messageId)", bridge)
        self.assertIn("repeatsToolText as socialRepeatsToolText", bridge)
        # 整个换掉的档就是仓库这一版。
        for name in pl.REPLACED:
            self.assertEqual((new / pl.SOCIAL / name).read_text(encoding="utf-8"),
                             (REPO / "deploy/social" / name).read_text(encoding="utf-8"))
        # 旧的没被动到。
        self.assertNotIn("kritaLatest", (self.old / pl.SOCIAL / "krita-tools.mjs").read_text(encoding="utf-8"))

    def test_a_missing_joint_writes_nothing(self):
        index = self.old / pl.PLUGIN / "index.js"
        write(index, index.read_text(encoding="utf-8").replace("const prepared = message.guild_id", "const prepped = message.guild_id"))
        with self.assertRaises(pl.Mismatch):
            pl.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_a_duplicated_joint_writes_nothing(self):
        gateway = self.old / pl.PLUGIN / "gateway-scopes.mjs"
        text = gateway.read_text(encoding="utf-8")
        write(gateway, text + pl.GATEWAY[3][0] + "\n")
        with self.assertRaises(pl.Mismatch):
            pl.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_a_replaced_file_that_differs_from_the_reviewed_base_writes_nothing(self):
        write(self.old / pl.SOCIAL / "studio.mjs", "// 别人改过的\n")
        with self.assertRaises(pl.Mismatch):
            pl.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_already_patched_release_is_refused(self):
        pl.stage(self.old, self.tmp / "new", REPO)
        for name in pl.REPLACED:
            text = (self.tmp / "new" / pl.SOCIAL / name).read_bytes()
            pl.REPLACED[name] = hashlib.sha256(text).hexdigest()
        with self.assertRaises(pl.Mismatch):
            pl.stage(self.tmp / "new", self.tmp / "again", REPO)
        self.assertFalse((self.tmp / "again").exists())

    def test_reviewed_base_hashes_match_the_repo_base_files(self):
        # 审过的基准就是 a1a4083 的 deploy/social（有 git 就核对；没有就跳过）。
        import subprocess
        for name, expected in self.saved.items():
            try:
                blob = subprocess.run(["git", "-C", str(REPO), "show", f"a1a4083:deploy/social/{name}"],
                                      capture_output=True, check=True).stdout
            except (OSError, subprocess.CalledProcessError):
                self.skipTest("没有 git 历史")
            self.assertEqual(hashlib.sha256(blob).hexdigest(), expected, name)


if __name__ == "__main__":
    unittest.main()
