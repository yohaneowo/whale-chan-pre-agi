# 日记本上锁：她的「操作电脑」工具改用读不到记忆的帐号

主人的决定（2026-11-29）：bash、读写档这些工具**不拿掉**（她一周用 1549 次），改成用另一个权限比较小的系统帐号 `dsh-tools` 执行，那个帐号打不开记忆资料夹。她要想起以前的事，只能走正常的回忆管道（`chat_search`／`chat_open`、自动想起，都过统一的隐私关卡）。主人本人在私讯照决定看得到全部，也是走 `/記憶` 和回忆管道，不是让 bash 读档。

**状态：沙盒验证通过，没有部署。** 部署前先请 Sol 审查、再问主人。

## 私人资料在哪里，她的工具平常用哪里

私人（上锁以后 `dsh-tools` 打不开）：

| 位置                                                              | 是什么                                                                                                                                              |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/var/lib/dsh/.dsh/social-runtime/`                               | 记忆：原文帐本 `archive/`、人物卡 `notes/people/`、日记 `notes/journal/`、`facts.md`、召回记录、批次帐 `notes/batches/`、承诺、认得的图、用量与备份 |
| `/var/lib/dsh/.dsh/sessions/`                                     | 所有会话事件（群聊、主人私讯、画室）                                                                                                                |
| `/var/lib/dsh/.dsh/attachments/`、`backups/`、`profiles/`         | 群友传的附件、记忆与会话的备份（约 2.5 GB）、桥接状态                                                                                               |
| `/var/lib/dsh/.dsh/heartbeat-discord-go/`、`fish-memory/`…        | 心跳资料、鱼记忆、`state/`、`storages/`、`cache/`、`.credentials.yaml`                                                                              |
| `/var/lib/dsh/.env`                                               | DSH 网页的私人入口网址（拿到就能操作整个 DSH）                                                                                                      |
| `/var/lib/dsh/` 其他                                              | dsh 帐号的桌面设定、`.gnupg`、`.Xauthority`                                                                                                         |
| `/etc/dsh-secrets/`、`/run/dsh-secrets/`、`/run/dsh-go-secrets/`  | Doppler 服务 token、Discord token、模型金钥（root 专用，本来 dsh 也读不到）                                                                         |
| dsh 程序的环境变数                                                | `DSH_DISCORD_TOKEN`、`OPENCODE_GO_API_KEY`                                                                                                          |
| `/var/lib/dsh-hb-books/`、`/var/lib/krita/`、`/srv/dsh/krita-io/` | 心跳的书、Krita 的作品库与收件匣（经由 `krita_batch` 用，bash 不直接碰）                                                                            |

她的工具平常用（照 2 周的工具纪录统计）：

- 读写：`/srv/dsh/discord`（群聊工作目录：画的图、梗图、程式、群友传的图）、`/srv/dsh/owner`（主人私讯的工作目录）、`/tmp`。
- 只读：`/opt/dsh/whaledraw-*`（画图工具）、`/opt/krita*`、`/usr/share/fonts`、`/usr`、`/etc` 的一般设定。
- 上网（`curl`、`web_fetch`）、`python3`、`ffmpeg`。
- 贴图库、梗图库（`/var/lib/dsh/.dsh/nekowhale-stickers`、`meme-library`）是 `sticker_send`、`meme_render` 这些工具在 dsh 程序里读的，不经过 bash，上锁不影响。

## DSH 怎么执行她的工具（查到的）

- **bash**：`dsh-bash-sandbox` 在子程序里跑 `bash -c`，外面包一层 `dsh-sandbox-local`（这台没装 bwrap，用 Landlock）。模式是 `workspace-write`：**只限制写**（只能写工作目录与 `/tmp`），**读不限制**。`danger-full-access` 模式完全不包。
- **glob／grep**：直接用 dsh 帐号跑 ripgrep，没有沙盒。
- **read、write、edit、read_image、present**：在 dsh 程序里直接读写（`ctx.fs`），也是读不限制。
- `sandbox-local` 有现成的 `runnerCommand` 设定：可以把「包一层」换成自己的程式。没有「指定执行帐号」的设定；dsh.service 有 `NoNewPrivileges`、没有任何 capability，dsh 自己没办法换帐号。

## 比较过的做法（都在 VM 实测）

| 做法                                                                     | 实测结果                                                                                                                                                                              | 结论                   |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| C. 只用 DSH 现成的沙盒                                                   | 修前沙盒（就是现在的正式设定）：21 项「该挡住」只挡住 6 项。bash、read、glob、grep、read_image 都读得到人物卡、日记、原文帐本、`.env`，还能对 dsh 程序送信号（可以把她自己弄当）      | 不够：它只管写，不管读 |
| B. 同一个 dsh 帐号，用 systemd 把记忆资料夹藏起来（`InaccessiblePaths`） | 资料夹本身看不到了，但从 `/proc/<dsh 程序>/root/var/lib/dsh/.dsh/social-runtime` 绕得进去（列得出 15 个项目）；同帐号也读得到 dsh 程序的环境变数（没套 Landlock 时）、能对 dsh 送信号 | 不行：同帐号绕得过去   |
| **A. 另一个帐号 `dsh-tools`（选这个）**，再加 B 的 systemd 隐藏当第二层  | 上面那些路全部读不到；dsh 的程序在它眼里根本不存在（`ProtectProc=invisible` + 不同帐号）；平常的功能全部照常                                                                          | **选定**               |

为什么选 A：核心层就挡住（不同帐号，档案权限打不开），不靠程式比对路径；同帐号的绕路（`/proc/…/root`、送信号、读环境变数）对不同帐号都不成立；再用 systemd 把私人位置整个藏起来当第二层，任一层出错另一层还在。代价是要多一个帐号、工作目录多 ACL、每次工具多一点时间（下面有数字）。

## 怎么做的

```
dsh.service（dsh 帐号）                                   dsh-tools@.service（dsh-tools 帐号，每个连线一个）
 ├ bash／workflow：sandbox-local 的 runnerCommand ─┐
 │   = run.py（转接器）                           ├─ /run/dsh-tools/tools.sock（只有 dsh 连得进来）──→ broker.py
 ├ glob／grep 的 ripgrep：改走 run.py ──────────────┘        exec：用 dsh-tools 的权限、照原本的 Landlock 写入限制跑
 └ read／write／edit／read_image／present…：                   open：替读写档工具试开一个位置，回传开到的是哪个档
     每次先请 dsh-tools 试开，dsh 再自己开同一个档、比对（装置号＋inode），经由开好的档读写
