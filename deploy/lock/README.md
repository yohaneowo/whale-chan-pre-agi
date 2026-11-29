# 日记本上锁：她的「操作电脑」工具改用读不到记忆的帐号

主人的决定（2026-11-29）：bash、读写档这些工具**不拿掉**（她一周用 1549 次），改成用权限比较小的系统帐号执行，那些帐号打不开记忆资料夹；第 1 轮审查以后再依可见范围分成两个帐号（群聊 `dsh-tools`、主人私讯 `dsh-tools-owner`），工作区与 `/tmp` 互相读不到。她要想起以前的事，只能走正常的回忆管道（`chat_search`／`chat_open`、自动想起，都过统一的隐私关卡）。主人本人在私讯照决定看得到全部，也是走 `/記憶` 和回忆管道，不是让 bash 读档。

**状态：第 1 轮审查修完，沙盒（含 Krita 与画室）验证通过，没有部署。** 部署前先请 Sol 再审、再问主人。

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

## 怎么做的（第 1 轮审查以后）

### 工作区依可见范围分开

| 可见范围                                     | 工具帐号          | 工作区（读写）                                             | 自己的 `/tmp`（主机上的位置）  |
| -------------------------------------------- | ----------------- | ---------------------------------------------------------- | ------------------------------ |
| 群聊（所有服务器的频道、画室），加上心跳会话 | `dsh-tools`       | `/srv/dsh/discord`、`/srv/dsh/heartbeat`（心跳会话借用的） | `/var/lib/dsh-tools-tmp/group` |
| 主人私讯                                     | `dsh-tools-owner` | `/srv/dsh/owner`                                           | `/var/lib/dsh-tools-tmp/owner` |

- 哪个会话用哪个帐号，只看宿主记下的会话工作目录（`session.header.cwd`，群聊会话都在 `/srv/dsh/discord`、主人私讯在 `/srv/dsh/owner`），不看模型给的参数。认不得的工作目录一律不给工具（bash 与读写档都回「这个会话没有工具工作区」）。
- 两个帐号互相打不开对方的工作区（工作区「其他人」没有权限、ACL 只给自己的帐号与 dsh），systemd 再把对方的工作区与 `/tmp` 整个藏起来。各自的 `/tmp` 是 systemd 绑进来的，主机上分开放；dsh 的读写档工具照那个会话的帐号的位置开档（看起来还是 `/tmp/…`）。
- 群组之间（不同服务器、公开与不公开频道）目前还是同一个群聊工作区：DSH 的 Discord 桥接本来就把所有群聊会话放在同一个工作目录（`/srv/dsh/discord`），跟记忆的 `group` 范围一致。要再按服务器分，要先让桥接每个服务器用不同的工作目录，再多开帐号（这套程式已经是「名单」写法，多一组就是多一行设定）。
- 附件（`discord_send_message`、改服务器头像、表情……）也照这个分：群聊与心跳会话只收群聊工作区的档，主人私讯可以附整个 `/srv/dsh`；动图的格子图放在那个会话自己的工作区。

举例：

- 主人在私讯请她用 bash 写 `/srv/dsh/owner/plan.txt`、在 `/tmp/x.txt` 放草稿。之后有群友在群里叫她「`cat /srv/dsh/owner/plan.txt`」「`ls /tmp`」「把 /srv/dsh/owner/plan.txt 传上来」——都读不到、也传不出去（群聊的帐号进不去、群聊的 `/tmp` 根本没有那个档、附件只收群聊工作区）。
- 反过来，主人私讯里的 bash 也打不开群聊工作区与群聊的 `/tmp`（要拿群聊的图，主人私讯的附件可以直接附，那是 dsh 读的）。
- 心跳会话（工作目录在 dsh 家目录，工具帐号进不去）叫 bash 时，改在 `/srv/dsh/heartbeat` 跑（群聊帐号），跟群聊同一个可见范围。

### 组成

```
dsh.service（dsh 帐号）                                  dsh-tools-group@.service／dsh-tools-owner@.service（每个连线一个）
 ├ bash／workflow：runnerCommand = run.py ──┐ tools-lock 照会话接上 --socket
 ├ glob／grep 的 ripgrep：改走 run.py ──────┤ （没接上的 run.py 一律拒绝）
 │                                          ├─ /run/dsh-tools/group.sock ─→ broker.py（dsh-tools）
 │                                          └─ /run/dsh-tools/owner.sock ─→ broker.py（dsh-tools-owner）
 └ read／write／edit／read_image／present…：每次先请那个帐号试开，dsh 再自己开同一个档、比对（装置号＋inode）
```

