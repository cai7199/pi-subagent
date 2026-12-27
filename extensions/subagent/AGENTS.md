# 子代理扩展的约定

本目录自身的规矩；仓库级规范见根 `AGENTS.md`。

## 它做什么

主代理通过 `subagent` 派发任务（任务书预检、并发上限与 FIFO 排队），父进程 spawn 常驻子进程 `node <cli> --mode rpc`（prompt 走 stdin，不进 argv），子进程事件流逐行回传；子侧 `report` 工具校验通过后把 `report.json` / `report.md` 写进任务目录，父侧把结果注入主会话。worker 在一次性 worktree 中工作，补丁由父侧导出并 `merge` / `drop`。

- 工具：`subagent`（派发）与 `subagent_ops`（`status` / `interrupt` / `resume` / `reply` / `merge` / `drop`）都以 `exposure: "codemode"` 注册，共用命名空间 `subagent`；行为规则走扩展级 `registerPromptGuidelines`，不要放回工具级 `promptGuidelines`。`session_start` 与 `session_tree` 经 `lib/active-tools.ts` 清理老会话 `/reload` 或 `/tree` 恢复的 codemode active 声明。
- 任务目录统一在**被派活仓库**的 `.git/subagents/<父会话 id>/tasks/<taskId>/`，不在会话 cwd 的仓库里。状态机与账本在 `state.ts` / `types.ts`。
- **主会话工作区感知**（`presence.ts`，与任务/产物账本完全分开）：每个顶层会话在 `<agentDir>/workspace-presence/<sessionId>.json` 写心跳、工作区 key 与最近触碰文件（串行异步原子写）；`workspaceKey` 取 `git rev-parse --show-toplevel` 的 `pathKey`，非 git 仓退回规范化 cwd。`session_start` 发现同仓其他活跃会话时在下一轮 `before_agent_start` 注入一次性简短的 `workspace-peer-note` custom message；已有会话在下一次 `before_agent_start` 对比已知 peer，发现新加入会话时也注入同样的 custom message（同一加入事件只提醒一次）。不弹 UI 气泡。若本会话有可用的 intercom 工具（在生成提示时由 `pi.getAllTools()` 动态检测，例如 intercom-bridge 暴露的 codemode `intercom`），一次性提示末尾条件追加通信提示（codemode 走 `tools.intercom`，direct 走 `intercom`）；无该工具或检测异常时不追加。**只做活跃感知，不做写冲突检测/拦截**（同文件写入保护归 write-guard，且 edit 自带精确匹配校验）。
- 依赖单向：`subagent/* → extensions/lib/`，`lib/` 不反向 import `subagent/`；入口 `index.ts` 不被别处当库 import。只有一个消费方的模块留在包内，出现第二个再下沉 lib。

## 提示词、agent 与派发契约

- `contract.ts` 是提示词与 schema 的唯一真源（任务书、三套 report、`ask_parent`、拦截/催缴文案、内置 agent 原文、命名空间 catalog）；命名空间常量下沉在 `lib/subagent-namespace.ts` 并由 `contract.ts` re-export（`intercom-bridge` 共用同一对象/文案）。不 import pi，不注册任何东西，不发请求。
- agent 定义从 `<agentDir>/agents/` 读取，读不到再用内置 `BUILTIN_AGENT_SOURCES`（worker / explorer；本地样例 `reviewer`）。文件名即 agent 名（`_` 开头跳过）；同名 md 整体覆盖内置项，不做逐字段合并；写坏时退回内置并记一条 issue。用户目录存在时不会自动继承包内 reviewer，需要就复制过去。frontmatter 合法键、默认值与报错说明由 `agents.ts` 的 `AGENT_FRONTMATTER_KEY_DOCS` 和 `parseAgentSpec` 生成，文档不另抄键表。
- report schema 按 agent 名路由（`reportParametersFor`）：explorer / reviewer 各有 schema，其余名字（含新建 agent）走 worker schema。子进程工具面由父侧强制补齐 `report` 与 `ask_parent`（三种角色都有，md 不可删）。
- 子进程使用父进程实际 CLI；嵌入式父进程可用 `PI_SUBAGENT_CLI` 指定同一发行版入口。会话根按宿主 session ID 定位，旧会话文件名派生的目录继续可读。
- 子进程以 `--system-prompt` 启动时 pi 的 `buildRules` 不执行，`child-rules.ts` 按 `selectedTools` 过滤工具规则并从 `lib/prompt-guidelines.ts` 取扩展级规则，写进 `sections.rules`；这是能力补丁，不复制文案真源。
- 通用提示词纪律见 skill `prompt-schema-contract`。任务数/并发等上限只在代码常量里（`MAX_TASKS_PER_CALL`、`MAX_RUNNING` 等），文档不抄数字；派发与 `execute` 双重检查。

