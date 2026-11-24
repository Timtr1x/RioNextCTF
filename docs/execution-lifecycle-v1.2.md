# 执行生命周期协议 v1.2

> 适用代码：`c49a97b`（C14 已提交，含 C10–C16）。数据模型是 SQLite schema v7。工作树中的 C17 文档、README、Docker 脚本和 finish receipt 加固尚未提交。
> 本文只描述当前源码的真实行为。真实 Docker、真实模型配对和 Linux wrapper 集成不在本文冒充“已验证”，边界见 `docs/execution-lifecycle-acceptance.md`。
> 协议版本 v1.2 指执行生命周期语义版本，不是 `schema_version`；战役 spec 仍是 `schema_version: 1`。

## 1. 总不变量

1. 一个 Run 只属于一个 Controller generation；generation 失权后，旧 Run 不能领取、续租、发送、写业务状态或把 finish 应用成结论。
2. 一个 Invocation 只有一次最终结算。状态、预算阶段、预算 entry、operation、resource lock 和审计事件在同一个短事务里提交。
3. “没有回执”不等于“没有发送”。未知外部效果只能停在 `uncertain` / `liability`，不能被恢复流程改写成零成本或 `not_started`。
4. finish 的“接收”和“应用”是两件事。接收写持久 receipt，应用只能由受信 recovery/controller 路径执行，并且使用 receipt 里记录的身份。
5. 预算阶段只按证据前进；冲突或旧数据歧义进入 `legacy_review`，必须走受审计裁决，不自动重算。
6. Kali 的查询/恢复终止证据只能来自容器内 wrapper 写出的完整 end 记录；宿主 abort、缺失容器和探测失败都不构成终止证据。发送路径另有一条正常 code 0 的兼容快捷判定，见 §8.2；两者严格度不同，是 k3 的复核面。

## 2. 身份

### 2.1 身份对象

| 身份 | 字段 | 产生/持久化 | 用途 |
| --- | --- | --- | --- |
| ControllerLease | `campaign_id`, `owner`, `generation` | `acquireControllerLock`，行保留、只递增 generation | 控制器围栏；旧 generation 不能续租、领取或写业务状态 |
| RunLease | `run_id`, `campaign_id`, `step_id`, `mode`, `fence`, `cancel_epoch`, `deadline_ms`, `lease_owner`, `controller_generation` | `claimNextStep` / `claimDecide` 写入 `task_runs` | 一次 Execute/Decide 工作的身份；写入事务里重新证明 |
| ExecutionIdentity | `invocation_id`, `run_id`, `fence`, `cancel_epoch`, `execution_handle`, `external_id` | `invocations` 行；handle 在发送前持久化 | 模型/工具调用的唯一调用身份；恢复和迟到回执按它对齐 |
| FinishAcceptance | `submission_id`, `owner`, `controller_generation`, `fence`, `payload_hash`, `accepted_seq`, `accepted_at`, `source` | `task_runs.finish_acceptance_json` | 已接收 finish 的不可变身份快照 |
| Kali ExecRecord | `format_version`, `execution_id`, `container`, `container_id`, `campaign_id`, `run_id`, `controller_generation`, `fence`, `pid`, `pgid` | `.rionext-ops/<id>.intent.json` / `.start.json` / `.end.json` / `.cancel.json` | 容器内执行的持久证据；容器名复用和 PID 复用靠它识别 |

### 2.2 身份规则

- Controller 行只置过期、不删除；`generation` 单调递增。同一 owner 重新获取也会得到新 generation。
- Run 的 `fence` 是领取时分配的不可变围栏。Run 被接管后，旧 fence 的 finish 只能归档，不能改新 Step、新 `active_run_id` 或新 execute slot。
- 每个 Run 有 `controller_generation`。`NULL` 只存在于 pre-v6 旧行，永远不是合法 worker 身份；模型发送、env 工具、非 env 工具和业务写入都拒绝它。
- 业务写入必须携带 `WriteAuthority`。worker 来源必须在写事务内重证 run 状态、fence、controller generation、lease owner、数据库 deadline 和 controller lock 仍然有效。
- 跨战役引用在写入前拒绝：worker/controller/run 的 `campaign_id` 必须与写入目标一致。
- 同一个 Step 的后续 Run 出现后，旧 Run 的 finish 只归档；Decide 的旧结论同理。
- `execution_handle` 在发送之前写入。恢复可以按 handle 查询效果，但不能凭“没有回执”推断未发送。