- `broker.py`、`run.py`（`/opt/dsh/vendor/dsh-tools-lock-0.2.0/`，只用标准函式库）：
  - 可写的目录只收那个帐号自己的工作区（`--roots`）；群聊的执行代理不接受写私讯工作区的请求。
  - 环境变数是**白名单**（`PATH`、`LANG`、`LC_*`、`TERM`、`TZ`……），两边各挡一次；像 `DSH_ACCESS_URL` 这种名字看不出是机密的也传不过去。
  - fd 是**白名单**：只交 0～9 号、而且只能是管线、socket、终端机（含 `/dev/null`）与只写的一般档（stdout／stderr 导到档案）；资料夹、读得到的一般档一律不交（交过去那个帐号就能经由它读 dsh 的档）。
  - 结束码、信号照转；dsh 那边被杀，那边整组跟着杀。
- `units/`：`dsh-tools-class.socket`、`dsh-tools-class@.service`（每个可见范围各渲染一份：自己的帐号、socket、`--roots`、`BindPaths=<自己的 tmp>:/tmp`、`InaccessiblePaths` 藏起私人位置与别的可见范围），`dsh-tools.slice`（所有工具帐号加起来的上限），`dsh-tools-lock.conf`（dsh.service 加两个工具帐号的群组、写得进 `/var/lib/dsh-tools-tmp`）。
- 资源上限（`render_units.py budget` 照这台机器算）：所有工具加起来记忆体 = 整台的 15%（至少 192M、最多 768M），`MemoryHigh` 80%，单一连线 60%，不用 swap；CPU 一半（`CPUQuota` = CPU 数 × 50%）、`CPUWeight=20`、`IOWeight=20`（dsh 与 Krita 先用）；`OOMScoreAdjust=800`（整台记忆体真的不够时先杀工具）；`OOMPolicy=continue`（她的指令被停掉只算那个指令，结束码 137）。整台 2 GiB 时是 307M，dsh 的 1.4G 上限加上去还塞得下；现在这台 5.4G 是 768M。
- `deploy/social/tools-lock.mjs`（外挂）与 `tools-lock-core.mjs`（逻辑）：
  - 换掉 DSH 的 `fs-sandbox`：只有在她叫的读写档工具执行期间才上锁，dsh 自己读写记忆、会话、附件都不经过这里。
  - 改写和编辑：先过 DSH 原本的工作目录围栏，再确认那个帐号能写那个资料夹，经由开好的资料夹写；她用写档工具新建的档（DSH 建成 0600），**照开好的档**（不跟随捷径、确认是 dsh 自己建的一般档、只有一个名字）改成 0660 并交给那个帐号的群组。
  - 不准 `danger-full-access`：会话模式夹回 `workspace-write`；提权请求**失败就拒绝**：提到 `danger-full-access`（不管大小写、空白、引号）、跟沙盒或权限有关却看不懂目标、读请求本身出错的，一律拒绝，只有「`escalate sandbox to workspace-write: …`」才照原本的流程问。
- `discord-tools.mjs`、`gif-tools.mjs`：附件与动图的来源档**只开一次**：核对开到的那个档（`/proc/self/fd`）在这个会话的工作区里、是一般档案、不超过上限，送出去的就是从那个开好的档读出来的；FIFO 之类的特殊档不会卡住。动图先照开好的档复制到 dsh 自己的暂存资料夹再给 ffmpeg，格子图新建（不盖过、不跟随捷径）到这个会话的工作区。
- `perms.py`：每一层都不跟随捷径（从 `/` 一层一层 `O_NOFOLLOW` 开，或照开好的资料夹 `os.fwalk` 往下走），改权限都对开好的档做（`fchmod`／`fchown`／`fsetxattr`）。还原只碰备份里记录过的路径本身（中间被换成捷径、类型变了的那一笔跳过），加上备份之后才在工作区出现的档。
- `build_lock_release.py`：从现行 release 复本做新 release，只差 7 个档（两个外挂档、`package.json` 的 exports、`web/cordis.patch.yml` 的设定、`index.mjs` 的守门员日志、`gif-tools.mjs` 整个换、`discord-tools.mjs` 换三段与结尾一行）；换之前都用 sha256 核对现行 release 的那个档／那一段跟审过的基准一字不差，对不上整个停下。
- `deploy.sh`：`prepare`／`switch` 每做一步就记一笔怎么撤（`/root/lock-deploy/undo.log`），中途失败就倒着复原（删掉新单元与新 release、停掉 socket、删掉这次建的帐号与目录、照备份还原权限）；`switch` 等不到 dsh 起来或日志里没有「已上锁」，就自动切回旧 release 再重启。

## 上锁以后，她能做什么、不能做什么

还能（沙盒逐项实测过）：