## 主代理侧读什么

- 派发任务可选 `delivery`：`steer`（缺省，在下一模型步骤插入回执）或 `followUp`（等父代理自然收尾时再插）；随 `TaskSpec` 落盘，`recover` / `resume` 继承，投递在 `inject.ts` 按 kind+delivery 分组发送。
- `subagent_ops status`：运行时状态标签与 `report:` 交付状态分开显示；`done · report: blocked` 表示任务已收卷但缺少交付，应取分支产出并另派任务补缺，`resume` / `reply` 到不了已终结任务。完成回执另显示 `delivery:` 阶段：`pending`（终态待交宿主）/`awaiting parent`（已交宿主、父模型尚未消费）/`consumed`（父请求 `context` 钩子观测到回执）/`retry (...)`（同步发送失败重试中）；任务选了 `followUp` 投递时阶段后追加 `(followUp)`（等待父代理自然收尾，比默认 steer 等得久），status/widget/F2 同口径；终态但 awaiting/retry 的任务在 widget 与 F2 列表保持可见，消费后消失，首次投递失败弹 warning。状态真变（完结/新提问/新任务/投递阶段）才重排全表；窗口内无变化时重复查询只回警告，再继续查直接 `isError` 拒绝（文案说明不是工具失败）；计数由工具调用、请求输入等事件重置（忽略 codemode 容器与 status 自身）。
- taskId 宽容解析（如 `2-c939` → `t2-c939`）：唯一近似照收，多命中列候选，全不中列本会话现有 id。
- 零任务派发不建任务根、回执不带 `dir:`；accepted 的 `dir:` 是解析出的真实路径，保留。
- **任务根三路合流**（`indexRoots`）：① 会话根本身；② 本会话 `index.json` 里记录的 `root`（旧数据无 root 用会话根）；③ 产物账本 `<agentDir>/subagent-artifacts.jsonl` 中本会话登记过的根。任何一路缺失不影响其他路；cwd 换过仓库时只有第三路记得旧任务。
- 写侧 `state.ts` 的 `writeIndexGrouped` 按 `meta.root` 一组一本账写各自的 `index.json`；旧行按任务目录是否仍在盘上判存亡，行内带 `root` 的指路牌不能删（否则重启后找不到跳仓任务）。已知但目录不存在的根只删账本并 `pruneEmptyRoot` 空目录（绝不递归，根里还有 sessions/report/tmp 就留手）。跳仓派发时先用 `registerBaseOnce` 登记该仓 base；`recover` / `locateTask` / `knownTaskIds` 同口径走 `indexRoots`，旧数据没有索引也能从 `tasks/` 捞回；补送看 `meta.delivered`，不重复注入。

## 模块分工

