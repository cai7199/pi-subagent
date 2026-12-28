# 共享库 lib 的约定

本目录自身的规矩；仓库级规范见根 `AGENTS.md`。模块职责与关键契约见 `lib/README.md`，这里只写代码里读不出来的约定。

## 定位与装载

跨扩展复用的纯函数与宿主适配层：模块进 `extensions/lib/` 的唯一理由是出现第二个消费方。共享算法保持纯函数；提示词适配由调用方显式传入 Pi 实例并挂载；文件 I/O 在调用阶段执行。

- `host.ts` 是唯一允许 import 宿主包（`@earendil-works/pi-coding-agent`）的模块：类型用 `import type`；运行时只有 `componentPrototype()` 一处动态 import（`AssistantMessageComponent` 未走扩展 API）。其余模块需要宿主类型时从 `./host.ts` 取。
- 跨扩展共享状态挂 `globalThis` + `Symbol.for`：宿主 jiti 是 `moduleCache:false`，同一 lib 在两个扩展里各有一份实例。
- **总线准入**：只有「即时通知」进 `bus.ts` 的 `Channels`；带初值、需重放、跨进程的状态（`status-row`、`prompt-guidelines`、账本、心跳文件）不进总线，登记在 README 的跨包协议表即可。信道名是跨包契约，改名要同步双方调用点、README 与测试。
- **装载顺序只有一份**：`extensions/root.ts` 的 `PACKAGES`。`package.json` 的 `pi.extensions` 只指向 `root.ts`，不要在那里排顺序。新增包 = 建 `extensions/<name>/index.ts` + 加入 `PACKAGES`。
- `artifacts` / `artifact-ownership` / `index-transaction` 是 subagent 登记与回收、extension-doctor 只读观察的契约。父会话文件缺失时还需核对任务状态与目录归属；并发登记与清理必须保留彼此的有效行及未知旧行。

## 不变量与易踩点

- `artifacts` 登记与回收必须保留未知行、其他归属记录与旧行字段；JSON 配置回默认值要展开副本，不能污染模块级默认对象；心跳、账本与索引写入必须原子（tmp + rename）。
- `prompt-guidelines` 只追加（走 prompt-diet 的 set/replace 会抹掉别家），规则必须常驻——时隐时现会击穿前缀缓存。
- `status-row`：推送方给着色好的 ANSI，拼合层不重新着色；单个重画回调抛错只记日志、不截断后续；订阅方销毁时解绑。显示端（todo）用 `claimStatusRow(probe)` 登记、`hasStatusRowConsumer()` 探测；probe 三态：true=正在显示，false=运行期活着但暂时不显示（空表摘掉 widget、登记保留），undefined/抛错=运行期已死（清掉）。不要在暂时不显示时返回 false 表示已死——那会毒死重挂载后的登记。没有显示端时推送方自己挂 widget；挂/摘时 `notifyStatusRowChange()`，推送方用 `bindStatusRowChange()` 立即切换，避免双行。
- `ansi-width` 不委托 pi 的 `truncateToWidth`（它会给无色输入注入 SGR 复位）；`tool-path` 只能按观察到的 core 行为对齐，Pi 升级要重验。
- 适配层准入：新代码需要宿主能力（类型、事件名、组件）一律 `from "../lib/host.ts"`；宿主包出现第二个 import 方，`local/test/extensions-architecture.test.ts` 当场红。
- 几个易找错门的模块：宿主适配只在 `host.ts`，跨包即时通知在 `bus.ts`，配置默认值与心跳原子写在 `json-config` / `sweep-heartbeat`，产物账本格式在 `artifacts` / `artifact-ownership` / `index-transaction`，扩展级规则登记在 `prompt-guidelines`，老会话 codemode 工具残留清理在 `active-tools`。

## 怎么验证

- 升级 Pi 的流程：`node local/scripts/host-api.mjs <旧版本> <新版本>` 看成员级增删改（标「本仓在用」的逐条复核）→ 改 `host.ts`（含头注释的「当前对齐」版本）→ 跑守卫测试（`local/test/host-api.test.ts` 钉住版本号）→ 启动一次看 `/doctor`。
- 改共享模块跑 `node local/scripts/typecheck.mjs` 与相应测试；`local/test/extensions-architecture.test.ts` 管依赖方向与适配层准入，`local/test/host-api.test.ts` 管宿主版本对齐。