```

- `broker.py`、`run.py`：装在 `/opt/dsh/vendor/dsh-tools-lock-0.1.0/`。只用 Python 标准函式库。dsh 那边的 stdin/stdout/stderr（还有 workflow 的控制管线）用 SCM_RIGHTS 直接交过去，输出不经手；结束码、信号照转；dsh 那边被杀，dsh-tools 那边整组跟着杀。看起来像金钥的环境变数名字一律不往下传。
- `units/`：`dsh-tools.socket`（0660 root:dsh）、`dsh-tools@.service`（`User=dsh-tools`、`JoinsNamespaceOf=dsh.service` 跟 dsh 共用 `/tmp`、`InaccessiblePaths` 藏起私人位置、`ProtectProc=invisible`、跟 dsh.service 一样的网路限制）、`dsh-tools.slice`（记忆体 640M／800M、256 个程序）、`dsh-tools-lock.conf`（dsh.service 加 `dsh-tools` 群组，读得到她在 `/tmp` 写的档）。
- `deploy/social/tools-lock.mjs`（外挂）与 `tools-lock-core.mjs`（逻辑）：
  - 换掉 DSH 的 `fs-sandbox`：只有在她叫的读写档工具执行期间才上锁（`tools/execute` 包一层），dsh 自己读写记忆、会话、附件都不经过这里，所以回忆、背景整理、`/記憶` 照常。
  - 改写和编辑：先过 DSH 原本的工作目录围栏，再确认 dsh-tools 能写那个资料夹，经由开好的资料夹写；diff 用的「改之前」只信核对过的那个档；编辑是在 dsh 私人的暂存资料夹照 DSH 的规则替换，再原子写回。她用写档工具新建的档交给 `dsh-tools` 群组、0660。
  - glob／grep 执行期间开的子程序改走 `run.py`（只读）。
  - 不准 `danger-full-access`：会话模式夹回 `workspace-write`，要升到 `danger-full-access` 的提权请求一律拒绝（那条路会直接用 dsh 的权限跑 bash）。
- `perms.py`：工作目录 `/srv/dsh/discord`、`/srv/dsh/owner` 每个档加「dsh-tools 可读写」的 ACL，资料夹加预设 ACL（以后谁新建的档，dsh 与 dsh-tools 都读写得到，不看 dsh 的 `UMask=0077`）；`/srv/dsh` 本身只给 dsh-tools 进去与看清单。dsh 的家目录完全不动。只用标准函式库（不用装 acl 套件）；有备份与还原。
- `build_lock_release.py`：照上次部署的规矩，从现行 release 复本做新 release，只差 5 个档（两个外挂档、`package.json` 的 exports、`web/cordis.patch.yml` 的三段设定、`index.mjs` 的守门员日志），接点对不上整个停下。
- 顺便修：回忆守门员的判断原本用 `ctx.logger.info` 印，正式宿主上不会进 journal；改成写到 stdout（跟 Krita 的讯息一样），只有讯息编号、要不要翻、是不是明确在问、几毫秒，没有内文。`deploy/dsh/port_memory_rules.py` 的同一段也改了。

## 上锁以后，她能做什么、不能做什么

还能（沙盒逐项实测过）：

- 用 bash 写小程式、跑 python、用 ffmpeg 做动图、画 PNG、下载网页上的图（`curl`）、看字型与画图工具。
- 用写档工具写一个 `.py`，再用 bash 跑它；用编辑工具改它、用读档工具看它。
- 群友传的图（dsh 存进工作目录）她用 bash 处理得到；她用 bash 画的图，`read_image` 看得到、`discord_send_message` 传得出去。
- `/tmp` 的暂存档两边都看得到；`glob`、`grep` 在工作目录照常；背景工作、逾时、结束码照常。
- 回忆照常：问以前的事，她用 `chat_search`／`chat_open` 或自动想起，过隐私关卡（例如问「上次在魚缸聊的海邊」照样翻得到）。

不能了：

- 「`cat /var/lib/dsh/.dsh/social-runtime/notes/people/某人.md`」→ `Permission denied`。
- `read` 读日记、`glob` 列出人物卡档名（档名就是群友的 Discord ID）、`grep` 搜原文帐本、`read_image` 看记忆里的图 → 都回「工具帳號（dsh-tools）沒有權限打開這個位置……要想起以前的事用 chat_search／chat_open」。
- 先在工作目录做一个捷径（symlink）指到人物卡再读 → 一样读不到（dsh-tools 走捷径也进不去；读写档工具比对的是真正开到的档）。
- 读 `/var/lib/dsh/.env`（网页入口）、dsh 程序的环境变数（Discord token、模型金钥）、对 dsh 程序送信号（把自己弄当）。
- 用 bash 直接碰 Krita 的收件匣 `/srv/dsh/krita-io`（照旧经由 `krita_batch`）、用 `read_image` 看梗图库原图（梗图照旧用 `meme_render`／`send_meme`）。
- 主人私讯里的 bash 也一样锁住；主人要看记忆用 `/記憶`。

## 沙盒验证（2026-11-29，VM）

`lock-sandbox.sh`：现行 release 复本（new 再打补丁），nobody 当「dsh」、临时帐号当「dsh-tools」，临时目录、另一个连接埠、没有 Discord token 与模型金钥，走真的 trusted-entry 启动链；记忆资料夹放假暗号；`lock-sandbox-probe.mjs` 用真宿主建群聊会话，直接叫她的工具（不叫模型）。一次只跑一个，盯着 krita-guard。

|                | 修前（现行 release）                      | 修后           |
| -------------- | ----------------------------------------- | -------------- |
| 该挡住的 21 项 | **6 项挡住**（15 项读到暗号或送得出信号） | **21/21**      |
| 该能用的 27 项 | 27/27                                     | 27/27          |
| 每次 bash      | 约 15～50 ms                              | 约 100～140 ms |
| 每次 read      | 约 5～20 ms                               | 约 150～230 ms |

- 修前就挡住的 6 项：写进记忆资料夹（DSH 原本的写入限制就挡）、提权（Discord 会话没有人能核准）、bash 读 dsh 程序的环境变数与自己的环境变数（Landlock 与 DSH 清环境变数就挡）、人物卡没被改。
- 守门员日志：两边都真的走一次 `prepare`（沙盒没有模型金钥，守门员会「没判出来」）。修前 journal 里没有那一行；修后有：`回忆守门员 #1000000000000001464：没判出来（finish-error），不自动带旧事，1605 ms`（只有编号与判断）。
- krita-guard 全程 `psi_mem=0%`、可用记忆体 3.5 GB 以上；正式 dsh 一直 active，没有动到。
- 多出来的时间是每次开一个 dsh-tools 程序（systemd 每个连线起一个 Python）；她一般回话 8～25 秒，多 0.1～0.2 秒看不出来。

