# 执行生命周期验收（C17）

> 基线提交：`<由主代理填写最终 commit>`。当前 HEAD 是 `c49a97b`（C14 已提交）。工作树中尚未提交的是 C17 文档（含 `docs/ops.md`）/README、`tests/docker-acceptance.mjs` 和本次 finish receipt 加固（`src/storage/service.ts`、`tests/storage/authority-finish.test.ts`）。下面的测试结果对应这份工作树。
> 协议说明见 [`execution-lifecycle-v1.2.md`](execution-lifecycle-v1.2.md)。机器可读结果见 [`acceptance/execution-lifecycle-2026-11-24.json`](acceptance/execution-lifecycle-2026-11-24.json)。

## 1. 结论摘要

| 项目 | 结果 |
| --- | --- |
| `npm test` | **674 tests / 666 pass / 0 fail / 8 skipped**，duration 23257.7236ms（一次代表性运行） |
| `npm run build` | **通过**：tsc + vite v6.4.3，46 modules，built in 682ms |
| 定向生命周期文件 | **157 tests / 151 pass / 0 fail / 6 skipped**，duration 3323.0243ms（一次代表性运行） |
| 80 场景映射 | 80 pass（其中 17 条无同名编号、按真实断言标为间接覆盖），0 pending，0 skip |
| 真实 Docker | **pending**：本机 Docker daemon 不可用；`docker info` 连接 `npipe:////./pipe/dockerDesktopLinuxEngine` 失败 |
| Linux wrapper 集成 | **skip**：Windows 上 6 个 Linux 集成测试按平台跳过；WSL 只有停止的 `docker-desktop`、无 node，不能替代 Linux 验收。该状态与 80 场景、`npm test` 的 8 个 skip 分开统计 |
| 真实模型配对（D08） | **pending**：按任务约束没有可用模型凭据，未发起模型调用，不填数字 |

## 2. 环境

- OS：Windows 10.0.26200 x64，Git Bash；Node v24.12.0；npm 11.6.2；git 2.52.0.windows.1。
- 工作目录：`D:\coding\RioNextCTF`。
- Docker：`docker info` 退出码 1（client 29.4.0），报 `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; check if the path is correct and if the daemon is running: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.` 当前不可用，未运行 `tests/docker-acceptance.mjs`。
- WSL：`wsl -l -v` 只有 `docker-desktop`，状态 `Stopped`；在该发行版里 `node` 不存在，`docker info` 退出码 1。没有可用于运行 Linux wrapper 测试的 WSL 用户发行版。
- 模型：未做真实 provider 调用；`tests/p1/live-gateway.test.ts` 的 live 用例按环境跳过。

## 3. 九个复核探针

