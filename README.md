# RioNext

本地 Decide/Execute 控制器。Decide 串行规划，Execute 一次认领一个 step，Kali 工具跑在战役容器里。状态在 SQLite 和产物目录，不在模型会话里。

Node >= 22.19.0（开发用 24.12.0）。CLI 读的是 `dist/`。改 TypeScript 之后要 `npx tsc -p tsconfig.json`。

```
npm install
npx tsc -p tsconfig.json
npm test
```

Windows 用 `.\rionext.cmd`。Linux/macOS 用 `./rionext` 或 `npx rionext`。数据目录默认 `.rionext`（`--data-dir` 或 `RIONEXT_DATA`）。

完整操作（租约、锁、Finalize、Kali 镜像）见 [docs/ops.md](docs/ops.md)。命令本身用：

```
.\rionext.cmd ?
.\rionext.cmd ? provider
.\rionext.cmd ? kali
```

## 第一次

```
.\rionext.cmd health
.\rionext.cmd kali pull
.\rionext.cmd kali build
.\rionext.cmd kali protect
.\rionext.cmd kali smoke
```

战役容器从 `rionext-kali:master` clone。`cancel` 会 `docker rm` 克隆，不要 `docker rmi` master。

## 模型

密钥在 `.rionext/provider-secrets.json`，不进 git，CLI 也不会打印。`provider ui` 是可选本地页，和 CLI 同一套 catalog。

```
.\rionext.cmd provider add --name "DeepSeek Direct" --protocol OPENAI_CHAT_COMPLETIONS --base-url https://api.deepseek.com/v1/chat/completions --api-key sk-...
.\rionext.cmd provider model add --provider prv_... --name deepseek-chat --context 1000000 --max-output 51200
.\rionext.cmd provider test --provider prv_... --model deepseek-chat
.\rionext.cmd provider slots --solver mdl_...
.\rionext.cmd provider key --provider prv_... --api-key sk-新key
.\rionext.cmd provider list
.\rionext.cmd provider show prv_...
```

协议：`OPENAI_CHAT_COMPLETIONS`、`OPENAI_RESPONSES`、`ANTHROPIC_MESSAGES`。空槽回落到 solver。`run --url` 用 solver 槽。

## 开打

授权活靶，一条命令，不用写 spec：

```
.\rionext.cmd run --url http://authorized-target.example/
.\rionext.cmd http://authorized-target.example/
```

同一 URL 再跑会接着上次的战役 id。合成环境仍用文件：

```
.\rionext.cmd run --spec profiles/demo-lab.json
```

本地 CTF 附件（Reverse/Pwn/Misc/Crypto）一条命令开打：

```
.\rionext.cmd run --input .\crackme.elf
.\rionext.cmd run --input .\pwn-dir --endpoint tcp://host:31337
.\rionext.cmd run --input .\web-src --web-url http://host:8080/
.\rionext.cmd run --input .\cipher.txt --kind crypto
.\rionext.cmd run --input .\challenge --hint "题面描述"
.\rionext.cmd run --input-url https://ctf.example/files/task.zip
```

`--input` 把文件/目录复制进战役工作区（`.rionext/workspace/<id>/input/original`，附 SHA-256 清单），在宿主机做确定性分诊（magic bytes / ELF / PE / ZIP 目录，不执行样本），并给 Execute 注入对应的参考 skill（`prompts/skills/`，是可跳步的参考不是固定流程）。工具准入不按题型：战役解析出能力组合——有附件记录就是 `ctf`（二进制/Misc/Crypto 工具加 curl/wget 全可用），scope 里有 http(s) 入口或合法 `challenge.web_url` 再加 `web`（nmap/sqlmap/nuclei 等）；分类错了不挡工具，`--kind` 只改推荐。`--endpoint` 只接受 `tcp://host:port`；`--web-url` 接受 `http(s)://...`，给"发源码的 web 题"用，靶机地址进 scope 和题面，源码和靶机都是证据来源，先后顺序 agent 自己定。`--input-url` 先在宿主机下载附件（浏览器 UA、120s 超时、256MB 上限），之后和 `--input` 完全同路，同一链接再跑 resume 同一战役。`--input`/`--input-url` 互相排斥，也都不能和 `--url`/`--spec` 同用。纯 Web 战役的工具 schema 和二进制集合逐字节锁定（`tests/contract/web-golden.test.ts`）。CTF 工具链在镜像的独立层，改了要重建：`npm run kali:build`。同一路径再跑会 resume 同一战役；想换 `--kind` 重判就换 `--id` 或删掉旧战役。

