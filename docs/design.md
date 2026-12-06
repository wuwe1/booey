# booey 的设计：为什么是这个样子

这份文档只回答"为什么"。线协议、HTTP 接口、命令和错误码是什么，见 `docs/SPEC.md`。

**这里没有修订记录。** 设计变了，就直接改这里；被推翻的推理在 git 历史里。每条结论要么有实测数字，要么有出处。还没量过的东西明确标成未实测。

## 1. booey 是什么

booey 让 agent 驱动一个人**已经登录**的 Chrome，同时不打扰这个人。

- **用扩展，不用 `--remote-debugging-port`。** 人的浏览器不需要用特殊参数重启，登录状态也不会丢。扩展通过 `chrome.debugger` 说 CDP。
- **`Runtime.evaluate` 经 `chrome.debugger` 执行，不受页面 CSP 限制。** 改用 `executeScript` 注入的话，页面的 CSP 可以拦下它。
- **一个本地 daemon 同时管多个浏览器**，按浏览器 id 或 label 寻址。
- **daemon 的生命周期：调用方拉起，空闲退出，旧代码让位。**
  - 没有谁"负责"开它：第一个调用方发现端口上没人，就把它拉起来；两个同时拉，只有一个能绑定端口。
  - 没有请求在跑、也没有租约，满 30 分钟（`BOOEY_IDLE_EXIT_MS`）就退出。只连着浏览器不算在用，否则浏览器开着它就永远不退。
  - 退出一律先排空：立刻停止监听，让新的 daemon 能绑定端口；手上的请求答完再走。
  - 调用方每次先比较代码指纹（`core/`、`lang/`、`daemon/` 的哈希和最新修改时间）。`bin/booey` 跑的是工作目录，改了代码，正在跑的 daemon 就是旧的；调用方的代码更新时让它排空退出，再拉起自己的。只认"更新"，两份不同的安装才不会互相踢。
  - 标签页句柄的计数存在 `/tmp/booey-<port>.handles`，下一个 daemon 接着编号：旧句柄只会是 `UNKNOWN_TAB`，不会指到另一个标签页。
  - 先例：Browser MCP（最后一个会话离开 10 分钟后退出，新版本让旧 daemon 排空）、dev-browser、agent-browser、browser-use 都是"调用方拉起、空闲退出、版本交接"。由浏览器拉起（native messaging，Claude in Chrome、KeePassXC 的做法）能让 daemon 跟着浏览器走，还能去掉扩展的保活手段，代价是每种浏览器装一份 host 清单、单条消息 1 MB 上限和一次协议改动，留作以后评估。
- **没有特权调用方。** agent、CLI、`clients/ts` 和扩展的 popup 用的是同一套 HTTP 接口。
- **代价：** 挂着调试器时，Chrome 会显示"扩展正在调试此浏览器"的黄色横幅，这条横幅隐藏不了。

**不做的事：**
- 不做 agent loop，没有规划，也不内置 LLM。
- 不自己启动浏览器。一旦自己启动，"用人已经登录的浏览器"这个存在理由就没了。
- 不上云。
- daemon 不缓存动作，也不替调用方重新找元素。这些是调用方的事（§9）。

## 2. 第一条约束：不打扰人

浏览器是人的。agent 在里面干活，不能抢走人的焦点，不能换掉人正在看的标签页，也不能弹出对话框。这条约束决定了下面很多做法。

**实测**（macOS，Chrome for Testing 1255，`scripts/measure-focus.mjs`。脚本用不带 Playwright 开关的裸 Chromium，Chrome 升级后重跑，再和这里的数对照）：

1. **只靠 focus emulation 就能让 agent 的标签页保持活跃。** attach 时发出 `Emulation.setFocusEmulationEnabled(true)`，标签页就算作 visible。下表是每种情况各测一秒的结果：

   | agent 标签页所处的情况 | 不开 emulation | 开 emulation |
   |---|---|---|
   | 后台标签页，窗口在最前 | hidden，rAF 0 次，计时器 8 次 | visible，rAF 61 次，计时器 209 次，截图 50ms |
   | 后台标签页，窗口被别的 Chrome 窗口盖住 | hidden，0，8 | visible，62，219，42ms |
   | 活动标签页，窗口被人的窗口盖住 | hidden，0，8 | visible，61，216，35ms |
   | 活动标签页，窗口最小化 | hidden，0，8 | visible，61，214，41ms |
   | 后台标签页，窗口最小化 | hidden，0，8 | visible，62，219，50ms |

   所以 emulation 是保活的唯一来源，不能拿掉。保活不需要靠窗口的摆放。
2. **扩展自己开标签页和窗口不抢焦点。** `tabs.create({active:false})` 和 `windows.create({focused:false})` 在每一次测量里都没有改变焦点窗口、活动标签页或最前面的应用。`windows.create({state:"minimized"})` 反而会抢焦点：窗口出来时是正常状态并拿到焦点，所以不能用它。
3. **抢焦点的唯一实测来源，是页面自己开出的新标签页或窗口。**
   - `target=_blank` 和 `window.open` 会在开它的窗口里新开一个活动标签页，这个窗口拿到焦点。
   - `window.open(…, "popup")` 会新开一个窗口，并拿到焦点。
   - 按住 Meta 点击，新标签页开在后台，但开它的窗口仍然拿到焦点。
   - 人在别的应用里时，这些情况多数会把 Chrome 拉到最前，但不是每一次都会。macOS 14 以后的 cooperative activation 允许系统拒绝，所以只能按"可能会"处理。
   - 只点击、不开新东西的对照组，没有任何焦点变化。