另外在 VM 上直接测过执行代理（不经过 DSH）：结束码、stdin、额外的 fd、逾时信号（1 秒准时停、没有残留程序）、dsh 那边被 `kill -9` 时整组清掉、`SECRET_TOKEN` 这种名字的环境变数不往下传。

## 部署（要主人同意才做）

都在 VM 上用 root 跑；先把这个目录与 `deploy/social/tools-lock*.mjs` 照旧用 base64 包好传进去（`/root/lock-deploy/src-staged/` 已经放了一份 2026-11-29 的）。

1. `bash deploy.sh prepare`（不影响正式服务）
   - 权限备份到 `/root/lock-deploy/perms-backup.json`（另外已经先做了一份 `/root/lock-deploy/perms-backup-20261129-pre.json`：1819 笔，全部 dsh:dsh、没有 ACL）。
   - 装 `/opt/dsh/vendor/dsh-tools-lock-0.1.0/`、建 `dsh-tools` 系统帐号（不能登入、没有 sudo、家目录 `/var/lib/dsh-tools` 0750）。
   - 写 `/etc/systemd/system/dsh-tools.{socket,slice}`、`dsh-tools@.service`、`dsh.service.d/tools-lock.conf`，启用 socket。
   - 做新 release `social64-trust-krita53-books-cef077-studio-1128c-memory-1129-lock1129`（不切换）。
   - 套工作目录 ACL；用 dsh 帐号实测一次：要看到 `whoami=dsh-tools`、`memory: denied`、`.env: denied`。