`--url` 和 `--spec` 不能一起用。`--url` 是 CTF 找 flag 入口；通用渗透/验证目标用 `--spec`，示例见 `profiles/general-goal.json`（观察即完成）和 `profiles/bounded-assessment.json`（有界评估，允许交付候选与未覆盖项）。

命中 `flag_recovered` 会停在 `awaiting_verify`：

```
.\rionext.cmd list
.\rionext.cmd status
.\rionext.cmd accept
.\rionext.cmd reject --text "flag不正确" --continue
```

只有一个战役时可以省略 id。

## 并行 Execute（多 Worker）

默认每个战役仍是一个 Execute 片段（单 Worker）。要并行，两条同时满足才生效：

```bash
# 请求值（随战役持久化）+ 宿主上限（运行配置）
rionext run --spec task.json --workers 2 --max-concurrent-execute 2
RIONEXT_MAX_CONCURRENT_EXECUTE=2 rionext run --spec task.json --workers 2
```

- `--workers N`（1-8）写进 `spec.execution_policy.max_execute_workers`，是这个战役的请求值；`create`/`run` 直接持久化，`start` 对未在跑的战役走控制面更新（记 `execution.policy_changed` 事件），在跑的战役拒绝、先暂停再改。
- 宿主上限来自统一运行配置：CLI flags > `RIONEXT_MAX_CONCURRENT_EXECUTE` > `<data-dir>/runtime.json`（白名单字段，不存密钥）> 默认 1。模型在途上限同理：`--max-inflight-model-calls` / `RIONEXT_MAX_INFLIGHT_MODEL_CALLS` / runtime.json，默认 8，整个进程共享一个信号量。
- 请求大于宿主上限不报错，状态页的 `execution_capacity` 显示"请求 2 · 生效 1 · 宿主上限 1"和等待原因；`provider_capacity` 显示本进程模型在途/排队。

调度是"边界复核"：Decide 只在没有 Execute 在跑时规划（存储层互斥）；最多 N 个片段并行；新输入到达就停止补充新片段，在途片段跑完后复核。每个 Run 有私有工作目录（/workspace/runs/<run-id>）、独立浏览器会话和结果键；取消一个 Worker 只终止它自己的进程组（容器内按持久化 pid 标记确认），同伴与共享容器不受影响。控制权有 generation 围栏：失权 Controller 不能领取、续租、发送或写图。实现细节、不变量与验收映射见 docs/multiworker-stabilization.md 与 docs/multiworker-acceptance.md；执行生命周期和本次验收见 docs/execution-lifecycle-v1.2.md 与 docs/execution-lifecycle-acceptance.md。

## 运行配置、异常状态与升级/回滚

`<data-dir>/runtime.json` 只允许两个键，不存密钥：

```json
{ "max_concurrent_execute": 2, "max_inflight_model_calls": 8 }
```

优先级是 CLI flags > 环境变量 > runtime.json > 默认值（1 和 8）。未知键、坏 JSON、非正整数都会让启动失败，不会静默回退。进程内只解析一次；改了文件要重启，CLI、Web 和 contest 才能看到新值。整个进程共享一个模型在途信号量，slots × workers 不会绕过上限。

异常状态先看账再动手：

- invocation 的 `uncertain` + `liability`：外部效果未知，预算责任保留。用 `reconcile` 做受审计裁决；`acknowledged_unknown` 仍会挡住普通收口。
- `legacy_review`：旧账冲突或没有 ledger，不自动重算。先 `audit`，再 `reconcile --verdict ... --basis ...`。
- 战役被 park 成 `blocked`：通常因为有 `legacy_review`、未闭合预算或未解决 `uncertain`；处理完再 `resume`。
- `run.finish_submitted` 没有 `run.finished`：finish 已接收但未应用。看 `run.finish_archived`（后继接管/保守停放）或 `run.finish_acceptance_rejected`（receipt 身份/哈希不一致）。
- run `lease_expired`：旧 worker 已无权写或发送，等恢复接管；不要把旧 run 手工改回 running。

