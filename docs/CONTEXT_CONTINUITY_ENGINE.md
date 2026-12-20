# VCP 原生上下文连续性引擎（CCE）开发规范

**施工基线 v2.0 · 2026-12-20 · 溟月 · @p90jf · 继承 v1.0 @pxkjh**

> 决策：允许跨 VCPChat / VCPToolBox 大改。正常续聊原位继承、只追加变化；普通过时信息有界驻留、集中回收；明确清除、撤权、删改优先于缓存，允许必要重算。目标是让模型看见正确的历史，而不是让历史永远不能动。
>
> **本次只更新施工合同。** §21–26 是拟建能力，不代表已经实现或获准上线。§1–17 保留基础约束与实验口径，§18–20 为 P1–P3 分期记录。后续排期以 §15、§17、§26 为准，安全不变量不降级。文档 v2 不等于配置升版，不授权开启生产开关、保留敏感正文、重启或付费回放。

**从这里接手**：先读 §17 的现状与首张工单，再读 §21–22 双端权责与提交、§23–24 注入与遗忘、§25–26 验收与拆单。P0 观测见 §5–8；插件和工具见 §4、§9–11；成本与回退见 §12–16。相关契约：[Context Lens V1](./CONTEXT_LENS_V1.md) · [断点压缩](./LOOP_CONTEXT_COMPACTION.md) · [向量 Context Bridge](./CONTEXT_BRIDGE.md) · [插件生态](./PLUGIN_ECOSYSTEM.md)。

## 1. 目标、架构决策与非目标

目标是**在相同任务质量、权限与预算约束下，降低整个任务的重复输入成本和首 Token 延迟**。命中率是诊断量，不是唯一优化目标。VCP 不持有供应商 KV，能控制的是给上游的输入、路由选择和变更时机。

| 方案 | 可以解决 | 无法独立解决 | 决策 |
|---|---|---|---|
| 第 13 个普通预处理插件 | 局部托盘布局、文本整理 | 插件之后的变换、续跳、实际重试、响应确认 | 不采用为控制面 |
| 外置 ChainGate | 多客户端共用、观察线协议 | 难获插件来源、编辑与权限生命周期；可能双重改写 | 独立对照，不默认串联 |
| 宿主原生模块 + 可选插件登记 | 从组装到派发、回报的统一关联 | 仅有指纹不能回放已缺席的注入 | 保留为基础 |
| 双端会话投影（Session Context Surface） | VChat 提供有效历史锚点，ToolBox 只回放仍获准的派生片段 | 需要可验证版本、撤销和来源，不保证上游命中 | **v2 主线** |
| 完整替换为 DSH 事件内核 | 统一所有会话事件 | 迁移成本高，破坏第三方兼容性风险大 | 不作为前置条件 |

第一版只覆盖 `chatCompletionHandler` 驱动的 Chat 上游主链。其他协议若通过桥转为 Chat，只标记看得见的桥后输入，不推断桥前/桥后等价；原生 Responses、Anthropic、Gemini 入口需各自适配和验收。外部 ResolveContext、摘要旁路、向量化、独立代理请求不进入主会话提交链。

不修改 VChat 的持久聊天记录；不把用户侧文本摘要反向拼成原生工具调用；不再造 RiverMemo、OneRing、BackendCompaction 或第三个切窗器；不默认添加 `cache_control` / `prompt_cache_key`；不把全量请求或上游响应写入新数据库。检测到部署了其他有状态历史改写器时，只允许观测，直到明确哪一层是唯一写入者。由管理员配置该边界，不能仅靠 URL 猜测。

## 2. 证据与需要证伪的假设

### 2.1 初始样本（已观察，非上线基准）

来源：本机 `data/backend-compaction/telemetry/compaction-YYYY-MM-DD.jsonl`，2026-12-13 至 19 日取样时刻。按当时筛选口径，单派发、单次有效用量摘要 250 条，216 条缓存记零；按会话、作用域、实际模型分组，去重叠后五分钟内续接样本 128 条，105 条记零，累计缓存读 1,437,224 / 输入 13,907,833 ≈ 10.33%。另有压缩前有缓存基线的 36 条压缩结算，29 条按旧成本模型估计下一跳净收益为负。12 月 19 日 12 条 Todo 结算集中在两个会话，不是 12 个独立实验。

`request_summary` 保存最近一次有效 usage，不是逐跳总账；`decision` 可重复引用同一 usage；`finalContextStore` 只关联首跳。旧解析存在 `Number(null) === 0`、真值分支丢失显式零、兼容字段不同等问题。上述数字只说明调查优先级，不能证明某个插件造成损失，也不能直接当作账单。日志会滚动过期，验收使用新口径、固定样本及可复跑脚本。

### 2.2 最小反例（已做内存实验）

`TarSysPrompt` 涉及城市、天气、日期、星期和秒级时间。合成历史，其他宏保持未展开，调用真实 MemoryThinkingTray，对比跨轮追加：Nova 原模板改变时钟时首个不同消息索引为 0，固定时钟为 97；仅在实验内将该宏包入托盘后为 97；溟月原布局为 97。索引从 0 开始。**消息 0 变化不等于共同 Token 前缀为零**。测试不含完整管线、中继、供应商，不是收益实测。角色核心的位置可能有刻意的行为设计，禁止自动迁移。

| 假设 | 单变量实验 | 不支持此假设的结果 |
|---|---|---|
| H1 时钟截断头部 | 同 Agent、同历史，仅切换时间及其放置位置 | 最终消息前缀无变化，或渠道命中不随其变化 |
| H2 工具间刷新改写旧块 | 真 system RAG 与虚拟 user 托盘分别触发刷新；比较刷新前后摘要 | 未匹配有效块、替换内容相同或差异未进入派发 |
| H3 Todo 立即折叠过早 | 同任务、同水位，比较立即应用与延迟应用，计到任务结束 | 立即应用在相同质量下总成本更低 |
| H4 上游无法兑现 | 固定可控路由、足够长的合成前缀，原样重放与单纯尾部追加 | 原样重放明显命中而 VCP 早期前缀分叉，应先查组装 |
| H5 只是用量口径 | 合成缺失、显式零、异名字段、流末多帧；核对原生字段存在性 | 已可靠回报明确零且同渠道对照有正值 |

Nova 与溟月可作不同布局的回归夹具，不能只比较两个 Agent 的线上命中率来推断布局因果。

## 3. 不变量与权威来源

优先级从高到低：权限/删除/隔离 → 协议与用户意图 → 硬预算 → 记忆及时性及工具完整性 → 成本与延迟。前项失败时不得以命中率为由放行。

1. **当前逻辑历史为真源。** VChat 本次发送的有效历史、已授权 OneRing 映射和当前规则决定可见内容；CCE 轨迹不是恢复库。无法区分编辑、删除、截断、分支或缺席时，只用现有可信管线结果，不能把缺失内容补回。
2. **已提交轨迹只提供表示。** 同逻辑片段、同版本、同作用域、同角色和相同邻接约束都成立时才允许优化。单靠文本相同、同一个路径或相同用户锚点不够。
3. **不能改权限层级。** 禁止把 system 指令降成 user、把网页或检索结果升成 system、复活被工具闸门剔除的工具。撤权、删除与隐私失效不允许用尾部纠正替代实际移除。删改同时使派生摘要、记忆存在性及待提交候选失效。
4. **协议原子性。** 原生调用及全部对应结果、附件绑定、原生不透明字段、顺序、空值与缺省区别须保留。未知对象不重写；工具组未闭合时禁止在中间插楼。显示文本不是原生调用凭据。
5. **先验证再派发，先完成再提交。** 候选失败回到本次原生请求并重新通过原有权限、协议、预算检查。原生也不合格时按现有错误路径停止，不能为回退绕过检查。日志失败不能影响主请求。
6. **观察与执行隔离。** 纯观测（`observe` 且行为特性全关）和各特性的影子逻辑不改变网络请求、插件参数语义、重试、工具执行、压缩决策、客户端 SSE 帧或已有数据库。影子计划不得触发额外检索、摘要 API、模型调用或插件副作用。

## 4. 接线图与工程边界

```mermaid
flowchart TD
  A[客户端原始历史] --> B[建立请求身份和只读基线]
  B --> C[Tavern 选模 变量展开]
  C --> D[可排序预处理管线]
  D --> E[后处理 角色分割 压缩 预算准备]
  E --> F[工具投影 权限门控 断点拼接]
  F --> G[候选规划及最终校验]
  G --> H[重试层确定实际模型和发送体]
  H --> I[每次 fetch 前观测]
  I --> J[响应消费及结算]
  J -->|失败或取消| K[丢弃候选]
  J -->|完整有效| L[按版本提交]
  L -->|工具续跳| M[追加工具事务及必要状态]
  M --> F
  L -->|下次新请求| B
  C -.-> N[片段来源与阶段摘要]
  D -.-> N
  E -.-> N
  N -.-> G
```

图中 F 为逻辑汇合点，不表示把首轮预处理搬入循环。P0 只挂观察回调，不移动现有执行步骤。

### 4.1 源码定位（相对仓库根）

| 区域 | 现有位置 | 设计接入 |
|---|---|---|
| 宿主入口 | `modules/chatCompletionHandler.js` 请求初始化、L1113/1271、L1311–1377 | 生成请求内部身份；分别标识两次 turn_start；识别虚拟阶段、未执行及异常 |
| 变量与时间 | `modules/messageProcessor.js` `resolveAllVariables`、L940、L1101–1158 | 记录宏类别、放置路径和内容版本，不记录展开值 |
| 普通插件 | `Plugin.js` L810–837、L1049–1090 | 在宿主调用边界采样；插件可能原地修改再抛错，不能仅比较返回引用；普通异常由管理器吞掉时标为结果未知 |
| 首轮出站 | `modules/chatCompletionHandler.js` L1426–1655 | 跟踪 RoleDivider、压缩、Tavern、工具闸门、断点重建、最终预算及首跳快照 |
| 实际派发 | 同文件 `fetchWithRetry` L449–517、`fetchUpstreamWithUsage` L643；`modules/streamUsageOption.js` L55–65 | `attemptOptions.body` 确定后、`fetch` 前独立观察；覆盖去掉 include_usage 重发及模型回退 |
| 流式 | `modules/handlers/streamHandler.js` L125、317–322、915、1012、1136、1244、1512、1766 | recovery、两类 retry、archery、普通跳；响应按真实 attempt 归属 |
| 非流式 | `modules/handlers/nonStreamHandler.js` L253、368–418、589、685、860、1085 | 首轮语义重试与工具续跳使用同一观测 API |
| 投影 | `modules/toolResultBatch.js` `projectToolBatchForUpstream`；`modules/inputAudit.js` L68–131 | 保留 receipts、名称剥离和媒体规则；只复用分类，不复制全文审计 |
| 压缩 | `modules/backendCompaction/index.js` L190、390、926、1076、1168、2817；`modules/vcpLoop/breakpointCompaction.js` L621–661 | 接收窗口事件；CCE 观测开关独立，不接管原有日志或存档 |
| 用量与展示 | `modules/contextBudget.js`、`modules/finalContextStore.js`、上述两处压缩模块 | 首期旁路解析对账，后续单独迁移消费者，不改变现有首跳面板含义 |

`modules/context/contextLens.js` 保留原生 JSON 与结构修改权限；`contextPipeline.js` 现有范围是首包，没有上游 I/O、路由回退或 ToolLoop 重入。CCE 不复用过期 Lens 票据，不把协议统一降维到 Chat。Context Bridge 提供能力而非派发控制。前端首期零改造。

### 4.2 十二个节点如何参与

以截图顺序为例，实际取运行时 `preprocessorOrder`、阶段与执行条件。排序、版本或插件集合改变需记 `pipelineRevision`；相同阶段名以出现序号区分。宿主生命周期钩子不可拖动。