| 探针 | 要回答的问题 | 结果 | 证据 |
| --- | --- | --- | --- |
| P1 身份唯一性 | Run/fence/generation/invocation/finish receipt 是否都只有一个权威身份，旧身份不能复活 | pass | `tests/storage/lease-fencing.test.ts`、`worker-fence.test.ts`、`authority-finish.test.ts`、`tests/gateway/invocation-resolution.test.ts` |
| P2 时限权威 | 过期判断是否读数据库当前 deadline；心跳只延长；远期 timer 是否钳制 | pass | `authority-finish.test.ts` DL-3、`lease-fencing.test.ts` L07/L08/L15/L16、`cancel-chain.test.ts` EN04c/P1 30-day、`semaphore.test.ts` S17 |
| P3 统一终结 | 状态、预算、锁、operation、事件是否只走一次短事务；迟到结果是否只归档 | pass | `invocation-resolution.test.ts` IV01–IV20、`transaction-fault-drill.test.ts` 两个 drill |
| P4 预算阶段 | phase 迁移、守恒、overrun、legacy_review 是否按证据且不自动重算 | pass | `invocation-resolution.test.ts` IV05–IV19、`migration-v7.test.ts`、`lifecycle-audit.test.ts` |
| P5 Authority | worker/controller/recovery/archival/system 是否各有明确要求和拒绝路径 | pass | `authority-finish.test.ts` DL-1–DL-4/AU、`worker-fence.test.ts` L09/L10 |
| P6 两阶段 finish | 接收是否持久 receipt；应用是否只由 recovery/controller 用 receipt 身份执行；后继/停放是否只归档 | pass | `authority-finish.test.ts` AU-1–AU-6/AU08/AU10–AU13/P2-2/P2-4/P2-5/P2-6/P2-7 |
| P7 Kali 证据 | 终结是否只信容器内完整 end；查询/取消是否在身份、探测、返回码上 fail-closed | pass（受控 Docker fake）；真实 Docker pending | `tests/kali/execution-evidence.test.ts` KP01–KP14；`wrapper-linux.test.ts` 6 条 skip |
| P8 配置与限流 | 是否进程内只解析一次、共享同一结果、共享真实信号量；非法配置是否拒绝启动 | pass | `tests/contract/entry-config.test.ts` EN09/EN10、`runtime-config.test.ts` U01–U12、`provider-capacity.test.ts` EN07 |
| P9 故障/审计/回滚 | 事务中途失败是否整体回滚；审计是否只读；v6→v7 回滚演练是否通过 | pass（回滚是源码级，不是二进制级） | `transaction-fault-drill.test.ts`、`lifecycle-audit.test.ts` VR02–VR04、`tests/cli/audit.test.ts`、`rollback-drill.test.ts` VR08 |

## 4. 状态口径

- **pass**：存在同名编号测试且通过。
- **pass（间接）**：测试标题没有同名编号；行为由表中列出的真实测试和断言覆盖。它不等于“存在一个叫 DL05 的测试”。
- **pending**：没有真实断言，或需要真实 Docker/真实凭据。
- **skip**：测试存在但本机按条件跳过；skip 永远不算 pass。测试级 skip 单列在第 6 节。

## 5. 80 场景映射

### 5.1 DL01–DL14：写入 Authority 与身份围栏

> 仓库只有 `DL-1`–`DL-4` 四个显式编号；DL05–DL14 是本验收定义的协议面，按真实测试间接覆盖。

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| DL01 | 被接管的 worker 不能写 checkpoint、world、业务实体或 finalization 状态 | `tests/storage/authority-finish.test.ts::DL-1: a superseded worker cannot write checkpoints, world, business or finalization state`；13 个写入口全部抛 `lease_lost`/`stale_fence`；带 reason 的 system 路径仍可用 | pass |
| DL02 | `controller_generation = NULL` 永远不是合法 worker | 同文件 `DL-2: a null controller generation is never a valid worker generation`；`saveCheckpoint`/`saveWorld`/`recordObservation` 均抛 `lease_lost` | pass |
| DL03 | 数据库 deadline 已过时，恢复标记之前就拒绝写入 | 同文件 `DL-3: an expired deadline rejects worker writes before recovery marks the run`；checkpoint/world/primaryStop/finalization 全部 `lease_lost` | pass |
| DL04 | 非 env ToolGateway 也要检查 run 状态、generation 和 lock | 同文件 `DL-4: the non-env ToolGateway path checks run state, generation and lock`；接管后 `controller_lost`，`lease_expired` run 返回 `run_not_live` | pass |
| DL05 | 模型发送必须检查 campaign/run/fence/generation/lock | `tests/storage/worker-fence.test.ts::L09`：接管后 model `stopReason=error`、`sends=0`；`authority-finish.test.ts::P2-8`：NULL generation 时 provider 从未调用 | pass（间接） |
| DL06 | DispatchGate/env 发送必须检查 cancel epoch、run 状态、fence、deadline、generation、env admission | `worker-fence.test.ts::P1-02`：run deadline 过期且状态仍 running 时 `dispatch` 返回 `lease_expired`、`sendCount=0`；`L09`：接管后 env tool `controller_lost`、`sendCount=0` | pass（间接） |
| DL07 | 旧 fence 的 finish 必须拒绝 | `tests/fault/protocol.test.ts::F19 stale fence finish is rejected`；outcome 不是 resolved；`authority-finish.test.ts::P2-2`：伪造 fence 抛 `stale_fence`/`lease_lost` | pass（间接） |
| DL08 | 接管后旧 generation 不能 heartbeat、claim、renew | `tests/storage/lease-fencing.test.ts::L03`、`L04`、`L05`、`L06`；旧 generation 更新数 0，generation 单调递增，旧 release 不影响继任锁 | pass（间接） |
| DL09 | 过期 Run 不能复活；`deadline == now` 过期；旧 heartbeat 不缩短新 deadline | `lease-fencing.test.ts::L07/L08`、`L15`、`L16`；过期 heartbeat 不复活，`now == deadline` 全路径过期，`MAX` 只延长 | pass（间接） |
| DL10 | pre-v6 的 NULL generation 在模型、env、业务写入上都无效 | `authority-finish.test.ts::DL-2`、`P2-8`；`lease-fencing.test.ts::L19`：pre-v6 run 不是任何当前 Controller 的合法 worker | pass（间接） |
| DL11 | 旧 Run 的 finish 不能改后继 Step/slot | `worker-fence.test.ts::L11`：旧 `finishRun` `applied=false`，后继 `active_run_id` 不变；`P1-02`：接管后旧 fence 的 finish 不生效 | pass（间接） |
| DL12 | finish 接收必须证明 worker authority；重放也要证明 | `authority-finish.test.ts::P2-2`：伪造 fence 或失权 worker 重放同一 payload 被拒；`AU-4`：只有同 canonical payload 是 duplicate | pass（间接） |
| DL13 | 所有 worker 业务写入口都拒绝失权 lease | `worker-fence.test.ts::L10`：observation/fact/finding/step/batch/checkpoint/finish 七个入口表驱动全部抛错；无 lease 的受信控制面写入仍可 | pass（间接） |
| DL14 | 非 worker 的可信来源不能匿名写入，必须给 reason | `authority-finish.test.ts::DL-1`：system 写入缺 reason 抛 `authority_reason_required`；有 reason 的 system 写入成功 | pass（间接） |

