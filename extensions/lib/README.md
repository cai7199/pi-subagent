# lib — 本地扩展共享工具层

跨扩展的公共实现。路径比较、配置读取、产物账本、原子写等逻辑原先散落在多个扩展里各写一份，收拢到这里保证同一逻辑只有一份实现。

- 无构建链：全部 `.ts` 直加载，按 `./lib/<name>.ts` 或 `../lib/<name>.ts` import。
- 模块进 `lib/` 的唯一理由是出现第二个消费方；只有一个消费方的逻辑留在该扩展内。完整调用方名单可用 `rg "../lib/<模块名>" local/extensions` 查看。

## 跨包协议

| 接口或文件 | 写入方 → 读取方 | 契约 |
|---|---|---|
| `pi.events` 的 `subagent_busy` | subagent → todo（经 `bus.ts`） | `running` 是当前运行数；大于零时推迟清单提醒。信道名、载荷与 `Channels`、两处调用点和测试同步改。 |
| `status-row` | subagent → todo | 右段是可选的 ANSI 文本。推送方负责清空，面板卸载时解绑重绘回调；显示端用 `claimStatusRow(probe)` 登记、`hasStatusRowConsumer()` 探测（probe 三态：显示中 true / 活着但空表 false / 运行期死 undefined）。无消费方时推送方自挂 widget；挂载变化用 `bindStatusRowChange()` / `notifyStatusRowChange()` 即时通知。 |
| `prompt-guidelines` | ask、skill-latch、subagent、todo → Pi 提示词构建；subagent 子规则重建与 prompt-diet 诊断读取 | 每个来源登记一组常驻规则，在 `before_agent_start` 追加；强制提示词可覆盖构建结果。规则文本改动要同步 prompt-diet 的扫描/测试口径。 |
| `subagent-artifacts.jsonl` | subagent 登记并回收，extension-doctor 观察 | 保留旧行的 `root`、`sessionId`、`sessionFile` 与可选 `at`；索引、目录、会话及任务状态共同确定归属。 |
| `subagent-sweep-heartbeat.json` | subagent 启动清扫链 → extension-doctor | `at` 记录该轮巡检完成时间，原子写。读方只认 subagent 这一份（不读已退休的 ACP 心跳文件），区分首次运行、扫描未完成与长期停滞；缺失或坏文件按健康处理。 |
| `repo-ensure` | auto-git 与 subagent 共用 | 默认配置来自随 auto-git 分发的 JSON，`AUTO_GIT_CONFIG` 可覆盖；探测仓库、初始化与建立首提交各有独立语义。 |
| `skill-latch-bridge` | 双向：skill-latch（发布保护定位）↔ context-manager（发布存在标记） | `globalThis` 挂两个 `Symbol.for` 协议：`pi.skill-latch.protection/v1` 的 `SkillLatchProtectionProvider` 提供 `latchedBodyIndexes(messages)` 返回当前消息数组里被钉住的 SKILL.md 读取结果下标（只用于推荐候选临时避让，不改 compress 校验）；`pi.context-manager.presence/v1` 让 skill-latch 感知启用的 context-manager，并通过共享 `CONTEXT_MANAGER_NUDGE_TAG` / `isContextManagerNudgeMessage` 只在带 nudge 的请求附加边界行（无 context-manager 时每轮兜底）。旧实例定向撤销不误删新实例。 |

## 宿主校验层的类型强转（写测试前先看）

- Pi / codemode 在调用工具 `execute` 前会做 schema 类型强转：数字字符串（如 `delayMinutes:"5"`）会先变成数字，标量字符串传给数组字段（如 `brief.paths:"src/*"`）会先折成单元素数组。这种强转发生在宿主/codemode 校验层，扩展内部的“严格拒绝非数组/非数字”分支在正常 codemode 调用路径上通常不可达。
- 与 `tool-params.ts` 的 `unpackParam` 不同：后者处理的是 provider 把整个数组/对象 JSON 编码成字符串的双重编码，发生在扩展 execute 层。写对抗测试时，若想验证严格拒收分支，应使用宿主强转后仍非法的形状（如对象/空串）、或直接调用 `execute`；不要依赖 `"5"` / 标量字符串必被拒。

## 模块

### 宿主与通道