**由此定下的做法：**
- **agent 的标签页开在 agent 自己的窗口里**，这个窗口用 `windows.create({focused:false})` 建。页面再开新标签页，最坏也只是把 agent 窗口提到前面，不会换掉人正在看的标签页。
- **新标签页守卫**（`guard.ts`）：
  - 它是装在名为 `booey` 的 isolated world 里的 click 和 submit 监听，挂在 window 上，在冒泡阶段触发。页面看不到它，也删不掉它。
  - 它只在 booey 为某一次输入布置之后才生效，人自己的点击不受影响。
  - 因为在冒泡阶段，页面自己的处理函数先跑。页面已经 `preventDefault` 掉的链接（单页应用的路由）不去动。
  - 只拦 `_blank`。拦下的 URL 交给扩展，用 `tabs.create({active:false})` 开在 agent 窗口里。
  - 会产生 click 事件的动作都要布置守卫，包括在聚焦的链接上按 Enter。
  - **GET 表单**带 `target=_blank` 时也拦：按浏览器的规则算出 URL（提交按钮的 `formaction`、`formmethod`、`formtarget` 优先，字段用 `FormData(form, submitter)`，UTF-8 编码进 action 的 query），同样交给扩展在后台打开。在输入框里按 Enter（隐式提交）也会触发 submit。表单的属性经原型读取，因为名为 `action`、`method` 的字段会遮住它们。
  - 变异检查：守卫不布置时，e2e 里页面开出的标签页被切到前台，四个断言失败；去掉 submit 监听，表单那三项和"没有窗口拿到焦点"失败。
- **修复是兜底**：每一步结束后都检查一遍不变量（§5）。
- **`activate` 只能作用于 agent 窗口里的标签页，没有"抢系统焦点"这个选项。**
- **文件选择框**：attach 时发出 `Page.setInterceptFileChooserDialog`，原生对话框就不会弹出。
- **下载气泡不关。** `chrome.downloads.setUiOptions` 作用于整个浏览器，关掉后人自己的下载也看不到了，这本身就是打扰。agent 触发的下载，气泡出现在 agent 窗口里。
- **还没覆盖的：**
  - `window.open` 拦不了：要拦就得改主世界的 `window.open`，页面看得到，OAuth 这类 popup 也需要 `opener`。
  - 带 `target=_blank` 的 **POST** 表单（#11）：新标签页没法像页面那样把它发出去（Origin、SameSite cookie 都会不同），所以放行。

  这两种情况只能靠修复。人在别的应用里、Chrome 却被拉到前台，扩展修不了，只能写进回执。

**人的控制权在扩展里，不在 daemon 里**（端到端原则）。打开 popup 的是这个浏览器的主人：
- **停止**：扩展直接 detach，并作为事实推给 daemon，正在跑的 run 以 409 `STOPPED` 结束。
- **暂停**：扩展 detach 所有会话，拒绝一切新命令，回 423 `PAUSED`，直到人点"继续"。暂停状态存在 `chrome.storage` 里，service worker 重启后仍然有效。
- daemon 卡死或者连不上时，这两个按钮也必须管用，所以它们必须在真正握着 `chrome.debugger` 的那一端兑现。
- popup 读的是和 agent 相同的 `GET /log`，没有特权接口。
- 出问题时，popup 只显示一个原因和一个修法。

## 3. 事实日志是唯一的真相

"从某个时刻以来发生了什么"是 booey 里最常见的问题：
- 动作之后页面安静了没有；
- ref 还有效吗；
- 等的响应来了吗；
- 人的焦点被动过吗。

旧设计对这个问题有四套实现，计量方式各不相同：事件游标、settle 的计数器和时间戳、按墙钟时间比较的响应等待、按提交次数计数的文本等待。其中墙钟时间最脆弱，因为事件到达的先后和时间戳的先后不一定一致。

所以现在只有一种算法，就是比较日志序号：
- **每个浏览器一条只追加的日志，每条事实带一个序号。** 事实有三个来源：Chrome（订阅的 CDP 事件，标签页和窗口的变化，debugger 的 attach 和 detach）、连接（`link.up`、`link.down`）、booey 自己（发出的指令、某次快照显示了哪些 ref、某次修复）。
- **投影**是纯函数 `(状态, 事实) → 状态`，每来一条事实增量更新一次：窗口和焦点、每个 frame 当前的文档、页面的加载状态和请求、对话框、ref。
  - 断线重连不需要专门的对账代码，它只是几条事实加上投影规则。
  - 所有投影都在叫醒等待者之前更新完，所以等待者看不到更新到一半的状态。这对应 FrTime（Cooper 与 Krishnamurthi，ESOP 2006）讲的 glitch freedom。