库现在是 schema v7（invocation revision/budget phase、finish receipt、ledger details）。升级是事务内、可重入的；高于本二进制版本的库会被拒绝打开。`audit` 用 SQLite 只读连接，不跑迁移、不改业务表，但可能创建 WAL 侧文件，所以数据目录要可写；只读介质用离线副本。回滚分两步：先把 workers 和宿主上限设回 1（单次结算和恢复修复保留）；要退回旧二进制，先处理未决 invocation 并恢复升级前的一致性备份。有 WAL 时不能只复制主数据库文件。详细规则在 docs/ops.md 的「未闭合预算、legacy_review 与 blocked 战役」「旧账审计（只读）」「故障演练与回滚演练」。


## 验收策略与完成语义

`verification_policy` / `coverage_policy` 控制战役怎么算完成：

- `require_independent_verify`（CTF 默认 true）：根目标事实必须经人工/平台等外部验收才关战役。false 时观察证据即可收口，报告写明 `observed_only_not_independently_verified`，绝不标 verified。derived 推断在任何策略下都不能直接完成根目标。
- `require_confirmed_findings`：缺省沿用旧严格度——assessment 为 true（suspected/validating/inconclusive/stale 的发现挡收口），goal_seeking 为 false（候选发现可交付，报告标状态）。显式 true 时根目标先满足也不能跳过发现验证。
- `coverage_policy.require_complete`：缺省 assessment true / goal_seeking false。false 允许有界评估交付，覆盖缺口如实列出；true 时 mandatory 项必须 tested 或 waived。

Finding 的确认只走定向验证：Decide 提 `request_verification` 生成绑定目标的 verify step，Execute 在该 step 的 finish_step 里给 `verification_result`（目标、verdict、本 run 内取得的新证据、理由）。没有 verdict 的 verify run 不确认任何东西；Finalize 永远不能首次下结论。评估任务的覆盖结论同样显式：assessment 的 finish_step 可带 `coverage_result`（最多 8 项，每项要有证据），不再存在"step resolved + 战役里有 artifact 就全绿"的投影。

## 战役 CLI

```
.\rionext.cmd start [id]
.\rionext.cmd pause|resume|cancel [id]
.\rionext.cmd hint [id] --text "不要用容器 php 当 unserialize 预言机"
.\rionext.cmd facts|steps|findings|events|operations|report [id]
.\rionext.cmd observations|invocations|coverage|goals|artifacts [id]
.\rionext.cmd revise-budget [id] --max-calls 3000 --max-tokens 120000000
.\rionext.cmd explain-step [id] --step step_...
```

`run` / `start` 常用开关：`--progress-ms 60000`（`0` 关掉进度）、`--max-execute-turns 72`、`--max-tool-calls 144`、`--no-finalization`。

默认：一段 Execute 72 轮模型、144 次工具；预算 3000 calls、120_000_000 tokens。Execute Finalize 默认开，Primary 没交 `finish_step` 时补交一次。

同一战役不要再开一个 `start`。正在跑的进程用的还是旧 `dist`。

## TSecBench 全自动模式（tsecbench）

这是独立跑分模式，不改旧 `contest` 的平台语义。全流程不需要人工 `accept/reject`，也不需要人工调用 `start/close/submit`；战役找到 flag 后由督导自动提交，判错自动续跑，部分正确自动继续找下一枚 flag，通关或停止时自动释放远端容器。

先准备 Kali 镜像、solver 槽，以及两个环境变量：

```bash
export BENCHMARK_TOKEN="<真实任务 token>"
export BENCHMARK_BASE_URL="<跑分 API BASE_URL>"
rionext tsecbench run --slots 3 --workers 2 --max-concurrent-execute 2 --hint-after-minutes 15 --rotate-after-minutes 20 --activity-grace-minutes 5 --max-stall-minutes 40
```

Windows 对应 `.\rionext.cmd` 和 PowerShell 环境变量。凭据只从环境变量读取；`BENCHMARK_TOKEN` 只放在请求头，不写入日志。`run` 在调用任何跑分 API 之前，先且仅请求一次 `GET http://10.0.100.58`；必须返回 HTTP 200 且 JSON `status == "ok"`。超时、非 200、非 JSON 或状态不对都会立即退出，并提示重新连接靶场 VPN，不会尝试平台地址代替。

