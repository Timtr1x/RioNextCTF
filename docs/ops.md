# RioNext 操作指南

RioNext 是本地 Decide/Execute 控制器。Decide 串行规划，Execute 一次认领一个 step，Kali 工具跑在战役容器里。状态在 SQLite 和产物目录，不在模型会话里。改源码不会热加载正在跑的 Node 进程。同一战役不要开第二个 Engine。

默认数据目录是仓库下的 `.rionext/`（可用 `--data-dir` 或 `RIONEXT_DATA` 改）。密钥只放 `.rionext/provider-secrets.json`，不要提交。

Windows 用仓库里的 `.\rionext.cmd`。Linux/macOS 用 `./rionext` 或 `npx rionext`。下面命令以 Windows 为例。命令一览：`.\rionext.cmd ?`，`.\rionext.cmd ? provider`，`.\rionext.cmd ? kali`。

需要 Node >= 22.19.0。先 `npm install`，再 `npx tsc -p tsconfig.json`，CLI 读的是 `dist/`。

## 能力组合与验收（2026-10 起）

工具准入按任务能力而不是题型：有附件/挑战记录 → `ctf` 工具集合；scope 有 http(s) 入口或合法 challenge.web_url → 再加 `web` 集合。UI 战役详情和 /api/triage 都显示解析出的能力。分类（kind）只决定推荐阅读哪个 skill。

验收语义：`require_independent_verify` 决定根目标是否要人工/平台验收（CTF 默认要）；`require_confirmed_findings` 和 `coverage_policy.require_complete` 控制发现与覆盖门槛，缺省时 assessment 严格、goal_seeking 宽松。Finding 确认只走 verify step 的显式 verification_result；覆盖结论只走 assessment finish 的显式 coverage_result。详见 docs/cairn-alignment.md 与 README「验收策略与完成语义」。

## 一次健康检查

```
.\rionext.cmd health
.\rionext.cmd kali status
```

`health` 看 Docker 和 Kali master 镜像在不在。`kali status` 会打印 `rionext-kali:rolling` / `:master` 和 keeper 容器。

## Kali 镜像（只建一次）

战役容器从 master clone，取消战役时 `docker rm` 克隆，**不要** `docker rmi` master。镜像大约 12.9GB，坏了再重建。

第一次：

```
.\rionext.cmd kali pull
.\rionext.cmd kali build
.\rionext.cmd kali protect
.\rionext.cmd kali smoke
```

`protect` 钉住 keeper，防止 `docker system prune -a` 把 master 清掉。entrypoint 脚本改了不必重建镜像，host 会把 `docker/kali/entrypoint.sh` bind-mount 进克隆。

## 接入模型

密钥进 `.rionext/provider-secrets.json`，不进 git，CLI 也不会打印。网页 `provider ui` 是可选的本地页，和 CLI 同一套 catalog。

```
.\rionext.cmd provider add --name "OpenCode Go" --protocol OPENAI_CHAT_COMPLETIONS --base-url https://opencode.ai/zen/go/v1/chat/completions --api-key <KEY>
.\rionext.cmd provider model add --provider prv_... --name deepseek-v4-flash --context 1000000 --max-output 51200
.\rionext.cmd provider test --provider prv_... --model deepseek-v4-flash
.\rionext.cmd provider slots --solver mdl_...
.\rionext.cmd provider key --provider prv_... --api-key <NEW_KEY>
.\rionext.cmd provider show prv_...
.\rionext.cmd provider list
.\rionext.cmd provider help
```

换 key 用 `provider key`，不用再 add 一家。`provider set --provider prv_... --api-key ...` 也能改名、协议、地址。`provider rm` 删供应商、模型和 key。`slots --solver` 指定主求解。空槽回落到 solver。`.\rionext.cmd provider ui --port 7780` 仍可用，不是另一套系统。

OpenCode Go（`opencode.ai`）请求会自动带 `x-opencode-session`（战役用 campaign_id，探测用 provider id）和 `User-Agent: rionext/0.1.0`。其他供应商不加这个头。

战役 spec 里的 `model_policy.provider` 用 `prv_...` id，`model` 用模型名。`thinking_level` 默认 `high`。流式超时默认 600 秒。

## 战役 spec

合成环境示例：`profiles/demo-lab.json`（scripted，不打网）。Kali 实靶把 `execution_profile` 设成 `kali`，`scope.assets` 写主机名和入口 URL，`tool_allowlist` 带上 `kali_run` / `kali_write` / `playwright`。