- 入口与契约：`index.ts`（两工具注册、预检/排队、注入/催缴/收尾、取消与父死子死）、`contract.ts`、`agents.ts`、`types.ts`、`state.ts`、`retention.ts`（任务 runtime 内存保留/淘汰纯策略）、`child.ts`（子侧 report/ask_parent 与提交后停机门）、`child-rules.ts`。
- 通信与注入：`rpc.ts`（子进程 spawn、JSON 行筛选、自动重试、网络闸门挂载）、`logsink.ts`（事件流攒批落盘）、`inject.ts`（完成/提问注入与同 tick 合并；`onFailure` 钩子暴露同步发送失败）、`tail-read.ts`（面板尾部预览）、`monitor.ts`（settle 催缴判定）、`revive.ts`（进程死但任务未完成的唤醒判定与重置）、`shared.ts`（崩溃重跑与首句拼装）。`index.ts` 把回执投递状态落在 `meta.deliveryQueuedAt` / `deliveryConsumedAt` / `deliveryError` / `deliveryFailedAt` / `deliveryAttempts`，其中消费时间由父请求 `context` 钩子看到 `<subagent id=...>` custom 消息时写入；`delivered` 仍只表示已交宿主，不冒充父模型已消费。
- 主会话感知：`presence.ts`（同仓活跃会话心跳、工作区 key、加入提醒；独立于任务账本）、`question-note.ts`（用户消息带中英文问号 `?`/`？`，或含「告诉我/通知我/跟我说一下/解释一下/解释下/说明一下/tell me/notify me/let me know」等明确回复要求时触发；先剔除代码块/行内代码/URL，再在下一拍请求附一条隐藏的一次性英文提醒（挂在 `context_with_system`，排在所有 `context` 处理器之后，避免插队破坏 context-manager 的投影对齐），不写会话；入口 `index.ts` 在子进程守卫后调用 `installQuestionNote(pi)`）。
- 仓库与回收：`worktree.ts`（建/导出/合并/丢弃，收尾写 `ignored.txt` 不自动删移）、`git.ts`、`sweep-artifacts.ts`（孤儿产物/未登记会话目录/worktree 与分支回收）、`owner-index.ts`（账本归属分组与删除；锁内重读走 `lib/index-transaction.ts`）。
- 显示：`widget.ts`（右侧状态摘要）、`status-row` 协作（todo 消费方存在时推右段，否则自挂 widget；挂/摘由 `notifyStatusRowChange` 即时切换）、`watch.ts`（F2 浮层）、`subagent-panel.ts`（面板/widget/注入/回执纯渲染）。
- 沙箱与网络：`sandbox.ts`（工具路径与命令闸门、安装/发布类命令拒绝、`paths.log` 审计）、`lowpriv-setup.ts` / `lowpriv-config.ts` / `lowpriv-runtime.ts`（Windows 低权隔离，macOS/Linux 为 `unsupported` 且不提示 `/subagent-setup`）、`net-policy.ts` / `net-gate.cjs`（网络策略与 Node 预加载闸门）、`deps-guard.ts`（依赖树定位与权限诊断）。边界细节见 [子代理沙箱边界](../../../docs/subagent-sandbox-boundary.md)。

## 回收与清理不变量

- **会话启动清扫**（`session_start` 后 fire-and-forget，不阻塞、不抛、单任务失败只留残留）。判据按本会话 `index.json` 各 root 扇出；缺 meta/读不出则跳过：
  1. 活动任务、未知所有者、有未提交改动的 worktree 均保留；只摘可核实为最终提交且 git 同意的 done worktree。
  2. 可唤醒终态（`fail` / `timeout` / `aborted`）且 worktree 已不存在时，只删 `tmp/`，`sessions/` 与任务目录必须保留（`resume` 要靠会话文件恢复）。
  3. 已 done 的产物超过过期时间后，只有从未创建工作树或已确认合入且引用已回收的任务可整删；其余任务可瘦身，保留 `report.json`、`meta.json` 与 `patch.diff`。