督导按题目列表对账，`start → available → 解题 → submit → close`。同时最多 3 个活跃容器，`--slots` 只能在 1~3 内。`pending/stop_pending` 会通过列表接口复核；`start/close` 幂等重试，远端地址只在当前 start/close 生命周期内使用。题目可能有多个 flag：每次 correct 都更新进度，最后一枚才完成本地战役；重复提交返回 `duplicate` 会按平台进度对账，不会当成错答。环境损坏时按 `close → start` 重置并刷新 scope。

`--workers 2 --max-concurrent-execute 2` 表示每题 2 个 Execute worker、每题宿主上限 2；3 题合计最多 6 条并行 Execute，仍受全局模型在途上限约束。`--rotate-after-minutes` 默认 20：运行至少 20 分钟且没有新增正确 flag 时开始评估；`--activity-grace-minutes` 默认 5：若最近 5 分钟仍有新的有效观察/步骤，则继续给时间；`--max-stall-minutes` 默认 40：即使持续活动，连续 40 分钟没有新分数也强制轮换。轮换会取消本地战役、关闭远端容器并把题目放入本次运行的隔离名单，自动尝试下一题。三个值都可独立调整，`--rotate-after-minutes 0` 关闭该兜底策略。

暂缓（deferred）与永久隔离不同：轮换只把题目放入 deferred，其他未完成题优先占用槽位；当没有新的未尝试题可选、且任务未结束也未到总截止时间时，督导会自动重试 deferred 题目。重试使用新的 `_r<N>` campaign，保留平台得分和已接受 flag 记录，不要求恢复已取消的旧战役。`tsecbench status` 会分别显示 deferred 与 quarantined。

提示由全自动策略控制，默认 15 分钟后且每题最多调用一次。`--hint-after-minutes 0` 取消时间门控。提示请求若结果不确定，不自动重试，避免重复扣分。配置 `strategist` 槽后，仅本模式会启用独立的策略 Agent：

```bash
rionext provider slots --strategist mdl_xxx
```

Agent 无工具、只看题单元数据和进度，输出 `start/hint/reset/close` 决策；平台调用与硬限制仍由确定性督导执行。模型调用失败或槽位为空时自动退回确定性选题和时间门控，不等待人工。Agent 不接收旧 contest 模式，也不影响普通战役。

`--duration-minutes` 设总墙钟时限；平台返回任务结束的 `invalid_state` 时也会停止并关闭。状态在 `<data-dir>/tsecbench/state.json`，记录已接受/已拒绝 flag、提示和重置次数；进程重启后以平台题单为准恢复。常用命令：

```bash
rionext tsecbench status       # pid、活跃题、进度、得分、策略理由
rionext tsecbench stop         # 写 STOP；运行中的督导自动取消并 close
```

## 比赛模式（contest）

接春秋 AI 智能体解题赛平台。开赛那天不用守在电脑前手动建战役。一个督导进程盯着平台题单，自动选题、开战役、交 flag，判错了让战役接着打。命令就四条：

```
.\rionext.cmd contest run --mode test --token-file .\token.txt --slots 4
.\rionext.cmd contest status
.\rionext.cmd contest stop
.\rionext.cmd contest reset <question_id> --token-file .\token.txt
```

token 只从 `--token-file` 或 `RIONEXT_CONTEST_TOKEN` 环境变量读，不进命令行参数，也不写日志。

`--mode test` 照收 mock 题和测试题，用来开赛前把全链路演练一遍。`--mode official` 过滤它们，只打真题。这个参数必须显式给，没有默认值，省得到时候手忙脚乱选错。

### 赛前设置（从零到开跑）

按这个顺序走一遍，前两步只做一次，之后每次比赛从第 4 步开始。

**1. 确认 Kali 镜像在**

比赛模式不会自己建镜像，先查：

```
.\rionext.cmd kali status          # 看 rolling / master 两个 tag 在不在
.\rionext.cmd kali build           # 缺哪个建哪个，要几分钟到十几分钟
.\rionext.cmd kali protect         # 起 rionext-master-keep 守护容器，防 docker prune 误删
```

**2. 配好模型（solver 槽）**

督导自己不调模型（选题排序是写死的），但每个战役和可选的 manager 诊断都走 solver 槽（空槽自动回落 solver）。换 key 和换模型都在这：