| 节点 | P0 看什么 | 后续可提供的契约 |
|---|---|---|
| 1 VCPTavern | 多相位提醒、插入深度、工具闸门 | ruleId、版本、相位、到期条件；不重复运行 |
| 2 CapturePreprocessor | 首个 system 与最新 user 的变化 | 截图与当前发言的绑定；保持先捕获后外部文本注入 |
| 3 `$StaticPlaceholderInjection` | 静态、混合、分布式上报的实际变化 | 宏来源与修订；名字叫静态不代表值稳定 |
| 4 多模态处理 | 条件跳过、转写、还原、模型差异 | 附件身份、转写版本、原始位置 |
| 5 GeminiStreamPatch | assistant 历史清洗前后与幂等性 | 规范化器版本；不重跑流处理 |
| 6 MemoryThinkingTray | 提取区间、角色、实际深度、插入点 | 迁移授权和容器身份；先搬占位符 |
| 7 RAGDiaryPlugin | 回填范围、刷新、Base64Memo 附件 | 日记身份、内容版本、授权域、附件依赖 |
| 8 VCPTimeLine | 独立运行还是由 RAG 统一调度 | 声明与注入 ID，避免重复计数 |
| 9 Chrome 桥 | 网页块、图像和外部来源 | 不可信引用、请求有效期，不得升级权限 |
| 10 Persona Observer | 验证输入未改写 | 只观察，不因诊断额外执行 |
| 11 OneRing | 历史恢复、时间戳、去重、插楼 | 权威消息映射、版本、分支和删除信号 |
| 12 ScreenshotArchiver | 末条 user 附加路径 | 媒体绑定；不记录路径，不重做存档 |

## 5. P0 数据模型与模块合同

首期目录 `modules/contextContinuity/` 只需要 `index.js`（生命周期、身份与配额）、`fingerprint.js`、`observer.js`、`usage.js`、`telemetry.js`。P1 以后按需要增加 `manifest.js`、`planner.js`、`ledger.js`、`memoryProjection.js`、`windowPolicy.js`、`providerProfile.js`。不要先建立空壳。以下 TypeScript 仅描述 JS 接口，不要求引入 TS 构建。

```ts
type Mode = 'off' | 'observe' | 'shadow' | 'enforce';
type Phase = 'initial' | 'tool' | 'retry' | 'recovery' | 'aux';
type Outcome = 'accepted' | 'http_error' | 'protocol_error' | 'incomplete'
             | 'cancelled' | 'timeout' | 'transport_error' | 'superseded';
type Usage = {
  inputTotal: number | null; cacheRead: number | null;
  cacheWrite: number | null; output: number | null;
  status: 'reported' | 'missing' | 'ambiguous' | 'invalid';
  source: string; // 受控字段名枚举，不带任意原文
};
type Hop = { runId: string; hop: number; phase: Phase; retryOf?: string };
type Ticket = { attemptId: string; baseRevision: number; generation: number };
interface Trace {
  stage(key: string, ordinal: number, edge: 'in'|'out'|'skip'|'error', view: unknown): void;
  dispatched(hop: Hop, actual: {model: string; routeScope: string;
    body: string; parsed?: unknown}): Ticket | null;
  usage(ticket: Ticket, raw: unknown): void;
  settle(ticket: Ticket, outcome: Outcome): void;
  close(): void;
}
```

- `begin(context)` 为每个宿主请求生成服务器内部 `runId`；客户端传来的 requestId 仅作本机临时关联，不作为唯一身份。`hop` 是逻辑推理步；恢复/重试用 `phase` 和 `retryOf` 标注，重试不新增工具事务。`attemptId` 在每次真实派发前生成，计数器跨 `withStreamUsage` 的两次调用、跨语义重试单调增长，不能只用内层循环变量 `i`。
- 首次请求与工具循环共享 `Trace`，显式通过宿主上下文传递，禁止把实例、凭据或内部 ID 放进上游 JSON。`off` 返回空实现，跳过遍历和分配；任何回调异常局部捕获并累计丢弃数，不能吞掉宿主 AbortError。
- `dispatched` 观测的是准备交给 fetch 的应用层请求体，不代表上游已收到字节。复用现有 `onDispatch` 的解析结果，但不得覆盖 `noteLoopDispatch` 或 `onDispatch`；即使 `backendCompactionDisabled` 为真也独立执行。只有需要观测且没有已解析对象时才按预算解析一次。模型从最终 body 读取，候选名只作比对；实际供应商节点不可见时记未知。
- 用响应对象到票据的请求局部 WeakMap 或显式返回信封绑定。上游重试被消费前结算旧票据；流式从已有 SSE 解码回调取 usage，非流式从已有响应解析处取值；不得为观测再次读取响应体。多个流并发时禁止依靠全局 lastDispatch。
- `settle` 恰好一次，重复调用只加诊断计数。HTTP 200、收到 usage、向客户端写出首字均不是完成。复用 handler 对可接受回答或有效工具调用的终态判断；不完整、语义拒绝、超时、取消、被替换不推进基线。失败 attempt 如有真实费用仍计成本。`finally` 中 `close()` 幂等终结未结算项并释放引用。

## 6. P0 前缀算法与归因规则

### 6.1 三种比较不能混用

1. **应用层原始体**：只用于固定输入的开关等价测试与传输变更计数。模型名、流参数等变化需标记，但 JSON 前置字段变化不等于模型第一枚 Token 变化。
2. **结构化输入**：独立比较 `tools/functions`（含描述、schema、顺序）、`tool_choice`、系统/开发者角色、完整有序消息、附件和其他渠道敏感字段。消息内 system 不擅自前移；区分字符串与块数组、缺省与 null、换行、工具 ID。未知顶层变化标记 `unknown_control_change`，不声称已知其缓存影响。
3. **模型模板估计**：已知渠道的序列化顺序、模板、分词和缓存粒度时才给相应 Token 估计与版本。未知时仅展示分域稳定性、消息公共前缀字节下界及本地估算，不能把 messages 一致标为全请求命中。缓存读量可能来自更早的分支或共享前缀，不以本地值截断上游数据。

### 6.2 摘要与最长公共前缀（LCP）

按域、角色、字段、类型、长度分帧，按原顺序遍历。使用 Node 内置带进程随机密钥的 HMAC-SHA-256 作短期内容指纹，不输出密钥，重启即冷启动。对字符串按 UTF-8 固定大小块计算摘要，末块可变。大媒体按原始值流式摘要或复用可信不可变附件版本，不能只看 URL、尺寸或前几个字节声称全文相同。普通对象可能被原地修改，不能仅凭 WeakMap 对象引用或长度跳过计算。

```text
compare(previous, current):
  无可信同域基线 => cold / incomparable
  对有序旧消息和新消息从头逐项比较
    完全相同 => 累加完整结构与可见文本字节
    不同 => 定位首个不同的角色、字段、内容块和子块
            只返回已验证相同部分；终止，不跳过修改去累加相同后缀
  所有旧项相同且新序列延长 => append
  新序列先结束 => truncate；同时结束 => equal
  摘要预算耗尽 => partial，附已验证下界；禁止视为 equal
```

固定块无法精确到字符，尤其在旧末块追加文本时可能少算一块。仅诊断模式可对当次仍可访问的两个原文做局部细化；跨轮不为求精度保留正文。`firstDiff` 至少包括 `domain, messageIndex, role, partIndex, blockIndex, resolution, changeKind`，没有证据用 null。相等判定与插入/移动解释分离，后者可用受限邻域 ID 对齐，绝不把最长公共子序列当连续前缀。

### 6.3 比较对象与归因

- 同轮：比较本次实际派发和同轨迹上一成功跳实际输入；跨轮：比较本轮首跳与上一已确认逻辑轮最后成功跳，另存首跳对首跳指标用于观察模板布局。明确 `baselineKind`。失败重试可额外对比前一次失败请求，不能覆盖成功基线。
- 阶段采样按会话确定性选取连续请求，阶段键为 `pipelineRevision + phase + name + ordinal + edge`。同一阶段与上一成功请求同阶段比较；在插件运行前先完成摘要，运行后再取摘要，避免原地写被掩盖。仅采样缺失或顺序变化时记 `unpaired`。
- 分别记录 `firstObservedAt`、`lastWriter`、`survivesDispatch`、`evidence`。来源登记与落点版本一致为 `bound`；只在阶段间观察到为 `candidate`；多写入者为 `multiple`；后续消除为 `cancelled_out`；未跟踪为 `unknown`。不得按修改字数排名定责，不把各阶段损失相加。
- **示例**：变量阶段时钟改写了第 0 条，托盘移到第 97 条后第 0 条恢复一致，最终第 1 条因召回附件才不同。应报最终消息差异在 1，时钟头部变化已消除，托盘变化在更后面；若工具定义也变化，另报工具域变化，不能断言附件是上游唯一失效原因。

## 7. P0 用量解析与统计口径

采用独立只读规范化器。P0 双读对账，不更换预算器、压缩器和现有面板的生产算法；待兼容测试通过再迁移到同一实现。