## 3. 时限

| 时限 | 当前值/来源 | 语义 |
| --- | --- | --- |
| Controller lock TTL | 默认 `run_lease_ms = 2 * 60_000`，心跳 `heartbeat_ms = 20_000` | 控制面锁与 Run 使用同一短 TTL；活进程按心跳续租，崩溃后约 2 分钟可接管。`lease_ttl_ms = 60 * 60_000` 只在旧行缺少 `lease_until` 时作为 fallback |
| Run lease | `run_lease_ms = 2 * 60_000`，心跳 `heartbeat_ms = 20_000` | 每个 Run 的短租约；活 worker 心跳续租，进程死亡后约一个租约周期可回收 |
| 战役硬截止 | `spec.budget.deadline_ms`（可选） | 固定截止；心跳续租不得超过它 |
| 单次模型调用超时 | `options.timeoutMs` / provider stream timeout | 与战役截止一起进入同一个取消开关 |
| Kali 前台/后台运行上限 | `DEFAULT_KALI_LIMITS` / 调用参数 | 容器内 wrapper 的 watchdog；宿主 abort 不终止容器内事实 |
| Node 定时器上限 | `MAX_TIMER_DELAY_MS = 2_147_483_647` | 超过约 24.8 天的等待必须分段重挂，否则会立即触发 |

统一规则：

- `Date.now() >= deadline_ms` 视为过期；`deadline == now` 在所有路径都算过期。
- 权限判断读数据库里的当前 `deadline_ms`，不读领取时的 RunLease 快照。活 worker 的心跳能延长数据库 deadline；死 worker 的调用仍会在真实过期后停止。
- 心跳只延长、不缩短；新的 deadline 取 `MAX(旧值, 新值)`，且不超过战役硬截止。
- 模型排队等待和 provider 调用共用 `cancellationSignal`：worker/engine abort、调用方 signal、gateway close、租约丢失、战役硬截止和单次调用超时进入同一个 `AbortSignal`。
- 排队阶段被取消且从未获槽，预留按 `never_sent` 释放；已经发出 transport 的调用必须等真实终止，abort 本身不释放信号量槽位。
- 30 天等远期 deadline 使用分段 timer，不会被 32 位定时器截断而提前触发。

## 4. 统一终结

### 4.1 唯一入口

`InvocationResolution.commit()` 是 invocation 状态和预算的唯一终结入口。一个短事务内完成：

1. 读取当前行和 ledger facts，分类有效 `budget_phase`；
2. 校验 `fromStates`、可选 `requirePhases` 和 revision CAS；
3. 写入状态、错误、external id、actual usage；
4. 按预算指令移动 ledger（reserve/liability/settle/reconcile）；
5. 更新或释放 operation 和 resource lock；
6. 追加审计事件，必要时对迟到的结果只做归档。

等待型工作（provider stream、Docker 查询、证据轮询）永远在事务外。事务中不 await。

### 4.2 Invocation 状态

`prepared -> dispatching -> running -> completed | failed_known | uncertain | reconciled`

- `completed`：调用有可信完成证据（模型正常结束或工具终态成功）。
- `failed_known`：已知失败，但可能已经产生外部效果时保留 `effect: possible`。
- `uncertain`：未知外部效果；保留 liability 和锁，普通收口会阻塞。
- `reconciled`：恢复或裁决把未知责任结清。

允许的终态迁移不是任意回退：迟到的 `unknown` 不能把 `completed` 或 `reconciled` 改回去；`failed_known` 先到后，后来的 `completed` 只归档证据。CAS 失败的迟到结果只写 `late_archive`，不改状态、phase、revision 或账。

### 4.3 预算 entry 的权威键

v7 写入使用固定键：