```
.\rionext.cmd providers list                          # 看已有 provider 和 model，记下 prv_ / mdl_ 开头的 id
.\rionext.cmd providers key --provider prv_xxx --api-key sk-新key     # 换 key（key 只写进 .rionext/provider-secrets.json，CLI 不回显）
.\rionext.cmd providers model add --provider prv_xxx --name deepseek-v4.1-flash --context 1000000 --max-output 51200
.\rionext.cmd providers test --provider prv_xxx --model deepseek-v4.1-flash   # 必须测通再往下走
.\rionext.cmd providers slots --solver mdl_xxx --visual mdl_xxx      # 求解和视觉都指过去；--visual 可省
```

这套配置的写法：provider 用 OpenAI Chat Completions 协议，base URL 要写全 `.../v1/chat/completions`（网关原样使用，不会自动拼路径），model 按其真实上下文填 `--context`（1M 就填 1000000），solver 和 visual 都指向同一个模型。换供应商只要照第 2 步重来一遍，密钥只进 `.rionext/provider-secrets.json`。

**3. 放比赛 token**

token 只从文件或环境变量读。文件放 `.rionext/` 下面（这个目录在 .gitignore 里，不会误提交）：

```
notepad .rionext\contest-token.txt        # 只放一行 token，别有别的字符
```

或者临时用环境变量：`$env:RIONEXT_CONTEST_TOKEN="..."`。

**4. 先演练一遍（--mode test）**

用测试模式把全链路跑通——刷题单、建战役、交 flag、判错续跑都试到：

```
.\rionext.cmd contest run --mode test --token-file .\.rionext\contest-token.txt --slots 4
```

另开一个终端盯状态，看每个槽位在打哪题、交没交 flag：

```
.\rionext.cmd contest status
```

演练完停掉（这个命令会停督导、取消全部战役、杀共享容器）：

```
.\rionext.cmd contest stop
```

**5. 正式开跑（--mode official）**

跟第 4 步同一条命令，只把 `test` 换成 `official`。开跑后不要再执行一次 `run`——那会起第二个督导。中途要停还是 `contest stop`。

**6. 比赛中的常用操作**

```
.\rionext.cmd contest status                                  # 整体进度和每个槽位状态
.\rionext.cmd contest reset <question_id> --token-file .\.rionext\contest-token.txt   # 单题卡死时重置它的靶机
```

### 督导怎么干活

开赛头几秒题单一般是空的，平台有时还会先挂几道 mock 题。督导前 60 秒每 3 秒刷一次题单，之后降到 15 秒一次，刷到题就开打。平台返回出错时按指数退避，最长 30 秒。

选题不问模型，照一张写死的排序表来。第一层是不需要连接、不需要附件的静态 web/misc/crypto，第二层是要起容器的 web，第三层是带附件的 misc/crypto，pwn 和 reverse 这些硬骨头垫后。层内按分值从低到高排，同分比解出人数，人多的先打。理由很朴素。开赛抢的是又快又稳的分，让模型自己挑题，它总会被好玩的题勾走。

每道题映射成一个标准 RioNext 战役，id 是 `camp_q_<题目id>`。标题、分类、分值、连接方式、题目描述写进战役的 `brief.txt`，附件由宿主机提前下载好，下载带浏览器 UA，token 不外发。最多 4 个战役并行，`--slots` 可以在 1 到 8 之间调；`--workers` 是每道题内部的 Execute 片段数（默认 1），slots × workers 共享本进程模型在途上限，战役总预算不随并行放大。

题型和战役怎么对应：只有靶机的 web 题开纯 web 战役；web 题同时给靶机和源码附件时，开附件战役、靶机地址写进 scope 和题面，agent 先读源码再打靶机；pwn 的 `nc host port` 加附件同理走 `--endpoint`。平台中途换靶机地址时督导会更新战役 scope，web 和 tcp 两个入口都会带上。

4 个战役共用 1 个 Kali 容器 `rionext-kali-contest`，不是一战役一个。容器给 16g 内存和 8 个 CPU，挂载的是比赛工作区的父目录，每个战役在容器里用自己的 `/workspace/<campaignId>` 子目录。有件事要说清楚。容器启动时丢了全部 capability，iptables 规则写不进去，容器内的出站限制从来没真正生效过，真正的闸门一直在宿主机的 admitNet 上。共享容器没有削弱任何实际存在的隔离。