最低要有：

- `campaign_id`，`schema_version: 1`
- `mode`: `goal_seeking` 或 `assessment`
- `root_goal.statement` 和 `success_predicate_ref`（找 flag 用 `flag_recovered`）
- `budget`：至少 `max_calls` / `max_tokens` / `max_cost_micro` 之一。省略键时默认 3000 calls、120_000_000 tokens
- `model_policy`、`scope.assets`、`tool_allowlist`

实靶资产必须能过出口白名单。主机名和 `http://host/` 都写上。容器 iptables 按解析出的 IP 放行。

## 开跑

实靶找 flag，一条命令就行，不用先写 spec。模型用 catalog 里的 solver 槽：

```
.\rionext.cmd run --url http://cd60aefe0490ac8ad594d643.http-ctf2.dasctf.com/
.\rionext.cmd http://cd60aefe0490ac8ad594d643.http-ctf2.dasctf.com/
```

会生成 Kali `goal_seeking` 战役：入口 URL 进 scope，成功条件 `flag_recovered`，thinking `max`。同一 URL 再跑会接着已有 id。`--id` 可改战役名。`--url` 和 `--spec` 不能一起用。没有可用模型时先 `provider slots --solver mdl_...`。

仍可用文件：

```
.\rionext.cmd run --spec path\to\spec.json --progress-ms 60000
```

已存在同 id 就接着跑。`--progress-ms` 默认 5 分钟打一次预算和最近调用，`0` 关掉，`--json` 不打进度。`--max-cycles` 默认 1000（控制器循环，不是模型调用）。单个 Execute 片段默认 72 轮模型、144 次工具；`--max-execute-turns` / `--max-tool-calls` 可改。到上限还没 `finish_step` 才进 Finalize。

只创建不跑：`.\rionext.cmd create --url ...` 或 `--spec ...`。恢复：`.\rionext.cmd start <id>`。

同一 `campaign_id` 不要再开一个 `start`/`run`。控制器锁会拒绝，硬开第二个进程会抢库。

改完 TypeScript 必须重新 `npx tsc -p tsconfig.json` 再 `start`。正在跑的进程用的还是旧 `dist`。

## 工作台 UI（ui 服务器）

`.\rionext.cmd ui --port 7780` 拉起的不是只读面板：UI 里 start 的战役作为该进程内的异步 Engine 任务在跑，和 CLI 用同一套 `controller_locks`。因此：

- **同一战役勿双 start。** ui 进程内在跑的战役，CLI 再 `start` 会被锁拒（`controller_lock_held`，报错里带 owner）；反过来也一样。ui 自己重复 start 返回 409 `already_running`。
- **ui 进程重启 = 控制器崩溃恢复。** 重启后首个 `start`/`resume` 走 `recoverStaleRuns`：过期租约被接管，跑到一半的 Execute 片段标 `uncertain`，先 `reconcile` 再续跑。UI 详情页时间线上 uncertain 的 bar 点了就能 reconcile。
- **关 ui 不会清战场。** 进程退出不 cancel 战役；战役容器还在，控制面锁（默认 `run_lease_ms` = 2 分钟，心跳 20 秒续租）到期前别的进程接不走，要么回 ui 里 pause/cancel，要么等租约过期。
- **上传暂存在数据目录。** 向导传的附件放 `.rionext/uploads/<id>/`，triage 只做确定性判定（magic bytes / ELF / ZIP 清单），不执行样本。删除战役不会清 uploads，自己删目录即可。
- **Kali 长操作是子进程任务。** 基础设施页的 pull/build/protect/smoke 在 ui 里 spawn 子 CLI 跑（不阻塞事件循环），日志在任务卡片里轮询；同一时刻同类操作防重入。
- **health 有 3 秒缓存。** 顶栏 chip 每 5 秒打一次 `/api/health`，docker inspect 最坏会卡几秒，缓存是为了不拖慢整页。
- **备份恢复走 API 也行。** 设置页 backup 默认落到 `.rionext/backups/backup-<时间戳>`；restore 会覆盖当前数据目录，按钮带二次确认，等价 `rionext restore --from ...`。

`provider ui` 旧命令不受影响，仍是那个只管 catalog 的本地页。

## 未闭合预算、legacy_review 与 blocked 战役

自动收口遇到永久 blocker（`legacy_review`、`unclosed_budget`、未解决的 `uncertain` invocation）时不再每轮 `closing -> active` 空转，而是把战役 park 成 `blocked`，写 blocked 报告，并保持 `admission_open=0`。被 park 的战役不会继续接新工作；先做受审计裁决，再 `resume`。