- `inv:<id>:reserve`：预留；
- `inv:<id>:liability`：预留转为未知责任；
- `inv:<id>:final`：唯一的最终结算（`settle` 或 `reconcile`）；
- `inv:<id>:review`：受审计裁决标记（`review_resolution`）。

旧键 `<id>`、`liability:<id>`、`settle:<id>`、`reconcile:<id>`、`reconcile:rec:<id>` 只用于分类兼容，本版本不再写入。`final` 只允许一条；重复终态写入会被 CAS 或 ledger 冲突挡住。

### 4.4 恢复决策表

`DispatchGate.recover()` 的规则：

| 当前状态/证据 | 动作 |
| --- | --- |
| `prepared` 且 Run 仍活 | 不处理，拥有者可能还在发送 |
| `prepared` 且 Run 已失去发送权 | `failed_known`，释放预留，`not_dispatched` |
| `dispatching`/`running`/`uncertain` 且无 handle | 保持 `uncertain`，转为 liability，保留锁和恢复槽 |
| 查询到 `running` | 保持运行，刷新 operation 的 poll 时间；保留 liability |
| 查询到 `completed` | `reconciled`，释放锁，按预留估计结算 |
| 查询到 `failed` | `failed_known`，`effect: possible`，释放锁，结算为零证明支出 |
| 查询到 `not_started` 且 Run 已失去发送权 | `failed_known`，释放预留 |
| 查询失败/空/未知/身份冲突 | `uncertain`，liability，保留锁；绝不推断 `not_started` |

模型 invocation 是 worker stream 的生命周期，`recover()` 只处理其 Run 已经结束的孤儿调用；活 Run 的在途 stream 不由恢复流程越权结算。

## 5. 预算阶段

### 5.1 阶段机

```
none --prepare--> reserved --settle--> settled
                         \--liability--> liability --reconcile--> reconciled
legacy_review: 终态直到受审计裁决；从不自动转换
```

| 阶段 | 含义 | 普通完成门槛 |
| --- | --- | --- |
| `none` | 尚未预留；prepared 行或终态无 ledger 的旧行 | 不按 open 处理 |
| `reserved` | reserve entry 存在，调用可能仍在途 | 阻塞普通收口 |
| `liability` | 预留已转未知责任 | 阻塞普通收口 |
| `settled` | settle entry 证明预留已关闭 | 不阻塞 |
| `reconciled` | reconcile entry 已消费责任 | 不阻塞 |
| `legacy_review` | 旧数据有冲突终态证据，或非终态调用完全无 ledger | 阻塞，只能受审计裁决 |

### 5.2 守恒和越界

对每个资源（calls/tokens/cost）：

```
free + reserved + liability + spent = total + overrun
```

- `total == 0` 表示该资源没有配置上限（unmetered）：仍记录 reserved/spent，但不把 free 扣成负数，也不编造 overrun。
- actual 大于预留时，先由 free 吸收，剩余进入 overrun；不把预留硬夹到 actual。
- 金额字段为整数 micro 单位；usage 必须是非负安全整数，非法 usage 不写入 actual，转为 uncertain/liability 并记录 `invocation.usage_rejected`。

### 5.3 旧账分类与 `legacy_review`

v7 迁移只按既有 ledger key 分类，不按金额推断实际用量：

- `settle` 与 `reconcile` 同时存在：`legacy_review`；
- `settle` 与 `liability` 同时存在而没有 reconcile：`legacy_review`；
- `dispatching`/`running`/`uncertain` 且完全没有 ledger：`legacy_review`；
- 终态但没有 ledger：保留 `none`，不重写历史；
- 预留了但没有发送证据：仍是 `reserved`。

`legacy_review` 只有显式 adjudication 能离开。裁决必须带 actor、basis 和实际 calls/tokens/cost；零结算也必须有非空 basis。若旧终态 entry 已经耗尽桶，裁决只记录 actor/basis/actual 和冲突快照（`account_effect=recorded_only`），不二次动账。

## 6. Authority

`WriteAuthority` 是服务端内部契约，不是模型工具参数、不是 HTTP body、不会回显给 worker。