### flag 怎么交

战役觉得自己拿到 flag，就提交 `flag_recovered` 事实进入待审，督导从这一刻接管。

1. 先用正则从战役的报告里抠 flag 值。抠不出来会把报告打回去，让战役只交 flag 字符串本身。
2. 同一个值只交一次。被平台判错的值进黑名单，战役再提同一个值会直接被打回。
3. 提交走全局串行队列，两次之间隔 5 秒。这个平台限速很凶，连发必挨"操作太过频繁"。
4. 判对时战役收口，槽位立刻空出来补下一题，容器里这道题的目录一并清掉。
5. 判错就把平台的原文回复写回战役当提示，附上这是第几次错，战役自动续跑。配了 manager 槽的话，判错后多打一枪诊断，告诉战役别再提交哪个值、下一步是继续打还是重置靶机，外加一段提示。同一道题连错 3 次，战役暂停，题目进隔离名单，槽位让给别人。
6. 限流、WAF 返回的 HTML、"缺少参数"这类平台和配置问题不算错答。等 40 秒重试，不冤枉战役。

如果平台那边显示题已被解出（你手动交了，或者队友从别的路子打了），督导直接取消本地战役，不算失败。

### 容错

平台返回的 JSON 是松动解析的。多出来的字段记一笔日志就放过，缺字段按类型兜底。接口路径和答案参数名都能用环境变量覆盖，平台临时改东西不用动代码。可覆盖的有 `RIONEXT_CONTEST_BASE`、`RIONEXT_CONTEST_LIST_PATH`、`RIONEXT_CONTEST_RESET_PATH`、`RIONEXT_CONTEST_SUBMIT_PATH`、`RIONEXT_CONTEST_ANSWER_PARAM`。

### 赛前检查单

- Kali 镜像得先构建出来，比赛模式不会自己建镜像。
- 拿真 token 第一次提交时盯着点。实测时把文档写的三个参数全带上，平台还是回"缺少参数"，八成有个没写进文档的参数。真碰到了先用 `RIONEXT_CONTEST_ANSWER_PARAM` 换参数名试，不用改代码。
- 平台限速恢复大约 40 秒，督导的退避按这个设。也别连续手动 `contest reset`，一样挨限速。

### 数据在哪

数据在 `<data-dir>/contest/`，独立 sqlite，跟主目录的战役互不影响。跑出来的都是标准 RioNext 战役，但工作台默认看不到它们，比赛模式的交互都在 CLI。`contest status` 读状态文件 `contest-state.json`，能看到 pid、轮询次数、每个槽位在干什么、已解出和已隔离的题目清单。`contest stop` 停督导、取消全部战役、杀共享容器。

接口实测记录、实现计划和验收清单在 [docs/contest-mode.md](docs/contest-mode.md)。

## 工作台 UI

```
npm run build          # tsc + vite，产出 dist/ 与 web/dist/
.\rionext.cmd ui       # http://127.0.0.1:7780（--port 改端口）
```

单进程 = HTTP API + 静态前端 + 战役后台执行：UI 里 `创建并 start` 的战役跑在 ui 进程内（和 CLI 同款 Engine、同一把控制器锁），CLI 那边照样 `list`/`status`/`events` 看得到。绑 127.0.0.1、无认证，只在本地用。

页面：总览 / 战役 / 审查中心（待审 flag 徽标数）/ 模型目录（provider、探测、槽位配线）/ 基础设施（Kali 镜像操作走后台任务日志）/ 设置；战役详情含图谱、时间线、看板、观察、覆盖、事件、报告 7 个页签。顶栏 `＋ 新战役` 是三步向导：`--url` 活靶、`--input` 本地附件或附件链接（服务端下载，上传后实时 triage 预览题型）、`--spec` JSON。`⌘K` 命令面板里的每条命令都是真执行，toast 回显等效 CLI。

前端轮询（2s）`events?after=seq` 增量，不推流。开发前端用 `npm run web:dev`（vite，proxy `/api`→7780），先另开一个 `ui` 进程当后端。

Pinned Pi packages: [docs/dependency-integrity.md](docs/dependency-integrity.md).