```
.\rionext.cmd status <id>
.\rionext.cmd invocations <id>
.\rionext.cmd reconcile <id> --invocation <inv_id>
.\rionext.cmd reconcile <id> --invocation <inv_id> --verdict confirmed_completed \
    --actual-calls 1 --actual-tokens 37 --actual-cost-micro 0 \
    --basis "provider response id + transcript line 18"
.\rionext.cmd reconcile <id> --invocation <inv_id> --verdict confirmed_not_sent \
    --actual-calls 1 --actual-tokens 0 --actual-cost-micro 0 \
    --basis "container registry has no execution record; run fenced"
.\rionext.cmd resume <id>
.\rionext.cmd start <id>
```

规则：

- `--basis` 必填，是这次预算裁决的证据；空 basis 会被拒绝。
- `--verdict` 用于处置 invocation。`confirmed_completed` 按 actual 结算并走向 `reconciled`；`confirmed_not_sent` 释放未消费责任；`acknowledged_unknown` 只记录预算裁决，invocation 仍保持 `uncertain`，因此仍会阻止普通收口。
- 终态但预算仍开着（例如 `completed + reserved`、`failed_known + liability`）或 `legacy_review` 必须给显式 actual。`confirmed_completed` / `confirmed_not_sent` 的预算裁决也必须给全 `--actual-calls`、`--actual-tokens`、`--actual-cost-micro` 三个；缺失不会被当成 0，而是直接报 `adjudication_actual_invalid`。`acknowledged_unknown` 可以只给 verdict/basis，预算保持原状。
- `legacy_review` 只接受这条受审计路径。行里还有未消费的 reserve/liability 桶时会按 actual 结算该桶；如果 reserve 和 liability 同时有余额、或桶余额不足，会保持 `legacy_review` 并返回明确错误，不会 recorded-only 放行。
- 历史冲突已含终态 entry 且对应桶已耗尽时，裁决只记录 actor/basis/actual 和冲突快照（`account_effect=recorded_only`），不二次动账；原 `settle:`/`reconcile:` entry 保留。
- Web 同一接口：`POST /api/campaigns/:id/reconcile` 接收 `verdict`、`note`、`basis`、`actual_calls`、`actual_tokens`、`actual_cost_micro`。只有裁决真正提交成功时响应 `adjudicated:true`；被拒绝或保持 legacy 时返回具体 `budget_action` 错误。

## 旧账审计（只读）

先看账，再决定是否裁决。`audit` 默认只报告，不改账，也不自动修 legacy_review：

```
.\rionext.cmd audit <id>
.\rionext.cmd audit <id> --json
```

输出是同一份结构化报告：`campaign_id`、`schema_version`、`read_only:true`、`read_only_scope`、`summary`（含 `finish_requested_without_receipt_count` / `finish_submitted_without_receipt_count`）、`budget.resources`（total/free/reserved/liability/spent/overrun、负数、守恒、unmetered 残留桶）、`budget.aggregate`（确定差额与 legacy 歧义差额分开）、`invocations`、`issues` 和 `limitations`。`ok` 只表示没有 error 级发现；脚本应同时检查 `summary` 和 `issues[].code`。

审计覆盖：

- 同一 invocation 的 reserve/liability/settle/reconcile 记录是否互相冲突（例如 `settle:` 与 `reconcile:` 同时存在）。
- invocation state、stored/derived `budget_phase`、`operations`、`resource_locks` 是否矛盾。
- `total/free/reserved/liability/spent/overrun` 是否有负数；有上限的资源必须满足 `free + reserved + liability + spent = total + overrun`；unmetered 资源检查残留的 reserved/liability 桶。
- 逐调用未决预留/责任之和是否等于 `budget_accounts` 的 reserved/liability。legacy_review 的桶位置无法从旧记录证明，报告把可由 legacy 解释的部分放在 `ambiguous_delta_*`/`ambiguous_delta_total`（`budget_aggregate_ambiguous`），只有无法解释的部分才落在 `certain_delta_*`/`certain_delta_total` 并报 `budget_aggregate_mismatch`。
- 缺来源的旧 ledger entry（无 `details_json`/`source`）；finish 的 requested/submitted 状态与缺失 acceptance receipt；缺 pre-send `execution_handle` 的旧工具调用/容器操作。活跃的 pure/read/workspace 本地工具没有 handle 只报 info，不当作外部执行身份缺失。
- `legacy_review` 未决项、缺失或损坏的 review marker、已裁决但 `account_effect=recorded_only` 的记录。

