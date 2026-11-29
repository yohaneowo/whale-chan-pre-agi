"""port_ojou_gate.py（#86 第 3 轮审查）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
真的 release 副本由 ojou-gate-repro.mjs（与 leftovers-repro、typing-hang-repro、memory-rules-repro、privacy-exits）跑。
"""

import hashlib
import json
import shutil
import subprocess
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
        self.assertIn("!repliesTo(message) && carriesCode(message.content, code)", wait)

    def test_round4_exact_code_and_thread_preflight(self):
        # 第 4 轮审查：编号精确比对（不用「包含」）；开讨论串前先验第一句，过了才开。
        wait = pg.OJOU_WAIT_NEW
        self.assertNotIn(".includes(code)", wait)
        self.assertIn("(?![A-Z0-9])", wait)
        thread = dict(pg.DISCORD).get(pg.THREAD_OLD, "")
        self.assertIn("rest.ojousamaPreflight(", thread)
        self.assertLess(thread.index("ojousamaPreflight("), thread.index("/threads`"))

    def test_round5_code_forward_and_precise_only(self):
        # 第 5 轮（Sol 复验）：编号只拿掉这次的那一个（前后接英数的是别的编号、只有一边的括号不删、全形也拿掉）；
        # 转寄不算引用；同一批有精确回覆时不并进只带编号的话。直接用 node 跑补丁里的程式。
        node = shutil.which("node")
        if not node:
            self.skipTest("没有 node")
        stub = (
            "const OJOUSAMA = { id: '9', perHour: 6, waitMs: 1 };\n"
            "const randomInt = (n) => 0;\n"
            "const sleep = async () => {};\n"
            "const oldestFirst = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);\n"
        )
        script = stub + pg.OJOU_WAIT_NEW + r"""
const out = [];
const code = '#QABCDE';
const wide = (t) => t.replace(/[#A-Z0-9]/gu, (c) => String.fromCodePoint(c.codePointAt(0) + 0xfee0));
out.push(withoutCode('上次的編號是 #QABCDE7，這次是柴犬', code));
out.push(withoutCode('那是柴犬（' + wide(code) + '）', code));
out.push(withoutCode('那是柴犬（我看耳朵 #QABCDE）', code));
out.push(withoutCode('那是柴犬（#QABCDE）。', code));
out.push(withoutCode('那是柴犬 編號 #Q ABCDE', code));
const her = (id, content, ref) => ({ id, channel_id: '5', author: { id: '9' }, content, ...(ref ? { message_reference: ref } : {}) });
out.push(ojousamaReplies([her('11', '轉寄', { type: 1, message_id: '10', channel_id: '5' })], '10', { channelId: '5', code }).length);
out.push(ojousamaReplies([her('11', '柴犬', { type: 0, message_id: '10', channel_id: '5' }), her('12', '狐狸 #QABCDE')], '10', { channelId: '5', code }).map((m) => m.content).join('|'));
out.push(ojousamaReplies([her('11', '狐狸 #QABCDE'), her('12', '還有 ' + wide(code))], '10', { channelId: '5', code }).map((m) => m.content).join('|'));
out.push(ojousamaReplies([her('11', '柴犬', { message_id: '10' })], '10', { channelId: '5', code }).length);
console.log(JSON.stringify(out));
"""
        path = self.tmp / "wait.mjs"
        write(path, script)
        result = subprocess.run([node, str(path)], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), [
            "上次的編號是 #QABCDE7，這次是柴犬",
            "那是柴犬",
            "那是柴犬（我看耳朵）",
            "那是柴犬。",
            "那是柴犬",
            0,
            "柴犬",
            "狐狸 #QABCDE|還有 " + "＃ＱＡＢＣＤＥ",
            1,
        ])

    def test_round5_thread_removed_when_first_line_fails(self):
        # 第 5 轮（Sol 复验）：开好讨论串以后第一句没送出去（例如新讨论串的查询暂时失败），把讨论串删掉，不留空的。
        thread = dict(pg.DISCORD).get(pg.THREAD_OLD, "")
        after = thread[thread.index("/threads`"):]
        self.assertIn("'DELETE'", after)
        self.assertLess(after.index("postMessage(rest, thread.id, first)"), after.index("'DELETE'"))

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