| 来源 | 必填 | 校验 |
| --- | --- | --- |
| `worker` | `run: RunLease` | 事务内重证 run 存活、fence、generation、owner、数据库 deadline、controller lock |
| `controller` | `controller: ControllerLease` | controller lock 仍由该 generation 持有，campaign 一致 |
| `recovery` | `reason` | 显式原因；run（若给）campaign 一致 |
| `archival` | `reason` | 同上，用于归档/收尾 |
| `system` | `reason` | 仅可信播种/控制面；空 reason 拒绝 |

关键落点：

- `assertWorkerWrite` 检查 `lease.controller_generation` 非空且是安全整数、run 状态为 claimed/running、fence 相等、数据库 deadline 未过、run 的 generation/owner 与 lease 相等、对应 controller lock 仍活。
- `ToolGateway.admit` 对非 env 工具同样检查 run 状态、generation 和 lock；不存在“本地工具不需要权限”的旁路。
- `ModelGateway.revalidateBeforeSend` 在排队后、发送前重新读 campaign/run，检查 cancel epoch、暂停状态、admission、run 状态、fence、generation 和数据库 deadline。
- `DispatchGate.permit` 在一个事务里检查 cancel epoch、admission、run 状态、fence、deadline、controller lock、env admission 和预算，然后 prepare+reserve+dispatching。
- `submitRunOutcome` 对每次提交（包括重放）重证 worker 身份；伪造 fence 或被接管的 worker 不能因为重发旧 payload 得到 `accepted: true`。
- `applyAcceptedFinish` 只接受 `recovery` 或 `controller`，没有匿名/system 快捷路径。`finishRun` 的 legacy 无 receipt 路径只用于明确恢复。

## 7. 两阶段 finish

### 7.1 接收（phase 1）

`submitRunOutcome` 在一个事务中：

1. 证明 worker authority（或受控 legacy/system 路径），检查 fence、generation、controller lock 和数据库 deadline；
2. 解析 `disposition`/`summary`/evidence/reopen 规则；
3. Finalize 提交的 verification/coverage 结论被丢弃并记录 `verification.dropped_finalizer`；
4. 计算 canonical payload hash（只覆盖 finish 内容，不覆盖租约/重试元数据）；
5. 写 `run.finish_submitted` 事件，然后写 `finish_payload_json`、`finish_submission_id`、`finish_submitted_at`、`finish_acceptance_json`；
6. 返回 `accepted/duplicate/conflict` 和解析后的 outcome。

同一个 canonical payload 在多次租约续期后重发仍是 `duplicate`；同一 run 不同内容为 `finish_conflict`。receipt 损坏时 fail-closed，不降级为 legacy payload。

### 7.2 应用（phase 2）

`applyAcceptedFinish` / `finishRun`：

- receipt 存在时，fence、owner、controller generation 全部来自 receipt 快照，不从当前行或调用者重新推导；
- receipt 的 `controller_generation` 缺失/null、run 的 generation 缺失/null、或两者不相等，都 fail-closed；owner 为空/空白或与 `run.lease_owner` 不相等也 fail-closed。缺失不能被当成“一致”；
- `finish_acceptance_json.submission_id` 必须非空且等于 `task_runs.finish_submission_id`，否则拒绝应用；
- receipt 的 fence 与 run 行不一致，或 payload hash 不匹配：记录一次 `run.finish_acceptance_rejected`，不应用；
- receipt 不是对象、fence 非法、payload hash 缺失、submission 缺失：按损坏 receipt fail-closed，不降级为 legacy；
- 拒绝原因会以 `receipt_fence_mismatch`、`receipt_generation_missing`、`receipt_generation_mismatch`、`receipt_owner_missing`、`receipt_owner_mismatch`、`receipt_submission_mismatch`、`receipt_payload_hash_mismatch` 或 `receipt_corrupt:<detail>` 写入一次 `run.finish_acceptance_rejected`；
- 无 receipt 的旧 payload 只能由 `recoverPendingFinishesTx` 的显式 legacy recovery 消费；
- `applyFinishTx` 用不可变 fence 做 CAS，合法状态为 claimed/running（receipt 路径还包括 lease_expired）；只成功一次；
- 有后继 Run 或 Step 保守停在 `recovery_pending` 时，只发 `run.finish_archived`，run 记 `finished`，但不动 Step/campaign、不投影 verification/coverage、不请求重规划；
- 正常应用发 `run.finished`，投影 outcome 到 Step，并释放 execute slot / decide lock。

