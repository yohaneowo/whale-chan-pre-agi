"""port_heartbeat_chat.py（#1）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
整个换掉的那几个档用仓库里的基准（提交 47e7d44，跟现行 release 一字不差）。
真的 release 副本由 heartbeat-sandbox.sh 在 VM 上跑。
"""

import contextlib
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import port_heartbeat_chat as ph

REPO = Path(__file__).resolve().parents[2]
BASE = "47e7d44"


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))


def baseline(source):
    return subprocess.run(["git", "show", f"{BASE}:{source}"], cwd=REPO, capture_output=True,
                          check=True).stdout


def fake_release(root):
    for rel, (source, _sha) in ph.REPLACED.items():
        data = baseline(source)
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(data)
    join = lambda pairs: "\n// ----\n".join(old for old, _new in pairs) + "\n"
    write(root / ph.SOCIAL / "index.mjs", join(ph.SOCIAL_INDEX))
    write(root / ph.PLUGIN / "index.js", join(ph.PLUGIN_INDEX))
    # 心跳插件的 chunk：档头 import 的 loadBindings、插件自己的 checkDeliverySession、scoped.beat 的接点。
    write(root / ph.HEARTBEAT / "chunk-ABFO4QII.js",
          ph.HEARTBEAT_IMPORT + "// ----\n"
          + join([pair for pair in ph.HEARTBEAT_CHUNK if pair[0] != ph.HEARTBEAT_IMPORT]) + "}\n")


def fake_freeze():
    """跟 VM 上 tools/freeze.py 同样介面的假模组（公开仓库不收录 freeze.py）：清单是 {相对路径: {sha256}}，不含 MANIFEST.json。"""
    module = types.ModuleType("freeze")
    module.re = re
    module.digest = lambda path: hashlib.sha256(Path(path).read_bytes()).hexdigest()
    module.file_manifest = lambda root: {
        p.relative_to(root).as_posix(): {"sha256": module.digest(p)}
        for p in sorted(Path(root).rglob("*"))
        if p.is_file() and p.relative_to(root).as_posix() != "MANIFEST.json"
    }
    module.lock_tree = lambda root: None
    module.fsync_dir = lambda path: None
    return module


def freeze_dir(freeze, directory):
    """写 MANIFEST.json，回传它的 sha256。"""
    (directory / "MANIFEST.json").write_text(json.dumps(freeze.file_manifest(directory), sort_keys=True),
                                             encoding="utf-8")
    return freeze.digest(directory / "MANIFEST.json")