- **一个浏览器一条日志**，所以浏览器内部的事实全局有序，"是谁抢的焦点"就可以归因。不同浏览器之间互相独立。
- **日志是一个环形缓冲区。** 读的人落后太多时会读到 `truncated: true`，"丢了事件"和"什么都没发生"从来不会混淆。投影不依赖这个环：丢掉旧事实只会丢历史，不会丢状态。
- **内存**（`measure-log.mjs`，headless Chromium）：
  - 测量结果：

    | 页面 | 事实条数 | 大小 |
    |---|---|---|
    | 本地页面，2000 个请求 | 6025 | JSON 7.7MB，堆增长 11MB |
    | The Verge 首页 | 1376 | 2.35MB |
    | Wikipedia 首页 | 164 | 0.30MB |
    | BBC News | 499 | 0.76MB |

  - 每条事实平均 1.3–1.7KB，大头是请求和响应事件里的请求头和调用栈。按 2 万条的上限算，一个浏览器最多占约 35–40MB。
  - 结论：事实保持完整，因为 agent 可能要看请求头。等多个浏览器同时跑、内存成了问题，再把上限从条数改成字节数。
- **订阅决定日志有多大。** Network 域全开时，`Network.dataReceived` 一种事件就占全部事件的 27%，而且没有任何消费者，所以不订阅它。事件在扩展里先按订阅过滤，再序列化。

这套设计的思路来自事件溯源（event sourcing），以及 Lamport（CACM 1978）和 Schneider（ACM Computing Surveys 1990）的状态机方法：确定性的状态机，加上全序的日志，每次都得到同一个状态。

## 4. 三个原语，从不轮询

daemon 里所有的等待和副作用，都只用三个原语：
- `mark()`：取当前序号。
- `send(指令)`：发给扩展，回答作为事实追加进日志。
- `until(条件, 截止时间)`：每追加一条事实，检查一次条件。条件可以要求"N 毫秒后再看一次"，用于和时间有关的条件，比如安静了 100ms。除此之外从不轮询。

**为什么不轮询：**
- booey 连的是人自己启动的浏览器，加不了 `--disable-background-timer-throttling` 这类参数，后台页面里的 JS 计时器会被节流。
- CDP 事件由浏览器进程发出，不受渲染进程节流的影响。
- 轮询还会把"条件成立"和"检查到成立"之间的时间差，变成下一步的竞态。

**可替换的是这三个原语的实现，不是执行流程。**
- 真实运行时，原语连到扩展。
- 静态检查时，`send` 只返回答案的类型，什么都不发出去（抽象解释）。
- 演练时，只打印展开后的计划。
- 回放时，从录下来的事实里取答案。

执行流程本身（§5）各阶段的顺序就是正确性的一部分，所以把它写成一个固定的函数，不做成可以随意组合的处理器栈。这一取舍参考了 Plotkin 与 Pretnar 的代数效应处理器（Handling Algebraic Effects，LMCS 2013）：booey 只需要"恢复一次、在尾部恢复"的处理器，用不到多次恢复的续延。

## 5. 每一行一个执行流程

脚本的每一行，不管是内核原语还是一个定义的调用，都在同一个流程里执行：

```
找元素 → 布置守卫 → mark → 派发（对话框打开即结束） → 撤掉守卫 → 屏障
       → until(页面安静) → 回执（mark 以来发生了什么） → 不变量与修复
```

- **一行一个流程，不是一个内核步骤一个流程。**
  - `fill` 展开后有三个内核步骤，如果每个都等一次安静，至少要多花 200ms，而这几步之间本来就不需要等。
  - 回执和修复按人写的那一行算，因为那一行才是意图的单位。
  - 每个原语自己的保证（ref 失效即报错、hit test）在原语内部完成，不依赖外层流程。
- **安静**：
  1. 先在标签页的会话上发一次 `Page.enable`，作为屏障。Chromium 可能先回答输入，后发出这次输入引起的 `Page.frameRequestedNavigation`。屏障答回时，这个事件一定已经到了。这一点参考 Playwright 的 `inputActionEpilogue`。
  2. 只有页面请求了导航，或者这一步本身就是导航，才给 150ms 等导航开始。导航开始了，就等它加载完。
  3. 最后要求 100ms 内没有进行中的请求，上限 5s。
  - 实测：锚点链接、表单 GET 和 POST、`location.href`、`pushState` 都能正确报告导航；不导航的点击约 106ms 安静。
  - Chrome 把 `pushState` 也报成一次加载开始，所以判断"换了文档"要看提交（commit），不能看开始。
  - 只数 mark 之后开始的请求。安静窗口不能在最后一次加载结束之前开始。
- **对话框结束派发。** JS 对话框打开时，Chrome 要等对话框关掉才回答这次输入，所以派发要和"mark 之后出现了对话框"赛跑。
- **不变量：不打扰人。** 从 mark 到现在，凡是不是这一步要求的焦点变化或标签页激活，都还回去，并写进回执，不需要知道是什么原因引起的。
  - 只修 booey 自己的窗口和标签页。
  - 窗口焦点只在 mark 时 Chrome 本来就有焦点的情况下才还回去。否则还回去反而会把 Chrome 拉到前台。
- **回执就是一个查询**：`navigated → url`、`+3 req`、`dialog open`、`opened … behind, in t5`、`quiet`、`still busy at the cap`。

## 6. 一门小语言：内核加上用语言自己写的库

### 6.1 为什么不是一个动词一个函数