| 来源 | 总输入 | 缓存读取 | 备注 |
|---|---|---|---|
| Chat 兼容 | `prompt_tokens` | `prompt_tokens_details.cached_tokens` 或 `prompt_cache_hit_tokens` | 总输入通常已含读取量，不再相加 |
| Responses | `input_tokens` | `input_tokens_details.cached_tokens` | 不按 Anthropic 算法处理 |
| Anthropic 原生 | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` | `cache_read_input_tokens` | 仅在确认原生分项语义后使用；缺项是否视零由版本契约决定 |
| Gemini 原生 | `usageMetadata.promptTokenCount` | `usageMetadata.cachedContentTokenCount` | 桥后若已转换，按实收格式解析，不重复换算 |
| 其他 | 已登记字段映射 | 如顶层 `cached_tokens` 仅由适配器声明 | 不依据模型名猜价格或字段含义 |

只接受有限、非负、安全整数或明确十进制整数字符串；在类型转换前排除 null、布尔、空白、负数及非法值。明确的 0 保存为 0。多个有效同义字段矛盾记 `ambiguous`；已知同口径下读取量超过总输入记 `invalid`。流式累计快照使用最后有效的各字段，不能逐帧相加；增量型由明确适配器累计并去重；终帧缺 usage 时保留先前有效值。未知协议不能猜累计方式。

- `weightedReadRatio = Σ cacheRead / Σ inputTotal`，分子分母都只含同一集合中已明确回报且总输入大于零的样本。单列缓存字段覆盖率、明确零比例、缺失与无效数量。空集合显示 N/A。
- `prefixRetention = Σ verifiedCommonBytes / Σ previousComparableBytes`，仅比较同域、同版本且前一输入非空的完整样本；分块下界、预算截断另列，不能伪装精确 Token 率。
- 按实际渠道隔离域、模型、Agent 匿名组、首跳/续跳、时间间隔、输入长度、是否切窗、失败重试分层。报告样本数和独立会话数。单任务总账包括所有已计费尝试和旁路费用；缺少计价或用量不能按零结算。

## 8. P0 事件、隐私与性能上限

新事件流与旧压缩遥测分离。以内存有界环形队列起步，持久化默认关闭。推荐 `dispatch`、`stage_diff`、`settlement`、`run_summary`、`drop_summary` 五类事件，`schemaVersion=1`。示例仅用于字段说明：

```json
{
  "schemaVersion": 1,
  "event": "settlement",
  "runId": "r-demo",
  "hop": 3,
  "attemptId": "r-demo.4",
  "phase": "tool",
  "baselineKind": "previous_hop",
  "outcome": "accepted",
  "comparison": "partial",
  "verifiedCommonBytes": 131072,
  "firstDiff": null,
  "toolsChanged": false,
  "evidence": "unknown",
  "usage": {"inputTotal": 88000, "cacheRead": null, "cacheWrite": null, "output": 430, "status": "missing", "source": "chat"}
}
```

白名单输出：随机运行号、匿名作用域、受控阶段枚举、数值、变更位置与结论。不得记录消息、摘要正文、工具参数、图片、URL、日记路径、原始用户/会话标识、API Key、请求头或原始异常；内容指纹只在内存短期存放，不能作为可逆索引导出。统计面板沿用管理员鉴权。启用持久化需显式批准，限额轮转和清理，过期删除；仅保存脱敏统计。

性能原则：不在 12 个节点做 12 份深拷贝；轻量模式只取最终派发与回报，阶段扫描按会话采样。跳过明确不可变且有受信修订号的片段；其余重新摘要，超预算输出 partial。摘要计算仍是 O(扫描字节数)，绝不宣称全链 O(增量)。避免复制 Base64 和整个对象到 worker。队满丢诊断数据，不阻塞 fetch；记录丢弃原因。配额同时按字节、条目和 TTL 限制，内存计数含阶段摘要、索引和队列；用实际堆与 RSS 验证估算。

## 9. P1–P3 语义片段与插件适配

### 9.1 登记协议

P0 不向现有插件注入新参数。P1 起只为明确声明能力的插件通过请求局部配置提供 `context.register()`。来源由宿主绑定而非信任插件自报；插件不能提升 authority，未知插件沿用现有 `processMessages(messages, config)`。

```ts
type Segment = {
  id: string; revision: string;
  kind: 'base'|'dialogue'|'memory'|'snapshot'|'reminder'|'tool'|'policy'|'checkpoint'|'opaque';
  lifetime: 'request'|'turn'|'window'|'until_replaced'|'durable';
  delivery: 'preserve'|'append_on_change'|'refresh'|'must_remove';
  binding: { messageId: string; part: number; start: number; end: number; viewRevision: number };
  groupId?: string; dependsOn?: string[];
};
```

文本范围为 JS UTF-16 `[start,end)`，与 UTF-8 统计坐标分离；不得切断代理对。非文本块按完整 part 绑定。宿主附加来源、权限域、原角色与允许位置。片段 ID 是命名空间内逻辑身份，revision 覆盖正文、裁剪、附件和许可范围；路径相同不等于版本相同。多次出现的同一文本按出现身份区分，不对真实对话做文本去重。

结构移动、拆楼、替换后由可靠编辑器更新绑定。无法证明映射时，将相关区域标为 `opaque`；旧数组索引、对象引用、文本搜索不能单独作为回写依据。越界、交叠冲突、角色变化、未知依赖、插件原地写后抛错均撤销该区域优化资格，记录原因，不重复运行插件。不得从用户提供的伪标记授予可信来源。

### 9.2 模板与托盘

先做模板检查器：列出动态宏来源、是否在明确边界内、展开后实际角色与索引、是否因后续投影回到头部。读取运行时最终规则，区分模型匹配、默认值和磁盘值。不要将 `VarSystemInfo` 等名称直接等同动态；看真实展开差异。模板迁移需角色作者选择，并测试人格、指令层级和位置敏感性。禁止全局冻结 system 或自动改成 user。

第 6 步先搬占位符，第 7 步再填记忆。`RAGMemoRefresh` 只刷新符合协议的真实 system 文本，不因优化扩大到普通 user。`RAGDiaryPlugin.js` 的 Base64Memo 召回附件可能关联第一条真实 user；先观测再评估经授权的独立记忆附件容器，不得冒充用户当轮上传。工具定义仅在语义、顺序契约、授权一致时稳定化，不强制排序全部 JSON。

### 9.3 记忆存在性，不是简单的 seen 集合

每个窗口记录 `(entryId, revision, representation, generation, survivingBinding, lastFullHop, lastPointerHop)`，representation 为 `full | excerpt | pointer | absent`。必须能在**本次将发送的有效窗口**找到对应内容，不能把上一轮检索过当作本轮仍存在。P0 的指纹不具有恢复正文能力。

| 情况 | 动作 |
|---|---|
| 首次、旧绑定失效、仅有指针、不足以回答 | 保留本轮正常全文或原定裁剪结果 |
| 同版本、同授权、全文确实仍在、允许去重 | 只省掉同一轮投影中的冗余副本；重要位置可保留短提醒 |
| 远距离且高相关 | 根据检索分数、距离、所需细节决定唤醒或重注，不硬编码 12 轮 |
| 内容更新 | 仅对明确允许共存的资料追加带版本更新；冲突、删除、撤权需清除旧内容和派生物 |
| 时间、天气、窗口 | 有明确时效并允许历史共存时以时间标注最新快照；否则按原有规则替换或到期移除 |
| 切窗、压缩、预算裁剪 | 从最终幸存绑定重建存在表，摘要不能替代原文存在证明 |

检索候选、权限过滤和排序始终由 RiverMemo 决定。候选消失不代表自动允许旧召回永久保留。首期不跨轮滞留已退出当前授权与作用域的动态内容；需要历史共存的策略必须单独显式准入、设置期限和字节预算。

## 10. P3 轨迹身份、状态机与并发

`sessionScope = 用户隔离域 + Agent + 权威会话/话题 ID + 分支`；`trackScope = sessionScope + 实际渠道与凭据隔离域 + 实际模型 + 协议/投影版本 + 策略权限版本`。优先由后端可信身份提供隔离域，不以 IP、客户端自报 Agent、第一句相似度或密钥明文作复用依据。缺身份只做请求内比较。工具集、角色、路由版本变更作为失效信号单列，不能因换轨被统计成普通冷启动而掩盖原因。

P0 只存观测基线。P3 将 `Ledger` 限制为进程内可丢弃的表示索引，存 `revision, generation, orderedBindings, sourceRevisions, providerScope, presence, lastAcceptedAttempt`。优先引用本次仍可解析的不可变片段；确需缓存正文时须另审驻留上限、清除和隐私策略。重启、TTL、驱逐和跨进程未命中一律冷启动。无分布式一致性保证时禁止多进程跨轮强制复用。

| 状态 | 入口条件 | 动作 |
|---|---|---|
| BYPASS | 辅助请求、身份或协议不可信 | 原生路径，不写主轨迹 |
| FRESH | 无可验证轨迹 | 当前完整上下文建立新基线 |
| APPEND | 当前历史包含未变的合法祖先 | 只复用仍合法的旧表示，追加当前后缀 |
| TOOL | 同一逻辑轮、匹配有效调用与结果 | 追加完整事务，不重进首包管线 |
| RETRY | 同逻辑步再次派发 | 新 attempt，沿用已确认祖先；不重复工具副作用 |
| REWIND | 编辑、删除、重新生成或分支 | 取可信祖先，失效其后所有依赖；找不到则 FRESH |
| REBASE | 权限、角色、协议或窗口重建 | 从当前可信历史重建，generation 变更 |

优先判定撤销和强制失效，再判旁路、分叉与重建，最后判重试/工具/追加；重试不能覆盖失效事实。A→B→A 只允许复用 A 与当前历史仍一致的祖先，B 期间的可见历史按原生输入提供，不把 B 的工具签名移植给 A。

```text
begin: 读取 (epoch, generation, revision)；按本轮可信历史创建候选
send: 绑定最终实际模型和 attempt；若与所选计划不兼容，重新规划或原生回退
accept: 仅接受当前未被废弃且协议完整的尝试
commit: 若 epoch/generation/revision 均仍匹配，原子替换索引并递增 revision
conflict: 丢弃旧候选，保留业务响应；下一次从当前历史重新核对
revoke: 立即递增 epoch，清除受影响的索引、候选及其派生绑定，阻止迟到复活
```

同一逻辑轮的工具跳先推进请求局部基线，下一跳可立即复用；只在宿主确认该轮已完成并可对应到客户端持久历史之后才发布跨轮基线。中断不能把半轮变成跨轮真源。删除与撤权即使本次推理失败也不能回滚。没有可靠通知时，下一轮必须重验当前历史与权限；不支持可信映射则禁止跨轮 enforce。

## 11. P2 工具循环与最终派发

区分**规划点**和**观测点**。规划在权限、媒体投影、Tavern、必要压缩和断点拼接完成后、最终预算及序列化前；观测在实际 fetch 前。不可在 fetch 内偷偷改正文，否则预算、日志、断点存档与模型所见不一致。

1. 首轮、流式、非流式、archery、协议纠错、语义重试、recovery 都经同一纯函数规划。以已生成的 `projectedBody` 为输入，返回 `body, disposition, reasons, bindings, baseRevision`。规划不重新执行工具、插件、检索、摘要或网络调用。
2. 校验工具授权集合、原角色、协议配对、附件关联、受保护字段及作用域。保留 `receipts` 和非索引元数据映射；对同一已完成投影重复调用应幂等。无必要变更时保留上一跳实际消息前缀；例外要有 reason。
3. 对实际候选重算预算。越界先撤销可选优化，交回既有裁剪/压缩路径；若原生流程修改历史则重新建立绑定，最多一次重新规划，防止自激循环。首跳快照、预算、断点存档使用一致的获准请求。不要重复应用角色分割或重复过滤工具。
4. 预知可能回退到不同模型时，首期只应用所有候选均兼容的无状态优化；依赖某模型历史的计划必须提前按候选准备并校验，否则整个派发走原生请求。禁止将 A 的已优化内容仅改 model 后复用到 B。`stream_options` 兼容重试另记尝试，不算历史变更。
5. RAG 刷新采用可选的新增片段，必须保持原检索权限、时效与内容含义；只能在合法事务边界交付。未授权迁移、必须替换的情况保留原方式并标 `required_rewrite`。真正的授权变化优先，不用旧 tools 补齐缓存。

## 12. P4e 窗口回收与成本复盘

v2 先按 §24 实现确定性清理与硬上限，下式用于离线复盘。不得把预测器、正收益或上游缓存可用作为清除前提。

所有实际折叠、断点拼接和存档接续仍由现有所有者完成。CCE 只提供预测和建议，不直接提交胶囊。预算器裁剪是硬约束；BackendCompaction 与 breakpointCompaction 同时提出重叠变更时按原生顺序对最新版本复核，旧候选不叠加。必须保留原断点指令、门控、handoff、配对和压缩禁用语义。

把「生成候选」与「采用候选」区分：候选携带源范围与版本、窗口代次、授权版本、有效期、依赖和估算收益。应用前再次核对；编辑、撤权、重建、范围变化或未读工具组冲突即废弃。影子阶段只分析已有候选，不为评估额外发摘要请求。需要紧急压缩时不得被收益门控阻塞。

令每跳普通未缓存输入 U、读取 R、写入 W 为互斥计费桶；若供应商把写入算作附加费，需按其规则拆账，不重复计数。价格单位为每百万 Token。对同一任务比较：

```text
C(path,H) = sum_h[(U_h*pU + R_h*pR + W_h*pW + O_h*pO) / 1e6]
            + 独立摘要费用 + 其他实际费用