### 5.2 AU01–AU14：两阶段 finish

> 仓库有 `AU-1`–`AU-6` 和 `AU08`、`AU10`–`AU13` 的显式编号；AU07/AU09/AU14 没有同名测试标题，按下表间接覆盖。AU08 与 AU10–AU13 是本次补的 fail-closed 回归。

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| AU01 | 接收后崩溃、应用前崩溃，恢复恰好应用一次 | `tests/storage/authority-finish.test.ts::AU-1`；receipt 含 submission/owner/fence/generation/hash/accepted_seq；第二次 recovery 返回 0，事件数和 Step revision 不变 | pass |
| AU02 | 已被标 `lease_expired` 的 stranded receipt 仍能恢复 | 同文件 `AU-2`；`recoverPendingFinishes` 返回 1，run 完成，Step 从 takeover park 修复，第二次返回 0 | pass |
| AU03 | 有后继 Run 时旧 receipt 只归档 | 同文件 `AU-3`；`archived=true`，后继 Step 仍 running 且 `active_run_id` 是 B，无 `run.finished`，有 `run.finish_archived` | pass |
| AU04 | 重复接收幂等；不同内容冲突；续租不改变 duplicate | 同文件 `AU-4`；续租后同 payload `duplicate=true`、`conflict=false`；不同内容 `conflict=true` 且不覆盖已存 payload | pass |
| AU05 | 接收在租约内、settle 前租约过期，engine 仍应用 receipt | 同文件 `AU-5`；`engine.runWorker` 在 deadline 过后仍把 run 标 finished/blocked | pass |
| AU06 | 接管前接收的 receipt，接管后应用幂等 | 同文件 `AU-6`；第一次 `applied=true`，第二次 `applied=false`/`already_finished`，recovery 返回 0 | pass |
| AU07 | 伪造 fence 或失权 worker 不能重放已接收 payload | 同文件 `P2-2`；重放抛 `stale_fence`/`lease_lost`，原 payload 不被替换，run 仍 running | pass（间接） |
| AU08 | 损坏 receipt（非对象、fence 非法、payload hash 缺失、submission 缺失）必须 fail-closed，不降级 legacy | `tests/storage/authority-finish.test.ts::AU08: corrupt receipt shapes fail closed without a legacy fallback`；5 种形状分别返回 `finish_receipt_corrupt`，run 仍 running，拒绝事件恰好一次，重复 recovery 返回 0 | pass |
| AU09 | 应用只允许 recovery/controller；legacy payload 只由显式 recovery 消费 | 同文件 `P2-4`；system/worker/undefined 都抛 `finish_apply_authority`；recovery 对无 receipt 返回 `legacy_payload_requires_legacy_recovery`；恢复 sweep 才应用 | pass（间接） |
| AU10 | receipt 的 fence 与 run 行不一致时必须拒绝并记录 | 同文件 `AU10: receipt fence mismatch fails closed and is rejected once`；`receipt_fence_mismatch`，run 保持 running，拒绝事件一次，重复 recovery 不追加 | pass |
| AU11 | receipt 的 controller generation 为 null 或与 run 不一致时必须拒绝 | 同文件 `AU11: receipt controller generation null or mismatched fails closed`；receipt null 和 run generation null 都返回 `receipt_generation_missing`，数字不一致返回 `receipt_generation_mismatch` | pass |
| AU12 | receipt 的 owner 为空或与 run 不一致时必须拒绝 | 同文件 `AU12: receipt owner empty or mismatched fails closed`；receipt/run owner 空白 -> `receipt_owner_missing`，非空不一致 -> `receipt_owner_mismatch` | pass |
| AU13 | receipt 的 submission_id 或 payload_hash 与 run 行不一致时必须拒绝 | 同文件 `AU13: receipt submission id or payload hash mismatch fails closed`；receipt/row submission 不一致 -> `receipt_submission_mismatch`；hash 不一致 -> `receipt_payload_hash_mismatch` | pass |
| AU14 | `recovery_pending` 保守停放只归档；Decide 旧结论也只归档 | 同文件 `P2-6`：Step 仍 deferred/recovery_pending、无 `run.finished`、有 `run.finish_archived`；`P2-7`：Decide 后继存在时 archived，后继 decide lock 不动 | pass（间接） |

