# Booey —— 设计与路线

> 把一个**已经开着、已经登录**的浏览器，变成一等公民的自动化目标。

参照系：
- `browserbase/stagehand@a21633d`
- `browser-use/browser-use@85ddbfe`

代码：`~/Developer/cdp-relay` / [github.com/wuwe1/booey](https://github.com/wuwe1/booey)
（协议 v6，发布为 `@wuwe1/booey`，首个版本 1.0.0——包版本走普通 semver，
协议号单独声明在 `package.json` 的 `booey.protocolVersion`）。**契约见 `docs/SPEC.md`**：那边写「是什么」，
这边写「为什么、量了多少、下一步」。两边讲同一个东西时，SPEC 是准的。

> **本文里的数字全是实测的**，2026-08-24 在真实 Chrome 上跑的（`learning.oreilly.com` +
> 一个本地 dev app）。上一版文档里的估算有两处错了一个数量级以上，都已按实测改正，
> 并在文中标出。凡是没量过的，明确写「未实测」。

> **2026-11-03 修订：不再以 lilto 为主消费者；booey 定位为独立的 agent 浏览器控制工具，HTTP 面可随协议一起破坏性变更。下文涉及 lilto 的推理保留为历史。**

> **2026-11-05 修订：batch 2（协议 v8，包 4.0.0）重建了 L1–L3，见 §13。** §2 的分层图、§4 的「三棵树进扩展」、
> §5 的 NodeRecord / selectorMap / 快照缓存与 revision、§6 的 `/act` 与四级回退都已被取代；原文保留为历史，
> 因为被推翻的推理才是有用的部分。

---

## 1. 一句话定位

**一条到已登录浏览器的多路复用通道（transport）+ 一份 agent 级的页面模型（page model）+ 一层可缓存自愈的动作原语（actions），三层都能单独使用。**

跟两个参照系的关系：

| | 它做什么 | 我们跟它的关系 |
|---|---|---|
| `stagehand` | 浏览器内运行时 + act/observe/extract | 抄它的**页面模型**与**自愈结构**；不抄部署形态（它要自己 launch） |
| `browser-use` | 完整自主 agent | 抄它的**序列化格式**与**动作守卫**；不抄 agent loop |

**booey 不是 agent。** 它是 agent 站的地板。控制流由使用者写。

---

## 2. 分层

```
┌─ L3 actions ──── act 重放 + 三级回退 + 批量守卫（缓存/LLM 在调用方）      ← ✅ v6（F）
├─ L2 page model ─ snapshot → indexed text + selectorMap + 三级身份          ← ✅ v6（C/D/E）
├─ L1 transport ── 多路复用 RPC（per-tab 并发）+ 事件订阅 + sessionId 寻址     ← ✅ v3 + v4 + v5
└─ L0 browser ──── extension ── chrome.debugger ── tab                      ← ✅
```

每层都是对外表面，可以只用下面几层：

- 只要 L1 → 你自己发 CDP，它当管道
- 要 L2 → 拿到给 LLM 的页面表示和稳定元素身份，推理你自己做
- 要 L3 → 给一句话，它找元素并执行

> **L3 是可选顶层，不是主路径。** 拿数据走 L1+L2 就够（纯读、一次性点击都不碰
> L3）。L3 只为一种模式付费：**同一个动作任务反复跑、还要扛改版**——它的价值是
> 四级自愈 + 缓存迁移（§6.2），不是那 11 个动作本身（L1 的 `Input.dispatchMouseEvent`
> 就能点）。这种场景多不多，决定在 L3 上投不投精力；不投也零成本（不调 `/act` 即不存在）。

### 对外三个表面

| 表面 | 给谁 | 状态 |
|---|---|---|
| **HTTP + `clients/ts`** | lilto 等直接消费者 | ✅ 见 `SPEC.md`；发布为 `@wuwe1/booey@1`（协议 v6） |
| **CLI** | 人 / 脚本 | ✅ |
| **标准 CDP endpoint** | Playwright / puppeteer / browser-use | ⏸ 暂缓（SDK + CLI 已覆盖当前消费者，见 §11） |

标准 CDP 门面是采用率的关键：有了它，`browser-use` 传个 `cdp_url` 就能跑在用户已登录的浏览器上——这是我们独有、其它方案给不了的组合。

> **2026-08-24 修订：暂缓（YAGNI）。** 当前消费者（lilto）走 HTTP + `clients/ts`，
> 脚本走 CLI，两条已覆盖全部需要。G 的价值只在「接现成的 browser-use / Playwright
> 做自主 agent」时兑现，而 §11 明确不做自主 agent。等真有这个需求再补——地基
> （sessionId 寻址 + session 池）已在 v5 就位，届时是加一层语义映射，不是重来。

---

## 3. L1 已经做完了：实测数据

### 3.1 并发

v2 每个浏览器只允许一条命令在飞，靠位置配对响应。v3 给每条命令加了 id，`Map<id, waiter>`，按 tab 分 lane。

```
浏览器之间   并行   独立 ExtConn
tab 之间     并行   独立 lane
tab 之内     UNORDERED_CDP_METHODS 里的纯读并发（≤8），其余独占该 tab
```

实测（3 个真实标签页，各取一次 `Accessibility.getFullAXTree`）：

| | 串行 | 并发 | 加速 |
|---|---|---|---|
| **跨 tab** | 426ms | 102ms | **4.19x** |
| 同 tab 内只读 | 247ms | 182ms | 1.36x |

**`chrome.debugger` 不做内部串行化。** 上一版文档把这个列为待验证的 spike #3，现在有答案了：多 tab 同时在飞是安全的，而且并发耗时 ≈ 最慢那个 tab 单独的耗时，说明三个 renderer 确实在同时干活。

同 tab 内只有 1.36x，符合预期：同一个 renderer 的 CDP 命令还是在它的主线程上按序执行，能省的只有中继往返。

### 3.2 单命令往返：1.0ms

> ⚠️ **上一版估的是 5–10ms，实测 1.0ms（n=20）。差一个数量级。**

这削弱了「tab 内并发能省掉 N 次往返」的分量：20 个 frame 的 AX 树并发，省下的往返只有 ~20ms。真正的收益全在「OOPIF 分属不同 renderer」那一半。

**tab 内并发仍然值得开着（1.36x 白拿），但它不是主要矛盾。设计取舍时按跨 tab 算收益。**

### 3.3 事件订阅

v3 及以前 attach 就无条件 `Network.enable` + `Runtime.enable` + `Page.enable` 并全量转发。v4 改成声明式订阅：attach 带 selector 列表，扩展只 enable 蕴含的域，并在 `onEvent` 第一行按方法过滤——在 stringify / send / store 之前。

实测（同一个页面加载三次，本地 dev app）：

| 订阅 | 过 WS 的事件 | 相对洪水 |
|---|---|---|
| `Network.* + Runtime.* + Page.*`（= v3 行为） | **512** | — |
| `net` preset | **212** | −58.6% |
| `nav`（**v4 默认**） | **3** | **−99.4%** |

洪水那 512 条里最大的一块：

```
140  Network.dataReceived              ← 每个数据块一条，27%，无消费者
 71  Network.requestWillBeSent
 71  Network.responseReceived
 70  Network.loadingFinished
 68  Network.requestWillBeSentExtraInfo
 68  Network.responseReceivedExtraInfo
  6  Runtime.executionContextCreated
```

`net` preset 刻意排除 `dataReceived` 这个决定，现在有数字支撑：**它一条就占洪水的 27%**。

扩展自报计数器：`matched 740 · filtered 303 · dropped 0`。注意这只反映「域已 enable、方法被过滤」那一层；**更大的一块是根本没 enable 的域**——那些事件浏览器压根不生成，计数器看不见。这也是为什么默认 `nav` 能到 3 条。

> 这个数字是**下限**：本地 dev app 没有广告、追踪、第三方脚本。真实电商页会重得多。

### 3.4 其它已落地的

- **offscreen 心跳**：offscreen document 持一条 Port 每秒 postMessage，让 SW 的 idle 计时器根本不启动。`chrome.alarms` 降级为纯复活手段。
  > ⚠️ 上一版说 alarm「24s，压在 30s 阈值下，只有 5 秒余量」——**错的**。Chrome 把 alarm 周期钳在 30s 下限，`periodInMinutes: 0.4` 实际是 0.5。那条兜底线一直压在阈值**上**。
- **超时与 detach 不再错配响应**：id 退休后迟到的响应无处可落。v2 会把它交给下一条命令的 waiter，之后每条响应错开一格。
- **`detached` 立刻取消该 tab 的在途命令**（409），不再各自挂满 30s。
- **`/events` 增量游标**：每条事件带 `seq`，响应带 `nextSeq` / `dropped` / `truncated`。`truncated` 是「丢了事件」和「什么都没发生」的唯一区别。
- **结构化错误码**：14 个封闭值 + `retriable`，`error` 保持人读字符串。
- **`clients/ts`**：跟协议同仓同 commit 的 typed client。
- **`sessionId` 寻址（v5）**：`cdp` 命令和事件都可带 `sessionId`，能寻址 flat auto-attach 出来的 OOPIF 会话。真浏览器验过，见 §8。

---

## 4. 关键决策：语义层放在 daemon，不放在扩展

> **2026-11-05：** 结论（语义层在 daemon）不变，手段变了：扩展不再取三棵树，daemon 每个渲染进程发一次
> `DOMSnapshot.captureSnapshot`，原始数据 5.47MB → 约 600KB。见 §13.2。

stagehand 把全部逻辑放进扩展（34k 行）。我们不这么做，理由有三：

**a. 数据量决定了扩展必须做「减法」，但只做减法。**

实测三棵原始树（`JSON.stringify` 后）：

| 页面 | `DOM.getDocument` | `Accessibility.getFullAXTree` | `DOMSnapshot.captureSnapshot` | 合计 |
|---|---|---|---|---|
| learning.oreilly.com | 648 KB / 45ms | 684 KB / 80ms（1955 节点） | 1395 KB / 119ms | **2.7 MB** |
| 本地 dev app | 1039 KB / 55ms | 735 KB / 85ms（2121 节点） | 621 KB / 82ms | **2.4 MB** |

> ⚠️ **上一版写的是「一个重页面的原始三棵树 5–10MB」，实测 2.4–2.7MB。高估了 2–4 倍。**

结论要比上一版缓和：

- **DOM-first 路线**每次快照过 2.7MB，按实测速率约 **250ms** 的 SW 单线程时间，期间所有 tab 的命令排队
- **AX-first 路线**只要 DOM + AX ≈ 1.3MB，一半
- 剪到 100–300KB 是 ~10–30ms

**所以扩展侧剪枝该做，但不是入场费。** 先出一个不剪枝的版本把流程跑通是可行的，250ms 的偶发卡顿能忍。上一版「扩展必须先剪枝」的绝对说法作废。

剪枝之后剩下的规范化节点记录约 100–300KB（未实测），`stringify` 只要几 ms——**再往后的合并、序列化、哈希、缓存，全放 daemon 更好。**

**b. daemon 代码可以随时更新，扩展代码不能。** 扩展改一次所有用户要重载。序列化格式、提示词、缓存策略是最常改的部分，放扩展里等于给自己上枷锁。

**c. Node 有真线程，MV3 SW 没有。** daemon 里可以 worker_threads；SW 里一个大树遍历就把命令通道堵死。

### 分工

| 在扩展（薄） | 在 daemon（厚） |
|---|---|
| `chrome.debugger` I/O | 跨 frame 合并、XPath 前缀拼接 |
| 逐 frame 取三棵树 | 序列化成带索引文本 |
| ~~结构剪枝~~（实测不必要，§12.1） | 三级身份计算与维护 ✅ 已做 |
| **事件按订阅过滤** ✅ 已做 | 动作重放 + self-heal ✅ 已做（缓存在调用方，§6.3） |
| **offscreen 心跳** ✅ 已做 | ~~LLM 编排~~（不做，§11） |

**扩展代码量目标：< 1500 行**，且只有加新 CDP 能力时才需要动。（当前 `background.js` ~560 行。）

---

## 5. L2 页面模型 —— 两家的合成

> **2026-11-05：** 不再 AX-first 也不再三树合并；没有 index、selectorMap、XPath、快照缓存和 revision。ref 是
> `e<backendNodeId>`，钉在显示它的文档上，失效即报错。见 §13.2、§13.3。

### 5.1 路线选择：DOM-first，不是 AX-first

**这两家的方案不是同一个东西，是从相反的一端切进去。**

| | stagehand hybrid a11y snapshot | browser-use dom/serializer |
|---|---|---|
| 骨架 | **AX 树**，DOM 只做补充 | **DOM 树**，AX 只做补充 |
| CDP 树 | 2 棵 | 3 棵（多 `DOMSnapshot.captureSnapshot`） |
| 输出行 | `[3-1847] button: 加入购物车 [checked]` | `[12]<button id=add-cart type=submit>加入购物车</button>` |
| 几何 / 遮挡 | 无（另有 `coordinateResolver.ts`） | 有（bounds + paint order） |
| 规模 | ~2.9k 行 | serializer 目录 ~2.6k |

**选 DOM-first（抄 browser-use），三个理由：**

1. **AX 树会漏，而且实测到了。** spike 里第二个 `learning.oreilly.com` 标签页：**AX 只有 43 个节点 / 17KB，而 DOM 有 196KB、DOMSnapshot 有 1011KB**。走 AX-first 的话，那个页面在 LLM 眼里基本是空的。（也可能是后台标签页没渲染完——要坐实得切前台再量，但这个失败模式本身是真的：没有 role 的 div、纯 CSS 交互、canvas 内容，AX 都看不见。）
2. **结构更直白，好照搬**：三棵树 → 打平合并 → 剪枝 → 序列化，四阶段线性。stagehand 的 `capture.ts` 深度耦合 `Page` / `Frame` / `FrameSelectorResolver` 那一整套 understudy，抽出来要连根拔。
3. **输出格式更省 token 且 LLM 更懂**——`[12]<button …>` 本来就是 HTML。

**但跨 frame 的 XPath 前缀拼接抄 stagehand 的**（`xpathUtils.ts` 108 行 + `treeFormatUtils.injectSubtrees` 154 行）。这两个文件独立、好抽，而 browser-use 是按 target 各管各的，这块没做好。

### 5.2 NodeRecord

逐 frame 取 `DOM.getDocument` + `DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree`，合并成扁平数组：

> **2026-08-25 修订：合并发生在 daemon，不在扩展。** 本节原标题是「扩展 → daemon 的
> **线格式**」，设想扩展就地合并剪枝再回传。实现时按 §4 的分工原则和 §12 的实测走了另一条：
> **扩展原样回传三棵树，daemon 做全部合并、XPath、哈希、序列化**。理由是 §12.1 量出来的
> ——271 节点的完整 `Snapshot` 才 85KB，扩展侧剪枝省不出什么，却把最常改的代码焊死在
> 需要用户重载的那一半里。下面的 NodeRecord 仍然是准确的**产物**格式（权威定义见
> SPEC「Page model」），只是它在 daemon 里生成。

```jsonc
{
  "id":     "3-1847",        // frameOrdinal-backendNodeId
  "parent": "3-1840",
  "tag":    "button",
  "role":   "button",        // 来自 AX
  "name":   "加入购物车",     // AX name
  "attrs":  { "id": "add-cart", "class": "btn primary", "type": "submit" },  // 白名单
  "rect":   [120, 480, 96, 36],
  "vis":    true,
  "int":    true,            // 可交互
  "xp":     "/html[1]/body[1]/div[2]/button[1]",  // 兄弟序号 XPath，跨 frame 已加宿主前缀
  "elementHash":      "9f3a…",   // 见 5.3c
  "parentBranchHash": "7c2b…"
}
```

`id` 的格式直接抄 stagehand：

```ts
// stagehand: packages/extension/types/private/internal.ts
export type EncodedId = `${number}-${number}`;
```

**剪枝规则**：丢弃不可见、无 AX role 且无可交互性、且无可交互后代的子树。保留可滚动容器和 iframe 宿主（跨 frame 拼接需要）。

**取树的并发形状**：browser-use 的 `dom/service.py:388` 对所有 frame `asyncio.gather` 并发发 `Accessibility.getFullAXTree`。这三个方法都已经在 `UNORDERED_CDP_METHODS` 里，所以照搬这个形状就能直接吃到 §3.1 的 4.19x。

### 5.3 daemon 侧产出三样东西

**a. 给 LLM 的带索引文本** —— 抄 browser-use 的格式：

```
[12]<button id=add-cart type=submit>加入购物车</button>
[13]<input type=text placeholder=数量 />
	[14]<a href=/cart>查看购物车</a>
*[15]<div role=dialog>库存不足</div>
```

`*` = 本次快照相对上次**新出现的节点**（browser-use 的 `is_new`），对「点击后有什么变化」极有用。

**b. `selectorMap: Map<index, NodeRecord>`** —— 索引是 LLM 唯一需要说出口的东西。

**c. 三级身份** —— 两家的合成，本设计最重要的一处：

| 层级 | 是什么 | 生命周期 | 用途 | 来源 |
|---|---|---|---|---|
| **index** | `12` | 单次快照 | LLM 输出的唯一形式 | browser-use |
| **encodedId** | `3-1847` | 单次快照 | 内部寻址，查 XPath | stagehand |
| **elementHash** | `sha256(parentBranchPath + 静态属性 + axName)` | **跨快照、跨会话** | 缓存 key、self-heal 锚点 | browser-use |
| **xpath** | `/html/body/...` | 到下次 DOM 变更 | 实际执行 | 两家都有 |

`elementHash` 直接照搬 browser-use，包括**过滤动态 class** 这一手：

```python
# browser_use/dom/views.py — compute_stable_hash()
if k == 'class':
    v = filter_dynamic_classes(v)      # 去掉 focus/hover/animation 这类瞬态类
combined_string = f'{parent_branch_path_string}|{attributes_string}{ax_name}'
```

**为什么必须三级**：LLM 只会说 index（短、无幻觉空间）；执行要 xpath（快）；但 xpath 一次 DOM 变更就失效，跨会话复用必须靠 elementHash。少任何一级都会在某个环节崩。

### 5.4 快照失效：事件驱动，不轮询

daemon 为每个 tab 缓存一份快照，靠 CDP 事件置脏：

```
DOM.documentUpdated      → 脏
Page.frameNavigated      → 脏
Page.loadEventFired      → 脏
任何 perform 之后         → 脏
```

`Page.frameNavigated` / `loadEventFired` 已经在 v4 的 `nav` preset 里，成本实测 3 条事件。`DOM.documentUpdated` 要加一个 `dom` preset（enable `DOM` 域）。

**比 browser-use 的「动作后比对 URL」更准**——弹出模态框不改 URL，但 selectorMap 已经失效。

> **实现修订：是单调计数器 `revision`，不是脏标记。** 标记要有人清，而一个 tab 一旦有两个
> 调用方，「谁来清」就没有答案。改成每个调用方自己记基线、比大小，谁也清不掉谁的。
> 快照缓存绑在捕获时的 `revision` 上，`GET /snapshot` 用 `stale` 告诉你页面已经动过。
> 另一处约束：**精度受订阅上限**——没订阅的事件根本到不了 daemon，实测一次真实 reload
> `nav` 只 +2，`nav,dom` +4。细节见 SPEC「Page revision」。

---

## 6. L3 动作层

> **2026-11-05：** `/act` 已删除。动作是 `/run` 的命令，按 ref 执行；愈合搬到客户端 `@wuwe1/booey/heal`，
> 只剩两级（唯一 elementHash → 唯一清楚的模糊胜者 → `needsInference`）。见 §13.5。

> **状态：已落地（v6 / 里程碑 F）**，但只落地了「可重放的执行」那一半：`POST /act` +
> 三级回退 + 批量守卫。`observe` / `extract` 需要 LLM，按 §6.3 / §11 属于调用方。

### 6.1 三个原语

| | 输入 | 产出 | 是否执行 |
|---|---|---|---|
| `observe(instruction?)` | 快照 + 指令 | `Action[]` | ❌ |
| `act(instruction \| Action)` | 同上 | 执行结果 | ✅ |
| `extract(schema, instruction?)` | 快照/markdown | 符合 schema 的数据 | ❌ |

`Action` 是可序列化、可存盘、可重放的：

```jsonc
{
  "method": "click",
  "elementHash": "a3f9...",
  "xpath": "/html/body/div[2]/button",
  "args": [],
  "description": "加入购物车按钮"
}
```

**LLM 只返回 `{index, method, args}`**，其余字段由 daemon 查 selectorMap 补齐。动作词表封闭（抄 stagehand 的 11 个）：
`click / fill / type / press / scrollTo / selectOption / hover / doubleClick / dragAndDrop / nextChunk / prevChunk`

> **2026-11-03 修订：词表缩到已实现的 8 个。** `dragAndDrop / nextChunk / prevChunk` 一直在词表里，
> 但 daemon 从没实现过：`/act` 会先滚动定位元素，再报 `unsupported method`。现在它们从词表删掉，
> 词表外的方法在动作执行前就是 400 `BAD_REQUEST`。

### 6.2 四级回退 —— 比 stagehand 多两级

> **2026-10-03 修订：中间那级已实现，并拆成两小级（精确 elementHash + 模糊指纹）。**
> stagehand 是两级：重放 xpath → 失败就整个重新推理。我们在中间插了两级零-LLM 愈合：

```
1.   xpath 命中            → 执行                                      零成本
2.   xpath 失效
     → 当前快照里查 elementHash（精确）
     → 命中则用新 xpath 执行                                          零 LLM ★
2.5  elementHash 也没了
     → 按 ElementFingerprint 相似度在快照里找回（模糊）
     → 唯一高置信赢家则执行                                           零 LLM ★（抄 Scrapling）
3.   模糊也不够          → needsInference，调用方重新推理             一次 LLM
```

★ 这两级是我们独有的。**页面结构挪动但元素没变**（最常见改版）→ 第 2 级零 LLM；
**结构改到 elementHash 都变了、但元素对人眼还在**（大改版）→ 第 2.5 级零 LLM。
stagehand 两种都要花 LLM。

**第 2.5 级的实现**（`daemon/page-model.ts` 的 `fuzzyRelocate`）：指纹
`{tag, role, name, attrs, tagPath, parentBranchHash}` 对每个可见/可交互节点用
Sørensen–Dice 打分，`name`（AX 名）权重最高、稳定属性 `id` 单独加权、`tagPath`
模糊比容忍 wrapper 插删。思路抄 Scrapling 的 adaptive（存指纹 + 相似度 + 命中回写），
但**比它严**：它阈值 40% 且返回并列最高分；动作点错不可逆，我们要最高分 ≥0.72 且
领先第二名 ≥0.12 的**唯一赢家**，否则宁可交给 LLM。而且我们有 Scrapling 没有的
第 3 级兜底，所以模糊这级可以宁缺毋滥。

**实测标定**（`npm run calibrate`，2026-10-03，合成改版 40 轮 × 多种突变：class 哈希
churn / 插 wrapper / 兄弟序号变 / 丢 id / 改名；含「元素被替换」的该-abstain 用例）:
- **精确率 100%**——40 轮里**零次点错**，而且把 `minScore` 从 0.72 一路降到 0.55 仍是
  100%。真正守住精确率的是 **margin 守卫**（唯一赢家），不是分数阈值。
- **召回率随元素唯一性而定**：唯一命名/带 id 的元素稳定找回；而「同名重复元素」
  （整列一样的「加入购物车」，只差位置）会因 margin 不足而 abstain → 交 LLM——这对
  不可逆动作正是想要的。合成页刻意半数是重复按钮，所以整体召回被拉低，不代表真实页。
- 0.72 是好点位：再低不涨召回（abstain 来自 margin 而非分数），0.80 开始掉召回。
- **已知局限 / 下一步**：指纹不含几何，所以无法用「离上次位置最近」给重复元素做
  平分决胜。要提升重复网格的召回，可把 `rect` 存进指纹、平分时按距离决胜（未做）。

**指纹迁移**：任何一级愈合，结果带 `relocated:{xpath, elementHash, fingerprint}`，
调用方据此更新缓存——网站一次次改版，身份跟着漂，下次直接命中第 1 级。这就是
「指纹迁移兜日常改版（零 LLM），LLM 兜大改版（一次后写回）」的自维护抓取循环。

结构沿用 stagehand 的洞见——**缓存重放与 self-heal 是同一条 code path**：

```ts
// stagehand: packages/extension/services/actService.ts
/**
 * Replays cached actions deterministically — no LLM involved. Any failure
 * throws so the cache intercept falls back to the full inference pipeline,
 * which doubles as the self-heal path for stale cached selectors.
 */
```

### 6.3 缓存 —— 留给调用方

> **2026-08-24 修订：缓存不放进 daemon，留给调用方自己做。** 做完 F 之后边界更清楚了。

`key = sha256(归一化URL + instruction + 结构指纹) → value = Action[]` 这个映射的三块
输入里，两块是调用方的业务知识：

- **instruction**（「加购」「改地址」）是自然语言任务，daemon 只认识「一批动作」；
- **归一化 URL** 里「哪些 query 参数易变」（session token、时间戳）是站点相关的；
- 只有**结构指纹**（快照里 `elementHash` 的有序摘要）是 daemon 侧的，而调用方 act 之后也拿得到。

再加上 self-heal 的完整闭环需要 LLM，而 LLM 是调用方的（§11）。所以缓存放哪边都不会让
self-heal 更自治——daemon 重放全失效时照样得回头问调用方重新推理。

**daemon 的职责是「可无状态重放」，不是「缓存」**（§6.1：`Action` 可序列化、可存盘、可重放）：

| 谁 | 该做什么 |
|---|---|
| **daemon** | `Action[]` 重放 + 三级回退（xpath 失效 → elementHash 零 LLM 自愈 → `needsInference`）✅ |
| **调用方** | 存 `key → Action[]`，命中调 `/act` 重放，`needsInference` 时重新推理并写回（几行代码） |

对 lilto：主线站点走 `contracts/` 逆向出来的平台 API，比「快照→LLM→点击」快几个数量级；
缓存是**兜底**——没逆向过的新站点先跑通，跑通后这条指令由调用方缓存，之后重放接近零成本。

对「能写成流程图」的任务，效果不变：**首次跑用 LLM，之后重放零 token 毫秒级**——只是那个
KV 存在调用方手里，daemon 只管把动作原语做到无状态、可重放。

### 6.4 批量执行的两层守卫

抄 browser-use `multi_act`，并加强第二层：

```
第一层（静态）：动作声明 terminatesSequence
  navigate / goBack / goForward / switchTab / submit → 执行后丢弃队列剩余
  （2026-11-03 修订：已删。这五个都不在动作词表里，这层守卫永远不会触发。）

第二层（运行时）：每个动作后检查
  url 变了            → 中断      （browser-use 有）
  焦点 target 变了     → 中断      （browser-use 有）
  快照脏标记被置位     → 中断      ★ 我们加的
```

★ 第三个条件靠 §5.4 的事件驱动脏标记，零额外成本，能抓住「模态框弹出 / 列表异步刷新」这类 URL 不变但 selectorMap 已废的情况——browser-use 现在会漏。

失败时**保留已成功的部分结果**（browser-use 的做法），让调用方知道走到哪一步了。

---

## 7. 后台标签页节流

我们 attach 的是用户已启动的浏览器，`--disable-background-timer-throttling` 这类参数加不上（browser-use 靠它们解决）。对策是**设计上不依赖页面内 JS 计时**：

- ❌ 注入 `setTimeout` 轮询等元素
- ✅ 等 CDP 事件（`Page.loadEventFired` / `DOM.documentUpdated` / `Network.responseReceived`）——由浏览器进程发出，不受渲染进程节流

动作用 `Input.dispatchMouseEvent`、状态用 AX 树，**都不经过页面 JS**，天然免疫。

---

## 8. flat session：已验证 ✅

**关键未知数已经有答案了：`chrome.debugger` 能表达 flatten session 语义。**

从 stagehand 读到的线索是：**它的扩展根本不用 `chrome.debugger` 当数据通道**——它开一条裸 WS 到浏览器自己的 CDP endpoint（`understudy/browserWebSocketTransport.ts`），flatten session 多路复用。`chrome.debugger` 在它 34k 行里只出现在一个文件 `understudy/chromeTabs.ts`，只调 `getTargets()` 做 tabId ↔ targetId 映射。

我们做不到同样的事（前提就是没有 `--remote-debugging-port`），但 `chrome.debugger.sendCommand` 的第一个参数从 Chrome 125 起是 `DebuggerSession`，带可选 `sessionId`。

**实测**（`127.0.0.1` 的页面嵌 `https://example.com`，不同 eTLD+1，必然 OOPIF）：

```
1. 不带 sessionId，DOM.getDocument{depth:-1, pierce:true}
     看得见宿主页的 host-button        ✓
     看得见 iframe 里的 Example Domain  ✗      ← 能力缺口，实锤

2. Target.setAutoAttach{autoAttach:true, flatten:true}
     → Target.attachedToTarget  sessionId=14ECF1C2BE72…  type=iframe  url=https://example.com/

3. 带这个 sessionId 再发 DOM.getDocument
     返回 3.5KB，含 example.com 内容 ✓，不含宿主页 host-button ✓   ← 精确寻址到了那个 frame

4. 传一个假 sessionId
     -32001 Session with given id not found.                      ← 字段真被解析，不是忽略
```

**结论：OOPIF 可达，标准 CDP 门面可行。** v5 已经把 `sessionId` 打通到 `/send` 和事件上。

门面本身还没做，且**暂缓**（见 §2 / §11）：当前 SDK + CLI 已覆盖需要。形态照旧记录在此，将来接 browser-use 时照这个做：`/json/version` + `/devtools/browser/<id>` WS，说真 CDP。有了它，`browser-use` 传个 `cdp_url` 就能跑在已登录浏览器上——这是我们独有、其它方案给不了的组合。

---

## 9. 剩下的：session 生命周期管理

传输层通了（v5），但**寻址能力 ≠ 会话管理**。还缺三样：

1. **attach 时自动 `setAutoAttach`**，而不是让调用方自己记得发
2. **per-tab 的 session 池**，跟着 `Target.attachedToTarget` / `detachedFromTarget` 事件维护
3. **事件按 session 归属**——扩展已经在推 `sessionId` 了，daemon 侧还没建索引

注意一个坑：**同站子域不是 OOPIF**。站点隔离按 site（scheme + eTLD+1）算，所以 `a.claude.ai` 嵌在 `claude.ai` 里是同进程，`accounts.youtube.com` 嵌在 `youtube.com` 里也是。实测扫了 13 个真实标签页，「跨源」的三个全是同站子域，一个真 OOPIF 都没有——**得跨 eTLD+1 才会分进程**。这既说明缺口没想象中那么普遍，也说明测的时候不能随便找个 iframe 就当 OOPIF。

**lane 粒度仍然是 tab。** OOPIF 的 session 跟宿主 tab 共享焦点、对话框、导航，所以排序必须在 tab 粒度决定——session 是地址，不是并发域。

**长期状态要以 `targetId` 为键，不是 `sessionId`**：后者 detach/reattach 后会变。
browser-use 的 `SessionManager` 是这块的参考实现（单一真源，靠 `Target.attachedToTarget` /
`detachedFromTarget` 事件维护 session 池）。有一条它踩过的坑值得记：

```python
# browser_use/browser/session_manager.py:48
# cdp-use's event registry is single-slot per CDP method, so per-session handler
# registrations would replace each other and leave every tab but the most
# recently attached one without lifecycle events.
```

我们现在的结构（一个 `onEvent` → 按 tabId 进 ring）碰巧是对的。但加 sessionId 后，事件归属键要统一到 **targetId**，不是 `(tabId, sessionId)`——sessionId 在 detach/reattach 后会变，targetId 不会。

---

## 10. 路线

排期按**真实依赖**，不按愿望。

> 上一版这里写着「`elementHash` 和 `multi_act` 守卫不依赖快照，现在就能做」。
> **读完 browser-use 的实现，对 `elementHash` 是错的。** 它的三个输入（parent
> branch path、静态属性、`ax_name`）需要一棵合并好的 DOM + AX 树，那正是 L2
> 数据管线的前半截。它不需要的只是后半截：剪枝、序列化成 LLM 文本、index。

```
                    ┌─ 事件驱动脏标记 ──→ multi_act 第三层守卫
                    │                     快照失效
   零依赖 ──────────┘

   session 生命周期 ─────────┐   前置：否则下面拿到的树漏掉所有跨站 iframe
                             ▼
                  取三棵树 + 跨 frame 合并（NodeRecord）
                        ├──→ elementHash / parentBranchHash ──→ 动作缓存 + 三级回退
                        └──→ 剪枝 + 序列化 + index (selectorMap) ──→ observe / act / extract

   flat session 传输 ✅ v5 已通
```

> **2026-08-25：A–F 全部落地（v6）。** 下表保留原始排期，因为「为什么是这个顺序」比
> 「做完了」有用；状态列是现在的。

| | 内容 | 依赖 | 状态 |
|---|---|---|---|
| ✅ | L0 + L1：多浏览器、per-tab 并发、事件订阅、`sessionId` 寻址、HTTP 接口 | — | v3/v4/v5 |
| **A** | **事件驱动脏标记**（落地成单调 `revision`，见 §5.4） | 无 | ✅ v5 |
| **B** | **session 生命周期**（自动 `setAutoAttach` + per-tab session 池 + 事件按 target 归属） | v5 | ✅ v5 |
| C | 取三棵树 + 跨 frame 合并 → NodeRecord（合并在 daemon，见 §5.2） | B | ✅ v6 |
| D | `elementHash` / `parentBranchHash` | C | ✅ v6 |
| E | serializer（DOM-first）+ `indexedText` + selectorMap（未做扩展侧剪枝，§12.1） | C | ✅ v6 |
| F | L3：动作层 + 三级回退 + 两层半守卫（缓存留给调用方，见 §6.3） | A + D + E | ✅ v6 |
| G | 标准 CDP 门面 | B | ⏸ 暂缓，YAGNI，见 §2 / §11 |

（下面两段是排期时的判断，留档。）

**A 是唯一真·零依赖的**，而且它同时是两个下游的地基（第三层守卫、快照失效）。先做它。

**B 现在是瓶颈**，不是因为难，是因为 C/E/G 全压在上面。而 C 之前做 E 没意义——树是漏的。

**关于 D 和 E 的先后**：两者都只依赖 C，可以并行。但如果只能做一个，先做 **D**——理由见下。

### 为什么 L2/L3 对 lilto 不是主线

lilto 有 `contracts/` 和 `recon/`——手工逆向出来的平台端点契约，走 `evalFn` 直接调站点自己的 API。对**已知站点**，那比「快照 → LLM 推理 → 点击」快好几个数量级，也准得多、便宜得多：一次 fetch，对比一次 50KB prompt + 一次 LLM 往返 + 一次点击 + 等页面。

所以 E/F 对 lilto 是**兜底**，不是主路：

- 没逆向过的新站点，先用页面模型跑通，再逆向成 contract
- 逆向不出来、必须在页面上填的流程
- 站点改版导致 contract 失效时的自愈

而 **D（`elementHash`）跟 contract 路线是叠加的**：它解决「同一个元素在页面重绘后还认不认得出来」，走 contract 也一样会踩——手写的 `.sku` 选择器一样会在改版时碎。这是把 D 排在 E 前面的理由。

### 关于剪枝的时机

实测三棵原始树是 **2.4–2.7MB**（上一版估 5–10MB，高估 2–4 倍）。按实测速率约 250ms 的 SW 单线程时间，期间所有 tab 的命令排队。

**所以剪枝该做，但不是入场费。** E 可以先出一个不剪枝的版本把流程跑通，250ms 的偶发卡顿能忍。上一版「扩展必须先剪枝」的绝对说法作废。

## 11. 明确不做

- **不做 agent loop**。没有自主决策、没有记忆压缩、没有 planning。要自主 agent 就把 browser-use 接到标准 CDP 门面上。
- **暂缓标准 CDP 门面（G）**。它是「接现成 browser-use / Playwright」的入口，而那是自主 agent 场景才需要的；当前 lilto 走 HTTP + `clients/ts`、脚本走 CLI，已覆盖全部需要。地基（sessionId 寻址 + session 池）在 v5 已就位，将来要接时是加一层语义映射。
- **不 launch 浏览器**。launch 是别人已经做好的事，且一旦 launch 就失去存在的理由（已登录的真实浏览器）。
- **不做云端**。缓存、LLM 调用全部本地或由调用方提供。
- **不重实现 Playwright 语义层**。stagehand 的 `understudy` 是 34k 行的巨大投入，我们通过标准 CDP 门面直接复用现成的 Playwright。

---

## 12. 未实测清单

按重要性排：

1. **剪枝后的实际体积**（§4a）——假设 100–300KB，没量过。原始 2.4–2.7MB 已实测。决定 E 要不要在扩展里做减法。
   > **2026-08-24 实测（O'Reilly 页，v6 snapshot 端到端）**：271 节点 → 完整 `Snapshot` JSON ≈ **85KB**、
   > `indexedText` 1058 字符、selectorMap 14 项。在假设区间下沿（该页当前是 500 错误页，元素偏少；
   > 书籍内容页会更大）。剪枝确实不必要在扩展里做——daemon 侧 serialization 已经压到可接受范围。
2. **那个 43 节点的 AX 树**（§5.1）——是后台标签页没渲染完，还是 AX 本身就漏。切前台再量一次。这条是 DOM-first 选型的主要证据，值得坐实。
3. **真实电商页的事件量**（§3.3）——58.6% / 99.4% 是在本地 dev app 上量的，是下限。
4. **一个 tab 上几十个 OOPIF 时的 session 管理开销**（§9）——`setAutoAttach` 在广告位密集的页面上会一次冒出很多 session，没量过。

### 已结案

- ~~`chrome.debugger` 的 `sessionId` 支持~~ → §8，2026-08-24 实测通过，v5 已落地
- ~~`chrome.debugger` 并发发命令的稳定性~~ → §3.1，跨 tab 4.19x，不串行化
- ~~原始三棵树的体积~~ → §4a，2.4–2.7MB（原估 5–10MB）

---

## 13. 2026-11-05 修订：batch 2（协议 v8，包 4.0.0）

这一节记 batch 2 改了什么、为什么、量了多少、拒了什么、还剩什么。契约以 `docs/SPEC.md` 为准；上文被取代的
推理不删，各节开头有指向这里的注。

### 13.1 起因

v3 让 agent 为 daemon 的内部结构买单：先 attach 才能 eval；处处要 browser + 每浏览器 tabId；`[12]` 这样的
index 每次快照就死，兄弟 XPath 在插入同款元素后静默指向邻居（S7）；跨站 iframe 里点不到（S8）；客户端每
100ms 轮询 `/page` 才知道点击落地没有；一次快照 2.27MB，agent 读其中约 6%。内部一个 `ExtConn` 既是连接又是
浏览器，重连就丢掉 attachment、事件环、revision 和 session；每 tab 的状态散在七个并行 Map 里，四处清理。

### 13.2 快照：每个渲染进程一次 captureSnapshot

daemon 自己发 `DOMSnapshot.captureSnapshot`（主 frame 一次，每个 OOPIF session 一次，同一批并发），在
daemon 里算可见性、角色、名字和可交互性，渲染成 agent 文本。没有 AX 树调用。U1 在 bench 的 shop.html 上实测：

| | v3（三棵树） | v4（captureSnapshot） |
|---|---|---|
| 原始数据 | 5.47MB | 约 600KB |
| 墙钟 | 约 274ms | 约 58ms |
| agent 读到的文本 | 153K 字符 | 约 6K 字符（默认预算 6000） |

名字是 daemon 侧的简化 accname。U1 用 Chrome 自己的 AX 名字在 bench fixture 上对照：Chrome 给了名字的
可交互节点 548 个，daemon 算对 548 个（空白归一后），`test/capture.test.ts` 守着。AX 路径是对照通过之后才删的。

### 13.3 ref 钉在文档上，失效即报错

ref 是 `e<backendNodeId>`（OOPIF 内 `f<n>e<id>`），只有快照显示过的才认，且钉在当时那个 frame 的 loaderId 上。
导航后是 409 `STALE_REF`，从未显示过是 404 `UNKNOWN_REF`，被遮住是 409 `NOT_INTERACTABLE`（命中测试点在
元素中心，必须落在元素或它的后代上）。不再按位置、按路径点击：插入的孪生是新节点、新 id，旧 ref 还指原元素。
backendNodeId 跨 detach / 重新 attach 不变（真 Chromium 实测），所以 RefTable 放在 Tab 上，文档还在时 ref 照样用。

### 13.4 状态模型、线协议 v8、四条路由

- **状态**：Registry > Browser > Tab > Attachment。Browser 比 WS（Link）活得久，Tab 比 attachment 活得久；
  detached 就是「没有 attachment」。重连时 `hello.attached` 交给纯函数 `planReconcile`，给出 keep / end / adopt；
  游标是 `boot.gen.seq`，换了 attachment 读 `reset`，丢了事件读 `truncated`。
- **线协议**：一个 TS 联合类型 `daemon/wire.ts`，daemon 和 mock 直接 import，扩展经 JSDoc `@ts-check` 对它做类型
  检查，`wire.gen.js` 由它生成。Chrome 的报错文本只在扩展里读一次（`classifyChromeError`）。每个失败都是非
  2xx，状态码只出现在 `ERRORS` 表里；CDP 拒绝是 422 `CDP_ERROR`，不再是 200 + `ok:false`。
- **HTTP 面**：`POST /run`、`GET /events`（长轮询）、`GET /status`、`POST /shutdown`。其余能力全是 `/run` 的命令；
  tab 用 daemon 发的 handle `t<n>` 寻址，跨浏览器唯一。

**拒绝的方案：candidate 2 的六条路由。** 它多出 `/cdp`、`/subscribe`、`/tabs`，和 `/run` 的 `cdp`、`events`、
`tabs` 命令重复，一件事两条路。选 candidate 1 的理由：公开面更小（四条路由，`cdp` 是一个步骤）；扩展更薄
（域由 daemon 决定，`attach.setup[]` 一次往返并发执行，过滤器源码从 TS 生成，只有一份）；有显式租约和
`TAB_BUSY`、可交互性命中测试、按键表；还有 U0 的 bench 适配器（bench 驱动 v3 客户端 API，新旧对比要适配器）。
两个设计在核心形状上收敛（同一套状态层次、reconcile、代际游标、钉文档的 ref、节点寻址输入、一次
captureSnapshot），这本身是强信号。另外从 candidate 2 嫁接了五项：`snap -i`、回执写明 settle 结果、OOPIF 每次
最多抓 20 个、U1 的名字质量对照、`eval` 抛错即 422 `PAGE_ERROR`。

### 13.5 `/run`、daemon 侧 settle、等待、愈合出核心

- **`/run`**：一行一条命令的小脚本，一张语法表 `COMMAND_SPECS` 驱动解析、JSON 步骤校验、回写与帮助（SPEC 的
  命令表也由它生成）。整段先解析、先静态检查当前 tab，再发任何东西。一个 run 对它动过的 tab 持租约，别的调用方
  的动作排在后面（最多 10s，然后 `TAB_BUSY`），读照常并发。
- **settle 在 daemon 里，由事件驱动**：动作后最多等 150ms 看导航是否开始，开始了就等 load，然后等加载和请求都
  安静 100ms，上限 5s。客户端不再轮询。
- **等待不轮询**：`--url`、`--response`、`--idle` 看事件；`--text`、`--gone`、`<ref>` 是页面里的一个
  MutationObserver promise，主 frame 换文档时重新布置（Chrome 不会回答旧文档里的那次调用，实测）。
- **愈合出核心**：`/act`、`act.ts`、`actions.ts`、`page-model.ts` 删除。daemon 只报指纹（`snap --fp`、动作回执的
  `target`），从不打分、哈希或缓存。`clients/ts/heal.ts` 的 `replay` 先找唯一的 elementHash，再找唯一清楚的模糊
  胜者（≥ 0.72 且领先 ≥ 0.12），否则 `needsInference`，交还调用方的 LLM。

### 13.6 bench：v3 对 v4，真 Chromium

`test/bench.mjs --mode real`，同一组场景经版本适配器跑两个 checkout，每个场景 7 次，取中位数（方括号是范围）。
计数来自代理，不来自被测代码。

| 场景 | 做什么 | v3 | v4 |
|---|---|---|---|
| S1 | 打开 URL，读 title | 84ms [68–334] | 93ms [83–106] |
| S2 | 按 URL 正则找 tab，读 innerText | 527ms，9 个 HTTP 请求 | 20ms，3 个 |
| S3 | 点一个会发请求的按钮，抓响应和响应体 | 1059ms，19 个 | 122ms，1 个 |
| S4 | 截图 | 40ms | 45ms |
| S6 | 快照、点击、等 settle、再快照 | 1034ms，HTTP 响应 4.55MB | 290ms，31KB；agent 文本 153308 → 6058 字符 |
| S7 | 插入孪生后点原按钮 | 失败（点到了孪生） | 通过，204ms |
| S8 | 跨站 iframe 里点按钮 | 失败（element not found） | 通过，187ms |
| S1-cli | S1，走 CLI | 265ms | 252ms |
| S6-cli | S6，走 CLI | 827ms | 525ms |

S2、S3、S6 的差距来自不再轮询（settle、等待和捕获都在 daemon 里由事件决定）和快照变小。S1、S4 没有变好：
它们本来就是一两个往返；v4 的 S1 慢 9ms，推测是 `open` 里首用 attach 的那次 setup（未单独量）。

### 13.7 修复：`wait --idle` 的安静窗口

U8 期间 e2e「一直在 fetch 的页面永远不 idle」7 次里有 1 次拿到 200。U9 重现：16 核满载下 60 次，修复前 33 次
误答 idle，PageWatch 都没看到导航事件（attach 落在导航之后）。两个洞：安静窗口的起点记成 attach 开始的时刻，
而 attach 往返期间 Network 还没开，看不见请求；加载结束不算活动，attach 时还在加载的页面一 load 就答 idle。
修复后同条件 5/60，剩下的是满载把页面计时器推迟超过 100ms，页面确实安静了 100ms。不满载时修复前后都是 0/50
（独立循环 40 次 + 整套 e2e 10 次）。仍有一个结构性限制：attach 打开 Network 时已经在途的请求，结束之前谁也
看不见（SPEC 的 Settle 写明了）。

### 13.8 还没做的、已知的风险

- **模糊愈合在合成的重复行上召回只有 16%**：只差 `id` 的一排同款元素达不到 0.12 的领先，交给 LLM。方向是安全的
  （不点错），但阈值可能要重新调。
- **daemon 重启后 OOPIF session 是否重建，未实测**：adopt 会再发一次 `Target.setAutoAttach`，但 Chrome 是否为
  已经连着的 frame 再通告一次 `attachedToTarget`，没在真 Chromium 上量过。
- **CLI 每个进程约 65ms**，没达到 rationale 里 CLI ≤ 200 / ≤ 400ms 场景目标（S1-cli 252ms、S6-cli 525ms）。
- **每个动作有 150ms 的导航起始等待下限**：没有导航的点击也要等满 150ms 才知道「不会导航」。
  （2026-12-05 修订：已去掉，见 §14.1。）
- **Network 和 frame session 总是开着**：WS 消息更多（S6 的 e→d 从 7 条到 20 条），换来 settle、`net` 和 OOPIF
  不需要先订阅。没有关闭开关，等量到问题再加。
- **焦点模拟在 Playwright 下无法证明有必要**：Playwright 自己对每个页面模拟焦点，后台 tab 读到的
  `visibilityState` 本来就是 visible。
- **嵌套 OOPIF 只到一层**。
- **`tabs.activate` 的焦点语义**：只选中 tab，`--focus` 才抢 OS 焦点；多窗口时每个窗口各有一个 active。
- **跨站 iframe 偶发停在初始 about:blank**：U9 的 30 次 e2e 里有 2 次，S8 fixture 的 iframe 连续 10s 的快照都是
  没有 `f` 前缀的空 `iframe "Feedback"`，`cdp --frame` 随后 404。独立重现是确定的：新启动的浏览器里第一次
  `open` 这个页面（带等 load），5/5 都这样；页面里 `iframe.contentDocument.URL` 是 `about:blank`，Playwright
  也看不到子 frame；第二次起都正常。不让 booey attach（`open --no-wait`，或页面载完再 attach）时 iframe 正常
  载入；失败后 `reload` 能恢复；再发一次 `Target.setAutoAttach` 不能。所以是 attach 落在导航中途时和子 frame 的
  建立撞上了，但到底是 booey 的 setup、Chrome，还是 Playwright 自己的 auto-attach（它也连着每个页面）卡住了
  子 frame 的导航，未查明。真实用户浏览器里没有 Playwright，影响未知。

## 14. 2026-12-05 修订：Chrome 行为由真 Chromium 把关，settle 不再付 150ms

### 14.1 settle：先看页面有没有请求导航，再决定等不等

§13.8 记的风险：每个动作至少等 150ms 看导航会不会开始。照 Playwright 的做法改：订阅
`Page.frameRequestedNavigation`（只认主 frame、`disposition: currentTab`），动作之后在 tab 会话上再发一次
`Page.enable` 当顺序屏障——Chromium 可能先答输入、后发这个事件（Playwright PR #1282 把锚点、表单
GET/POST 的用例从 `it.fail(CHROMIUM)` 改成通过，靠的就是这一个往返）。屏障答回之前没看到请求，且动作本身不是
`goto`/`back`/`forward`/`reload`，就不给导航宽限，直接进 100ms 安静窗口。

实测（Chromium 159，e2e）：锚点、表单 GET、表单 POST、`location.href`、`pushState` 都照样报导航；
不导航的点击 settle 从 ≥150ms 降到约 106ms（mock 上 151ms → 101ms）。顺带发现 Chrome 把 `pushState`
也报成一次 `frameStartedLoading`，旧代码因此把它报成新文档；现在按提交判断。

**放弃的**：handler 里 `setTimeout` 延迟 0–150ms、期间又不发请求的导航不再被等到（Playwright 同样不等）。
它若在安静窗口内开始，仍会被看到。

**拒掉的**：按元素类型判断（是不是链接、是不是提交按钮）。任何元素的 handler 都能改 `location`，
猜错就悄悄漏掉导航；看事件不用猜。

### 14.2 Chrome 实测行为不再只写在注释里

- e2e 进了 CI（Linux，Chromium 跟 `playwright-core` 精确版本走，dependabot 每周提升级）。此前 e2e
  用借来的 playwright-core 和缓存里最新的 Chromium，在 main 上已经红了，没人知道。
- `ANSWERS_DURING_DIALOG` 每次 e2e 都在真 Chrome 上重测（单独一个 tab，放在最后：放在中间时，对话框
  关闭后才执行的探针让跨站 iframe 那条检查 14 次失败 4 次）。Chromium 159 与表一致。
- 跨站 iframe 偶发停在 about:blank（§13.8）现在会让 CI 偶尔变红：本机 8 次里 1 次。没有加重试，
  记在 issue #6。

### 14.3 名字：派生仍是默认，Chrome 的 AX 树成了逃生口，两边由真 Chromium 对照

§13.2 删掉 AX 路径时，只在 Chromium 145 录好的 fixture 上对照过一次（548 个全对）。现在：
- `test:e2e` 每次都在钉住的 Chromium 上现场对照 `snap --fp` 和 `snap --fp --ax`：新增
  `test/fixtures/aria.html`（label/for、aria-labelledby、placeholder、title、alt、fieldset/legend、
  sr-only、role=button/switch/tab/option/menuitem、listbox、表格、dialog、aria-hidden），加上 shop、twins。
  Chromium 159：574 个 ref 全部一致，`--ax` 下 ref 集合不变。变异（`nameOf` 不认 `aria-label`）列出 10 处不一致。
- `snap --ax`：可见性、可交互性、ref 仍是派生的，只有名字（截断到 100 字）和 ARIA 角色取自
  `Accessibility.getFullAXTree`。派生的名字在某个网站算错时，agent 有一条一定走得通的路。
  `--ax` 下 `img` 读作 Chrome 的 `image`（ARIA 1.3）。
- 真实网站不进测试（会变、不封闭）：`scripts/ax-diff.mjs <tab>` 在自己的浏览器里打出差异，
  值得留下的写进 aria.html。

真实使用里有 26 次 agent 退到坐标点击，起因是 find/snap 找不到弹层里的元素。那是"漏了节点"，
不是"名字算错"，`--ax` 不解决；要把那几种弹层录进 fixture 再看。


## 15. 2026-12-06 修订：`--max` 改名 `--chars`

真实使用里有 15 次，agent 把 `find X --max 5` 读成"最多 5 条"，其实是 5 个字符的预算：每一条都被截掉，
回执还写着 `0 matches`，agent 便以为页面上没有这个元素。毛病出在两处，各自修：

- **名字**：预算从来都是字符数，`--max` 却说不清是什么的最大值。改成 `--chars`（JSON 字段 `chars`）。
  旧写法不默默接受，也不报"没有这个 flag"了事，而是报 400 `BAD_SCRIPT`，直接给出新名字和原因（`RENAMED`，
  `daemon/run/commands.ts`），学过旧语法的调用方一步就能改对。
- **回执**：`find` 的计数改为所有匹配，被预算截掉的也算进去（`3 matches, 1 shown (--chars N shows more)`）。
  名字改了，回执要是还写 `0 matches`，照样会让 agent 误以为不在页面上。

**拒掉的**：给 `find` 另加一个按条数的 `--limit`。按字符的预算是为了保护 agent 的上下文，按条数控制不了；
多一个 flag 只会多一种混淆。

## 16. 2026-12-06 修订：动作用 `--find` 指定元素，严格匹配

真实使用里有 21 次是两次调用：先 `find` 找到元素，从输出里抠出 ref，再调用一次 `click`。现在
`click --find "Add to cart" --role button` 一步完成。`hover`、`fill`、`select`、`check`、`uncheck` 同理。

- **严格**：只有恰好一个匹配才动作。零个报 404 `NO_MATCH`（retriable，可能还没渲染出来）；多个报 400
  `AMBIGUOUS_MATCH`，什么都不执行，并列出候选和各自的 ref（ref 已登记，下一步可以直接用）。先例：Playwright
  的 locator 默认就是 strict mode，`getByRole` 匹配到多个就抛错、不替你挑；Vercel agent-browser 的
  `find role button click --name Submit` 走的也是同一个思路。不挑第一个，是因为挑错了比停下来更糟：§13 的 twins
  就是这种情形。
- **一条匹配规则**：`find` 列出的、`--find` 动作的，都来自 `matchesOf`（`page/render.ts`）这一个函数。
  `--find` 不另起一套定位器语法（CSS、XPath、`role=…[name=…]`）：agent 已经会读 `find` 的输出，`--find`
  只是把"读输出、抠 ref"这一步省掉。
- **找到之后照常走 ref 的路径**：`Tab.locate` 做一次 capture，把匹配登记进 RefTable，再按 ref 执行，
  hit test、settle 和 fail closed 都和按 ref 动作一模一样。代价是每次多一次 capture，和一次 `snap` 相当。
- **L3**：`record` 缓存 step 时把 `--find` 和 `--role` 也去掉，和去掉 ref 一样：指纹才是元素的身份，
  `replay` 按 ref 重放。
- **语法**：`ArgSpec.orFlags` 表示"这个位置参数可以用这几个 flag 代替"。parser 看到 `--find` 就不再收
  `<ref>`；格式化时把它放在最前面，所以 `fill --find Email a@b.example` 能原样往返。`--find` 必须写在其他
  参数前面；写在后面时，报错会说明这一点。

**还没解决的**：有 26 次退到坐标点击，是因为弹层里的元素在 capture 里根本没出现。那是"漏了节点"，
`--find` 也找不到；要先把那几种弹层录进 fixture 再看。

## 17. 2026-12-06 设计：v5 核心——事实日志、投影、三个原语

### 17.1 为什么重想

回头看 v4，拿两把尺子量：

- **汉诺塔那把**：想几个最可能发生的需求变化，在脑子里改一遍，看要改多少。"不打扰人"（agent 不抢焦点、不切换人正在看的标签页）在 v4 里找不到一个归属的地方：状态模型是 Registry > Browser > Tab > Attachment，没有窗口，也没有焦点；跟焦点有关的策略散在 `open` 的 `active:false`、`activate --focus`、attach 时的焦点模拟三处，其余抢焦点的途径（agent 点击开出的新标签、弹窗、文件选择框、下载对话框）都没有管。照 v4 的写法，只能每发现一种途径打一个补丁。
- **第 6、7 讲那把**：二维码造了一门中间语言；Growing a Language 说要给原语和组合机制，不要用例清单；教务系统说 CRUD 丢掉历史和依赖，Event Sourcing 把事实、视图、预期分开。

v4 其实已经是事件系统：CDP 本身就是事件流，settle、wait、ref 是否失效、`/events` 都在回答"从某个时刻以来发生了什么"。但 v4 没有把它当事件系统来设计，这个问题有四套实现，计量方式也各不相同：`/events` 的 `boot.gen.seq`、settle 的 `Mark` 计数器和 `loadEnded`/`lastActivity` 时间戳、`wait --response` 按 `startedAt` 墙钟时间、`wait --text` 重新开始等待靠 `commits`/`starts` 计数。墙钟时间最脆弱：事件到达的先后和时间戳的先后不一定一致。

### 17.2 模型：六个概念

1. **事实日志**：每个浏览器一条，只追加，每条记录带序号。事实有三种来源：Chrome（订阅的 CDP 事件，标签和窗口的新建、关闭、激活、焦点变化，debugger 的 attach/detach），连接（`link down`、`link up {仍在的会话}`），booey 自己（发出的指令、收到的回答、某次快照显示了哪些 ref、某次把焦点还了回去）。响应体、快照模型这类大块数据不进日志，日志里只放引用。日志存在内存里，是一个环形缓冲区，定期打一个投影快照，所以不会无限增长。
2. **投影**：都是纯函数 `(状态, 事实) → 状态`，每来一条事实增量更新。包括：标签、窗口和焦点（以及哪些窗口是 booey 开的）；每个 frame 当前的文档（loaderId）；页面（加载状态、导航、进行中的请求、对话框）；ref（某次快照的 e4 对应哪个节点，它所在的文档后来被导航替换了，就是 `STALE_REF`）。断线重连不再需要专门的对账代码，它只是事实加上投影规则。
3. **三个原语**：`mark()` 取当前序号；`send(指令)` 发给扩展，回答作为事实追加进日志；`await(条件, 截止时间)` 每追加一条事实就检查一次条件，从不轮询。
4. **步骤，也就是中间语言**：`/run` 的脚本解析成 AST，每个命令都是原语的组合。`click e4` = 解析 ref → `mark` → `send` 鼠标事件 → `await` 页面安静，回执就是查询"从 mark 以来发生了什么"。后面的步骤可以引用前面步骤的结果（`$1`），所以 `--find` 只是 `find` 加 `$1` 的语法糖（§16 的 `--find` 是用例清单式的做法，这里改正）。静态检查在执行之前跑在 AST 上。
5. **调度**：每个标签页一条队列，纯读操作可以并发；一次 run 对它动过的标签页持有租约。这是多个 agent 同时用一个浏览器的本质复杂度，保留，只做这一件事。
6. **不变式**：每一步结束后在日志上跑的检查，不满足就补救，补救本身也记成事实。"不打扰人"：从 mark 以来，有没有不是本步要求的焦点变化或标签激活？有就还回去，并写进回执，不需要知道是什么原因抢的焦点。对话框：有对话框打开着，需要页面响应的命令立刻失败。预防措施（agent 专用窗口、拦截文件选择框和下载对话框）是额外的优化，每一项都在真 Chrome 上实测。

对外接口只有三个：`POST /run`；`GET /log?browser=…&since=…`（事实本身，可以长轮询，agent 订阅事件和人审计都用它）；`GET /status`（一个投影）。扩展保持最笨：转发它被订阅的事件，回答指令，管好 MV3 的保活和重连。唯一的例外是人的控制权（17.3）。

**为什么简单**：
- "从某时刻以来"只有一种算法：比较日志序号。
- 重连、ref 失效、对话框都只是投影规则。
- 测试变简单：在真 Chrome 上录下日志，单元测试回放日志、检查投影结果。mock 扩展只需要能回放录好的日志、按脚本回答指令，不必重新实现 Chrome，实测过的 Chrome 行为也就以录制日志的形式留在了仓库里。
- 新需求 = 加一种事实 + 加一个投影规则或查询。

**代价**：网络请求很多的页面，事件量大，靠订阅过滤、环形缓冲区和投影快照控制，要在真实网站上量内存。一个浏览器一条日志，浏览器内部全局有序，这正好让"是谁抢的焦点"可以归因；不同浏览器之间各自独立。

### 17.3 popup：给浏览器的主人用

打开 popup 的，是浏览器被 agent 用着的那个人。他要知道：现在有没有 agent 在干活、在哪几个标签页；它刚才做了什么；让它停下；booey 正不正常、不正常的话该做哪一步；这个浏览器叫什么（label）。

- **popup 直接读 daemon 的 HTTP 接口**：`GET /log?browser=<本浏览器 id>`，和 agent 用的是同一个接口（没有特权调用方）。"正在工作"和"最近"都是这条日志上的投影。"最近"只显示环形缓冲区里还在的部分，不另外持久化，daemon 重启后清空。
- **停止和暂停由扩展执行**（end-to-end：保证要在离人最近、真正握着 `chrome.debugger` 的那一端兑现，daemon 卡死或连不上时也必须管用）。停止（单个标签页或全部）：扩展直接 detach，作为事实推给 daemon，正在跑的 run 以"被人停止"失败。暂停：扩展把所有会话都 detach 掉，并拒绝一切新的 attach 和命令，回答一个明确的错误码，直到人点"继续"；暂停状态存在 `chrome.storage` 里，SW 重启后仍然有效，工具栏图标同时显示暂停状态。
- **出问题时**只显示一个原因和一个修法（重新加载扩展、`booey doctor`）。诊断信息（id、端口、协议、计数器）收起来。

### 17.4 落地

另起 `v5/`（daemon 核心和它自己的扩展副本），不在 v4 上逐步迁移：逐步迁移风险小，但容易被旧结构牵着走。页面 capture、渲染、输入（hit test）这些纯函数直接复用。v4 在切换之前照常工作（用户的浏览器加载的就是 `extension/`）。

第一条链路：`open`、`snap`、`click`、`wait` 加上"不打扰人"，以及最小 popup（状态、修法、label、停止、暂停），在真 Chromium 上验证模型站得住，再把其余命令搬过去。

### 17.5 不打扰人：先例与 Chrome 行为（2026-12-06 调研）

调研读了 Chromium main（`c3694a3`）、Playwright 扩展模式、browser-use、Stagehand 的源码，和 Claude in Chrome、Chrome DevTools MCP、Manus 等产品的公开说明。【源码】= 读源码得出，【推断】= 还没在真 Chrome 上量过。

**先例**：业界的做法是后台标签页 + 标签组（tab group）归属 + 激活只能显式调用。Playwright 扩展模式每个调用方一个标签组，`--background` 时用 `tabs.create({active:false})`，并把 `Page.bringToFront` / `Target.activateTarget` 直接答空、不转给 Chrome。Claude in Chrome 在名为 "Claude" 的标签组里干活。没有先例用隐藏窗口或屏幕外窗口。

**Chrome 行为**：
- 【源码】`Emulation.setFocusEmulationEnabled(true)` 会注册一个"可见 capturer"（`content/browser/devtools/protocol/emulation_handler.cc`），后台标签页因此算 visible、不被节流。booey 每次 attach 都发这条，这解释了 §15 里"后台标签页读到 visible"的观察。窗口最小化或被完全遮挡时 compositor 是否还出帧，【推断】可能不出，要实测。
- 【源码】`windows.create({focused:false})` 走 `ShowInactive`，macOS 上排在主窗口下面、不激活应用；例外是新窗口在另一块屏幕上时会被放到最前，可能切 Space。`windows.update({focused:true})` 会调 `activateIgnoringOtherApps`，抢走整个应用的焦点。
- 【源码】`target=_blank` 和 `window.open` 默认开前台标签页；带 Meta（macOS）或 Ctrl 的点击得到后台标签页，`window.open` 也是。CDP 只能观察（`Page.windowOpen`、`Target.targetCreated`），不能阻止。
- 【源码】挂着调试器时，后台标签页的 alert/confirm/prompt 在标签页内弹出并阻塞页面，不激活标签页（v4 的 `DIALOG_OPEN` 已覆盖）。权限提示在非活动标签页上不弹。
- 【源码】文件选择框：`Page.setInterceptFileChooserDialog` 能拦下原生对话框，改发 `fileChooserOpened`。下载：扩展的调试会话调不了 `Browser.setDownloadBehavior`（"Not allowed"），替代是 `chrome.downloads.setUiOptions`（`downloads.ui` 权限）。
- 【推断】用 `windows.update(prev, {focused:true})` 还原焦点会激活应用：如果用户已经切到别的应用，还原反而把 Chrome 拉到前台。扩展分不清焦点变化是人还是 agent 引起的。

**由此定下的做法**（修订 17.2 第 6 条的"预防措施"）：
- **预防为主**：agent 的标签页开在后台，放进 booey 自己的标签组（不折叠：折叠会把活动标签页移出组）。daemon 永不发 `windows.update({focused:true})`、`Target.activateTarget`、`Page.bringToFront`，除非步骤显式要求（`activate --focus`）。新会话开 `setInterceptFileChooserDialog`；`setUiOptions` 关下载气泡；`autoDiscardable:false`。
- **检测和还原只做安全的那一半**：标签页激活（窗口内切换标签页）用 `tabs.update(prev,{active:true})` 还原，不涉及应用焦点。窗口焦点只在 mark 时有 Chrome 窗口占着焦点、步骤后换成了另一个 Chrome 窗口时才还原；mark 时焦点不在 Chrome（`WINDOW_ID_NONE`）就只记进回执，不去抢。
- **由 agent 点击开出的新标签页**：`tabs.onCreated` 带 `openerTabId`，认领给开它的标签页所在的 run，挪进标签组，必要时把原来的活动标签页还原回来。用 Meta/Ctrl 点击让它直接开在后台，会让页面看到 `metaKey`，作为可选项，不做默认。

**要在有界面的 Chrome（macOS）上实测**，headless 的 e2e 覆盖不了：
1. 后台标签页开了 focus emulation 后，窗口被遮挡、最小化、在另一个 Space 时的 `visibilityState`、rAF、截图。
2. 从后台标签页用 CDP 点击触发 `window.open` popup 窗口，是否激活 Chrome 应用。
3. Meta+点击是否得到后台标签页。

### 17.6 不打扰人：实测（2026-12-06，macOS，Chrome for Testing 1255，`scripts/measure-focus.mjs`）

脚本用裸 Chromium（没有 Playwright 加的那些开关），开一个有界面的窗口 W1 当"人的窗口"、一个 W2 当"agent 的窗口"，用一个只读扩展读 `chrome.windows` / `chrome.tabs` 的焦点和活动标签页，用 `lsappinfo front` 读最前面的应用。Chrome 升级后可以重跑，对照这里的数。

**1. 活性：只靠 focus emulation 就够了。** 每种情况各测一秒：

| agent 标签页所处的情况 | 不开 emulation | 开 emulation |
|---|---|---|
| 后台标签页，窗口在最前 | hidden，rAF 0，计时器 8 | visible，rAF 61，计时器 209，截图 50ms |
| 后台标签页，窗口被另一个 Chrome 窗口完全盖住 | hidden，0，8 | visible，62，219，42ms |
| 窗口的活动标签页，窗口被人的窗口完全盖住 | hidden，0，8 | visible，61，216，35ms |
| 窗口的活动标签页，窗口最小化 | hidden，0，8 | visible，61，214，41ms |
| 后台标签页，窗口最小化 | hidden，0，8 | visible，62，219，50ms |

17.5 里"最小化或被遮挡时可能不出帧"的推断不成立：开了 emulation，五种情况都和前台标签页一样。所以不需要靠专用窗口、窗口摆放来保活。emulation 由 attach 的 setup 发，它是保活的唯一来源，不能拿掉。

**2. 扩展自己开标签页和窗口：**`tabs.create({active:false})`（开在 W1 或 W2）和 `windows.create({focused:false})` 在每一次测量里都没有改变焦点窗口、活动标签页或最前面的应用，人在 Chrome 里和在别的应用里都一样。`windows.create({state:"minimized"})` 反而会抢焦点：新窗口出来是正常状态，并且拿到焦点，人在别的应用时 Chrome 也被拉到前台。不要用它。

**3. 页面自己开新标签页或窗口（agent 的点击触发的）：**
- `target=_blank` 和 `window.open(url)`：在开它的标签页所在的窗口里开一个新标签页，并切成活动标签页，这个窗口拿到焦点。agent 标签页在 W1 里，人看着的标签页就被换掉了；在 W2 里，W2 就被提到 W1 前面。
- `window.open(url, "_blank", "popup")`：开一个新的 popup 窗口，拿到焦点。
- 按住 Meta 点击（`modifiers: 4`）：新标签页开在后台，活动标签页不变，**但开它的窗口仍然拿到焦点**。所以 Meta 只解决"换掉活动标签页"，不解决窗口焦点。
- 人在别的应用时，以上几种多数次会把 Chrome 拉到最前（`Ghostty → Google Chrome for Testing`），但不是每一次：同样的 W1 `target=_blank`，一次拉到前台，一次没有。macOS 14 以后的 cooperative activation 允许系统拒绝应用自己激活，所以要当作"可能会"处理。
- 只点击、不开新东西的对照组，没有任何焦点变化。

**结论（修订 17.5 的"由此定下的做法"）：**
- 抢焦点的唯一实测来源是**页面开出的新标签页和窗口**。booey 自己的命令（经扩展开标签页、开窗口，点击本身）不抢。
- agent 的标签页放在 W1 里，页面开出的标签页会换掉人正在看的标签页；放在 agent 自己的窗口（`windows.create({focused:false})` 建）里，最坏只是 agent 窗口被提到前面。后者伤害小、也好修，所以 agent 标签页默认进 agent 窗口，不进人的窗口。
- 预防：`a[target=_blank]` 的点击在 isolated world 的捕获阶段 `preventDefault`，把 href 交给扩展用 `tabs.create({active:false})` 开（`target=_blank` 从 Chrome 88 起默认 `noopener`，语义不变；页面看不到 isolated world）。`window.open` 拦不了（要改主世界的 `window.open`，页面看得到，OAuth 之类的 popup 还要 `opener`），只能修。
- 修：`tabs.onCreated` 带 `openerTabId`，认领给 agent；在 Chrome 内部还原活动标签页和焦点窗口（mark 时 Chrome 在最前才还原窗口焦点）。人在别的应用、Chrome 被拉到前台，扩展修不了，写进回执。

### 17.7 2026-12-06 实现：新标签页守卫、文件选择框、下载

- **新标签页守卫**（`v5/daemon/guard.ts`）：attach 时用 `Page.addScriptToEvaluateOnNewDocument` 在名为 `booey` 的 isolated world 里装一个 window 冒泡阶段的 click 监听；只在 booey 为一次点击布置（`Page.createIsolatedWorld` 取同名 world 的 context，`ARM`）期间生效，所以人自己的点击不受影响。冒泡阶段意味着页面自己的处理函数先跑：页面 `preventDefault` 掉的链接（单页应用的路由）不动。只拦 `_blank`（属性或 `<base target=_blank>`）：命名 target 可能复用页面开过的窗口，那是页面的事。拦下的 URL 由扩展 `tabs.create({active:false})` 开在 agent 窗口里，回执写"opened … behind, in tN"。`window.open` 不拦（要改主世界），由不变式还原。e2e 的变异：守卫不布置时，页面开出的标签页被切到前台、agent 窗口拿到焦点（headless 下也是），四个断言失败。
- **文件选择框**：attach 时 `Page.setInterceptFileChooserDialog`，不弹系统对话框，`Page.fileChooserOpened` 成为事实，回执写"file chooser opened"。上传以后做。
- **下载气泡：不关。** `chrome.downloads.setUiOptions` 作用于整个浏览器，关掉它人自己的下载也看不到了，这本身就是打扰；而 agent 触发的下载，气泡出现在 agent 窗口里，不在人的窗口里。
- **日志的内存**（`v5/test/measure-log.mjs`，headless Chromium）：本地页面 2000 个请求，6025 条事实，JSON 7.7 MB，堆 +11 MB；The Verge 首页 1376 条 2.35 MB，Wikipedia 首页 164 条 0.30 MB，BBC News 499 条 0.76 MB。每条平均 1.3–1.7 KB，大头是 `Network.requestWillBeSent` / `responseReceived`（2–3.7 KB，请求头和发起调用栈）。按 2 万条的环形上限算，一个浏览器最多约 35–40 MB。**先不瘦身**：事实保持完整（agent 可能要请求头），本地常驻进程付得起；多个浏览器同时跑、内存成了问题时，再把上限从条数改成字节数。

### 17.8 2026-12-06 实现：步骤引用

- **写法按步骤编号**（用户定的）：`$N` 是第 N 步的结果，`$_` 是上一步的，和 shell 的位置参数一样。比"起名字"（`find … as cart`）少一个关键字；脚本由 agent 一次写完、一次跑完，编号不会在中途变。解析器把 `$_` 改写成编号，所以 `step` 字段、回执和日志里只有 `$N`，回放时含义不变。
- **静态检查**：`$N` 必须指向更早的一步，且那一步是 `find`（目前只有它产出 ref）；否则 400 `BAD_SCRIPT`，什么都不发。结果的"个数"只能运行时知道：`find` 一个都没匹配到是 `NO_MATCH`，匹配到多个是 `AMBIGUOUS_MATCH`，错误码和 `--find` 的完全一样。
- **`--find` 成了语法糖**：`click --find X` 就是 `find X` 加 `click $_`，规则只有一份（`matchesOf`），`onlyRef` 也只有一份。`find` 的结果是全部匹配的 ref，每个都像快照里的一样钉在文档上，所以 `AMBIGUOUS_MATCH` 列出来的 ref 下一步直接能用。
- **v4 不跑引用**：语法是共享的，v4 的 daemon 遇到 `$N` 回 400 `BAD_SCRIPT`（"step references need v5"），不会把 `$1` 当成格式不对的 ref。
- 目前只有动作的目标位能放引用。`wait <ref>`、`fill` 的文字、`get` 的结果等以后有了用例再加，加的时候在 `PRODUCES` 里登记产出类型，静态检查跟着就有。

### 17.9 2026-12-06 实现：页面动作搬到 v5

- **一个 `act`**：`click`、`hover`、`fill`、`type`、`press`、`select`、`check`/`uncheck`、`scroll` 都是 `act(ctx, s, perform)`：找元素（ref、`$N` 或 `--find`）→ 挂守卫 → mark → 发输入 → 摘守卫 → `Page.enable` 屏障 → settle，回执是"mark 以来发生了什么"。各命令只剩自己的 `perform`，和 v4 的 `EXEC` 表一样；输入本身沿用 v4 的 `daemon/page/input.ts`（`withGroup`、`scrollPage` 也挪到了那里，v4、v5 共用）。v5 的 `click` 原来没有释放 `DOM.resolveNode` 的对象，现在每个动作都包在 `withGroup` 里。
- **守卫只挂在会产生 click 事件的动作上**：`click`、`check`/`uncheck`、`press`（在聚焦的链接上按 Enter 会触发 click，实测：不挂守卫时 e2e 里那个 `target=_blank` 链接在前台打开，不变量随后修复）、`fill --submit`。`hover`、`type`、`select`、`scroll` 不挂，省三次往返。
- **对话框结束派发**：输入打开了 JS 对话框时，Chrome 要等对话框关掉才回这次输入；`act` 用日志上"mark 之后出现了对话框"和派发赛跑，和 v4 一样。
- **`type <text> <ref>` 接在末尾**：`DOM.focus` 把光标留在从没聚焦过的字段开头，"hi" 加 " there" 得到 " therehi"（v5 e2e 发现，v4 同样如此）。现在 focus 之后把光标移到末尾（`PAGE_FN.caretEnd`），v4、v5 都改了。
- **`activate`**（第 3 批，用户定的）：只能作用于 agent 窗口里的标签页，去掉 `--focus`。
- **没覆盖的**：带 `target=_blank` 的表单提交（守卫只拦链接）仍在前台开标签页，靠不变量事后修复；#11。