只读边界：

- CLI 用 SQLite `readOnly:true` 打开数据库，不构造 Engine，不跑迁移，不写 budget/account/invocation/operation/lock/run/event 任何业务表。这里的“只读”是业务表保证，不是物理零写：SQLite 仍可能创建/更新 WAL 的 `-wal`/`-shm` 侧文件，所以数据目录需要可写；只读介质请用离线副本。
- 空库、损坏库、非 RioNext 库会返回 `audit_database_unreadable`；不存在的库返回 `audit_database_missing`，并提示检查 `--data-dir` 或改用离线副本。
- 数据库还是 v6 时也能审计：报告把缺的 v7 列当作默认值，按旧 ledger key 推导 phase，并给出 `schema_legacy_read_only`。需要正式迁移时再跑任意会打开库的现有命令。
- `audit` 不查询 Docker/provider，也不把缺证据当成“未发送”；外部效果仍可能不可知。

后处理限制（报告里固定列出）：

- `legacy_review` 只能通过 `reconcile --verdict ... --basis ...` 的受审计路径退出；`audit` 不会把它改成 settled/reconciled。
- review marker 的 `resolved_phase`、`source`、`account_effect`、`actor`、`basis` 任一缺失或损坏时报 `review_marker_invalid`，不会 fallback 成 reconciled，也不会遮住底层冲突。
- `recorded_only` 表示裁决只记录了 actor/basis/actual，没有移动任何 ledger 桶；历史终态 entry 可能已经消耗过预算，不能把 `spent` 当作实际用量的证明。
- 容器身份：数据库保存的是 pre-send `execution_handle`，不是 Docker `container_id`；容器 ID 证据在 `.rionext-ops/<id>.*.json` 执行记录里。
- `markFinishRequested` 只是请求，不是 accepted finish；已提交但没有 `finish_acceptance_json` 的 finish 只能作为 legacy 证据，审计不会重建。
- legacy_review 的桶位置是歧义的；`ambiguous_delta_*` 不是确定差额。

## 故障演练与回滚演练

- 事务故障回归：`tests/gateway/transaction-fault-drill.test.ts` 用测试私有 SQLite trigger 在 CAS 之后、预算写入或锁释放时强制失败，断言 invocation/account/entries/locks/events 整体回滚；关闭并重新打开 Engine 后状态仍是失败前状态，再去掉 trigger 用生产裁决路径重试只结算一次。trigger 只在测试临时库创建，模型参数、普通 HTTP 和生产 env 都不能激活它。
- 回滚演练：`tests/storage/rollback-drill.test.ts` 覆盖 v6→v7 升级后 `--workers 1`（关闭并行）仍走 C12–C13 的单次结算、legacy 冲突仍停在 legacy_review、新建库与升级库列形状一致；并从 git 取出最后一个 v6 的 `Store` 源码，执行其真实迁移守卫，证明旧版代码会报 `schema_too_new` 且不写业务数据。这是源码级守卫验证，不是二进制字节级验证。相关基线见 `tests/storage/migration-v6.test.ts`、`tests/storage/migration-v7.test.ts`。
- 退回旧版本前先处理未决调用并恢复升级前的一致性备份；有 WAL 时不能只复制主 DB 文件。

## 人审 flag

`goal_seeking` 且 `success_predicate_ref` 不是合成 `sample_recovered` 时，模型交 `flag_recovered` 会停在 `awaiting_verify`，不会自己标完成。

```
.\rionext.cmd status <id>
.\rionext.cmd accept <id>
.\rionext.cmd reject <id> --text "这个 flag 不对，因为..." --continue
```

`accept` 才关战役。`reject` 把原因写进上下文。`--continue` 会立刻再 `start`。

## 过程中

```
.\rionext.cmd list
.\rionext.cmd status <id>
.\rionext.cmd steps <id>
.\rionext.cmd facts <id>
.\rionext.cmd findings <id>
.\rionext.cmd events <id>
.\rionext.cmd operations <id>
.\rionext.cmd report <id>
.\rionext.cmd hint <id> --text "不要再用容器 php 当 unserialize 预言机"
.\rionext.cmd pause <id>
.\rionext.cmd resume <id>
.\rionext.cmd cancel <id>
```

`cancel` 停战役容器（`docker rm` 克隆），不删 master。已经发出的包收不回来。

改预算：`.\rionext.cmd revise-budget <id> --max-calls 1000 --max-tokens 10000000`。