### 5.3 IV01–IV20：Invocation 统一终结与预算

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| IV01 | prepare+reserve 原子；预算拒绝或 ledger 失败不留行/entry/event | `tests/gateway/invocation-resolution.test.ts::IV01`；invocations=0、entries=0、account 不变、prepared 事件 0；UNIQUE 失败也不留行 | pass |
| IV02 | 成功 prepare+reserve 写 canonical key、phase、per-resource details | 同文件 `IV02`；phase/state 为 reserved/prepared，entry key `inv:inv_ok:reserve`，details 记录 before/after | pass |
| IV03 | 真实 deferred 返回只在 transport 回答后结算一次 | 同文件 `IV03`；发送前 running/reserved；release 后 completed/settled、spent=1、final=1 | pass |
| IV04 | reconcile 后迟到的 throw 只归档 | 同文件 `IV04`；state 保持 reconciled、spent=1、liability=0、error 含 `late_archive`、final=1 | pass |
| IV05 | completed 先、unknown 后，旧 unknown 不回滚终态 | 同文件 `IV05`；仍 reconciled/settled、spent=1、liability=0、final=1 | pass |
| IV06 | unknown 先、completed 后，责任只关闭一次 | 同文件 `IV06`；先 uncertain/liability，后 reconciled/reconciled，spent=1、liability=0、final=1 | pass |
| IV07 | failed 先、completed 后，冲突归档不覆盖 | 同文件 `IV07`；保持 failed_known，error 含 `effect:possible` 和 `late_archive`，无二次结算 | pass |
| IV08 | transport failure 后扣预留但 actual usage 不写未知值 | 同文件 `IV08`；state failed_known、actual_tokens=0、spent_tokens=16、liability=0、final 是 reconcile | pass |
| IV09 | provider 无 usage 时按预留估计结算一次 | 同文件 `IV09`；completed、actual_tokens=16、spent=16、reserved=0、final=1 | pass |
| IV10 | orphan reconcile 与迟到成功只扣一次 | 同文件 `IV10`；spent 仍 16、actual_tokens=0、error 含 `late_archive` | pass |
| IV11 | 十次恢复同一 unknown 只保留一个 liability 和一次 reserve 迁移 | 同文件 `IV11`；liability=1、reserved=0、spent=0、liability entry=1、final=0，事件去重 | pass |
| IV12 | 完成后的重复正常回调只归档 | 同文件 `IV12`；sendFailed 返回 already_settled，state/phase 不变，spent=1、final=1、late_archive | pass |
| IV13 | CAS 后预算失败回滚状态并 park 到 review | 同文件 `IV13`；commit false/budget_conflict，state/revision 回滚，phase=legacy_review，spent=0，final=0 | pass |
| IV14 | calls/tokens/cost 在 reserve→settle 全程守恒，details 正确 | 同文件 `IV14`；三类资源都满足 free+reserved+liability+spent=total，overrun=0，final details 有 before/after | pass |
| IV15 | actual 超过预留记录 overrun，不夹紧预留 | 同文件 `IV15`；spent=5、free=0、overrun=3，之后 `canAdmit=false` | pass |
| IV16 | 未关闭预留阻塞普通收口并点名 invocation | 同文件 `IV16`；`budgetResponsibilities.open` 含该 id，completion 返回 `unclosed_budget:<id>` | pass |
| IV17 | legacy_review 不自动转换并阻塞收口 | 同文件 `IV17`；settle 返回 `legacy_review`，phase 保留、spent=0、final=0，completion 返回 `legacy_review:<id>` | pass |
| IV18 | 恢复释放 prepared 后，复活 Run 不能发送 | 同文件 `IV18`；排队中 reserved；恢复后 failed_known/spent=16；伪造 live run/lock 后 pre-send CAS 仍拒绝，innerCalls=0，permit 释放 | pass |
| IV19 | unknown 后的可信 usage 只结 liability，不动 Step；重复 usage 不再扣 | 同文件 `IV19`；phase reconciled、state 仍 uncertain、actual_tokens=37、Step status/revision 不变；第二次返回 not_liability | pass |
| IV20 | 终结 observer 的 DB 失败被隔离，permit 仍释放 | 同文件 `IV20`；关闭 DB 后 stream 完成，sem.active=0，lastError 含 `settle_ok_failed` | pass |

