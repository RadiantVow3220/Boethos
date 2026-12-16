# 联网搜索 v2 与"如鱼得水"使用本机

## 一、联网搜索 v2

### 问题（2026-12-16 之前）

- 自动联网（`webResearch`）把**整句用户问题**直接当搜索词（如"帮我看一下为什么我用 Python 读取 Excel 文件总是报错应该怎么解决"），搜索引擎匹配很差。
- 免费引擎现状：DuckDuckGo lite 经常返回 202 验证页/无摘要；Bing HTML 在自动化请求下返回无关结果；Google 无结果容器；Baidu 触发验证码。原顺序 DDG → Bing 导致结果相关性差、摘要为空，模型只能看标题 → 误解。
- 结果不做相关性过滤，任意结果都注入最终提示词，甚至要求"优先采用"，会放大误解。

### 现在的处理

1. **关键词提取**（`web-query.mjs`）
   - 去对话性短语（帮我/请问/为什么/怎么/总是/应该…）、疑问词、时间词、英文停用词、标点；保留数字/型号/技术符号（`C++`、`C#`、`useEffect`、`2026`）与引号短语。
   - 示例：`帮我看一下为什么我用Python读取Excel总是报错应该怎么解决` → **`Python 读取 Excel 文件 报错 解决`**；`Alan Turing 是谁` → **`Alan Turing`**；`best local LLM for coding 2026` → **`best local LLM coding 2026`**；`今天上海天气怎么样` → **`上海天气`**。
   - 自动生成 1–2 个查询：主关键词 + 去掉"解决/方法/教程"等通用词后的宽查询（结果不足时再试）。
2. **多引擎检索**（`tools/boethos_tools.py`）
   - 新增 **360 搜索解析**（`data-mdurl` 真实 URL、标题、摘要）作为无 key 时的主引擎；新增 `--engine auto|serper|360|ddg|bing`。
   - 顺序：Serper（本机没有 key）→ 360 → DDG → Bing；recent 模式优先 Serper/Google News RSS/Bing News RSS；不会把 360 图片/AI 卡片/文库/短视频聚合页当来源（`so.com`、`360kan.com`、`image.baidu.com` 等直接丢弃）。
3. **相关性过滤与排序**（`web-query.mjs`）
   - 查询词加权（英文整词、中文整段+二元组）；计算标题/摘要/URL 覆盖度、标题覆盖、整体短语、权威域名加分（wikipedia/stackoverflow/github/官方文档/edu 等）；广告/短视频/SEO 标题减分；丢弃覆盖率 <0.45 或分数过低的结果。
   - 去重（URL 规范化）与同域最多 3 条，摘要缺失降权；结果附带 `score`/`coverage`/`domain`。
   - 相关结果不足 2 条时自动补查其它引擎（失败/被拦不影响已得结果）。
4. **工具与自动联网接入**
   - `web_search` 工具：arg 可传关键词或整句，内部仍会提炼；输出显示**实际关键词**、引擎、过滤条数、标题/URL/摘要（360 有摘要）。
   - 新增 `web_fetch` 工具：抓取指定 http(s) 页面正文（去脚本/样式，≤4500 字符），用于核实摘要。
   - 自动联网 `webResearch`：使用 `isSearchable` 跳过本地任务/寒暄（如"整理这周的周报"不搜）；用 `searchWeb`；TRACE 显示真实关键词/引擎/过滤数/结果；**没找到相关结果时不再硬塞无关结果**，最终提示词明确"未找到可靠来源，不要编造"。
   - 最终回答提示词：摘要是网页摘要（可能过时/冲突），只采用与问题直接相关的；引用必须来自列出的 URL；不相关/不足要明说；禁止编造来源；网页仍是不可信数据。
   - 自动联网无结果时 trace 显示错误并提醒不要编造；`research:false` 时 4B 仍可按提示词用 `web_search`（关键词）。
5. **实测**
   - `帮我看一下为什么我用Python读取Excel总是报错应该怎么解决` → 关键词 `Python 读取 Excel 文件 报错 解决`，360 返回 CSDN 的 xlrd/xlsx 报错文章（带摘要），过滤 3 条；E2E（联网开）最终回答给出 xlrd 2.x 不支持 xlsx、降级 xlrd 或改用 openpyxl 的原因与来源链接；4B 还自主调用了 `web_search`（其参数也是关键词）。
   - `Alan Turing 是谁` → 关键词 `Alan Turing`，结果 edu/知乎（过滤 4 条无关/图片）；`best local LLM for coding 2026` → 相关文章；`今天上海天气`（recent）→ Google News RSS 相关新闻；`整理这周的周报` → 不触发联网。
   - 单元：`eval/web-query.test.mjs` 4 项、`eval/web-search.test.mjs` 2 项通过（关键词、过滤、域名多样性、isSearchable、fetchPage）。

### 限制

- 没有 Serper/Brave/Tavily 等搜索 API key，仍依赖免费网页抓取；360 可能限流/改版，解析失败会回退 DDG/Bing（它们可能被验证页拦截）。有 key 时在 `.secrets/serper_api_key.txt` 放入即可自动优先使用。
- 360 结果以中文内容农场/CSDN 较多；排序会优先权威域名，但无法完全消除 SEO 内容。
- 中文分词是启发式（去停用词 + 整段/二元组），不是真正分词器；生僻专有名词可能被拆开。
- Google News RSS 返回 `news.google.com` 跳转链接（引用有效但不是最终媒体 URL）。

## 二、更"如鱼得水"地使用本机

- **`system_info` 工具**（`machine-info.mjs`，缓存 60s）：Windows 版本、CPU/内存/GPU、固定磁盘可用空间、主屏分辨率、用户目录/桌面/下载、node/python 路径；`getMachineInfo` 失败时降级为 os 模块信息。日常/最终提示词新增"需要本机信息用 system_info，不要猜"；handleChat 最终系统提示注入本机环境摘要。
- **键鼠扩展**（`boethos-input.ps1` + `agent-tools.mjs`）：
  - `press_key` 支持组合键与更多单键：`Ctrl+A/C/V/X/Z/S/F/W/T/Y/P`、`Alt+Tab`、`Alt+F4`、`Ctrl+Shift+Esc`、Delete/Home/End/PageUp/PageDown/Space/F2/F4/F11/F12。脚本支持 `-DryRun` 做键名校验（测试不真实发键）。
  - 新增 `scroll` 工具（ACU 下可用，上下滚动当前窗口；前后截图）。
- **提示词**：web_search 关键词规则、web_fetch 核实、system_info、ACU 组合键/滚动、最终回答来源规则。

### 测试

```powershell
node --test eval/web-query.test.mjs eval/web-search.test.mjs eval/machine-info.test.mjs eval/input-keys.test.mjs eval/acu.test.mjs
```