**Ringer**（Barman 等，OOPSLA 2016）：回放原始 DOM 事件的 Ringer，在 25 个网站上成功 24 个；用高层动词的 CoScripter 只成功 4 个。论文明确指出，后者失败的主要原因是高层动词把底层交互抽象掉了。例如"在搜索框里输入"不触发按键处理函数，自动补全背后的隐藏字段就一直是空的。论文还说，给每种交互习惯都加一个高层动词，维护不下去。

**browser-use** 在 1.0 版本里删掉了整套内置动作，只留少量原语和原始 CDP。

所以 daemon 只提供**内核原语**。熟悉的动词（`click`、`fill`、`check`、`select`、`goto`……）用这门语言本身写成**定义**，放在仓库里的 `prelude` 文件中。

### 6.2 什么必须是原语

划分标准来自 Felleisen 的宏可表达性（On the Expressive Power of Programming Languages，ESOP 1990 / SCP 1991）。一个动词，如果能被一段**固定、局部**的内核步骤模板实现，并且行为完全一样，它就写成定义。这里的"行为"包括回执、ref 失效即报错、hit test、守卫和修复。只有在以下四种情况之一，它才必须做成原语：

1. 需要循环或竞争，比如反复重试直到元素可以操作，或者跨文档重新布置；
2. 需要根据某个效应的结果做条件判断（§7 的 `--unless` 正是为此而设）；
3. 需要一个语言里没法命名的值；
4. 需要只有类型化的原语才能给出的保证。

`cdp` 什么都做得到，但它替代不了 `pointer`：在 x,y 坐标上发一个原始鼠标事件，会丢掉 hit test 和守卫，违反第 4 条。

Felleisen 还提出了"简洁性猜想"：表达力不够的代价，是程序里冒出大量重复的写法。所以如果定义里反复出现同一种绕路写法，就说明缺了一个原语。

| 原语 | 为什么必须是原语 |
|---|---|
| `snap`、`find <text> [--role r]` | 只有它们能产出钉在文档上的 ref |
| `pointer <ref> click\|down\|move\|up [--button] [--count]` | hit test、跨进程 iframe 的坐标偏移、重试直到可操作（第 1、4 条）。有了 down、move、up，拖拽可以写成定义 |
| `key <chord>`、`keys <text>` | `keys` 逐个字符产生键盘事件。`insertText` 不产生键盘事件，这正是 CoScripter 在自动补全上失败的原因 |
| `text <s>` | `Input.insertText`，`fill` 需要它 |
| `upload <ref> <file>` | 文件选择框已被拦截，用输入事件做不到。`chrome.debugger` 能不能用 `DOM.setFileInputFiles` 还没实测 |
| `call [<ref>] <fn> [args] [--read] [--as bool\|string\|num]` | 以元素为 this 运行一个页面函数，按值返回。`fn` 是 prelude 里 `fn` 声明的名字，或者一段 JS。`--as` 是页面边界上的类型契约，相当于 Typed Racket 的 `require/typed`，不写就是 `json`。默认算作动作，写了 `--read` 才算只读 |
| `cdp <Method> <json>` | 逃生口。`Input.*` 会绕过守卫，回执要写明 unguarded |
| `open <url>`、`tab …`、`chrome <api>` | 标签页操作走 `chrome.tabs`，不是 CDP |
| `query <q>`、`expect <q>` | 读日志和投影（§7）。`expect` 失败就结束整个 run，相当于 Felleisen 讲的 abort |

几个定义的例子：
```
def fill el:ref text:string
  call $el focusSelectAll
  text $text

def select el:ref option:string
  call $el selectOption $option
  expect $1 = true

def check el:ref
  call $el isChecked --read
  pointer $el click --unless $1
  call $el isChecked --read
  expect $3 = true
```
`goto` 是 `cdp Page.navigate`：哪些 CDP 方法会导航，登记在一张表里，执行流程据此知道要等加载。`dialog` 是 `cdp Page.handleJavaScriptDialog`：它走浏览器级的队列，同样由一张按方法名查的表决定。`get` 和 `eval` 都是 `call`。`net` 是 `query requests /re/`，`tabs` 是 `query tabs`。

### 6.3 定义是宏，先展开、再检查

- **展开发生在静态检查之前**。Typed Racket（Tobin-Hochstadt 等，Languages as Libraries，PLDI 2011）的做法也是这样：先展开成少量固定的核心形式，类型检查只针对核心形式，所以定义里藏不住类型错误。
- **用宏，不用运行时函数。** 这门语言没有循环和递归，展开一定会结束，而且一个定义只能引用在它之前定义的东西。运行时函数需要调用栈和运行时检查，在这里换不来任何好处。
- **卫生**（Kohlbecker 等，LFP 1986）：
  - 参数带名字，比如 `$el`、`$text`。
  - 定义体里的 `$1` 指的是定义体自己的第 1 步，展开时会改名成全局编号。
  - 定义体的第一步写 `$_` 是错误，因为它会抓到调用方的值。
  - 实参只能是字面量或 `$N`，不能是步骤，所以实参里的副作用不会被执行两次。