### 5.4 KP01–KP14：Kali 执行证据与取消确认

> 这些是受控 Docker fake 的决策表测试，全部通过；真实 Docker 不在本表冒充通过。

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| KP01 | 容器缺失且无 end 为 unknown；宿主 ended/无身份旧记录都不强 | `tests/kali/execution-evidence.test.ts::KP01`；query/background 都 unknown，cancel 不是 already_done | pass |
| KP02 | 探测失败/空/抛出为 unknown，不确认取消；旧 confirmed 被清 | 同文件 `KP02`；query unknown；cancel unknown，signalLog=0，cancel_confirmed=false，terminal 字段被清 | pass |
| KP03 | 容器名复用为 unknown，不探测不发信号 | 同文件 `KP03`；reason 含 `name_reused`；probe 数不增，signalLog=0 | pass |
| KP04 | PID 复用为 unknown，不发信号 | 同文件 `KP04`；reason 含 `pid_reused`；cancel unknown，signalLog=0，cancel_confirmed 不是 true | pass |
| KP05 | TERM 不够升级 KILL；只有可靠 dead 才确认；取消不写 end | 同文件 `KP05`；signal 顺序 TERM,KILL；cancel_confirmed=true，start 仍 started，end.json 不存在 | pass |
| KP06 | 杀宿主 CLI 不结束记录；容器后续 end 仍可 completed | 同文件 `KP06`；宿主 abort 后 `.json` 仍 started、无 end；补写强 end 后 query completed；intent 含 generation/fence/container_id | pass |
| KP07 | 前台启动崩溃且无容器记录为 unknown | 同文件 `KP07`；无 end；wrapper v2 含 start/end/tmp/timeout watchdog；query unknown | pass |
| KP08 | 后台 wrapper 崩溃且无记录为 unknown；collectBackground 不造 end | 同文件 `KP08`；无 start/end，collect 后 `.json` 仍 started，query unknown | pass |
| KP09 | 半写/并发记录被忽略，只有完整 end 是证据 | 同文件 `KP09`；截断 end 读为 null；8 个并发原子写后留下完整 winner；完整 end 后 completed | pass |
| KP10 | 泛化 send throw 不缓存 failed 证据 | 同文件 `KP10`；sendAsync 拒绝，`.json` 仍 started，query unknown 而非 failed | pass |
| KP11 | 共享容器查询共享名，不派生 per-campaign 名 | 同文件 `KP11`；running 的 evidenceRef 指向 start.json；调用包含共享名，未触达 per-campaign 名 | pass |
| KP12 | 只有浏览器 receipt、无执行记录仍 unknown | 同文件 `KP12`；code-0 browser receipt 后 query unknown | pass |
| KP13 | 可信 end 优先于 liveness 和容器状态 | 同文件 `KP13`；completed 容器上 code=7 end 返回 failed/effect possible，probeCalls=0 | pass |
| KP14 | 无记录取消只做有界探测，不确认不能证明的事 | 同文件 `KP14`；cancel unknown，probeCalls=1，signalLog=0，cancel_confirmed 不是 true，无 end | pass |