- `host.ts` — 宿主类型与易碎点的唯一出口。类型全为 `import type`；运行时辅助：`componentPrototype()`（thinking-fold 用，唯一动态读宿主 `AssistantMessageComponent`）、`notify` / `setStatus` / `repaint`（headless 下吞掉 UI 调用，`setStatus` 返回布尔，`repaint` 回退 `setStatus(key, undefined)` 刷帧）、`sessionFileOf(ctx)`（旧宿主或 `--no-session` 下安全取会话文件）。
- `bus.ts` — 基于官方 `pi.events` 的类型化信道表：`Channels`、`emitChannel`、`onChannel`。只承载即时通知；总线抛错不外泄，`onChannel` 返回解绑函数。
- `subagent-namespace.ts` — 共享的 codemode `subagent` 命名空间常量（description/instructions 固定不变，避免改写提示词前缀）；`subagent/contract.ts` re-export，供 subagent 两个工具与 `intercom-bridge` 的 `intercom` 工具共用。
- `safe-read.ts` — `safeRead(read)` 把过期 ctx 上的读取异常吞成 undefined（widget 刷新、子进程结果序列化、日志 flush 等迟到回调用）。
- `identity.ts` — 主代理/子代理身份只认 `SUBAGENT_AGENT` 环境变量（`SUBAGENT_ENV_KEY`；值 explorer/worker/reviewer，缺失即主代理）。不要用 `hasUI` 判身份，RPC 模式也是 true。
- `active-tools.ts` — `dropCodemodeToolsOnSessionStart(pi, names)`：老会话 `/reload` 会沿用旧 active 表且不过滤 codemode，需在 `session_start` 剔除 `ask_user`、`subagent`、`subagent_ops` 等残留；`/tree` 后的 `session_tree` 也会从 transcript 恢复旧 active 声明，同样剔除。新会话无此残留。
- `skill-latch-bridge.ts` — skill-latch ↔ context-manager 的双向桥：skill-latch 发布技能正文定位函数（`publishSkillLatchProtection` / `unpublishSkillLatchProtection` / `skillLatchProtectionProvider`），context-manager 发布启用标记（`publishContextManagerPresence` / `unpublishContextManagerPresence` / `isContextManagerPresent`），并共享 `CONTEXT_MANAGER_NUDGE_TAG` 与 `isContextManagerNudgeMessage`；全局 Symbol 共享、支持旧实例定向撤销。推荐屏障只影响建议列表，不做硬保护；边界行门控见 skill-latch。

### 路径与仓库

- `paths.ts` — 路径比较键与展开：`pathKey`（绝对化 + realpath + 去尾斜杠 + win32 小写）、`inside`（含 junction/symlink 逃逸判否）、`expandUserPath` / `expandTilde`。
- `tool-path.ts` — 对齐 Pi 1.11 内置文件工具路径清洗。`normalizeToolPath` 不绝对化，保留开头 `@` 前缀与 Unicode 空格，只做 win32 shell 路径、`file://`、`~` 转换；`toolPath(input, cwd)` 洗完绝对化（cwd 空格不改写），非法路径抛 `Invalid file path`；`readPath` 按 Pi 1.11 `readCandidates` 顺序试探存在路径（原样 → 窄空格/NFD/弯引号等变体 → Unicode 空格换 ASCII 后再试变体；ENOENT 才试下一个）。
- `repo-ensure.ts` — 让目录成为可用 git 仓库，供 auto-git（同步，在工具调用前）与 subagent（异步，worktree 前自愈）共用。包含：`loadConfig` / `normalizeConfig` / `DEFAULT_CONFIG` / `AUTO_GIT_CONFIG`、`createConfigReader`、`expandDenyEntry` / `expandDenyEntries`、`gitEnabledOverride` / `setGitEnabledOverride`、`ensureRepo` / `ensureRepoAsync`（返回 `initialized | already | denied | missing | no-git | failed`）、`denyReason`（盘根/家目录/系统目录/AppData/凭据目录/agent 目录/node_modules/.git 等内置保护与用户 deny 列表；用户 deny 的 `${VAR}`/`%VAR%` 占位符在消费层统一展开，失效条目忽略）、`writeIgnore`（仅新建，`wx`）、`spawnGit` / `runRepoGit`、`repoRoot` / `isWorkTreeOf` / `toplevelOf` / `commitOf`（探针解释明确区分空仓库的 `rev-parse HEAD` 字面输出）、`hasHead` / `ensureBaseline` / `ensureBaselineAsync`（只补空提交，用户身份失败才用一次性兜底身份）。

### 产物账本与回收