- **对调用方来说，一次调用算一步。** 调用方的 `$3` 是这次调用的结果，不管定义体有几步。每个定义声明哪一步是它的结果，默认是最后一步。
- **按定义处解析名字**（Clinger 与 Rees 的 referential transparency）。agent 不能覆盖随系统发布的名字。这样一来，agent 在脚本里定义一个自己的 `click`，永远改变不了 `check` 的含义。
- **报错用使用者能看懂的说法。** 这借鉴了 Dybvig 等人讲的 source-object correlation：成功时，一行回执就够了；失败时，报出这一行的行号和列号，再加上展开路径，比如 `check:4 expect $_ = true`。日志里的事实带着 `(run, 行, 展开路径)`，审计时能看到每个内核步骤。
- **语言怎么长大**（Steele，Growing a Language，OOPSLA 1998）：
  - 用户定义的词和原语长得一样。
  - agent 的定义只在它所在的脚本里有效，daemon 不保存。
  - 一个好的定义要进入 prelude，靠的是一次提交，这是 Steele 说的"有人筛选"那一步。
  - 新增原语要写明它属于 §6.2 的哪一条，要有一个缺了它就写不出来的定义，还要有一个 e2e 检查。
  - Forth 和 Tcl 的教训是：每个程序都会长成自己的方言，"一切皆字符串"会把类型错误推到运行时。所以这里不允许覆盖已有的名字，并且所有值都带类型。

## 7. 中间语言

脚本解析之后是一个直线型的 ANF 程序（Flanagan 等，The Essence of Compiling with Continuations，PLDI 1993）：
- 每个结果都有名字，操作数只能是常量或者之前的名字。
- 程序里没有分支，所以 SSA（Cytron 等，TOPLAS 1991）的 φ 函数在这里没有用武之地，只借用"每个值只定义一次"这条检查。

```
step    ::= %N : 类型 = op 操作数* 属性* @位置 [效应]
          | expect 查询 @位置
效应    ::= pure | read | observe | act
```

- **值的类型**：`ref`（钉在文档上的元素）、`refs`（`find` 的结果）、`tab`、`string`、`num`、`bool`、`json`、`req`、`receipt`。用到一个 `refs` 的地方，运行时会把它收窄成一个 ref：一个都没有是 `NO_MATCH`，有多个是 `AMBIGUOUS_MATCH`。
- **标签页是显式操作数。** 表层语法里有"当前标签页"，展开时把它补成显式参数。静态检查的"有没有当前标签页"因此变成"这个操作数有没有定义"。
- **效应分类**（Benton 与 Kennedy，Monads, Effects and Transformations，HOOTS 1999）：
  - `pure` 不发任何东西；`read` 与 `read` 可以并发；`act` 什么都不能交换顺序。
  - 这正好对应调度规则：读操作并发，动作独占（§10）。
  - 两个 `find` 之间如果没有动作，可以共用一次页面捕获。
  - 没被用到的 `find` 不能删掉，因为它会记录 ref。
- **只有一种控制结构，就是谓词化**：`--unless $N` 加在单个步骤上，没有 else，不能包住一组步骤，`$N` 在静态检查时必须是 `bool`。它的作用相当于条件执行的机器指令（predicated instruction），程序里不会出现汇合点。需要它的只有 `check`、`uncheck` 这一类"已经是了就不做"的动词。
- **步骤的结果也是事实**，写进日志，所以 `$N` 是日志的一个投影。大块的值（快照文本）只在日志里放一个引用。
- **位置**：每个内核步骤记下它来自哪一行、经过哪条展开路径，对应 MLIR（Lattner 等，CGO 2021）的 `CallSiteLoc`。将来如果有改写把几个步骤合并成一个，就要用 `FusedLoc` 那样的位置列表。

## 8. expect：断言和等待是同一个东西

Playwright 的 web-first assertion、Selenium 的显式等待、运行时验证的文献，都收敛到同一个结论：对页面的断言，就是一个带截止时间的等待；对普通值的断言，只检查一次。

所以只有一个 `expect <谓词> [--within ms] [--since $N]`，没有 `wait`，也没有"固定等待 N 毫秒"。Ringer 测过，照搬用户原来的时间间隔来等待，是最不可靠的做法；Selenium 的文档也说固定等待不稳定。谓词分三类，在静态检查时就确定是哪一类：

| 类 | 作用在什么上 | 怎么求值 | 截止时间 |
|---|---|---|---|
| 值 | 某一步的结果 `$N` | 只判断一次 | 没有，写 `--within` 是 `BAD_SCRIPT` |
| 状态 | 页面现在的样子：`text`、`url`、`title`、元素是否 `visible`、`checked`，`value` 是多少 | 先判断一次，之后每次相关变化都重判 | 默认 5s |
| 事件 | 从上一个动作的 mark 到现在的日志：`response`、`request`、`navigated`、`dialog`、`opened` | 窗口里已经发生过就立刻为真，否则等到它发生 | 同上 |

- **窗口从上一个动作的 mark 开始。**
  - Libes 的 Expect（USENIX 1990）匹配的是"还没被消费的输出"，所以窗口从上一次交互结束时算起。Ringer 的触发条件也是拿"到目前为止看到的响应"来检查。
  - 窗口如果从 `expect` 自己开始，就会漏掉点击后安静阶段里已经到达的那个响应。如果从整个 run 开始，又会拿到过期的响应。
  - `--since $N` 可以把窗口的起点移到第 N 步。