### 5.5 EN01–EN10：取消链、入口与限流

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| EN01 | worker signal 在排队中 abort 时离队并按 never-sent 释放预留 | `tests/gateway/cancel-chain.test.ts::EN01`；provider 0 次、queued=0、active=0、reserved=0、spent=0、invocation failed_known | pass |
| EN02 | 已 abort 的 Engine signal 在 Worker.start 处理，不建 agent/send/listener | 同文件 `EN02`；outcome cancelled、modelSends=0、已 abort signal 上 listener=0、reserved=0 | pass |
| EN03 | grant 与 await-resume 取消同轮，释放已授予 permit 和预留 | 同文件 `EN03`；stopReason error/queue_aborted，provider 0 次，active=0，reserved/spent=0 | pass |
| EN04 | 已发送 stream 保持槽位到真实终止；provider 收到取消 signal；unknown usage 按预留 | 同文件 `EN04`、`EN04b`、`EN04c`；abort 后 provider signal aborted、slot 仍 1；真实结束才释放并结算；unknown usage spent=16；call/campaign deadline 原因分别是 call_timeout/campaign_deadline | pass |
| EN05 | 重复 abort/close 幂等，完成调用不残留 signal listener | 同文件 `EN05`；重复 abort/close 不重复动作；getEventListeners 归零 | pass |
| EN06 | 终结 observer 的 DB 失败被包含，槽位释放，仍可恢复 | 同文件 `EN06`；DB 故障后 active=0，invocation 保持可恢复 | pass |
| EN07 | contest 两 slot × 两 worker、limit=1 时 provider 在途恒为 1 | `tests/contest/provider-capacity.test.ts::EN07`；in-flight=1，排队可见 | pass |
| EN08 | Web 入口 workers=2、host limit=2 时 execute 片段真实重叠 | `tests/web/entry-overlap.test.ts::EN08`；两个 execute fragment 的时间区间重叠 | pass |
| EN09 | 每个宿主入口只解析一次、进程内共享同一结果、共享 limiter；只有 instance_id 变化 | `tests/contract/entry-config.test.ts::EN09` 两个用例；runtime object 不可变，control/slot 共享 semaphore，改 runtime.json 不影响当前进程，status limit 来自真实 limiter | pass |
| EN10 | 无 runtime.json 时使用持久默认值，重启一致 | 同文件 `EN10`；默认 1/8；写 runtime.json 后新 host 读到 2/4 | pass |

### 5.6 VR01–VR08：审计与回滚