class PortHeartbeatChat(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.old = self.tmp / "old"
        fake_release(self.old)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_every_joint_is_patched(self):
        changed = ph.stage(self.old, self.tmp / "new", REPO)
        self.assertEqual(sorted(changed), ph.CHANGED)
        new = self.tmp / "new"
        social = (new / ph.SOCIAL / "index.mjs").read_text(encoding="utf-8")
        self.assertIn("async heartbeatMaterials(", social)
        self.assertIn("this.heartbeatSessions?.inTurn(", social)
        self.assertIn("this.heartbeatSessions?.owns(options) ? 'heartbeat'", social)
        self.assertIn("heartbeatChatMaxAgeMinutes", social)
        plugin = (new / ph.PLUGIN / "index.js").read_text(encoding="utf-8")
        self.assertIn("async heartbeatTurn(", plugin)
        self.assertIn("historyView.heartbeat.begin(", plugin)
        self.assertIn("say: async (target, text, signal, { replyTo, still } = {})", plugin)
        self.assertIn("replied_user: false", plugin)
        self.assertIn("fail_if_not_exists: true", plugin)
        self.assertIn("said: (target) =>", plugin)
        chunk = (new / ph.HEARTBEAT / "chunk-ABFO4QII.js").read_text(encoding="utf-8")
        self.assertIn("deliverable: (sessionId) => checkDeliverySession({ sessionId, guard: deps.guard, "
                      "settingsDir: paths.settingsDir }).allowed === true,\n", chunk)
        self.assertIn("deliveryBindings: () => socialDeliveryBindings(deps.guard, paths.settingsDir)\n      });",
                      chunk)
        # 名单从模组层的小函式读（审查第 4 轮 M1；beat() 里那个 const loadBindings 还在初始化前），
        # 自己读档、分得出坏名单（审查第 2 轮 M4），用的 fs 与档名函式在档头另外 import。
        self.assertIn(ph.SOCIAL_DELIVERY_BINDINGS + "function checkDeliverySession(input) {\n", chunk)
        self.assertIn(ph.HEARTBEAT_IMPORT + ph.SOCIAL_DELIVERY_IMPORTS, chunk)
        self.assertEqual(chunk.count("import socialDeliveryFs from"), 1)
        self.assertIn("\"scoped-heartbeat\").ok,\n", chunk)
        for rel, (source, _sha) in ph.REPLACED.items():
            self.assertEqual((new / rel).read_bytes(), (REPO / source).read_bytes(), rel)

    def test_heartbeat_chunk_already_ported_or_without_check_stops(self):
        path = self.old / ph.HEARTBEAT / "chunk-ABFO4QII.js"
        original = path.read_text(encoding="utf-8")
        path.write_text(original + "\n        deliverable: (sessionId) => true\n", encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        path.write_text(original.replace("function checkDeliverySession(", "function checkOther("),
                        encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        path.write_text(original.replace(ph.HEARTBEAT_IMPORT, ""), encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_baseline_mismatch_stops_everything(self):
        rel = next(iter(ph.REPLACED))
        write(self.old / rel, "// 被人改过\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_missing_joint_stops_everything(self):
        path = self.old / ph.PLUGIN / "index.js"
        path.write_text(path.read_text(encoding="utf-8").replace("async commandNew", "async commandOld"),
                        encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_already_ported_stops(self):
        path = self.old / ph.SOCIAL / "index.mjs"
        path.write_text(path.read_text(encoding="utf-8") + "\nheartbeatMaterials(\n", encoding="utf-8",
                        newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)

    def test_baseline_hashes_match_commit(self):
        for rel, (source, expected) in ph.REPLACED.items():
            self.assertEqual(ph.sha(baseline(source)), expected, rel)


class Release(unittest.TestCase):
    """release：只从审过的基准做；跟 current 比，CHANGED 以外的档必须一样（审查第 1 轮）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.freeze = fake_freeze()
        releases = self.tmp / "releases"
        self.base = releases / ph.BASE_RELEASE
        fake_release(self.base)
        write(self.base / "web" / "other.mjs", "// 别的档\n")
        self.base_sha = freeze_dir(self.freeze, self.base)
        # current：像 …-hb1203 那样，只有 CHANGED 那几个档跟基准不同。
        self.current = releases / "cur-hb"
        shutil.copytree(self.base, self.current)
        (self.current / "MANIFEST.json").unlink()
        for rel in ph.CHANGED:
            write(self.current / rel, "// 上一次移植的版本\n")
        self.patches = [
            mock.patch.object(ph, "ROOT", self.tmp),
            mock.patch.object(ph, "BASE_MANIFEST_SHA256", self.base_sha),
            mock.patch.object(ph, "current_link", lambda: "releases/cur-hb"),
            mock.patch.dict(sys.modules, {"freeze": self.freeze}),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def finish_current(self):
        freeze_dir(self.freeze, self.current)

    def leftovers(self):
        return sorted(p.name for p in (self.tmp / "releases").iterdir()
                      if p.name not in (ph.BASE_RELEASE, "cur-hb"))

    def test_builds_from_base_when_current_only_differs_in_changed(self):
        self.finish_current()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            ph.release("new-hb", REPO)
        self.assertIn("CHANGED 以外的档都一样", out.getvalue())
        new = self.tmp / "releases" / "new-hb"
        manifest = json.loads((new / "MANIFEST.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest, self.freeze.file_manifest(new))
        self.assertEqual((new / "web" / "other.mjs").read_text(encoding="utf-8"), "// 别的档\n")
        for rel, (source, _sha) in ph.REPLACED.items():
            self.assertEqual((new / rel).read_bytes(), (REPO / source).read_bytes(), rel)
        # 第三个参数给审过的基准也可以。
        with contextlib.redirect_stdout(io.StringIO()):
            ph.release("new-hb2", REPO, ph.BASE_RELEASE)
        self.assertTrue((self.tmp / "releases" / "new-hb2").exists())

    def test_current_with_extra_patch_stops_and_names_the_files(self):
        write(self.current / "web" / "other.mjs", "// current 另外打的补丁\n")
        write(self.current / "web" / "added.mjs", "// current 多的档\n")
        (self.current / ph.SOCIAL / "usage-log.mjs").unlink()  # CHANGED 里的档不算
        self.finish_current()
        with self.assertRaises(ph.Mismatch) as caught:
            ph.release("new-hb", REPO)
        self.assertIn("web/other.mjs", str(caught.exception))
        self.assertIn("web/added.mjs", str(caught.exception))
        self.assertNotIn("usage-log.mjs", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_current_missing_a_file_stops(self):
        (self.current / "web" / "other.mjs").unlink()
        self.finish_current()
        with self.assertRaises(ph.Mismatch) as caught:
            ph.release("new-hb", REPO)
        self.assertIn("web/other.mjs", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_base_manifest_hash_must_match_the_reviewed_one(self):
        self.finish_current()
        with mock.patch.object(ph, "BASE_MANIFEST_SHA256", "0" * 64):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn(self.base_sha, str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_base_tampered_after_manifest_stops(self):
        self.finish_current()
        write(self.base / "web" / "other.mjs", "// 被人改过\n")
        with self.assertRaises(ph.Mismatch):
            ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_other_base_name_is_refused(self):
        self.finish_current()
        with self.assertRaises(ph.Mismatch):
            ph.release("new-hb", REPO, "cur-hb")
        self.assertEqual(self.leftovers(), [])

    def test_current_switched_while_building_stops_and_leaves_nothing(self):
        # 审查第 2 轮：做的这段时间有人 freeze.py select 切到另一个 release（多了清单外的补丁）。
        self.finish_current()
        other = self.tmp / "releases" / "cur-other"
        shutil.copytree(self.current, other)
        write(other / "web" / "other.mjs", "// 另一个 release 的补丁\n")
        freeze_dir(self.freeze, other)
        link = ["releases/cur-hb"]

        def switch(_root):
            link[0] = "releases/cur-other"

        with mock.patch.object(ph, "current_link", lambda: link[0]), \
                mock.patch.object(self.freeze, "lock_tree", switch):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("cur-other", str(caught.exception))
        self.assertEqual([n for n in self.leftovers() if n != "cur-other"], [])

    def test_current_changed_while_building_stops_and_leaves_nothing(self):
        # 审查第 2 轮：做的这段时间 current 的档被改了，以前会停下但留下正式名称的 release。
        self.finish_current()

        def touch(_root):
            write(self.current / "web" / "other.mjs", "// 同时被改\n")

        with mock.patch.object(self.freeze, "lock_tree", touch):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("current", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_current_switched_during_the_last_scan_stops_and_leaves_nothing(self):
        # 审查第 3 轮 High：在最后一次扫 current 的时候切到另一个 release（多了清单外的补丁），
        # 以前照样做出正式名称的 release。现在 current 放在所有扫描之后才读：停下，暂存与正式目录都不留下。
        self.finish_current()
        other = self.tmp / "releases" / "cur-other"
        shutil.copytree(self.current, other)
        write(other / "web" / "other.mjs", "// 另一个 release 的补丁\n")
        freeze_dir(self.freeze, other)
        link = ["releases/cur-hb"]
        scans = []
        real = self.freeze.file_manifest

        def scanning(root):
            result = real(root)
            if Path(root) == self.current:
                scans.append(root)
                if len(scans) == 2:  # 第一次是开头核对 current，第二次是改名前的最后一次扫描
                    link[0] = "releases/cur-other"
            return result

        with mock.patch.object(ph, "current_link", lambda: link[0]), \
                mock.patch.object(self.freeze, "file_manifest", scanning):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertEqual(len(scans), 2, "切换发生在最后一次扫描")
        self.assertIn("cur-other", str(caught.exception))
        self.assertFalse((self.tmp / "releases" / "new-hb").exists(), "不留正式目录")
        self.assertEqual([n for n in self.leftovers() if n != "cur-other"], [], "不留暂存目录")

    def test_manifest_written_wrong_on_disk_stops_and_leaves_nothing(self):
        # 审查第 3 轮 Low：落盘的 MANIFEST 跟预期不一样（写坏、被改）：读回来核对，停下、连暂存目录也清掉。
        self.finish_current()

        def corrupt(root):
            (Path(root) / "MANIFEST.json").write_text("{}", encoding="utf-8")

        with mock.patch.object(self.freeze, "lock_tree", corrupt):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("MANIFEST", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

        def garbage(root):
            (Path(root) / "MANIFEST.json").write_text("not json", encoding="utf-8")

        with mock.patch.object(self.freeze, "lock_tree", garbage):
            with self.assertRaises(ph.Mismatch):
                ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_failure_right_after_rename_removes_the_new_release(self):
        self.finish_current()

        def broken(_path):
            raise OSError("fsync 失败")

        with mock.patch.object(self.freeze, "fsync_dir", broken):
            with self.assertRaises(OSError):
                ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_pinned_base_is_the_reviewed_release(self):
        self.assertTrue(ph.BASE_RELEASE.endswith("-lock1129b-l74a"))
        self.assertRegex(ph.BASE_MANIFEST_SHA256, r"^[0-9a-f]{64}$")


# 审查第 4 轮 H1：桥接的 heartbeatTurn 与送件 say（就是移植进 release 的那几段文字）在每个等待之后都再问
# 一次「还勾着吗」。把 HEARTBEAT_TURN、TRANSPORT 原文接上最少的替身，交给 node 跑：先让等待停住，写入关闭，
# 再放行，逐笔看叫了几次模型（socialFollowup）、送了几个 POST。
BRIDGE_HARNESS = r"""
let allowed = true;
const still = () => allowed;
const CH = "1100000000000000001", SID = "session-00000000-0000-4000-8000-000000000001";
const hold = () => { let release, started; const begun = new Promise((r) => (started = r));
  const done = new Promise((r) => (release = r)); return { begun, release, wait: (v) => { started(); return done.then(() => v); } }; };
let followups = 0;
const historyView = { heartbeat: { begin() {}, end() {} } };
const socialFollowup = () => { followups++; };
const awaitSocialTurn = async () => ({ status: "answered" });
const socialBounded = (promise) => promise;
const socialPromptSeq = () => undefined;
const extractSocialReply = () => ({});
const idle = { id: SID, status: "idle", session: { events: [] } };
class Bridge {
  constructor(acquire) { this.channelChains = new Map(); this.store = { get: () => SID };
    this.ctx = { get: () => undefined }; this.acquire = acquire; }
__HEARTBEAT_TURN__
}
const posts = [];
let postHold, prepareHold;
const rest = {
  request: async (method, path, body) => { posts.push(body?.files ? "files" : "text"); const h = postHold; postHold = undefined;
    if (h) await h.wait(); return { id: "1100000000000000999" }; },
  createMessage: async () => { posts.push("dm"); return { id: "1100000000000000998" }; },
  createMessageWithFiles: async function (channelId, content, files, reference) {
    return await this.request("POST", `/channels/${channelId}/messages`, { files }); },
};
const participation = { recordReply() {} };
const redactSecrets = (text) => text;
const prepareGroupReply = async (text) => { if (prepareHold) await prepareHold.wait();
  return { text, files: [{ name: "sticker.png" }] }; };
const bridge = {}, ownerBridge = {};
const transport = {
__TRANSPORT__
const result = {};
const run = async (name, body) => { allowed = true; followups = 0; posts.length = 0; postHold = prepareHold = undefined;
  result[name] = await body(); };
await run("queue", async () => {
  const b = new Bridge(async () => idle); const queue = hold(); b.channelChains.set(CH, queue.wait());
  const turn = b.heartbeatTurn(CH, SID, { id: "p" }, undefined, 1000, still);
  await queue.begun; allowed = false; queue.release();
  return { status: (await turn).status, followups };
});
await run("acquire", async () => {
  const loading = hold(); const b = new Bridge(() => loading.wait(idle));
  const turn = b.heartbeatTurn(CH, SID, { id: "p" }, undefined, 1000, still);
  await loading.begun; allowed = false; loading.release();
  return { status: (await turn).status, followups };
});
await run("turnOn", async () => {
  const b = new Bridge(async () => idle);
  await b.heartbeatTurn(CH, SID, { id: "p" }, undefined, 1000, still); return { followups };
});
await run("turnMissing", async () => {
  const b = new Bridge(async () => idle);
  const turn = await b.heartbeatTurn(CH, SID, { id: "p" }, undefined, 1000); return { status: turn.status, followups };
});
await run("prepare", async () => {
  prepareHold = hold(); const h = prepareHold;
  const say = transport.say({ channelId: CH, sessionId: SID }, "冬天吃火鍋", undefined, { still });
  await h.begun; allowed = false; h.release(); return { sent: Boolean(await say), posts: [...posts] };
});
await run("betweenPosts", async () => {
  postHold = hold(); const h = postHold;
  const say = transport.say({ channelId: CH, sessionId: SID }, "冬天吃火鍋", undefined, { still });
  await h.begun; allowed = false; h.release(); await say; return { posts: [...posts] };
});
await run("dmOff", async () => {
  allowed = false;
  const sent = await transport.say({ channelId: CH, sessionId: SID, ownerId: "1100000000000000031" }, "嗨", undefined, { still });
  return { sent: Boolean(sent), posts: [...posts] };
});
await run("sayOn", async () => {
  await transport.say({ channelId: CH, sessionId: SID }, "冬天吃火鍋", undefined, { still }); return { posts: [...posts] };
});
await run("sayMissing", async () => {
  await transport.say({ channelId: CH, sessionId: SID }, "冬天吃火鍋", undefined, {}); return { posts: [...posts] };
});
console.log(JSON.stringify(result));
"""


@unittest.skipUnless(shutil.which("node"), "要 node")
class BridgeStillDelivering(unittest.TestCase):
    def test_turning_off_mid_beat_stops_model_and_every_post(self):
        marker = "\tasync commandNew(channelId, label) {\n"
        self.assertTrue(ph.HEARTBEAT_TURN.endswith(marker))
        source = (BRIDGE_HARNESS.replace("__HEARTBEAT_TURN__", ph.HEARTBEAT_TURN[: -len(marker)])
                  .replace("__TRANSPORT__", ph.TRANSPORT.split("\n", 1)[1]))
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "bridge.mjs"
            script.write_text(source, encoding="utf-8", newline="\n")
            out = subprocess.run(["node", str(script)], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(out.returncode, 0, out.stderr)
        got = json.loads(out.stdout)
        # 等频道队伍、等会话载入的时候关掉：不把提示交给宿主（0 次模型）。
        self.assertEqual(got["queue"], {"status": "revoked", "followups": 0})
        self.assertEqual(got["acquire"], {"status": "revoked", "followups": 0})
        self.assertEqual(got["turnOn"], {"followups": 1})
        self.assertEqual(got["turnMissing"], {"status": "revoked", "followups": 0})
        # 准备附件的时候关掉：0 个 POST；送完文字、送附件之前关掉：只有已经送出的那个文字 POST。
        self.assertEqual(got["prepare"], {"sent": False, "posts": []})
        self.assertEqual(got["betweenPosts"], {"posts": ["text"]})
        self.assertEqual(got["dmOff"], {"sent": False, "posts": []})
        self.assertEqual(got["sayOn"], {"posts": ["text", "files"]})
        self.assertEqual(got["sayMissing"], {"posts": []})


if __name__ == "__main__":
    unittest.main()