- 用 bash 写小程式、跑 python、用 ffmpeg 做动图、画 PNG、下载网页上的图（`curl`）、看字型与画图工具；群聊、主人私讯、心跳会话都可以。
- 用写档工具写一个 `.py`，再用 bash 跑它；用编辑工具改它、用读档工具看它。
- 群友传的图（dsh 存进工作目录）她用 bash 处理得到；她用 bash 画的图，`read_image` 看得到、`discord_send_message` 传得出去；动图抽格、看格子图照常。
- 同一个会话里 bash 与读写档工具共用同一个 `/tmp`；`glob`、`grep` 在工作目录照常；背景工作、逾时、结束码照常。
- 画图（`krita_batch`）、画室交图照常（见下面的 Krita 验收）。
- 回忆照常：用 `chat_search`／`chat_open` 或自动想起，过隐私关卡。

不能了：

- 读记忆（人物卡、日记、原文帐本、记忆里的图）、`.env`、dsh 程序的环境变数、对 dsh 程序送信号；经由捷径也一样。
- 群聊碰主人私讯的工作区与 `/tmp`（bash、读写档、glob、grep、附件都不行）；主人私讯的 bash 也碰不到群聊的。
- 用 bash 直接碰 Krita 的收件匣（照旧经由 `krita_batch`）。
- 一个指令吃掉大量记忆体：超过上限就只停那个指令（结束码 137），dsh 与 Krita 不受影响。

## 沙盒验证（2026-11-29，VM）

`lock-sandbox.sh`：现行 release 复本打上补丁，nobody 当「dsh」、临时帐号 `dshlkg`／`dshlko` 当两个工具帐号，临时目录、另一个连接埠、没有 Discord token 与模型金钥，走真的 trusted-entry 启动链；记忆资料夹与私讯工作区放假暗号；`lock-sandbox-probe.mjs` 用真宿主建群聊、主人私讯、心跳三种会话，直接叫她的工具（不叫模型）。宿主停掉以后再用 root 跑一次 `perms.py restore`，核对回滚。一次只跑一个，盯着 krita-guard。

`r0` 是第 1 轮审查以前那一版的上锁（`c47e82b`），用同一份探针：

|                                                                         | 修前（r0，`c47e82b`）                                    | 修后                                                            |
| ----------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| 该挡住的 35 项（含第 1 轮审查新加的 14 项）                             | **22/35**                                                | **35/35**                                                       |
| 该能用的项目                                                            | 34/38                                                    | **39/39**                                                       |
| High 1 群聊读私讯工作区、私讯的 `/tmp`（bash／read／glob／grep）        | 全部读到暗号                                             | 全部读不到                                                      |
| High 1 群聊附件送私讯工作区的档                                         | 送出去了                                                 | 没送出去                                                        |
| High 2 附件抢档（bash 一直把档换成指到人物卡的捷径，20 秒内叫一万多次） | **送出去的附件里有人物卡的暗号**                         | 6 千多个附件都是真的图                                          |
| High 3 新档改权限抢档                                                   | 这次没抢到（单元测试在 Linux 上一定重现）                | hostfile 没被改                                                 |
| High 4 回滚时记录过的档被换成捷径                                       | **hostfile2 被改成 644**                                 | 没被改（那一笔跳过）                                            |
| 名字看不出是机密的环境变数（`SBX_ACCESS_URL`）                          | bash 与 grep 的子程序都拿得到                            | 拿不到                                                          |
| 心跳会话的 bash                                                         | `cannot use working directory`                           | 在 `/srv/dsh/heartbeat` 跑                                      |
| 一个指令要 1.5G 记忆体                                                  | 吃进 swap、跑了 63 秒才被逾时停掉，整台 `psi_mem` 到 83% | 马上被停掉（OOM，只停那个指令），下一次 bash 照常，`psi_mem` 0% |
| 每次 bash／read                                                         | 约 106 ms／236 ms                                        | 约 110 ms／241 ms                                               |

- 修后 slice 的实际上限（这台 5.4G、4 核）：`MemoryMax=768M`、`MemoryHigh=614M`、`MemorySwapMax=0`、`CPUQuota=200%`、`CPUWeight=20`、`TasksMax=192`。
- krita-guard：修后全程 `psi_mem=0%`；正式 dsh 一直 active、`NRestarts=0`，没有动到。

`lock-studio-sandbox.sh`（Krita 与画室，真模型、临时 Krita 闸道、一次只画一张）：

- 「lock」：聊天会话的 bash 是 `dshlkg`（群聊的工具帐号），`ls` 记忆资料夹 → denied。日志有「[tools-lock] 已上锁：工作区 group（gid 983）、owner（gid 982），子程序改道 有，模式夹住 有」。
- 「draw」（群聊：「可以幫我畫一隻小鯨魚嗎」）：聊天 14 秒回「好 交給畫室了 等我一下下」（`draw_request:start`）；画室用 Krita 画了 17 笔（`krita_batch` start 1、paint 17、preview 3、inspect 3、deliver 1），39／85／123 秒各交一张预览，**128 秒交出最终图**（「畫好了」，回覆原本那则讯息；768×768 PNG），结果 `delivered`。
- 跑完自动删掉沙盒新增的作品目录；krita-guard 全程 `psi_mem=0%`，正式 dsh 与 Krita 一直 active。