| ID | 场景 | 真实测试与关键断言 | 状态 |
| --- | --- | --- | --- |
| VR01 | 审计输出结构化报告且不改账 | `tests/cli/audit.test.ts::CLI audit emits structured JSON and never writes the ledger`；`read_only=true`，JSON/文本两次前后 write-side 表快照完全相等 | pass（间接） |
| VR02 | 冲突终态、state/phase/operation/lock 矛盾、缺来源/缺 finish/缺容器身份都报告；v6 只读审计 | `tests/gateway/lifecycle-audit.test.ts::VR02` 两个用例；issue code 和 `legacy_review`；v6 审计后 schema 仍 6，未加 v7 列 | pass |
| VR03 | 负桶和守恒方程被报告 | 同文件 `VR03`；calls/tokens/cost 负桶、conservation.ok=false；快照前后不变 | pass |
| VR04 | 逐调用未决责任与战役账户对账 | 同文件 `VR04`；invocation_reserved 与 account_reserved 相等；人为少 1 后 delta=-1 并报 `budget_aggregate_mismatch`，快照不变 | pass |
| VR05 | 缺失 finish receipt、finish requested/submitted 区分、缺 execution identity 被报告 | `lifecycle-audit.test.ts::VR02` 中的 `run_finish_submitted_without_receipt`、`run_finish_requested_without_receipt`、`invocation_missing_execution_handle`；`P1: an active local tool without a handle is info; an external effect stays an error` | pass（间接） |
| VR06 | legacy 冲突/歧义、非法或缺失 review marker 不被掩盖 | 同文件两个 P2 用例和 `P2: legacy_review bucket ambiguity is separated from a certain aggregate mismatch`；invalid marker 报 error，底层 conflict 仍报，ambiguous 与 certain delta 分开 | pass（间接） |
| VR07 | CLI 在 v6 库上只读、空/损坏库给出可操作错误 | `tests/cli/audit.test.ts::CLI audit works on a v6 database without running the v7 migration` 和 `CLI audit wraps empty/corrupt databases in actionable errors`；v6 后仍 6/无 budget_phase；`audit_database_unreadable`/`audit_database_missing` | pass（间接） |
| VR08 | v6→v7 回滚演练；旧 v6 Store 拒绝写 v7 库 | `tests/storage/rollback-drill.test.ts::VR08` 两个用例；升级后 workers=1 仍单次结算，fresh/upgraded 列形状一致；旧 Store 报 `schema_too_new` 且不写业务数据 | pass |

## 6. 测试级 skip 与 pending

### 6.1 本机 skip 的 8 个测试（Linux wrapper 的 6 条合并为一行）

| 测试 | 文件 | 跳过原因 |
| --- | --- | --- |
| `symlink inputs are refused` | `tests/domain/input-manifest.test.ts` | 本机不允许创建 symlink（Windows 权限） |
| 6 个 `Linux integration:` 测试（前后台 wrapper、watchdog、TERM/KILL、pgid、start/end 写失败） | `tests/kali/wrapper-linux.test.ts` | `process.platform !== "linux"`；WSL 只有停止的 `docker-desktop` 且无 node |
| `Q09 live ModelGateway settle is skipped unless RIONEXT_LIVE_PROVIDER=1` | `tests/p1/live-gateway.test.ts` | 没有启用真实 provider 凭据/环境 |

### 6.2 未完成项与待复核

AU08/AU10–AU13 的 fail-closed 分支已由 `tests/storage/authority-finish.test.ts` 的新测试覆盖，不再列为未完成。

