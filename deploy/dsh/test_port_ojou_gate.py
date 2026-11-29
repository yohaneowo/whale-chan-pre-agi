"""port_ojou_gate.py（#86 第 3 轮审查）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
真的 release 副本由 ojou-gate-repro.mjs（与 leftovers-repro、typing-hang-repro、memory-rules-repro、privacy-exits）跑。
"""

import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path

import port_ojou_gate as pg

REPO = Path(__file__).resolve().parents[2]


def write(path, text):
    path.write_bytes(text.encode("utf-8"))  # 照原样写（Windows 的 write_text 会把换行改掉）


def fake_release(root):
    social = root / pg.SOCIAL
    plugin = root / pg.PLUGIN
    social.mkdir(parents=True)
    plugin.mkdir(parents=True)
    for name in pg.REPLACED:
        write(social / name, f"// 旧版 {name}\n")
    join = lambda pairs: "\n// ----\n".join(old for old, _new in pairs) + "\n"
    regions = "".join(start + "// 旧的内容\n" + end for start, end, _new, _limit in pg.DISCORD_REGIONS)
    write(social / "discord-tools.mjs", regions + join(pg.DISCORD))
    write(social / "chat-tools.mjs", join(pg.CHAT))
    write(plugin / "index.js", join(pg.INDEX))


class PortOjouGate(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.old = self.tmp / "old"
        fake_release(self.old)
        self.saved = dict(pg.REPLACED)
        for name in pg.REPLACED:
            pg.REPLACED[name] = hashlib.sha256(f"// 旧版 {name}\n".encode()).hexdigest()

    def tearDown(self):
        pg.REPLACED.clear()
        pg.REPLACED.update(self.saved)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_every_joint_is_patched(self):
        changed = pg.stage(self.old, self.tmp / "new", REPO)
        self.assertEqual(sorted(changed), pg.CHANGED)
        new = self.tmp / "new"
        for name in pg.REPLACED:
            self.assertEqual((new / pg.SOCIAL / name).read_text(encoding="utf-8"),
                             (REPO / "deploy/social" / name).read_text(encoding="utf-8"))
        discord = (new / pg.SOCIAL / "discord-tools.mjs").read_text(encoding="utf-8")
        for _start, _end, region, _limit in pg.DISCORD_REGIONS:
            self.assertIn(region, discord)
        self.assertNotIn("// 旧的内容", discord)
        for _old, new_text in pg.DISCORD:
            self.assertIn(new_text, discord)
        self.assertIn("rows = withoutOjousama(rows);", (new / pg.SOCIAL / "chat-tools.mjs").read_text(encoding="utf-8"))
        self.assertIn("rest = guardOjousamaRest(new DiscordRest({", (new / pg.PLUGIN / "index.js").read_text(encoding="utf-8"))

    def test_ask_sends_inside_the_permit_with_a_nonce_and_a_code(self):
        # 发问只在关卡的许可里送、带 nonce 与这次的编号；没确认（不是 4xx）时同一个 nonce 再送一次、保留额度。
        send = pg.OJOU_SEND_NEW
        self.assertIn("withOjousamaAsk({ channelId, content }", send)
        self.assertIn("nonce: ojousamaNonce()", send)
        self.assertIn("enforce_nonce: true", send)
        self.assertIn("（回答時請帶上編號 ${code}）", send)
        retry = send[send.index("if (ojousamaRejected(error))"):]
        self.assertLess(retry.index("slot.cancel()"), retry.index("sent = await send();"))
        self.assertNotIn("slot.cancel()", retry[retry.index("catch (again)"):])
        wait = pg.OJOU_WAIT_NEW
        self.assertNotIn("open = false", wait, "不再收「紧接着、没人插话」的话")
        self.assertIn("return carriesCode(message.content, code);", wait)

    def test_round4_exact_code_and_thread_preflight(self):
        # 第 4 轮审查：编号精确比对（不用「包含」）；开讨论串前先验第一句，过了才开。
        wait = pg.OJOU_WAIT_NEW
        self.assertNotIn(".includes(code)", wait)
        self.assertIn("(?![A-Z0-9])", wait)
        thread = dict(pg.DISCORD).get(pg.THREAD_OLD, "")
        self.assertIn("rest.ojousamaPreflight(", thread)
        self.assertLess(thread.index("ojousamaPreflight("), thread.index("/threads`"))

    def test_stage_writes_nothing_when_a_joint_is_missing(self):
        index = self.old / pg.PLUGIN / "index.js"
        write(index, index.read_text(encoding="utf-8").replace("rest = new DiscordRest({", "rest = new Other({"))
        with self.assertRaises(pg.Mismatch):
            pg.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_replaced_files_must_match_779af54(self):
        write(self.old / pg.SOCIAL / "studio.mjs", "// 别的版本\n")
        with self.assertRaises(pg.Mismatch):
            pg.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_region_end_must_be_close(self):
        discord = self.old / pg.SOCIAL / "discord-tools.mjs"
        start, end, _new, limit = pg.DISCORD_REGIONS[1]
        text = discord.read_text(encoding="utf-8").replace(start + "// 旧的内容\n", start + "x" * (limit + 10) + "\n")
        write(discord, text)
        with self.assertRaises(pg.Mismatch):
            pg.stage(self.old, self.tmp / "new", REPO)


if __name__ == "__main__":
    unittest.main()