- **`not <状态>` 和 `no <事件>`**：`no` 的意思是"从 mark 以来一次都没有发生"。这是安全性质（safety property），只判断一次。如果窗口已经有一部分掉出了环形缓冲区，就报错，绝不当作成立。
- **不提供一般的时序算子。** 只隐含两种：事件谓词是"自 mark 以来发生过一次"，`no` 是"自 mark 以来一直没有"。
  - Havelund 与 Roşu（TACAS 2002）说明，这种监视器的开销很低；真正的成本在于让人理解它们，而 booey 目前找不到需要它们的用例。
  - 没有截止时间的"终将"（eventually）永远无法被判定为假（Leucker 与 Schallhart，JLAP 2009），所以每个关于将来的条件都必须有截止时间。
- **多行 `expect` 是"并且"。没有"或"。** "或"的作用是分支，而分支由 agent 在下一轮根据失败报告来做。
- **失败统一报 `EXPECT_FAILED`。** 这参照 Meyer 的契约式设计（IEEE Computer 1992）：失败要指名是哪一条断言没满足。报告里写明三样东西：期望的是什么；窗口是哪一段 seq 范围；看到的最接近的东西，例如"url 是 …/login"或"2 个响应匹配，状态 500、500"。
- **成功时也要写明**：条件是一开始就成立，还是等了多少毫秒才成立。比如"`click Save` 之后 `expect text Saved`"，如果 "Saved" 本来就在页面上，这一行等于什么都没验证，这个标记让 agent 看得出来。
- **求值方式是推送，不是轮询。**
  - 日志上的谓词交给 `until` 处理。
  - DOM 上的谓词由页面里的一个观察者负责，主 frame 每提交一次新文档就重新布置一次。实测 Chrome 永远不会回答旧文档里那次调用。
  - 观察者要监听 `input` 和 `change` 事件，因为脚本直接设置 `el.value` 不会触发 MutationObserver。既没有 DOM 变化、也没有事件、也没有新事实的属性变化，是看不见的，这一点写明，不用 rAF 循环去补，因为那其实还是轮询。
  - ref 所在的文档换掉了，就立刻报 `STALE_REF`，不等到截止时间。
- **不做的东西：**
  - 软断言：它和"失败就停下"相矛盾。
  - 对任意 `eval` 反复重试：这等于带副作用的轮询，违反了"断言没有副作用"。
  - 环境里隐含的默认等待：Selenium 文档说明，隐式等待和显式等待的截止时间会叠加。
  - Ringer 那种"等超时了照样往下执行"：它把失败藏了起来。

## 9. 看页面：DOM 优先，ref 失效即报错

- **每个渲染进程只调一次 `DOMSnapshot.captureSnapshot`**：主 frame 一次，每个跨进程 iframe 一次，并发执行。可见性、角色、名字、可交互性都在 daemon 里算。
  - 在测试用的商品页（`test/fixtures/pages/shop.html`）上，原始数据从三棵树的 5.47MB 降到约 600KB，耗时从约 274ms 降到约 58ms，agent 读到的文本从 15.3 万字符降到约 6 千字符。
- **DOM 优先，不用 AX 树做骨架。** 在一个真实标签页上，AX 树只有 43 个节点（17KB），而 DOM 有 196KB。没有 role 的 div、纯 CSS 实现的交互，AX 树都看不见。
  - 名字由 daemon 推导，每次 e2e 都会在钉住的 Chromium 上和 Chrome 的 AX 名字对照（574 个 ref 全部一致）。
  - `snap --ax` 是逃生口：推导出来的名字在某个网站上算错了，agent 也有一条一定走得通的路。
- **ref 是钉在文档上的 backendNodeId。**
  - 只有快照显示过的 ref 才认，并且钉在快照发出前那一刻的 frame 文档（loaderId）上。
  - 文档换掉了是 409 `STALE_REF`，从没显示过是 404 `UNKNOWN_REF`。导航和快照赛跑时，结果只会是 `STALE_REF`，绝不会点错元素。
  - backendNodeId 在 detach 后再 attach 仍然不变（实测），所以文档还在时，ref 照样能用。
- **输入按节点寻址，不按位置。** 先 `scrollIntoViewIfNeeded`，再取 `getContentQuads`，取中心点，跨进程 iframe 要加上宿主的偏移，然后做 hit test：命中点必须落在元素本身或它的后代上，否则就是 409 `NOT_INTERACTABLE`，并说出是什么挡住了它。
  - 按位置或路径点击，会点到插在前面的一模一样的元素。旧设计在测试页上正是这样失败的。
- **元素身份跨文档靠指纹，不靠 ref。** 指纹由 `snap --fp` 产出，调用方可以存下来，下次自己去匹配。daemon 只报指纹，从不打分、哈希或缓存。

## 10. 并发和调度

- **浏览器之间并行，标签页之间并行。** 在一个标签页内，动作独占，纯读操作可以重叠。
  - 实测：三个标签页同时取 AX 树，跨标签页并发快 4.19 倍，同一标签页内只快 1.36 倍。
  - 单次 CDP 往返 1.0ms，所以收益主要来自跨标签页。
- **一次 run 对它动过的标签页持有租约**：别的调用方的动作排在后面，读操作照常进行。这是多个 agent 共用一个浏览器时的本质复杂度。booey 只做这一件事，不做全局队列。程序要跨几次调用持有标签页，拿一个显式的、有 TTL 的租约（§13）。
- 打开的对话框会阻塞页面：只有浏览器进程这一侧的命令还会被回答，那个集合是实测得到的。所以对话框的回答走浏览器级的队列，否则它会排在被对话框卡住的那个输入后面，自己等自己。