## 8. Kali 证据

### 8.1 记录

每个执行在 `.rionext-ops/` 下有四类拆分记录：

- `<id>.intent.json`：宿主在启动前写，含 execution id、容器名/ID、campaign/run/generation/fence、argv 预览和 watchdog；
- `<id>.start.json`：容器内 wrapper 写，含真实 pid/pgid；
- `<id>.end.json`：容器内 wrapper 写，只有 phase=ended、source=container、code、pid、pgid 完整且 `format_version >= 2`、`container_id` 存在时才是强证据；
- `<id>.cancel.json`：宿主取消状态，只表示 cancel_requested/cancel_confirmed，不表示进程退出。

旧 `<id>.json` 是兼容投影；宿主写出的 ended、裸 `.exit` 文件、缺失记录、半写记录都不算终态证据。写入使用 tmp + rename，读方不会看到半个 JSON。

### 8.2 查询决策表

`KaliRuntime.queryExecution` / `KaliEffectAdapter.queryEvidence` 的顺序：

1. 强 end 记录存在：`completed`（code=0）或 `failed`（code!=0，`effect: possible`），不再探测；
2. 容器状态 unknown：`unknown`，不猜；
3. 记录里的 container id 互相冲突：`unknown`，不探测；
4. 当前容器 ID 与记录不一致：`unknown`（容器名被复用）；
5. 容器不是 running：`unknown`（没有 end 记录，不能证明未开始）；
6. 容器 running：按 pid/pgid 标记探测；`alive`/`descendant` -> running；`dead` 但没有 end -> unknown；`no_marker` -> unknown；pid mismatch / group unknown / probe error / empty -> unknown。

发送路径的 `KaliEffectAdapter.execPending` 不是同一套严格度：

- `pending`/`aborted`/`timedOut`/`spawnFailed` 直接保持 in-flight；
- 非零 exit 或 stderr 命中 docker client 错误：读一次强 end；没有 end 就是 pending；
- 正常 `code == 0` 且 stderr 没有 docker client 错误：**直接视为非 pending，不读 end 记录**（兼容快捷路径）。

因此“发送时完成”和“恢复/查询时完成”的判据不完全相同。正常零退出但 end 缺失的兼容快捷路径由 `tests/kali/execution-evidence.test.ts` 的 C14-P1-1 覆盖（`normal.pending=false`）；这是有测试的设计取舍，是否应只信 end 记录由 k3 复核。

### 8.3 取消决策表

`cancelExecution`：

1. 已有强 end 记录 -> `already_done`；
2. 记录中的容器名互相矛盾 -> `unknown`；
3. 记录中的 container id 互相矛盾 -> `unknown`，不探测、不发信号；
4. 容器 inspect 失败 -> `unknown`；
5. 容器 missing 或 exited -> `confirmed`（没有活的容器进程），写 cancel 记录；
6. 当前容器 ID 与记录不一致 -> `unknown`（名称复用）；
7. 有记录但没有 container id -> `unknown`，不盲发信号；
8. 无记录也做一次有界 marker 探测；`no_marker` -> `unknown`；
9. 探测 `alive`/`descendant` 后 TERM 进程组 -> grace -> 再探测；只有可靠的 `dead` 才 `confirmed`；
10. TERM 不够则 KILL -> grace -> 再探测；仍不能证明 dead 就 `unknown`。

`unknown` 会清除旧的 `cancel_confirmed=true`，但不会写 end 记录。取消确认只代表“未观察到活进程”，不等于容器内命令成功或失败。

### 8.4 wrapper 与 watchdog

容器内 wrapper 在启动前写 start、命令结束后写 end；超时使用 `timeout -k <KILL_AFTER> <CAP>`，并记录 watchdog 的 timeout/killAfter。宿主调用被 abort 或 docker CLI 被杀，不会伪造 end；容器内进程之后正常结束时，后续 end 记录仍然可以让该执行变成 completed。