备份：`.\rionext.cmd backup --out path\to\dir`。

## Execute 收卷（Finalize）

默认 `finalization.enabled=true`：Execute 自然停笔、turn cap、普通 tool cap 且 Primary 没交合法 `finish_step` 时，再打一轮只含 `finish_step` 的 Finalize（最多一次，thinking low，max_output_tokens 12800，强制 `tool_choice=finish_step`）。Primary 已经合法交卷则不跑 Finalize。`error` / 取消 / 过期 deadline / stale fence / 未知外部效果 / 预算不足不会走语义成功。

`deferred` 带 `next_action` 且没给 `reopen_rule` 时默认 `{kind:"always"}`，下一个调度周期会再派发（同一 Run 内不递归，最多 5 次 Execute）。没有 `next_action` 的 `deferred`、以及没给规则的 `blocked`，默认 `{kind:"never"}`。显式 `reopen_rule` 优先。

关闭：

```
.\rionext.cmd run --spec path\to\spec.json --no-finalization
```

或环境变量 `RIONEXT_FINALIZATION=0`。关闭后，没交 `finish_step` 就 `incomplete_protocol`，不会自动 `resolved`。`--finalization` 和 `RIONEXT_FINALIZATION=1` 仍可强制打开。两个 CLI 开关不能一起用。不要靠改提示词代替这个开关。

`status` 会打 主动交卷率、补交成功率、最终协议完整率（由 `run.finish_submitted` / `run.finalization_started` 等事件计算）。

收卷分两阶段：`run.finish_submitted` 是“已在租约内接收”（同时写入 finish receipt），`run.finished` 才是“已应用为结论”。应用阶段若发现后继 Run 已接管同一 step，或 step 因未知外部效果保守停在 `recovery_pending`，只发 `run.finish_archived`：run 记为已结束，但不改 step/campaign，也不投影 verification/coverage。receipt 损坏或与 run 的不可变身份不一致时，发一次 `run.finish_acceptance_rejected` 并 fail-closed，绝不回退成 legacy payload 应用。

## 预算和租约

默认 1000 次调用、1000 万 tokens。模型发送和工具调用各算 1 次调用。Run 租约默认 `run_lease_ms` = 2 分钟，`heartbeat_ms` = 20 秒续租；控制面锁同样默认 2 分钟，`lease_ttl_ms` = 60 分钟只在旧行缺 `lease_until` 时作为 fallback。high thinking 单次流式最多约 600 秒，靠心跳维持在途租约。

kali_run 回模型的 stdout 预览 50000 字节。`truncated=true` 时用返回的 `artifact_id` 和 `next_offset` 调 `artifact_read`，直到 `truncated=false`。上下文包带最近 20 条 observation。更早的用 `graph_query entity=observations`（默认从最早开始，`offset` 翻页，`order=desc` 从最新开始）。

## Kali 工具习惯

白名单二进制。`bash`/`sh`/`python3` 可以 `-c` 或跑 `/workspace` 下的脚本。`curl` 参数里不能有 `&` `$` `;` 这类元字符。带 query string 的 URL 用 `bash -c 'curl ...'`，或先 `kali_write` 再跑脚本。

nmap/nuclei/katana 等扫描会立刻返回 `execution_id`，在容器里继续跑（最长 60 分钟）。不要轮询。保存后 `finish_step`。扫描占用 workspace 锁，结束前别指望并行 curl。

每个 Execute 片段必须 `finish_step`。只 `checkpoint` 不会交还槽位。

活靶 PHP 和容器 PHP 不是同一个。unserialize / 长度 / 正则以活靶 HTTP 为准。

## 常见卡死

- **另一个控制器占着锁。** 不要对同一 id 再 `start`。进程已经死了可以等租约过期，或清 `.rionext/rionext.sqlite` 里该战役的 `controller_locks`。
- **resource_locked。** 非法参数、出口拒绝、镜像缺失现在会放锁。后台扫描仍会占锁直到扫完。
- **源码改了战役没变。** 没重新编译，或没停掉旧进程。
- **DNS。** 网关用系统 `lookup`，失败再 `docker getent`。不要依赖 c-ares `resolve4`（Windows 上 VMware 校园 DNS 会 REFUSED）。

## 合成环境冒烟

不配密钥、不启 Kali 也可以：

```
npm test
.\rionext.cmd run --spec profiles\demo-lab.json
```

scripted 策略会走完实验室柜子。这只验证协议，不是实靶。