- **跨会话巡检**：派发时把产物根登记到 `<agentDir>/subagent-artifacts.jsonl`；每次启动从账本取其他会话的产物根按同一判据清理，单次扫描数量、轮转上限与游标（`subagent-reclaim-cursor.json`）由 `worktree.ts` 常量控制；本会话根跳过；账本缺失/坏行/游标损坏静默跳过。
- **手动 `/subagent-prune`**：与启动 prune 同一分类判据，但外会话根不做轮转窗口截断——全量扫描账本登记的外会话根并按 `indexRoots` 扇出，且不读写 `subagent-reclaim-cursor.json`。否则会漏掉开机摘要刚点名的窗口外分支（提示 N 条、命令却回 nothing needs a decision）。
- **孤儿回收**（`sweep-artifacts.ts`，启动清扫第 ④ 步）：对象是父会话文件已消失、超过宽限期且归属可核实的产物。`sweepOrphanedArtifacts` 收已消失会话的任务根（删前重读账本复核归属，先清 git 尾巴再删目录）、`sweepOrphanedArtifactDirs` 处理未登记目录（账本内有、活会话、当前会话、形如 `local-<pid>` 无可核身份者跳过并报原因）、`sweepOrphanedWorktrees` 只动身份可核实、tip 已被 HEAD 包含且 git 同意摘除的 worktree/分支。
- **删除顺序不变式**：凡会删 git worktree 的操作，一律先 `git worktree remove`（摘 `<commonDir>/worktrees` 登记）→ 按需删分支 → 删任务目录；顺序反了会留下指向不存在目录的幽灵登记。`dropWorktree`、merge 成功后摘登记、启动回收仅自动删除 tip 已纳入 HEAD 的分支引用；显式 merge 记录补丁哈希，只有完整接收且 tip 未变才回收引用。补丁反向/跨文件文本匹配可用于人工核对。
- 清理日志写 `<agentDir>/subagent-sweep.jsonl`，同步写 `subagent-sweep-heartbeat.json`（extension-doctor 关心这一份）；测试用 `drainStartupSweep()` 等清扫落定。回收对象与被派活仓库走，不在会话 cwd 的仓库；回收健康度只由 extension-doctor 观察，不修不删。
- **内存保留与解析不变量**：`tasks`/`order` 只保留最近 `retention.ts` 的 `MAX_RETAINED_TASKS` 条 runtime；超限按 `order` 从旧到新淘汰终态且已投递任务（活跃/未投递/收尾中/注入中/resume 中不淘汰），清 `sinks`（先清空防晚到 flush 重建目录）、`lastMetaWrite`、`fallbackNoticeShown`，但保留 `issued` 防 id 复用。任务目录、`meta.json`、index 行留在盘上，按 id 查询/`resume`/`drop` 仍走磁盘回退；`pruneRetainedTasks` 在 tick 与 `session_start` 恢复后调用。同一轮完成回执的 `patch.diff` 由 `finalize.ts` 解析一次，传给 `report.md` 与 `renderInjection`（`files`/`prompts`/`outside` 共用）；`renderRecovered` 同样只解析一次；merge/prune 的按需解析不共享缓存。
- Sandbox 的路径闸覆盖 `PATH_TOOLS`（含四个 `office__*`，`office_read`/`office_render` 按读、`office_write`/`office_edit` 按写、`out_dir` 恒按写）与命令工具；office 写盘走 Python 子进程，回退模式由工具路径闸检查，Windows ACL 模式下 Python 继承任务令牌。未配置低权/卷不支持/桥接失败时回退内置命令与路径检查。

## 验证

- `node local/scripts/typecheck.mjs`，再跑相关测试：`tests/subagent.test.mjs`、`tests/subagent-roster.test.mjs`、`tests/subagent-agent-shell.test.mjs`、`tests/prompt-check.test.mjs`（以及改动模块对应的 `local/test/subagent-workspace-presence.test.ts`、`local/test/extensions-architecture.test.ts` 等）。
- 冒烟步骤见 [子代理冒烟](../../../docs/subagent-smoke.md)；设计背景见 `archive/historical-docs-2026H2.zip` 与 `docs/subagent-*`（历史设计文档，仅作参考，非现行契约）。
- 回归检查：改提示词先改 `contract.ts`；agent 行为改 `BUILTIN_AGENT_SOURCES` 或用户覆盖 md；任务目录/回收改动重点覆盖「合并/丢弃后的引用与分支回收」以及「启动清扫保留 sessions 文件」。`node --test` 仅剥类型不查类型，导出签名改动不会让测试变红。