真实 Docker 的镜像、容器接管和 D05 取消确认必须单独验收；受控 Docker fake 只证明决策表，不证明真实 daemon 行为。

## 9. 配置与限流

唯一解析入口是 `resolveRuntimeConfig(dataDir, flags, env)`：

```
CLI flags > 环境变量 > <data-dir>/runtime.json > 默认值
```

- `runtime.json` 只允许 `max_concurrent_execute`、`max_inflight_model_calls`；未知键、坏 JSON、非正整数直接启动失败，不静默回退。
- 默认 `max_concurrent_execute=1`、`max_inflight_model_calls=8`；`--workers 1..8` 只是战役请求值，生效值取请求值和宿主上限的较小者。
- CLI run/ui/contest、Web EngineHost、contest runner 共用同一份进程内解析结果，进程内只解析一次。进程启动后修改 `runtime.json` 不影响当前进程；重启才重新解析。
- 整个宿主进程共享同一个 provider 信号量；contest slots × workers 不会绕过 `max_inflight_model_calls`。状态投影的 `provider_capacity.limit` 来自真实 limiter。
- 请求值大于宿主上限不是错误；状态页显示 requested/effective/runtime_limit 和等待原因。

## 10. 异常状态与操作

| 现象 | 含义 | 操作 |
| --- | --- | --- |
| run `lease_expired` | 租约真实过期，旧 worker 已无权写/发 | 等恢复接管；不要手工把旧 run 改回 running |
| invocation `uncertain` + `liability` | 外部效果未知，预算责任保留 | 查证据；`reconcile` 受审计裁决；`acknowledged_unknown` 仍阻塞普通收口 |
| invocation `legacy_review` | 旧账冲突或无账可查 | 先 `audit`，再 `reconcile --verdict ... --basis ...`；不会自动转 |
| campaign `blocked` | 自动收口遇到永久 blocker | 处理 legacy_review/unclosed budget/uncertain，再 `resume` |
| `run.finish_submitted` 但无 `run.finished` | finish 已接收未应用 | 查 `run.finish_archived` / `run.finish_acceptance_rejected`；恢复会在下一轮应用 |
| `run.finish_archived` | 后继 Run 已接管或 Step 保守停放 | 不重放旧 finish；让后继 Run 继续 |
| `schema_legacy_read_only` | audit 在 v6 库上只读审计 | 需要正式迁移时再启动会打开库的现有命令 |
| 真实 Docker 不可用 | 不能做镜像/容器验收 | 标记 pending，不用 fake 结果替代 |

## 11. 兼容、升级与回滚

- v7 新增 `invocations.revision`、`invocations.budget_phase`、`task_runs.finish_acceptance_json`、`budget_entries.details_json`。迁移在一个事务内完成，DDL 可重入，中断后可重试，版本行最后写。
- 打开高于本二进制版本的数据库会拒绝启动。旧版二进制不能写已升级到 v7 的库。
- `audit` 用 SQLite `readOnly:true` 打开数据库，不构造 Engine、不跑迁移、不写业务表；仍可能产生 WAL `-wal`/`-shm` 侧文件，所以数据目录要可写，只读介质使用离线副本。
- 回滚分两步：先关闭并行（workers 和宿主上限设 1，本版本的单次结算和恢复修复保留）；要退回旧二进制，先处理未决 invocation 并恢复升级前的一致性备份。存在 WAL 时不能只复制主数据库文件。
- 回滚演练是源码级验证：从 git 取出最后一个 v6 的 `Store` 源码，对 v7 库执行真实迁移守卫，确认报 `schema_too_new` 且不写业务数据；不是二进制字节级验证。

## 12. 证据边界

- 受控 Docker fake 测试证明决策表和状态机，不证明真实 Docker daemon、镜像、iptables、浏览器或容器接管。
- Windows 上 Linux wrapper 集成测试按平台跳过；没有 Linux Node 环境时不能把它们写成通过。
- 实时模型发送测试默认跳过；没有可用模型凭据时，配对评测和真实 provider 行为都保持未验证。
- 本协议文档和 `docs/execution-lifecycle-acceptance.md` 中的状态来自真实测试输出；未运行的项只标 pending。