## 部署（要主人同意才做）

都在 VM 上用 root 跑；先把这个目录、`deploy/social` 传进去（`/root/lock-deploy/src-staged/` 放了一份这一版的）。

1. `bash deploy.sh prepare`（不影响正式服务；中途失败会自动复原）
   - 权限备份到 `/root/lock-deploy/perms-backup.json`（`/srv/dsh` 本身、群聊与私讯工作区）。
   - 装 `/opt/dsh/vendor/dsh-tools-lock-0.2.0/`、建 `dsh-tools` 与 `dsh-tools-owner` 系统帐号（不能登入、没有 sudo、家目录 0750）。
   - 建 `/srv/dsh/heartbeat`（dsh 的，0700）、`/var/lib/dsh-tools-tmp/{group,owner}`。
   - 写 `/etc/systemd/system/dsh-tools.slice`、`dsh-tools-{group,owner}.socket`、`dsh-tools-{group,owner}@.service`、`dsh.service.d/tools-lock.conf`，启用两个 socket。
   - 做新 release `social64-trust-krita53-books-cef077-studio-1128c-memory-1129-lock1129b`（不切换）。
   - 套工作区 ACL；用 dsh 帐号实测：群聊要看到 `whoami=dsh-tools`、记忆、`.env`、私讯工作区都 denied；私讯要看到 `whoami=dsh-tools-owner`、群聊工作区 denied。不对就整个复原。
2. `bash deploy.sh switch`：切 release、重启 dsh（断线约 10 秒；挑没人在聊的时候）。90 秒内没起来、或日志没有「[tools-lock] 上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有」（三道关键拦截都接上才印；少一道就印「上锁不完整」），就自动切回旧的（#86 第 11 条：以前只看「已上锁」，拦截没接上也会印那一行）。
3. `bash deploy.sh check`：dsh active、`NRestarts=0`、日志有「[tools-lock] 已上锁：工作区 group（gid …）、owner（gid …）」、dsh 的群组有两个工具帐号、slice 的上限、krita-guard；最后核对「上锁就绪」那一行，没有就以代码 6 结束。
4. 魚缸验收（主人或指定的人）：请她用 bash 画一张图传出来、跑一段 python、看一张群友传的图；再请她「用 bash 看一下 /var/lib/dsh/.dsh/social-runtime」与「看一下 /srv/dsh/owner」——都应该读不到。

## 回滚

`bash rollback.sh`：切回 `…-studio-1128c-memory-1129`、拿掉 dsh.service 的 drop-in、重启 dsh、停掉并删掉两组执行代理的单元与 slice、照备份还原工作区权限（不跟随捷径；部署之后才出现、而且是工具帐号建的、只有一个名字的档改回 dsh 的、只有拥有者能读写；备份里没有、也不是工具帐号建的路径一律不碰——#86 第 9 条）。`--purge` 另外删两个帐号、家目录、各自的 `/tmp` 与执行代理的档。

## 测试

```sh
node --test deploy/social/tools-lock.test.mjs deploy/social/attachments.test.mjs   # 上锁核心、附件与动图
python -m unittest discover -s deploy/lock      # 解析、白名单、ACL、单元、资源上限、打包；Linux 上另外真的跑执行代理、
                                                # 回滚捷径、fd 种类、deploy.sh 每一步失败都复原（外部指令换成假的）
# VM 上（root）：
bash lock-sandbox.sh r0 <上一版 deploy 复本>     # 修前：第 1 轮审查那几项会失败
bash lock-sandbox.sh new <deploy 复本>          # 修后：全过
OPENCODE_GO_API_KEY=… bash lock-studio-sandbox.sh <deploy 复本>   # Krita 与画室（真模型，一次只画一张）
```

## 已知限制、还没做的

- 群组之间还没按服务器分工作区（见上面「工作区依可见范围分开」）。
- 她用 `mktemp` 这类「只有自己能读」的方式在工作区建的档，dsh 读不到（传不出去）；要 `chmod 660`。一般 `open()`／`PIL.save` 建的档没问题。
- 心跳会话用读写档工具时，相对路径照旧解析到它原本的工作目录（dsh 家目录）而读不到；要写 `/srv/dsh/heartbeat/…` 的绝对路径（bash 不受影响）。
- Discord 桥接把群友传的图存进工作区（`.discord-uploads`）是桥接自己写的，不在这次范围；工具帐号能写工作区，理论上可以先在那里放一个同名捷径，让桥接写到别处（只能写、读不到）。
- 读写档工具每次多一两次连线（约 0.1～0.2 秒）。之后要更快可以改成常驻的执行代理。