1. **真实 Docker 镜像与容器接管验收（pending）**：本机 Docker daemon 不可用，未运行 `tests/docker-acceptance.mjs`。因此 D03/D03x/D04/D05 的真实容器结果、镜像 digest、keeper 未触碰都不能声称通过。历史 `docs/acceptance/docker-2026-10-15.json` 属于旧工作树，不作为本次结果。`tests/docker-acceptance.mjs` 的 D05 已按 C14 语义改为读取 `.cancel.json`、校验 `phase=cancelled`/`cancel_requested`/`execution_id`/v2 `container_id`/`cancel_confirmed`，显式区分 query error，并断言无伪造 `.end.json` 且取消后 `queryExecution` 仍为 unknown；只做了 `node --check`，没有执行。
2. **真实 Docker 下的 C14 证据/取消（pending）**：`execution-evidence.test.ts` 是受控 fake；真实容器里的 wrapper start/end、pid/pgid、TERM→KILL、宿主 CLI 被杀后的后续 end 都还没有在真实 daemon 上复核。
3. **Linux wrapper 集成（skip）**：Windows 只跑受控 fake；WSL 只有停止的 `docker-desktop` 且无 node，不能用 WSL 代替。真实 `sh`/`setsid`/`timeout` 行为未在本机执行。这个 skip 与 80 场景状态、`npm test` 的 8 个 skip 分开记录。
4. **真实模型配对 D08（pending）**：没有可用模型凭据，未发起模型调用；`docs/multiworker-benchmark.md` 只保留可复跑方法和指标，不填数字。
5. **Kali 正常零退出但缺 end 记录（有测试，设计取舍待 k3 复核）**：`KaliEffectAdapter.execPending` 对正常 `code == 0` 且 stderr 无 docker client 错误的发送结果直接判为非 pending，不读强 end 记录；查询/恢复路径则要求 end。`tests/kali/execution-evidence.test.ts::C14-P1-1` 的 `p11d` 已覆盖该快捷路径（`normal.pending=false`），所以这不是“没有测试”，而是需要 k3 判断该兼容取舍是否可接受。
6. **DL05–DL14 / AU07,AU09,AU14 / VR01,VR05–VR07 的同名编号缺失**：这 17 条没有同名测试标题，行为由真实测试覆盖，本表标“pass（间接）”。若验收要求“编号一一对应”，这些不能算直接通过；它们没有 pending。

## 7. 真实测试输出

以下计数和时长来自一次代表性运行；时长不是基准统计。

命令：`npm test`（HEAD `c49a97b` + 本次 finish receipt 加固的未提交改动）

```
ℹ tests 674
ℹ suites 0
ℹ pass 666
ℹ fail 0
ℹ cancelled 0
ℹ skipped 8
ℹ todo 0
ℹ duration_ms 23257.7236
```

命令：`node --test dist/tests/gateway/invocation-resolution.test.js dist/tests/gateway/cancel-chain.test.js dist/tests/gateway/lifecycle-audit.test.js dist/tests/storage/authority-finish.test.js dist/tests/storage/rollback-drill.test.js dist/tests/kali/execution-evidence.test.js dist/tests/kali/exec-record.test.js dist/tests/kali/isolation.test.js dist/tests/kali/wrapper-linux.test.js`

```
ℹ tests 157
ℹ suites 0
ℹ pass 151
ℹ fail 0
ℹ cancelled 0
ℹ skipped 6
ℹ todo 0
ℹ duration_ms 3323.0243
```

命令：`npm run build`

```
> tsc -p tsconfig.json && vite build web
vite v6.4.3 building for production...
✓ 46 modules transformed.
dist/index.html                 0.40 kB
dist/assets/index-BI6YGd3R.css  11.41 kB
dist/assets/index-BIEP2i-x.js  233.38 kB
✓ built in 682ms
```

9 个关联文件（6 个 C14 文件 + `src/provider/transform.ts` + `src/storage/service.ts` + `tests/storage/authority-finish.test.ts`）的 sha256 记录在 JSON 的 `commit.working_tree_sha256_at_capture`；其中后两个是本次 receipt 加固的未提交文件。

## 8. 复跑

```bash
npm test
npm run build

# 需要真实 Docker daemon 和本地 rionext-kali:rolling 镜像
node tests/docker-acceptance.mjs

# 需要 Linux + Node；Windows 上这 6 条会 skip
node --test dist/tests/kali/wrapper-linux.test.js

# 需要真实 provider 凭据；当前未运行
RIONEXT_LIVE_PROVIDER=1 node --test dist/tests/p1/live-gateway.test.js
```