## 11. 每个实测的 Chrome 行为都要有三样东西

1. **代码里有唯一的归属**：一张表或一个函数，只写一次。
2. **真实 Chromium 上有一个 e2e 检查**，Chrome 的行为变了它就会失败。CI 每次推送都跑 e2e，而 `playwright-core` 的每次升级，就是一次 Chrome 升级。
3. **调用方有逃生口**：`cdp`、`call`、某个参数。

一个写着"实测"却没有第 2 样东西的常量，迟早会在没人注意的时候失效。

目前在代码里有归属的实测行为：
- **对话框打开时**，Chrome 只回答浏览器进程那一侧的命令。`Runtime.*`、`DOM.*`、`Network.getResponseBody` 以及各个 `enable` 都会一直挂着。其余命令立刻以 409 `DIALOG_OPEN` 失败。
- **"Another debugger is already attached" 说的是我们自己的会话**：service worker 重启后，Chrome 还保留着扩展的会话、域和事件，但 worker 自己的记录已经没了。扩展发一个探测命令（只有自己拥有的会话才会回答它），以此接管自己的会话。另外，`chrome.debugger.getTargets()` 对任何人挂上的标签页都会标记为 attached，包括 Playwright，所以只有探测能区分出哪些是我们的。
- **`Target` 域没有 `enable` 方法**（报 -32601），它的事件来自 `setAutoAttach`。
- **坐标**：`DOM.getNodeForLocation` 用文档坐标，`DOM.getContentQuads` 返回视口坐标，所以 hit test 之前要加上滚动偏移。`captureSnapshot` 给出的边界是文档坐标。
- **跨源不等于跨站。** 站点隔离按 scheme + eTLD+1 划分，子域名的 iframe 和宿主在同一个进程里。跨进程 iframe 需要 `Target.setAutoAttach{flatten:true}`，并在命令里带上 `sessionId`。长期状态要以 `targetId` 为键，因为 sessionId 在重新 attach 之后会变。
- **Network 打开之前已经在途的请求**，结束之前都看不见。所以要在流量开始之前 attach（任何使用都会触发 attach）。
- **导航会丢掉旧文档的响应体，detach 会丢掉响应体缓冲。**
- **MV3 的 service worker 空闲约 30s 后就会被回收。** 三重防线要同时保留：offscreen 文档每秒发一次心跳（预防）；daemon 每 25s ping 一次；`chrome.alarms`（只负责复活）。Chrome 把 alarm 的周期限制在最少 30s，0.4 分钟实际按 0.5 分钟执行，所以 alarm 防不住回收。
- **Playwright 会自动关掉没有监听者的对话框。** 所以 e2e 里要挂一个空的监听者。

**还没实测、或者没查明的：**
- `chrome.debugger` 能不能用 `DOM.setFileInputFiles`。Stagehand 的扩展版是注入文件字节来上传的，这暗示可能不行。
- worker 和跨进程 iframe 的请求会不会让安静等到上限。browser-use 遇到过这个问题。
- 新启动的浏览器里第一次打开某个页面时，跨站 iframe 偶尔停在 `about:blank`（#6）。
- daemon 重启后，跨进程 iframe 的会话会不会重建。

## 12. 测试

不写一个重新实现 Chrome 的 mock：mock 只会和自己的假设一致。现在有这几层：
1. **核心和语言**：单元测试只喂事实或脚本文本，检查投影、查询、展开和静态检查，不需要浏览器。SDK 生成的每一行都交给真正的编译器检查。
2. **端到端**：真实的 headless Chromium，加载仓库里的扩展，版本跟着 `playwright-core` 走。实测过的 Chrome 行为都在这里检查，所以它是 `npm run check` 的一部分。
3. **打包**：把 tarball 装进 `node_modules`，用里面的扩展、daemon、CLI 和客户端在真实浏览器上跑一遍。

还缺一层：用录下来的事实回放实现原语，让 daemon 的时序（比如 `Page.enable` 屏障）可以在不依赖 Chrome 当下行为的情况下检查（#12）。

**断言必须在它点名的那个 bug 下失败。** 每个重要的断言都做过变异检查：把对应的保护拿掉，断言就必须失败。一个在 bug 存在时照样通过的断言，比没有还糟。

## 13. 程序怎么用：控制流留在宿主语言

booey 的语言只有直线代码，没有 `if` 和循环（§8）。agent 在两次 run 之间自己分支；一个写好、长期运行的程序，则在宿主语言（TypeScript、shell）里分支和循环，每次调用 booey 跑一段直线的、带 `expect` 的事务。这和 SQL 嵌在宿主程序里是同一个模式，Playwright 也是这样。给语言加控制流，静态检查和"每行一个执行流程"都要重做，也和"没有或"冲突。

为了让程序用得好，`/run` 在脚本之外还接受几样东西：