- `artifacts.ts` — 子代理产物登记格式：每条 `ArtifactEntry` 为 `{ root, sessionId, sessionFile, at? }`；`registerArtifacts` 先取归属对象锁再短事务追加；`rewriteIndex` 以 tmp + rename 替换，调用方须保留未知行与其他归属记录。登记/回收实现在 subagent，extension-doctor 只读。
- `artifact-ownership.ts` — 回收口径：`ownerPathKey`、`SESSION_OWNER_GRACE_MS`、`readTaskOwnership` / `taskOwnerState`（`live | orphan | unknown`）、`artifactTaskDirs`（读不全返回 null）。当前回收归 subagent 扩展。
- `index-transaction.ts` — 索引写入的跨进程锁事务：`withIndexTransaction`（原子发布锁目录、回收已退出持有者的锁、处理 win32 共享错误退避）、`withIndexOwner`、`readIndexLines`、`retryIndexSharing`。按归属分组删行的 `owner-index.ts` 已搬回 `subagent/`（只剩一个消费方），锁内重读与归属键仍共享。
- `ledger.ts` — `capLedgerLines(file, keepLines)` 给巡检账本封顶（不设 TTL），超过才同目录 tmp→rename 原子重写；读/写失败一律吞掉。现行消费方为 subagent 的巡检账本。
- `sweep-heartbeat.ts` — 巡检心跳文件名 `subagent-sweep-heartbeat.json`：`writeSweepHeartbeat`（原子落盘）与 `readSweepHeartbeat`（返回 `{ exists, atMs }`）。**有两个消费方且读方在别的包**，所以留在 lib。

### 布局、渲染与状态行

- `overlay.ts` — 浮层公共边框与按键：`panelWidth` / `clampPanelWidth` / `panelFrame` / `fitLine` / `matchesKey`（兼容传统终端、CSI-u 与带修饰键的方向键）；消费方 `btw/overlay.ts`、`subagent/watch.ts`、`timer/event-ui.ts` 负责内容清理、滚动与关闭。`subagent` 发布包内另有一份同步副本，改动要同时同步 `packages/pi-subagent/extensions/lib/overlay.ts`。
- `ansi-width.ts` — ANSI 感知列宽与截断的唯一事实源。量宽优先委托 pi-tui 的 `visibleWidth`，脱离 pi 进程时回退手写宽表（零宽、combining、emoji 簇口径一致）；截断一律本地按 grapheme 聚类，不委托 `truncateToWidth`（避免注入输入中没有的 SGR）；`stripSgr` 只剥 SGR，`stripAnsi` 剥 OSC/CSI 等全部转义；`truncateAnsiSafe` / `clipPlain` / `wrapAnsi` 供 ask 浮层、btw、subagent 使用；`escapeEnd` 识别完整转义序列结尾。
- `status-row.ts` — 右侧状态文本注册表与拼行：`setRightText` / `getRightText`、`claimStatusRow(probe)` / `hasStatusRowConsumer`、`bindStatusRowChange` / `notifyStatusRowChange`、`bindRedraw`、`composeRow(left, right, width)`（右侧优先、留 inset，两侧各自着色、拼合层不重新着色）。消费方 subagent（推送）与 todo（展示）。

### 配置、环境与通用工具

- `agent-dir.ts` — `agentDir()`：`PI_CODING_AGENT_DIR` 非空用它，否则 `~/.pi/agent`。消费方含 subagent、skill-latch、extension-doctor、timer；prompt-diet 自带一份是刻意的（整目录可单独拷出去加载）。
- `json-config.ts` — `loadJsonConfig<T>(file, defaults, normalize?)`：读文件 → parse → normalize，失败一律返回 defaults 的展开副本，不污染默认对象。env 覆盖、路径与各家 normalize 留在调用方。
- `env.ts` — `readEnvInt(env, name, fallback)`：trim、空/缺省回落、`Number` 解析，非有限为负数回落，合法值 `Math.floor`（0 合法，常表示关闭）。
- `tool-params.ts` — `unpackParam(raw)`：兼容 provider 把数组/对象整体 JSON 编码成字符串。schema 层加裸 `Type.String()` 分支放行（不带描述），execute 层解包后按条校验；非字符串原样返回，字符串解析失败返回 undefined。
- `auto-collapse.ts` — 面板首屏短暂展开、延时后自动收回的计时器；`autoCollapseMs(env?)` 支持 `PI_WIDGET_AUTOCOLLAPSE_MS` 覆盖，0/负数关闭，非法值回默认；`createAutoCollapse(delay, onCollapse)` 的计时器 unref，到点由调用方改状态重画；调用方收到手动切换时 `cancel`。
- `atomic-write.ts` — `writeFileAtomic` / `writeJsonAtomic` / `writeJsonAtomicInNewDir`：同目录 tmp + rename，失败清理残骸后抛原错。消费方 subagent/state、thinking-fold/config-io、timer/event-store；prompt-diet 为可独立拷贝自带一份。
- `prompt-guidelines.ts` — `registerPromptGuidelines(pi, source, lines)`：每个来源挂一个 `before_agent_start` 处理器，向 `event.systemPromptOptions.promptGuidelines` 追加并常驻；注册表按 ExtensionAPI 实例与 options 隔离（WeakMap），`registeredPromptGuidelines(options?)` 供 subagent 子规则重建与 prompt-diet 诊断读取。不要改用 prompt-diet 的 set/replace。
- `session-limits.ts` — `PENDING_SESSIONS_MAX`：subagent 跨会话单次回收上限与 extension-doctor 积压阈值共用的同一个上限。