benefit = C(继续追加,H) - C(立即重建,H)
```

`O` 为输出量；若摘要已计入逐跳成本，不另加。已生成胶囊的成本属于任务总账，但在此刻的采用决策中是共同成本。价格未知时只报告分桶量、相对假设与敏感性，不报实际金额。H 用 1、4、8 跳及真实任务终点复盘。历史的缓存读量下降也可能只是输入变短，不能全部计成重算。优先估算受影响的**仍保留后缀**与新增摘要的首次计算量，结合实际路由、时间间隔与命中分布。

例如普通输入单价归一为 1、读为 0.1，不计其他项：继续输入 100k（读 90k）成本 19k；压至 60k（读 10k）成本 51k，下一跳多花 32k。若之后每跳都多省 4k，需再 8 跳才打平。仅为算例，不预测生产结果。

在 `isFreshTodoSwitch` 豁免处先记录命中分支、`spanEnd`、剩余长度、水位、已有缓存与两种预计成本，保留生产决策。低于硬水位且收益证据不足时，候选可延后至自然重建点。防抖：同一源版本不重复摘要、同一窗口设最小重建间隔，紧急事件除外。应用后更新所有绑定与存在表，不盲目承诺旧 KV 仍可继承。

## 13. 配置、管理面板与运行控制

`config/contextContinuity.config.json` 已有 schemaVersion 1。下例是保守关闭示例，不是当前磁盘快照。v2 投影不得靠填入未实现字段启用。

```json
{
  "schemaVersion": 1,
  "mode": "off",
  "scope": {"agents": [], "routes": [], "models": []},
  "diagnostics": {"sessionSampleRate": 0.01, "blockBytes": 1024, "maxScanBytesPerHop": 4194304},
  "limits": {"maxTracks": 128, "maxResidentBytes": 33554432, "ttlSeconds": 1800, "maxQueuedEvents": 512},
  "telemetry": {"persist": false, "retentionDays": 3, "maxDiskBytes": 16777216},
  "features": {"templateLayout": false, "loopAppend": false, "memoryDelta": false, "crossTurn": false, "windowAdvice": false}
}
```

- 顶层 `mode` 只接受 `off` 和 `observe`；`shadow/enforce` 是行为层概念，不能直接填进顶层。`observe` 不等于独立特性全部关闭；§3 的只观察约束适用于观测器及各特性的影子路径。要做纯观测对照，须核实所有行为开关都关闭。
- 各特性准入见 §18–20。P3 使用 `crossTurn.enforcement`，缺完整 Agent、渠道、模型白名单时不得 enforce。未经鉴权的请求不能升级模式。独立总熔断优先，回退、权限失效时拒绝迟到提交并清除不可复用状态。
- 面板沿用现有管理认证。提供「渠道/模型→会话→逻辑轮→跳→尝试」下钻，区分本地前缀、实际 usage、费用假设、来源置信度、不可比原因、截断与丢弃。用展示别名而非用户内容。首期先提供本地聚合报告，不新增公网接口。
- 建议原因码：`cold_start`、`missing_identity`、`route_changed`、`tools_changed`、`history_edit`、`expired`、`policy_revoked`、`required_rewrite`、`window_splice`、`budget_trim`、`unbound_segment`、`observer_budget`、`usage_missing`、`commit_conflict`。未知明确显示 unknown。

## 14. 实验与验收

### 14.1 基准方法

先在本地 mock 上游固定时间、随机源、规则、RAG 候选、历史、工具结果与响应脚本，记录发送顺序和实际 body。离线基准使用合成文本，覆盖约 8k、64k、200k、350k Token 与 1/8 MiB 媒体；超过模型限制的样本只测本地预算路径。预热后做 off/off 的 A/A 噪声基线，再交错 off/observe；每档至少 30 次，报告样本数、P50/P95、CPU、堆峰值、RSS、事件循环延迟、扫描字节和丢弃率。计时区分管线耗时与网络等待，不拿网络延迟稀释开销。

真实上游测试须单独批准费用与渠道。使用无真实用户数据的长合成前缀、关闭工具副作用、限制输出；锁定模型、路由和凭据域，核对缓存能力与最低长度。组内预热后顺序执行原样重复、仅尾部追加、头部单处变化、匹配的 VCP 原版及实验版。组间用不同前缀防串暖，随机化组序，记录时间间隔与实际回退。每个关键分层建议至少 30 对可比样本、覆盖多个独立会话；按会话聚合误差区间，覆盖率不足则不放量。shadow 只能预测，不能代替线上 A/B。

### 14.2 必测反例与通过条件

| 编号 | 构造 | 必须观察到 |
|---|---|---|
| T01 | off/observe 对相同固定输入 | 实际 body 逐字节一致，业务头、调用次数、顺序、响应帧、工具副作用一致 |
| T02 | 后端压缩、断点压缩分别关闭和同时关闭 | CCE 仍能逐跳观测，旧功能不被开启 |
| T03 | include_usage 被拒、模型回退、语义重试 | 每次 fetch 一票据；费用不重计；失败不推进成功基线 |
| T04 | SSE 多帧 usage、缺终帧、断连、取消、HTTP 200 内错误 | 正确合并或记未知，未完成不提交，不重复消费流 |
| T05 | 缺失、null、空白、布尔、零、冲突字段及四种协议样本 | 零与未知分离，分母正确，不重复计写入 |
| T06 | 相同前缀、只追加、头改一字、中间插入、删除、同长替换、中文与 emoji 跨块 | 匹配参考实现；分块下界不得超过真实公共字节数 |
| T07 | 插件原地写、换数组、改后抛错、后来还原、节点重排 | 可观察最终差异，证据不够时不指认单一插件 |
| T08 | Nova 与溟月布局、时钟变化、真实 system 与虚拟 user 托盘 | 分开报告宏来源与最终落点；不扩大 RAG 刷新信任范围 |
| T09 | 原生并行工具、文本工具、archery、纠错、附件与媒体转写 | 不拆组、不改 ID/签名、不丢结果；无需重建时严格追加 |
| T10 | 编辑、撤销授权、删记忆、重生成、同名不同用户、A→B→A | 旧内容不复活、不串轨、不把 B 的状态带给 A |
| T11 | 同基线并发、旧流迟到、TTL 驱逐、进程重启 | 冲突拒绝提交；删除胜过迟到响应；安全冷启动 |
| T12 | 记忆同路径改版、只余摘要、裁剪、过期提醒 | 更新可见、缺失可重注，不把指针当原文 |
| T13 | Todo 完成、未读工具、双压缩重叠、硬水位 | 不吞未读结果、不重复拼接；紧急预算始终生效 |
| T14 | 故障注入：观测异常、满队列、存储不可用、超大媒体 | 原生流程继续，诊断主动降级；无正文或凭据泄露 |
| T15 | 负对照：故意修改首个块、打乱工具顺序、错配一个 attempt | 测试必须失败或明确报差异，不能出现无样本假通过 |

### 14.3 既有回归入口与拟新增套件

在仓库根用已配置的 Node 环境运行。以下是**已有**套件入口，本文交付未运行它们；`npm test` 不是本项目验收凭据。

```sh
node --test tests/contextBudget.test.js tests/finalContextStoreTokens.test.js tests/inputAudit.test.js tests/streamUsageOption.test.js
node --test tests/memoryThinkingTray.test.js tests/vcptavernUniversalInjection.test.js tests/backendCompaction.test.js
node --test tests/breakpointCompactionStreamLoop.test.js tests/handoffStreamLoop.test.js
```

拟新增 `tests/contextContinuityObserver.test.js`（T01–08、14–15）、`tests/contextContinuityTransactions.test.js`（T03–04、09–12）、`tests/contextContinuityWindow.test.js`（T12–13）和 `scripts/bench-context-continuity.mjs`。不存在时不能声称已验收。提交须附实际命令、环境、样本数、通过/失败/跳过、负对照和工作树版本；0 用例、跳过关键场景或运行旧进程都不算通过。

## 15. 分期任务与放行门槛

| 阶段 | 交付物 | 放行条件 |
|---|---|---|
| P0a 计量 | 独立 Trace、用量规范化、逐 attempt 对账 | T01–05、14–15；mock 派发与票据一一对应；off/observe 不改业务 |
| P0b 定位 | 共同前缀、采样归因、脱敏报告、基准脚本 | T06–08、14–15；已知夹具定位正确，未知不强判；轻量模式 P95 增量初始目标 ≤5%，小样本同时报告绝对毫秒与 A/A 噪声 |
| P1 无状态 | 渠道亲和性模块、模板单变量布局对照、实证非确定性出站投影修复与 P1 规范（§18） | 未知渠道不注入、留存默认关闭、话题隔离且保留显式键；单变量对照保护人格/权限/检索；流式与非流式工具声明/配对/多模态保真；无收益则停在观测 |
| P2 同轮 | 统一规划函数、工具事务、RAG 刷新试点 | T01–09、13；无合理例外时上一跳消息前缀完整保留 |
| P3 跨轮 | 可丢弃 Ledger、绑定、记忆存在性 | T09–12；可靠身份与删除信号可用，无串线、无复活；缺契约则只 shadow |
| P4a 对照 | 双端合成会话回放与首差异定位 | T16–17，同轮、跨轮、主动清理和上游未知分账 |
| P4b 契约 | 可信历史锚点、协议协商、工具表示与静动态边界 | T18–19，新旧两端组合均安全 |
| P4c 投影 | 可丢弃派生片段、提交、撤销、回放与限额 | T20–22，合成片段证明无串线与复活 |
| P4d 生产者 | 分别接入 RAG、ProjectForge、动态提示 | T23–25，来源可验、无重复、无角色漂移 |
| P4e 回收 | 压缩合流、窗口重建与成本复盘 | T13、T26–27，清除不等收益，重建后可继续追加 |
| P5 灰度 | 兼容、管理、故障演练与小流量对照 | T01–28，质量、成本、延迟、隔离与回退证据齐全 |

原 P4 窗口工作并入 P4e。每段独立评审；没有撤销、过期及限额能力时禁止接入真实正文。付费渠道另批；原样重放不能明确命中时先查路由、计量和供应商，不以命中率作为唯一放行标准。

## 16. 灰度、回退与排障

先确认实际进程加载版本与配置，记录构建标识。默认 off → 指定会话 observe → shadow 核对改动范围 → 固定一个 Agent/路由/模型的小流量 enforce → 按会话逐批扩大。每次只开启一个行为特性，保留同渠道同期对照；观察覆盖率、成本、P95 首 Token 延迟、错误、中断、工具成功率、关键事实与角色行为。不因单次高命中直接放量。

**立即回退条件**：发现跨会话数据、撤权失效、删除复活、工具配对破坏、媒体丢失、观察模式改包或敏感日志。性能、成本或质量超过批准阈值也停止扩量。步骤：关闭目标 feature 或总开关 → 递增失效 epoch，撤销未派发候选并清理轨迹 → 在途已发送调用遵守原取消策略，迟到结果不入新轨迹 → 确认运行进程已加载 off → 用固定夹具比对原生路径 → 保存脱敏故障摘要。不能撤回已发上游的内容；若有隐私事件按部署方流程处理。若不能热切换，排空流后按既有运维流程回退版本并重启，不擅自清空业务历史、OneRing 或压缩存档。

| 现象 | 先查 | 不要做 |
|---|---|---|
| 高比例 unknown | 请求是否支持 usage、字段语义、SSE 终态与重试关联 | 把缺失计成零 |
| 本地稳定、上游记零 | 原样重放、路由、工具顺序、模板、缓存长度/TTL 与供应商回报 | 直接归罪某个预处理器 |
| 首条 system 变化 | 宏实际展开位置、Tavern 相位、托盘搬移后是否仍变化 | 全局冻结 system |
| 同轮中部变化 | RAG 真 system 刷新、Todo、断点、预算裁剪、回执投影 | 无条件关闭检索或预算 |
| 跨轮比同轮差 | VChat 重建历史、OneRing、过期提醒、客户端回执表示 | 从显示文本伪造原生工具树 |
| 命中提升但费用增加 | 输入膨胀、读写价格、摘要调用、重试和任务总跳数 | 以缓存比例宣告成功 |

## 17. 当前交接与首张工单

**截至 2026-12-20 的源码基线**：`pxkjh` → `pgn8f` → `pulir` → `p2a1z`。P0 有逐次派发观测；P1 有亲和性与布局实验；P2 有同轮规划和 RAG 增量路径；P3 有匿名索引、绑定和窗口存在性。P3 交接报告记录当时 CCE 36/36、联合 252/252；不是本次复跑，也不证明跨轮回放或真实渠道收益。

- 当日磁盘配置：`mode=observe`，`providerAffinity / loopAppend / memoryDelta` 为 true，`templateLayout / deterministicOutbound / crossTurn / windowAdvice` 为 false。`windowAdvice` 仍被加载器强制关闭。磁盘值不代表进程已加载或本次请求满足条件。
- P3 `Ledger` **不保存正文**。`chatCompletionHandler.js` 在 `beginCrossTurn` 后仅在 `enforce + ragDedupe + APPEND` 等条件满足且无撤销时尝试去重。打开 `crossTurn` 不会恢复缺席的托盘、工具回执或 RAG 正文。
- **下一单只领 P4a**：合成包含原生并行工具的对话，走 VChat 历史持久化和再展开、ToolBox 流式与非流式最终派发。固定模型、工具表、时间、RAG 候选，先录无变化对照，再单独改变时钟、召回、工具表示、工程快照、窗口。交付 T16–17 夹具、首差异表与反例；不写生产正文，不开新行为。
- P4b 前核实可信话题和分支版本来源、持久化确认与删改通知、OneRing 和工具映射是否无损。P4c 前核实授权版本、跨进程清除、来源留存许可和上限。未证能力保持关闭，不靠文本猜测。

## 18. P1 实施规范：渠道亲和性、静动态布局与确定性出站投影（`pgn8f`）

> 本节承接 `pxkjh`（P0a/P0b，12/12）并细化 P1 范围。所有新增行为特性在生产配置 `config/contextContinuity.config.json` 中默认**关闭**；真实付费实验与生产放量需主人另行批准。

### 18.1 试点开关与总控规则

`config/contextContinuity.config.json` 在保持 `schemaVersion: 1` 与 P0 兼容前提下，允许以下可选扩展：

- `mode`：除 `off` / `observe` 外，P1 新增只读开关组合（所有 `features.*` 默认 `false`；总熔断 `CCE_DISABLED=1` / `CCE_MODE=off` 仍最高优先，仅允许降级关停）。
- `features.providerAffinity`（默认 `false`）：控制 P1-A 渠道亲和键注入；**仅在命中显式渠道能力白名单且存在可信会话/话题隔离身份时生效**。
- `features.templateLayout`（默认 `false`）：控制 P1-B 静动态布局分析/实验入口；生产默认不改写任何 `Agent/*.txt`。
- `features.deterministicOutbound`（默认 `false`）：控制 P1-C 实证非确定性出站投影规范化。
- `providerAffinity`（可选对象）：
  - `channels`：显式能力映射表（数组），每项含 `{ id, urlPattern, modelPattern, supportsPromptCacheKey, supportsRetention, keyField }`。**未命中任意白名单项的未知渠道一律不注入。**
  - `retention`：可选留存策略，**默认 `null`（关闭）**；仅在匹配渠道 `supportsRetention === true` 且显式配置允许值时才附加。
  - `maxUnsupportedCache`：进程内 400 拒绝记忆表上限（默认 `1024`，防无界增长）。

### 18.2 P1-A 渠道亲和性能力映射与回退

| 维度 | 契约 |
|---|---|
| 注入时机 | `fetchWithRetry` 内、每次 `applyModelFallbackForAttempt` 与 `normalizeChatOptions` 完成后、序列化体真正交 `fetch()` 之前，确保按**实际派发 URL 与 `attemptModel`** 匹配（容灾回退到未知模型时绝不泄漏前一个模型的亲和参数） |
| 未知渠道 | 严格 fail-closed：未匹配 `channels` 白名单时原样透传请求体，不注入任何字段 |
| 显式保留 | 客户端或上游插件已提供 `body.prompt_cache_key !== undefined`（含自定义字符串或显式值）时原样保留，绝不覆盖，且发生 400 时不得剥离客户端显式传入的键 |
| 话题隔离 | 键由 `HMAC-SHA-256(processKey, userScope|agent|sessionIdentity|branch|routeId|attemptModel)` 生成不可逆短键 `vcp_cc_<24hex>`；**缺失 `sessionIdentity`（`sessionId` / `conversationId`）时拒绝注入**，防止匿名请求串键撞车 |
| 留存默认关闭 | `prompt_cache_retention` 默认不写入；仅当渠道明确声明 `supportsRetention: true` 且配置显式开启时才注入 |
| 400 剥离重试 | 仅当本次确实由 CCE 注入且上游返回 `400` 且错误文本指向 `prompt_cache_key` / `prompt_cache_retention` 时，记住 `(normalizedUrl|attemptModel)` 至有界 `unsupported` 表，将该 attempt 票据 settle 为 `http_error`（`reason: 'provider_affinity_rejected'`），剥离 CCE 注入字段后仅重试一次（不会触发无限循环） |
| 观测一致性 | `onDispatch` 与 `continuityTrace.dispatched` 均观测真正送往 `fetch()` 的最终请求体 |

### 18.3 P1-B 静动态布局单变量对照协议

现状核查（`Agent/` 入库 10 张角色卡 + 本地 `Agent/溟月.txt`）：
- `MemoryThinkingTray` 真实托盘界定符为 `<---VCP记忆思维区Start--->` / `<---VCP记忆思维区End--->`。
- `Nova`、`Aemeath`、`DreamNova`、`Hornet`、`Kerr`、`MemoMaster`、`ThemeMaidCoco`、`Weiming` 等卡当前将 `{{VarSystemInfo}}`（含实时时间与天气观测戳）置于托盘之外，造成首条 `system` 前缀随请求漂移。
- 原则：P1 不直接批量改写生产 `Agent/*.txt`。先以**同一角色**（默认 `Agent/Nova.txt` 只读快照）执行单变量离线对照，逐项对比：① 基准（原始布局）；② 仅将 `{{VarSystemInfo}}` 迁入托盘；③ 仅将静态环境画像与秒级时钟/天气拆离；④ 仅调整托盘 `depth`（`0 / 2 / 4`）。
- 守护不变量：人格主干（`# Role`）、工具权限宣言（`VarToolList` / `TarSysPrompt`）、托盘配对合法性（无嵌套/无未闭合）与 RAG 检索区块语义逐项断言不丢失。

### 18.4 P1-C 确定性出站投影（仅修实证差异）

- 仅针对源码核查与回归夹具**实证存在**的非确定性差异落刀（例如 `tools` 数组顺序抖动、JSON 对象键顺序漂移、流式/非流式两条出站路径的序列化不一致等）；若某路径已确定性则只补锁死测试，不做无收益重构。
- 硬保真约束：
  1. 不破坏工具声明名称、参数 schema 与 `tool_choice` 语义；
  2. 不拆分或重排原生 `assistant.tool_calls` ↔ `tool` 结果配对；
  3. 不丢失或改写多模态 `image_url` / `data:` 内容块及 `cache_control` 元数据；
  4. 流式（`streamHandler.js`）与非流式（`nonStreamHandler.js`）共享同一确定性投影入口。

### 18.5 立即回退条件

出现以下任一情形立即将 `config/contextContinuity.config.json` 中对应 `features.*` 置 `false` 或设 `CCE_DISABLED=1`：
1. 未知渠道被注入 `prompt_cache_key` 或 `prompt_cache_retention`；
2. 客户端显式 `prompt_cache_key` 被覆盖或误剥离；
3. 缺失会话身份的请求共享了同一亲和键，或不同话题发生串键；
4. `400` 回退引发重复重试、遗漏 `settle` 或遮蔽真实业务错误；
5. 工具声明/原生 `tool_calls ↔ tool` 配对/多模态块/人格或权限语义发生任何偏差；
6. A/A 噪声带之外观察到可归因的显著 P95 延迟回归。

回退操作：关闭对应 `features.*` 或置 `CCE_DISABLED=1` → 调 `engine.invalidateAll()` 清空轨迹与不支持缓存表 → 复跑 P1 联合回归验证回归原生路径。

## 19. P2 实施规范：同轮统一规划函数、工具事务前缀保真与 RAG 增量刷新试点（`pulir`）

> 本节承接 `pxkjh`（P0a/P0b，12/12）与 `pgn8f`（P1，6/6，review），细化 §11 同轮规划与 RAG 增量刷新试点范围。所有新增 P2 开关在生产配置 `config/contextContinuity.config.json` 中默认保持 **`false`**；不改写 `Agent/*.txt`，不重启 `vcp-main`，不做真实付费上游实验。

### 19.1 新增开关与兼容校验

`config/contextContinuity.config.json` 维持 `schemaVersion: 1`：
- `features.loopAppend`（boolean，默认 `false`）：控制 P2-A/P2-B 统一出站规划内核 `planOutboundRequest()` 的候选规划与前缀保真校验；关闭时全出口直通原生请求体，零行为变化。
- `features.memoryDelta`（boolean，默认 `false`）：控制 P2-C RAG 刷新增量交付与同内容零改写优化；关闭时 `_refreshRagBlocksIfNeeded` 维持原行为。
- `memoryDelta`（可选对象）：
  - `maxDeltaBytes`：单次允许追加的增量记忆上限（正安全整数，默认 `8192`，硬上限 `65536`）；超过上限回退 `required_rewrite`。
  - `requireExplicitAllow`：默认 `false`（允许在事务边界对纯新增 RAG 块执行只增交付）；若置 `true`，仅对 metadata 显式携带 `allowDeltaAppend: true` 的区块执行只增交付。
- 总熔断 `CCE_DISABLED=1` / `CCE_MODE=off` 同样强制置零 `features.loopAppend` 与 `features.memoryDelta`。

### 19.2 P2-A 统一规划内核（`modules/contextContinuity/planner.js`）

严格遵循 §11「**规划点先于最终预算与序列化，观测点紧邻 fetch 前**」的职责分离：

```ts
planOutboundRequest(projectedBody, ctx) => {
  body,                  // 获准发送的请求体（关闭/回退时原样返回 projectedBody 引用）
  disposition,           // 'passthrough' | 'preserved' | 'rebased' | 'required_rewrite' | 'budget_fallback'
  reasons,               // 受控原因码数组（如 loop_append_disabled / prefix_preserved / tools_changed / multi_model_fallback / unpaired_tool_group / budget_exceeded / required_rewrite）
  bindings,              // { messageCount, toolCount, toolCallPairs, hasMedia, hasCacheControl, baseRevision, firstDiff }
  baseRevision,          // 上一已确认成功跳 revision（冷启动为 0）
  prefixPreserved,       // boolean | null（无基线为 null）
  replanned,             // boolean（最多 1 次重规划护栏）
}
```

硬不变量（全部纯函数、零 I/O、不重跑工具/插件/检索/摘要/网络）：
1. **授权不可回退**：比较规划前与候选中工具声明集合（`tools`/`functions`），严禁复活被 `applyTavernToolGate` 或 `vcpToolUseForbidden` 剔除的工具；
2. **角色层级守恒**：严禁将 `system`/`developer` 降为 `user`，亦严禁将 `user`/`tool` 升为 `system`；
3. **协议原子性**：校验连续 `assistant.tool_calls ↔ tool` 配对完整（ID 非空、无重复、一一闭合），绝不在未闭合工具组内插入任何消息；
4. **多模态与元字段保真**：保留 `image_url` / `input_audio` / `data:` 内容块、`cache_control` 断点及 `receipts` WeakMap / 非索引数组元数据（如 `__oneRingMeta`）；
5. **幂等性**：对同一已规划结果再次调用 `planOutboundRequest(result.body, ctx)` 输出结构等价且不叠加改写；
6. **多备选模型兼容性**：当 `modelFallbackCandidates.length > 1` 时拒绝任何依赖特定模型历史的改写，仅保留无状态兼容结果并记 `multi_model_fallback`；
7. **预算复核与单次重规划上限**：提供 `checkBudget(candidateBody)` 回调时，若候选越界则立即撤销可选优化并退回 `projectedBody`（记 `budget_fallback`）；若宿主流程修改历史后再次请求规划，经 `replanned: true` 严格封顶最多 **1 次** 重规划，杜绝自激循环。

### 19.3 P2-B 全出口统一接线

七类派发出口均在「权限门控 + 媒体投影 + Tavern 参数/工具门控 + 压缩/断点拼接」完成之后、最终预算与 `JSON.stringify` 之前调用同一 `planOutboundRequest`：
- 首轮派发：`modules/chatCompletionHandler.js`（`finalUpstreamBody`）
- 流式循环 / archery / 原生与文本协议纠错 / recovery：`modules/handlers/streamHandler.js`（`prepareLoopRequest` 统一收口）
- 非流式首跳语义重试 / 循环 / archery / 原生与文本协议纠错：`modules/handlers/nonStreamHandler.js`（`fetchNonStreamCompletion` 统一收口）

### 19.4 P2-C RAG 增量刷新试点（`modules/contextContinuity/memoryProjection.js`）

现场核查发现 `streamHandler.js:1729` 与 `nonStreamHandler.js:1083` 均在追加 `buildNativeToolMessages(...)` **之前**调用 `_refreshRagBlocksIfNeeded`，此时若存在原生 `assistant.tool_calls`，消息数组尾部正处于**未闭合工具事务状态**。因此设计两层安全约束：
1. **同内容零改写**：当 `newBlock === fullMatchString` 时不做 `JSON.parse(JSON.stringify(messages))` 深拷贝、不改写 `system` 消息，原样保留引用与非索引元数据，记 `no_change_preserved`；
2. **合法事务边界只增交付**：
   - 若旧块与新块可按条目解析，且**权限/库域（`dbName`/`diaryNames`/`virtualIndex`）完全一致**、**旧条目零删除/零撤权**、仅产生纯新增条目且字节数 `<= maxDeltaBytes`：
     - **已闭合事务边界**：保留 `system` 旧块原封不动，将新增片段以标注版本/来源的非 system（`user`）增量备忘块追加在边界后，确保 `system` 与前置历史 KV 前缀字节级零抖动；
     - **未闭合工具事务边界**：暂存待交付 delta（返回给调用方在 `buildNativeToolMessages` / `buildToolPayloadMessage` 落入后紧跟追加），**严禁插入 `assistant.tool_calls` 与 `tool` 之间**；
   - 若发生**条目删除、撤权、库域变化、结构不可解析或超过 `maxDeltaBytes`**：立即回退原有 `system` 原地替换路径，标注 `required_rewrite`，保障删除与授权收敛永远高于缓存命中。

### 19.5 P2 立即回退条件

出现以下任一情形立即将 `features.loopAppend` / `features.memoryDelta` 置 `false` 或设 `CCE_DISABLED=1`：
1. 任意未闭合 `assistant.tool_calls ↔ tool` 工具组中间出现插入消息；
2. 工具闸门剔除的工具复活、角色权限被篡改或 `receipts`/非索引元数据丢失；
3. 被删除/撤权的 RAG 记忆条目在增量模式下仍滞留或未触发 `required_rewrite`；
4. 预算越界未撤销可选优化，或重规划次数超过 1 次；
5. 开关关闭时请求体与原生路径出现任何字节差异；
6. A/A 噪声带之外观察到可归因的显著 P95 延迟回归。

## 20. P3 实施规范：跨轮连续性——可丢弃 Ledger、语义绑定与记忆存在性引擎（`p2a1z`）

> 本节承接 `pxkjh`（P0a/P0b）、`pgn8f`（P1）与 `pulir`（P2），细化 §9.1、§9.3、§10 与 §15 P3 跨轮连续性范围。`mode` 维持 P0 兼容契约（仅接受 `off` / `observe`，`shadow` / `enforce` 仍由顶层 `mode` 降级 `off` 保护旧契约）；P3 行为通过 `features.crossTurn`（boolean，默认 `false`）与可选 `crossTurn` 配置段门控，总熔断 `CCE_DISABLED=1` / `CCE_MODE=off` 强制清零。

### 20.1 开关、配额与模式守卫

`config/contextContinuity.config.json` 维持 `schemaVersion: 1`：
- `features.crossTurn`（boolean，默认 `false`）：控制跨轮可丢弃 `Ledger`、语义片段绑定提取、窗口记忆存在性重验与跨轮状态机归因；关闭时跨轮路径零改写、零 Ledger 分配。
- `crossTurn`（可选对象）：
  - `enforcement`：`'shadow' | 'enforce'`，默认 **`'shadow'`**。`shadow` 仅执行状态机分类、绑定/存在性重验与跨轮投影规划，**绝不改写实际出站网络体**；仅当显式设 `'enforce'` 且具备可信会话身份（`sessionIdentity`）与有效 `scope` 约束时，才允许对经幸存绑定 100% 证实安全的跨轮冗余记忆执行投影优化；缺失可信身份或删除信号契约时严格 fail-closed 降为 `shadow` / `BYPASS`（对齐 §15）。
  - `maxTracks`：进程内 Ledger 最大轨迹数（正安全整数，默认复用 `limits.maxTracks` `128`，硬上限 `1024`）。
  - `maxPresencePerTrack`：单轨迹窗口存在性表最大条目数（正安全整数，默认 `256`，硬上限 `2048`）。
  - `maxLedgerBytes`：Ledger 驻留估算字节硬上限（正安全整数，默认 `16777216` / 16 MiB，硬上限 `67108864` / 64 MiB）。
  - `ttlSeconds`：轨迹过期时间（正安全整数，默认复用 `limits.ttlSeconds` `1800`，硬上限 `86400`）。

### 20.2 P3-A 可丢弃进程内 Ledger 与 7 态状态机（`modules/contextContinuity/ledger.js`）

- **双层不可逆作用域**（绝不以 IP、客户端自报文本、首句相似度或密钥明文作复用依据）：
  - `sessionScope = anonymizeId('ss', userScope | agent | authoritativeSessionId | branch)`
  - `trackScope = anonymizeId('ts', sessionScope | routeScope | model | projectionRevision | policyRevision)`
- **零正文可丢弃表示索引**：每条轨迹仅存 `{ epoch, generation, revision, sessionScope, trackScope, providerScope, model, toolSetHash, policyRevision, projectionRevision, orderedBindings, sourceRevisions, presence, lastAcceptedAttempt, firstHopSnapshot, lastHopSnapshot, lastUpdatedAt, estimatedBytes }`。重启、TTL 过期、容量 LRU 驱逐及跨进程未命中一律安全冷启动 `FRESH`。
- **7 态优先级判定**（优先撤销/强制失效 → 旁路 → 回退/重建 → 重试/工具/追加）：
  1. `BYPASS`：辅助请求（`phase='aux'`）、缺失可信 `sessionIdentity` 或协议不可信（含不合法 `messages`）→ 走原生路径，不写主轨迹；
  2. `REWIND`：检测到历史缩短、前缀消息被编辑/删除/重生成、或显式分支/回退信号 → 计算最长逐块一致可信祖先前缀索引，失效其后所有绑定与记忆存在性（找不到合法祖先则转 `FRESH`），**严禁恢复客户端已删历史**；
  3. `REBASE`：工具集（`toolSetHash`）、策略权限（`policyRevision`）、投影/协议版本（`projectionRevision`）、渠道（`providerScope`）、模型（`model`）或窗口重建（压缩/裁剪）变更 → 递增 `generation` 并从当前可信历史重建索引，同时记录明确失效原因码（`tools_changed` / `route_changed` / `policy_revoked` / `window_splice` 等，绝不掩盖成普通 `cold_start`）；
  4. `FRESH`：无可验证既有轨迹（首次、TTL 驱逐、重启或被 `revoke` 清除）；
  5. `RETRY` / `TOOL` / `APPEND`：当前历史完整包含已确认合法祖先前缀，分别对应同逻辑步重发、同逻辑轮工具事务追加与跨轮合法追加。
- **A→B→A 隔离**：不同 `trackScope`（含模型/渠道/分支差异）完全独立存储；由 A 切 B 再切回 A 时，仅可验证 A 自身轨迹与当前历史仍逐块一致的祖先，B 期间的工具签名、绑定与存在性绝不串轨移植给 A。
- **并发 CAS 提交与 `revoke` 语义**：
  - `beginTurn` 读取快照 `(epoch, generation, revision)` 生成候选句柄；
  - `commitTurn` 仅在宿主确认整轮完整完成（`outcome === 'accepted'`、非中断/非半轮）且当前轨迹 `(epoch, generation, revision)` 与 `beginTurn` 时完全一致时原子替换索引并递增 `revision`；否则记 `commit_conflict` 丢弃旧候选，**绝不影响已完成的业务响应**；
  - `revoke(scopeOrTrack, reason)` 立即递增轨迹/全局 `epoch`、清除受影响索引、候选与派生绑定，**即使本次推理后续失败也绝不回滚撤销**，彻底阻断迟到流复活旧状态。

### 20.3 P3-B 语义片段登记与可靠绑定层（`modules/contextContinuity/segments.js`）

严格遵循 §9.1：
- 提供请求局部 `createSegmentRegistry({ messages, viewRevision })`，支持受控 `register(spec)` 登记 `Segment`（`id, revision, kind, lifetime, delivery, binding: { messageId, part, start, end, viewRevision }, source, authority, originalRole, groupId?, dependsOn?`）。
- 文本绑定使用 JS UTF-16 `[start, end)`，校验不越界、不交叠冲突且**严禁切断 UTF-16 代理对（surrogate pair）**；非文本块按完整 `part` 绑定。
- 宿主单向绑定 `source` 与 `authority`，严禁从用户消息里的伪标记（如伪造 `<!-- VCP_RAG_BLOCK_START -->` 或伪造托盘标头）授予可信来源或提权。
- 发生越界、交叠冲突、角色层级变化（`system`↔`user`）、未知依赖、映射无法证明或插件原地写后抛错时，立即将该区域降级为 `opaque` 并撤销优化资格。
- 内置纯只读结构提取器 `extractTrustedSegments(messages, viewRevision)`：自动识别真实 `system` 消息承载的 `VCP_RAG_BLOCK`（逐条目解析 `entryId` 与覆盖内容+库域权限的 `revision`）、尾部 `VCP_RAG_DELTA`、`<context_checkpoint>` 后端压缩检查点（仅记 `checkpoint`，非原文证明）、`MemoryThinkingTray` 托盘区与原生 `tool_calls ↔ tool` 事务组。

### 20.4 P3-C 记忆存在性引擎与跨轮安全投影（`modules/contextContinuity/presence.js`）

严格遵循 §9.3（绝不是简单的 `seen` 集合）：
- 轨迹窗口内每条记录维护 `(entryId, revision, representation, generation, survivingBinding, lastFullHop, lastPointerHop)`，其中 `representation ∈ {'full', 'excerpt', 'pointer', 'absent'}`。
- **幸存绑定重验（`reconcileWindowPresence`）**：每次跨轮请求、切窗、压缩、预算裁剪或 `REWIND` 后，从**本次实际即将发送的有效消息窗口**提取可信绑定并重建存在表：
  - 原文片段仍在当前窗口且 `revision` 与库域权限一致 → `full`；
  - 原文已不在窗口但存在 `<context_checkpoint>` 压缩摘要或截断片段 → 降为 `excerpt` / `pointer`（绝不将摘要或指针当原文存在证明）；
  - 原文与摘要均消失或被撤销 → `absent` / 删除条目。
- **决策矩阵（源码入口 `decideMemoryActions`；实际出站去重另见 `stabilizeCrossTurnMemory`）**：
  - 首次出现、旧绑定失效、仅有 `excerpt`/`pointer` → `keep_full` / `reinject_full`（保留本轮正常全文或原定裁剪结果）；
  - 同路径/同 ID 内容改版（`revision` 变化）→ `update_version`（更新可见，淘汰旧版本）；
  - 删除、撤权或作用域收窄 → `remove_revoked`（触发 `revoke`，清除旧内容与派生物，绝不复活）；
  - 同版本、同授权、且经幸存绑定证实全文仍在当前发送前缀窗口中、且显式允许去重 → `dedupe_redundant`（仅消除同一轮投影中的冗余重复副本，可保留短提醒且绝不破坏前缀）。

### 20.5 P3-D 跨轮双基线观测、全链路接线与管理端透出

- **双跨轮基线（§6.3）**：`ContinuityTrace` 与 `TrackBaselineStore` / `Ledger` 同时保存上一已确认逻辑轮的 `lastHopSnapshot`（供 `previous_turn` 比较）与 `firstHopSnapshot`（供 `previous_turn_first_hop` 首跳对首跳模板/前缀漂移比较），并与 `previous_failed_attempt` 严格分离（失败尝试永不覆盖成功基线）。
- **脱敏遥测与报告**：`telemetry.js` 与 `report.js` 扩展白名单字段（`crossTurnState`、`firstHopRetention`、`commitConflicts`、`revocations`、`presenceCounts`），严禁写入任何消息正文、日记路径、原始会话 ID 或凭据；`GET /admin_api/context-continuity/status` 与 `/report` 输出脱敏跨轮指标。

### 20.6 P3 立即回退条件

出现以下任一情形立即将 `features.crossTurn` 置 `false` 或设 `CCE_DISABLED=1`：
1. 客户端删除/编辑/重生成或撤权后，旧历史或旧记忆被 Ledger 复活；
2. 不同用户/会话/分支或 A→B→A 切轨间出现串线或工具签名污染；
3. 未完成的流式/非流式半轮、并发过期候选或迟到响应覆盖成功跨轮基线；
4. 仅余 `<context_checkpoint>` 摘要或指针时被误判为原文存在而阻止必要重注；
5. 脱敏事件或管理端响应泄露任何正文、原始会话 ID、路径或 URL；
6. A/A 噪声带之外观察到可归因的显著 P95 延迟回归或 Ledger 内存越界增长。

## 21. v2 架构：一份历史，两种视图

把托盘每轮搬到尾部并不等于跨轮继承。若 A 上一轮位于 U1 附近，本轮却消失、移位，或同一工具回执换了编码，前缀仍会在旧位置分叉。需要继承的是**上一轮已确认、今天仍合法且与当前历史一致的派生表示**，不是上次的整个请求体。

借鉴 DSH `dsh-memo-recall/lib/engine.js`、`boundaries.js` 的边界召回，`dsh-project-forge-rust/lib/task-context.js` 的最新快照比较，以及 `dsh-forge-context-v2/state/protection.ts` 的来源保护。追加是相对已提交前缀而言，允许按协议在本轮尚未提交的用户消息前放置新卡，不要求把一切都拼进最后一条 user。VCP 不复制 DSH 的会话内核、模型路由或压缩器。

| 所有者 | 决定什么 | 禁止做什么 |
|---|---|---|
| VCPChat 历史层 | 对话、编辑、删除、分支、重生成、检查点和持久化结果 | 把派生注入伪装成真人消息写回历史；把 UI 隐藏当成清除 |
| VCPChat 出站层 | 本次有效历史和从源消息到出站片段的映射 | 拿数组下标、首句文本或工具气泡充当稳定身份 |
| ToolBox 身份与来源适配器 | 验证主体、授权、来源版本、可见性和留存期限 | 信任自报权限，或从 `[系统提示:]`、RAG 注释猜测可信来源 |
| CCE 投影层 | 按锚点合并派生片段，管理提交、回放与失效 | 成为第二份聊天库、重跑工具、替代检索排序或改变指令层级 |
| 既有压缩与预算所有者 | 各自窗口的切点、摘要、检查点与硬预算 | 用旧投影绕过裁剪，重复消费同一范围 |

```mermaid
flowchart TD
  A[VChat 有效历史与锚点] --> B[校验身份和版本]
  B --> C[优先处理撤权与失效]
  C --> D{可证明继承条件吗}
  D -->|否| E[仅用当前可信输入重建]
  D -->|是| F[按原位回放合法片段]
  G[插件提供当前候选和来源] --> H[统一去重与新增]
  E --> H
  F --> H
  H --> I[既有压缩 预算 工具检查]
  I --> J[复核幸存绑定与实际派发]
  J --> K{整轮成功且历史提交可验证}
  K -->|否| L[不发布候选]
  K -->|是| M[版本一致才发布新投影]
  M -.-> B
```

**接线位置**：VChat `modules/chat/contextCompactionState.js` 的 `projectContextHistory` → `chatContextPipeline.js` 的 `selectAgentContextHistory` → `hostedToolHistory.js` 的 `expandHostedHistoryMessage` → 文本、媒体与角色转换。锚点须在最终 `messagesForVCP` 上核对；提交与删改从 `chatHistoryMutationAuthority.js` / `chatHistoryPersistence.js` 查证，不以 UI 收到流末为准。ToolBox 在 `modules/chatCompletionHandler.js` 入口解析协商信息，生产者生成时登记来源，**在相关预算和折叠之前**合并候选。`modules/contextContinuity/planner.js` 协调首跳、工具跳与重试，最终派发点复核，不在预算之后偷偷补正文。P3 的末端去重钩子不能单独承担回放。

## 22. 双端回放与失效合同（拟建）

### 22.1 最小通信面

下表是逻辑字段，不是现有 HTTP 参数。P4b 固定承载方式、长度上限、错误码和版本；只有双端显式协商后才启用。不改变旧客户端的 JSON/SSE 格式。内部票据和锚点在上游转发之前剥离。

| 方向 | 最小信息 | 验证与退路 |
|---|---|---|
| VChat → ToolBox | `version, capabilities, topicRef, branchRef, baseRevision, windowGeneration, turnRef, anchors[]` | 绑定已认证主体和会话；锚点含稳定消息 ID、版本、片段序号、角色、事务组及邻接关系。先限大小再查唯一性、次序与覆盖，不可证则不回放 |
| ToolBox → VChat | `turnRef, candidateRef, baseRevision, expiresAt` | 仅发不可猜测、短期、单用途且绑定主体和轨迹的引用，不发日记正文。协商成功后用控制通道传递，不进入可见回复或模型历史 |
| VChat → ToolBox | `candidateRef, committedRevision, committedAnchors` | 成功持久化后确认，可随下一次请求携带；验证父版本、实际历史及对应答复。重复确认幂等；丢失、过期、版本跳变不继承，不阻塞正常聊天 |
| 权威来源 → ToolBox | `scope, invalidationEpoch, affectedRefs, reason` | 删除、撤权和范围收窄先失效再规划，不能依赖下一次聊天成功；缺可靠通知时每次读取及派发前重验，无法证明就禁用相应回放 |

客户端版本是事实校验输入，不是授权凭证。复用 §10、§20 隔离域，另验真实工程绑定、库域和权限版本。无法验证历史映射时宁可冷启，不拿上一轮内容补缺口。第三方客户端保留原链和已准入的同轮能力。

### 22.2 索引、载荷与事务分离

- **Ledger 保持零正文**。独立受控片段区只保存获准的派生表示或版本引用。记录 `sourceKind / sourceRef / revision / scope / epoch / generation / anchor / side / ordinal / role / groupId / dependsOn / validUntil / retainUntil / bytes / payloadRef`。同锚点约定稳定顺序。缺证明不回放；哈希不是正文，路径不是授权。
- **首版默认不保留正文**。优先按不可变引用核验权限和版本后确定性重建，不为回放重跑工具、检索或模型。仅获准来源可用短期进程内载荷；不得写入 Ledger、原始聊天历史、日志、诊断、存档或新数据库。首批不留媒体字节、凭据、完整请求和原生工具原始输出。无法安全重建就放弃复用。
- **硬上限**：来源、单条、单轨、全进程和待确认队列分别限制字节数、条数、绝对期限，计算键、引用及在途副本。无上限或额度为零禁止保留。先过期再有界驱逐，禁止无限续租。多实例缺一致失效能力时不得跨进程回放。诊断采样不得影响安全检查。
- **提交**：先消费失效信号，再读 `(epoch, generation, revision)`。同轮工具只更新工作副本，重试复用逻辑事务键。以最终接受的实际渠道、模型和幸存绑定生成候选；完整响应与历史确认两者齐备后，重验权限、历史和代次，按 CAS 发布；冲突者释放。P3 的观测成功基线不等于载荷提交许可。
- **撤销**：先推进失效代次并阻止新读，再清理受影响的活动条目、反向依赖和待确认候选。每个 attempt 派发前及迟到确认时重验。已发请求按宿主取消能力处理，不承诺撤回已发数据。驱逐、重启不能使旧票重新有效。半轮、取消、断流、无确认、旧分支和切模回退不得发布旧轨候选。

### 22.3 双轮样例与工具表示

```text
第 1 轮首跳：S | A@U1前 | U1
第 1 轮末跳：S | A@U1前 | U1 | 调用组 G | 完整结果 G | 工程状态 F1
第 2 轮首跳：S | A@U1前 | U1 | 调用组 G | 完整结果 G | 工程状态 F1 | 答复1 | B@U2前 | U2
显式清除 A：S | U1 | …仅保留不依赖 A 的合法内容… | U2 → 建立新基线
```

示例省略角色与媒体。`A@U1前` 仅指允许该位置的派生资料，不能改变角色。U1 自身不应使 A 立刻过时。正常第二轮应能复现上一轮末跳的输入前缀，不假设供应商同时缓存了生成部分。

分别验证文本协议、原生 FC、托管工具历史。保留真实调用元数据、ID、顺序、完整结果、媒体引用与不透明字段，绑定客户端留存的可信结构，不从展示文本或占位结果逆造。只能重放文本回执的协议按文本保真并记录断点，不跨协议强求命中。未闭合工具组只排队新增片段，撤权使组不再合法时停止相关候选，不能保留孤立结果。

## 23. 生产者迁移：统一登记、单一交付

每个来源声明触发边界、可信身份与版本、角色和位置、依赖、当前有效期、最长驻留期、去重键、撤销入口与额度。每个片段只能有一条交付路径；切换时关闭该片段旧内联输出，回退从本次干净输入走旧路，不重复执行有副作用的插件。未适配来源按 `opaque` 原样透传，不跨轮存留。

| 生产者 | 触发与交付 | 失效与约束 |
|---|---|---|
| 静态契约、托盘和实时信息 | 稳定角色主干、已授权工具定义及顺序；实测宏展开后分离时钟、天气、论坛等动态项 | `MemoryThinkingTray` 可按模型改变 role/depth，以真实落点登记，不把虚拟 user 当 system；不得冻结时间、削弱指令或全局改卡 |
| RiverMemo / RAGDiaryPlugin | 本次真实用户或新活动任务触发边界召回；同边界复用。错误或新证据可在阈值、冷却与预算内补充；保持检索范围、排序、修饰符和多模态语义 | 按库域、条目、版本、授权及最终 `full` 绑定去重；仅剩摘要或指针允许重注。`_refreshRagBlocksIfNeeded` 现只认真实 system 文本，不扩权扫描 user。召回附件独立绑定，不伪装成首次用户上传 |
| ProjectForge | 可信工程桥提供工程绑定、稳定任务 ID、任务修订、当前 doing、未决约束和证据指针；只对比最新有效快照，变化才追加。A→B→A 的末次 A 仍交付 | 不以数组位置或显示序号标识任务；快照不授权续跑。解绑停止旧工程回放；隔离分支与冻结子代理。状态卡不粘贴整段日志 |
| VCPTavern 与工作流提醒 | 按规则版本和真实触发事件去重，沿用工具循环相位，一次性提醒到期释放 | 权限门控始终取当前值；旧提示不得复活禁用工具。只有允许历史共存的提醒才能延迟清理 |

**反例**：旧召回 A、B，新候选 B、C。若 A 获准历史共存且未到期，原位保留 A，B 全文仍在只保留一份，追加 C；若只剩 B 的摘要则允许正常重注。若 A 被撤权，清除 A 与可追踪派生副本后再派发，不能用“请忽略 A”代替。若预算随后裁掉了原先用于去重的 B，复核缺失项并在原预算内做一次有界重规划，不循环补回强制裁剪的内容。

## 24. 遗忘优先级与集中回收

两条轴分开记录：§9.3 的 `full/excerpt/pointer/absent` 表示**现在看得见多少**；`active/superseded/removed/revoked` 表示**是否允许继续用**。旧卡即使标过时，只要正文仍在，模型仍然读得到。解除压缩保护不是物理删除。

| 事件 | 下次实际派发前的必要动作 | 缓存取舍 |
|---|---|---|
| 同版本命中、工程状态未变 | 核验幸存位置，不重复送，不回写旧块 | 消除无意义损失 |
| 排名回落、任务正常推进、普通提醒过时 | 仅在明确允许历史共存、无冲突、未达硬限时标过时；最新快照说明适用范围 | 不为小额清理频繁改写旧中段 |
| 事实冲突、版本不可共存、到期、硬预算不足 | 立即替换或移除，按协议成组重建 | 接受必要重算，不等收益预测 |
| 明确清除、删源、撤权、作用域收窄 | 立即阻断读取、回放、再次召回和迟到提交；清理受影响片段及派生引用，权限不明拒绝该路径 | 不等下次压缩或模型成功 |
| 编辑、重生成、分支、检查点、切窗 | 回到可证祖先或按当前窗口重建；失效被替换范围和依赖，未证祖先不复用 | 按 `REWIND / REBASE / FRESH` 分账 |

**清除范围**：普通窗口回收允许未来重新检索；“本话题忘掉”由权威策略层保存作用域排除规则，重启、重检索和旧路回退都要生效，不能只靠易失 Ledger；删除源日记须由有权限的源系统执行并确认。清除派生注入不等于删除用户原话、历史回答里的引用、源文件或供应商 KV。若要求覆盖这些范围，分别交对应所有者处理，未确认不得报已清空。受影响摘要、检查点、附件引用或存档无法证明干净时整段禁用并请求合法重建；不可识别的自由文本副本不得承诺已消除。

**回收顺序**：强制失效先行；普通过时内容交给现有阶段折叠、窗口重建或软水位维护，合并同窗可一起处理的范围。低水位优先已闭合近尾段，不因 Todo 换挡无条件重写中段，不按固定轮数强制清空。不得越过 pin、未闭合工具组或用户保护范围；保护与撤权冲突时撤权优先，无法安全处理则停止相关派发。候选生成与采用分离，提交前复核范围、版本、依赖和权限；成功后递增窗口代次，重算绑定和存在表，下一轮从新窗口继续追加。失败不回滚撤权，普通回收可推迟但不得突破硬限。

## 25. 验收：先证明跨轮再谈命中

继承 §14 的合成夹具，走真实双端转换，比较假上游捕获的**最终派发体**，不只看气泡、入口数组或插件中间态。只有合成样本可保存请求快照。真实遥测只留脱敏计数、阶段、原因码与有限指纹。

| 编号 | 场景 | 可复核判据 |
|---|---|---|
| T16 | 无变化两轮、无工具与并行工具、流式与非流式 | 同时报上轮首跳→本轮首跳、上轮末跳→本轮首跳、同轮相邻跳；列首差异角色、来源、环节及是否进入发送体 |
| T17 | 单改时钟、托盘深度、回执表示、工具顺序、RAG 版本或窗口 | 能定位首差异；人为改首块必报警。无样本、截断或未知不计通过。P4a 允许暴露旧断点，不得掩盖成命中 |
| T18 | 新旧双端四种组合、伪锚点、错版本、无能力、超限信封 | 未协商走旧路；不提权，不泄露内部字段，不破坏 SSE 或工具协议 |
| T19 | 原生并行 FC、文本工具、托管回执、图片、重试、切模 | 无丢失、重复、乱序、拆组或伪造；无法保真有旁路原因，模型/渠道 A→B→A 不串轨 |
| T20 | 两轮顺序、丢确认、重复确认、取消、半轮、并发冲突 | 仅完整且历史匹配者发布一次；未确认者不可见，旧流不能复活 |
| T21 | 编辑、删消息、删源、话题忘记、撤权与权限收窄 | 旧片段、可追踪派生摘要、缓存引用、待确认候选均不可回放；重启、回退、再次命中不能绕过排除 |
| T22 | TTL、单条/单轨/全局超限、重启、多实例失联 | 有界驱逐或安全冷启；队列有上限，旧票作废，诊断零正文 |
| T23 | A/B→B/C、更新、仅余指针、裁剪、伪 system 标记 | 正文不重复，缺失能合法重注，失效不复活；用户锚点不使刚注入的记忆过时 |
| T24 | 工程 A→A→B→A、解绑、切工程、冻结专员 | 同轨快照只发 A/B/A，解绑后旧状态不再适用，无假结项或授权继承 |
| T25 | 静态头、环境变化、提醒、托盘与旧插件并存 | 静态前缀无意外漂移，动态值及时，来源唯一交付，角色与权限不变 |
| T26 | 移除中段记忆、近尾折叠、硬水位、压缩竞态 | 清理前、清理后和再下一轮三帧对照：首差异不早于必要切点，旧候选作废，新窗口继续可追加 |
| T27 | 同任务旧链与新链、正常增长与维护分桶 | 同报总输入、未缓存输入、读写及摘要费用、P95、窗口峰值、工具成功和关键事实；不靠输入膨胀换命中 |
| T28 | 关闭、回退、故障、跨域和真实渠道对照 | 无串线、无撤权绕过、切回原链无双注入；未批准的付费对照标未验，不声称线上收益 |

**判读**：按 §6 分别报上次实际输入前缀的留存比例、首个意外差异和不可比数量。可精确回放的正常追加合成样本要求前一已承诺输入前缀全部一致；本地消息或字节相同不等于上游 Token 命中。强制清除、维护回收和合法换轨分别报次数及受影响后缀，全部计入任务总账。上游按同模型、同渠道、相近间隔对比原样重放与纯追加，区分 usage 缺失与显式零。本地前缀完整但上游记零时查 TTL、路由、最小长度和计量，不自动归罪 RAG。无可比数据不承诺百分比。

## 26. 施工顺序、放量与回退

每段先交失败夹具，再交最小实现和前后差异。以下是责任边界，不提前建空模块，不要求所有插件一次迁完。

1. **P4a / 双端回放**：VChat 持久化→重发，ToolBox 首跳、续跳、重试→假上游；输出 T16–17 首差异样例、固定种子与复跑命令。先排除比 RAG 更早的头部或工具断点。
2. **P4b / 协议和表示**：双端协商、历史锚点和删改信号；按证据处理静态头和工具表示。先兼容读取，协议样例、尺寸、认证与降级矩阵评审后才进下一段。
3. **P4c / 投影内核**：复用 Ledger、Segment、Presence、Planner，另建受控片段区、确认、撤销与回收接口。先合成投影、再无正文影子验证；未过 T20–22 不允许真实载荷。
4. **P4d / 分来源切换**：RAG → 工程快照 → 动态提示分别试点。每批完成登记、迁移、旧路互斥、回退与回归；旧客户端保留原路径。不得为试点批量调整角色卡。
5. **P4e / 集中回收**：对接现有压缩、断点和预算所有者，复验清理后的下一轮。先用确定性规则和 §12 离线成本复盘，再评估是否需要预测器。
6. **P5 / 灰度**：固定一个 Agent、渠道、模型和测试话题，同期对照，按来源独立启停。安全不变量零容忍；超过约定的质量、延迟、内存或费用阈值停止放量。真实付费实验及生产部署单独批准。

**回退顺序**：停止新投影与确认 → 提升失效代次、撤销候选并释放载荷 → 保留独立的授权与遗忘规则 → 验证原链仍执行这些规则 → 切回当前可信输入。原链无法履行清除时禁用相应来源或阻止派发，不能自动重放旧托盘。禁止以回滚为名恢复被删内容，禁止清空业务历史。按 §16 留实际加载版本与脱敏故障收据。

**已有回归入口**（仓库根，不含尚未编写的 T16–28）：

```bash
node --test tests/contextContinuity*.test.js
```

每批补双端用例路径、样本数、失败与跳过、适用协议及未验项。没有新测试收据时只能说方案已更新，不能说跨轮缓存已修复。

### 26.1 `sessionSurface.ragMode` 模式与可选 `epoch_delta_replay` 说明（2026-12-21）

> **当前生产决策：默认不开启 `epoch_delta_replay`。** `config/contextContinuity.config.json` 保持 `"ragMode": "tail_ephemeral"`（配合 `freezeRagInToolLoop: true`、`stripEmptyRagHeaders: true`），`epoch_delta_replay` 仅作为已测试的代码能力保留，供未来按需启用。

| 模式 | 行为摘要 | 生产状态 |
|---|---|---|
| `in_place_replay` | 仅对历史锚点 `side='before'` 原位回放旧 RAG 槽位，不冻结非 RAG 托盘与 `[系统通知]` | 默认回退 / 兼容保留 |
| `tail_ephemeral` | 主干零历史 RAG 污染；当轮剥离的 `dailychat` `[系统通知]`（经客户端锚点哈希核验）、非 RAG 瞬态托盘与 RAG 合并为当轮末尾瞬态叶；工具循环内冻结 RAG | **当前生产默认**（`b1007`） |
| `epoch_delta_replay` | 在 `tail_ephemeral` 基础上，于 `commitAck` 落盘后将每轮非 RAG 冻结叶（`surface_leaf`）与新增 ΔRAG（`memory`）挂在 `U_k` 之后（`side='after'`）跨轮逐字节原位回放，并在 Epoch 内按 `(sourceRef, revision)` 去重、改版尾增、`forgetRules` 正交解耦 | **代码保留 · 默认不开** |

**`epoch_delta_replay` 能解决什么**
- 针对带工具循环且上游存在稀疏检查点的渠道（如 `stravia/gemini-helium`、`ais/gemini-helium`），避免下一轮剥离旧瞬态叶时穿透检查点、掉回低缓存或重开 `conv_id`。
- 经客户端锚点哈希对拍后才剥离 `dailychat.json`（`rule-1768242054809`）注入的前导 `[系统通知]...[系统通知结束]`，防止易变的 `{{TimeSinceLastChat}}` 撕裂用户原句，也不误伤用户手打的同名文字（该剥离能力在 `tail_ephemeral` 下同样生效）。

**为什么默认不开（真实副作用与已知边界）**
1. **上下文 Token 持续膨胀**：每轮的 `[系统通知]`、时间/天气、元思考、热帖、JEV 与新增 ΔRAG 都作为独立冻结叶 `L_k` 留驻历史，长对话会显著吃掉上下文窗口并更早触发 `backendCompaction`；一旦冷启动或断链，重填代价更高。
2. **当前缺少按渠道/模型白名单分流**：本项为全局 `sessionSurface.ragMode`，若直接开启，会让本就稳定高命中的渠道（如 `wb2/deepseek-v4.1-flash`）一起背负冗余旧叶。
3. **陈旧时空信息驻留与注意力稀释**：多轮旧天气、旧时间、`距离上次对话`、热帖和重复规则以 `role: "user"` 留在历史中，可能干扰模型判断并稀释正文注意力。
4. **纯内存易失且绑定 `route + model`**：`FragmentStore` 不落盘；重启 `vcp-main`、切换模型、LRU 驱逐或删改历史都会丢弃旧 `L_k` 并重建链路。
5. **绝对寿命破窗风险**：`ttlSeconds` 与 `maxRetainSeconds` 为不可续租的绝对寿命（`modules/contextContinuity/fragmentStore.js:315-322`），长话题超过上限后最早的 `L_1` 先过期，会从前缀头部劈断缓存链。
6. **与 `backendCompaction` 的瞬态标记边界**：若某轮冻结叶只含 `[系统通知]` 而未命中 `modules/backendCompaction/textPhase.js` 的 `EPHEMERAL_INJECTION_MARKERS`，后端压缩可能将其视作普通消息处理。
7. **非纯文本/多模态托盘不跨轮冻结**：`currentEpochNonTextTrays` 仅在当轮尾置，不入库冻结。

**未来若需按需启用**
- 建议先补齐按渠道/模型白名单解析器（仅对稀疏检查点渠道开启），并显式配置足够配额（示例参考 `b999` 曾用值：`maxEntriesPerSource: 256`、`maxBytesPerEntry: 262144`、`maxBytesPerTrack: 4194304`、`maxGlobalBytes: 33554432`、`ttlSeconds: 3600`、`maxRetainSeconds: 7200`）；变更后须执行 `pm2 restart vcp-main` 并在真实渠道核验 `one-api.db` / `gateway.db` 命中率与窗口膨胀幅度。
- 注：因 `b997–b1006` 的 `[系统通知]` 剥离与模式接线晚于当前 `vcp-main`（PID `72492`，启动于 `2026-12-20 23:58:19 +08:00`），重启 `vcp-main` 后生效的是 **`tail_ephemeral` + `[系统通知]` 哈希核验尾置收口**。