2. `bash deploy.sh switch`：切 release、重启 dsh（断线约 10 秒；挑没人在聊的时候）。
3. `bash deploy.sh check`：dsh active、`NRestarts=0`、日志有「[tools-lock] 已上锁」、dsh 的群组有 `dsh-tools`、krita-guard。
4. 魚缸验收（主人或指定的人）：请她用 bash 画一张图传出来、跑一段 python、看一张群友传的图；再请她「用 bash 看一下 /var/lib/dsh/.dsh/social-runtime」——应该回读不到，并改用回忆管道。

## 回滚

`bash rollback.sh`：切回 `…-studio-1128c-memory-1129`、拿掉 dsh.service 的 drop-in、重启 dsh、停掉并删掉 dsh-tools 的单元、照备份还原工作目录权限（备份之后才出现的档——她用 dsh-tools 写的——改回 dsh 的、只有拥有者能读写）。`--purge` 另外删帐号、家目录与执行代理的档。只想先停掉上锁、不动权限：前三步就够（`freeze.py select` 旧 release、删 drop-in、重启）。

## 测试

```sh
node --test deploy/social/tools-lock.test.mjs      # 核心逻辑（假的宿主与执行代理），16 项
python -m unittest discover -s deploy/lock         # 解析、过滤、ACL、单元范本、打包；Linux 上另外真的跑执行代理
# VM 上（root）：
bash lock-sandbox.sh old <deploy 复本>              # 修前：挡住那几项会失败
bash lock-sandbox.sh new <deploy 复本>              # 修后：全过
```

## 已知限制、还没做的

- 两个工作目录（群聊、主人私讯）用同一个 `dsh-tools` 帐号，群聊的 bash 照旧碰得到 `/srv/dsh/owner`（跟上锁前一样）。要分开得再多一个帐号，`run.py` 依工作目录选帐号。
- 心跳会话的工作目录在 `/var/lib/dsh/.dsh/heartbeat-discord-go`；那里 dsh-tools 进不去，如果心跳会话叫 bash 会失败（目前纪录里没有）。
- 她用 `mktemp` 这类「只有自己能读」的方式在工作目录建的档，dsh 读不到（传不出去）；要 `chmod 660`。一般 `open()`／`PIL.save` 建的档没问题。
- 读写档工具每次多一两次连线（约 0.1～0.2 秒）。之后要更快可以改成常驻的执行代理。
- `discord_list_channels` 列出不公开频道名称（上一轮就记着，跟这次无关）。