- **参数按值绑定，不拼进文本。** `args` 里的值在编译之前绑定到顶层的 `$name`，成为中间语言里的字面量。这就是 SQL 的 prepared statement：值里的引号、换行、`#` 永远只是值，不会变成脚本。flag 的值和 `expect` 的谓词也能用参数。JSON 本身没有 ref、tab、正则这几个类型，用 `{"ref": "e12"}`、`{"tab": "t3"}`、`{"re": "…", "flags": "i"}` 表示（WebDriver BiDi 的 `LocalValue` 是同一个思路）。
- **每一行的结果是数据。** 应答的每一步带 `value`：find 给 ref 列表，读给字符串，`call` 给 JSON。回执文本只给人看。
- **定义库随请求发。** 程序自己的 `.booey` 文件（只有 `def` 和 `fn`）放在 `lib` 里，每次 run 都带上。daemon 不保存定义，所以重启也不会丢；不能覆盖 prelude 的名字，出错时写明是哪个文件。真的嫌解析慢了，再改成按内容哈希缓存（Redis `EVALSHA` 的做法），并且缓存缺失时由客户端自动补发。
- **事件窗口可以跨调用。** 一次方法调用就是一次 run 时，`click` 和下一次调用里的 `expect response` 隔着两次 run。应答里的 `mark` 是这次最后一个动作的 mark，下次作为 `since` 传回，事件窗口就和写在同一个脚本里一样。Playwright 要求先注册监听器、再做动作（`Promise.all`），否则会漏事件；booey 的日志可以回看，不需要这一套。
- **游标是 `boot.seq`。** daemon 每个进程有一个 boot id。别的进程的游标在 `/log` 上读成 `reset`，在 `/run` 上是 `DAEMON_RESTARTED`。不带 boot 的数字游标会在 daemon 重启后悄悄读到另一个进程的事实。
- **租约要显式拿，有 TTL。**
  - 一次 run 的租约在 run 结束时释放。程序要跨几次调用独占一个标签页，就拿一个租约（`lease: true`），之后的 run 带上它的 id，用完 `release`。
  - 租约在最后一次 run 之后 `ttlMs` 内没有新的 run 就自动结束。程序崩溃时靠这个兜底，不靠客户端的清理代码（PostgreSQL 的 `idle_in_transaction_session_timeout` 是同一个道理）。
  - 不做隐式持有：什么时候结束说不清的租约，会让长期运行的程序一直占着标签页。
  - 别的调用方最多等 `LEASE_WAIT_MS`，然后是 `TAB_BUSY`。人在 popup 上按 Stop 会作废租约。
- **CLI 也跨调用接上事件窗口。** agent 常常一次调一行 CLI，每次调用都是一个新进程。CLI 把每个标签页最后的 mark 存在 `/tmp/booey-<port>.marks.json` 里，带 `-t` 时作为 `since` 发出去，效果和客户端的 Tab 一样。daemon 自己不记"上一次"：没有 `since` 的 run，窗口就从这次 run 开始，这个语义保持简单。
- **调用方走了，run 在下一个行边界停。** 绝不停在派发中途：输入可能已经到了页面，停在中间只会让结果说不清。HTTP 连接一断，这次 run 就不再开始新的一行。

SDK 只是这些字段的类型化外壳：方法签名由内核表和 prelude 的签名生成，ref 是品牌类型，错误是一个带 `code` 的 `BooeyError`，自动重试只限请求还没发出去的情况。

## 参考

- Barman 等，Ringer: Web Automation by Demonstration，OOPSLA 2016（以及 Barman 的博士论文，UCB/EECS-2015-266）
- Leshed 等，CoScripter，CHI 2008；Bolin 等，Chickenfoot，UIST 2005
- Steele，Growing a Language，OOPSLA 1998 / HOSC 1999
- Landin，The Next 700 Programming Languages，CACM 1966
- Felleisen，On the Expressive Power of Programming Languages，ESOP 1990 / SCP 1991
- Kohlbecker、Friedman、Felleisen、Duba，Hygienic Macro Expansion，LFP 1986；Dybvig 等，Syntactic Abstraction in Scheme，1992
- Tobin-Hochstadt 等，Languages as Libraries，PLDI 2011
- Flanagan、Sabry、Duba、Felleisen，The Essence of Compiling with Continuations，PLDI 1993
- Cytron 等，Efficiently Computing Static Single Assignment Form，TOPLAS 1991
- Moggi，Notions of Computation and Monads，1991；Benton 与 Kennedy，Monads, Effects and Transformations，HOOTS 1999
- Plotkin 与 Pretnar，Handling Algebraic Effects，LMCS 2013
- Lattner 等，MLIR，CGO 2021
- Libes，expect: Curing Those Uncontrollable Fits of Interaction，USENIX 1990
- Meyer，Applying Design by Contract，IEEE Computer 1992
- Havelund 与 Roşu，Synthesizing Monitors for Safety Properties，TACAS 2002；Leucker 与 Schallhart，A Brief Account of Runtime Verification，JLAP 2009
- Cooper 与 Krishnamurthi，FrTime，ESOP 2006
- Lamport，Time, Clocks, and the Ordering of Events，CACM 1978；Schneider，The State Machine Approach，ACM Computing Surveys 1990
- Playwright 文档：Assertions、Actionability；Selenium 文档：Waits
- browser-use（1.0）、Stagehand 的源码
- W3C WebDriver BiDi（`script.callFunction` 的 `LocalValue`、会话和连接分开）；postgres.js（标签模板、`sql.begin`）；Redis `EVALSHA`
