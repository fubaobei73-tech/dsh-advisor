# dsh-sidekick · 副驾

[![release](https://img.shields.io/github/v/release/fubaobei73-tech/dsh-sidekick?label=release)](https://github.com/fubaobei73-tech/dsh-sidekick/releases)
[![license](https://img.shields.io/github/license/fubaobei73-tech/dsh-sidekick?label=license)](LICENSE)
[![topic: dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-4A8CA0)](https://github.com/topics/dsh-plugin)

**给你的 DSH 会话配一个只读观察员。** 它另起一个独立的子代理，盯着主会话的进展，用很短的时间给出有依据的回答：任务走到哪一步、有没有问题、下一步该干什么——同时不参与、不打断、不花主会话的 token。

[English](README.md) · 中文

![副驾面板：就在输入框上方，展开后是四个快捷提问加一个自由输入框](docs/panel.png)

*面板固定在输入框上方；展开后有四个快捷提问和自由输入框，状态、耗时与 token 都会显示。*

---

## 它解决什么问题

长任务跑到一半，你最想知道的往往是三件事：**现在到哪了、这个方向对不对、下一步干什么**。去问主代理会污染它的上下文、打断它的节奏；自己翻工具调用又太慢。

dsh-sidekick 把这件事拆出来：一段独立的子代理只读一份**机器生成的会话摘要**，回答完就结束，主会话完全不受影响。

## 特性

- **零干扰**：子代理的完成通知不会回到主会话，从不向主会话注入上下文，主会话的模型 token 消耗为 **0**。
- **只读**：子代理的工具被全量移除，只保留一个 `sidekick_brief`（返回摘要），并有守卫兜底；它不能读写文件、跑命令、给主代理发消息或再生子代理。
- **快而省**：摘要是有界的（目标、最近若干轮、工具调用、失败、待办、改动文件、用量），回答被约束成"一句话结论 + 最多三条要点"，默认 4 秒级返回。
- **两个入口**：输入框上方的「副驾」面板（快捷提问 + 自由提问），以及会话头部内置子代理目录里的独立对话。
- **原文可查**：每条回答带 `— 副驾 · 2.4s · 812 tok` 脚注，开销一目了然。
- **可调**：模型、推理强度、摘要预算、超时、额外放行的工具，都可以在 profile 里覆盖。

## 环境要求

- 一个带 Web GUI 的 DeepSeek Harness（Desktop 版或 `dsh web`）。
- 默认使用内置的进程内子代理后端（`@deepseek-ai/dsh-subagent-spawn-in-process`，提供者名 `spawn`）；插件行会随依赖自动激活。

## 安装

**方式一：Discover 标签页（自定义插件索引）**

1. 打开 **设置 → 插件 → Discover**，选 **Add index source**，填入：
   `https://cdn.jsdelivr.net/gh/fubaobei73-tech/dsh-sidekick@main/plugin-market/index.json`
2. 选择 **副驾** 并安装。

**方式二：插件管理（手动）**

1. 打开 **设置 → 插件**（Plugins），选择 **添加插件 / Add plugin**，指向本仓库目录。
2. 在插件列表里确认出现 **副驾** 一行并已启用。
3. 回到会话，输入框上方会出现「副驾」条。没有的话刷新一次页面。

**方式三：程序化安装**

在有 `plugin_manager` 工具的会话里，把仓库的绝对路径传给 `install_bundle`。安装会把本包加入 profile 依赖并登记为 bundle，重启后依然生效。

## 使用

### 面板

- 点「副驾」条展开；四个快捷按钮：**现在在做什么 / 下一步建议 / 有问题吗 / 总体看法**。
- 也可以自由输入，`Enter` 发送，`Shift+Enter` 换行。
- 面板状态按会话保存在页面内存里，切会话或重挂载不会丢。

### 斜杠命令

| 命令 | 作用 |
|---|---|
| `/sidekick <问题>` | 问副驾（留空 = 现状 + 下一步） |
| `/sidekick ask <问题>` | 同上，显式标记为问题，绝不会被当成子命令 |
| `/sidekick status` | 查看子代理是否已就位 |
| `/sidekick reset` | 丢弃当前观察子代理，下一个问题重新创建 |
| `/sidekick stop` | 关闭（释放子代理槽位） |

### 内置子代理目录

同一个子代理会出现在会话头部的子代理计数里，点开可以像独立会话一样继续对话（走 DSH 自带的子代理会话界面）。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `sidekick` 行的 `config` 即可（用户层配置在升级后仍保留）：

```yaml
- id: sidekick
  name: dsh-sidekick
  config:
    model: deepseek-chat        # 可选：换更便宜的模型
    reasoningEffort: low
    briefChars: 4500            # 摘要总字数上限
    briefEvents: 400            # 摘要扫描的尾部事件数
    answerTimeoutMs: 120000     # 等待回答的超时
    recentActions: 14           # 摘要里列出的最近工具调用数
    maxAnswerChars: 3000        # 回答长度上限
    extraTools: []              # 额外放行给副驾的工具名
    provider: spawn             # 子代理后端
    label: 'Sidekick 副驾'      # 内置目录里显示的名字
```

## 它是怎么工作的

```
┌─ 主会话（你的会话） ────────────────────────────────┐
│  /sidekick ask …            ← Client 面板/命令        │
│         │                                            │
│         ▼  commands.execute（Remote，不产生模型消息） │
│  Host 半边：确保子代理存在 → 发问题 → 等 turn/end      │
│         │                                            │
│         ├──► 子代理会话（只读观察员）                 │
│         │      · 工具：仅 sidekick_brief               │
│         │      · 系统提示：角色 + 回答契约            │
│         │      · 读：主会话有界摘要                   │
│         │      ◄── 一句话结论 + ≤3 条要点              │
│         ▼                                            │
│  命令结果文本（含耗时/token 脚注）→ Client 面板渲染     │
└──────────────────────────────────────────────────────┘
```

- **Host 半边**（`index.js`）：在第一次提问时用 `subagents.startActivation` 以 `delivery: 'caller'` 创建子代理（没有回传通知）；在 `agent/created` 里给**这个**子代理注册提示词段、唯一工具、工具限制与守卫；之后每次提问通过 `followup` 或冷恢复 `sendMessage` 续用同一个子代理会话；用 `session/event` 监听子代理的 `turn/end` 拿到回答。
- **Client 半边**（`client.js`）：一个无构建步骤的普通浏览器 bundle，向 `conversation.input.dock` 注册面板，通过 `ctx.remote.commands.execute()` 调用 Host 命令，把返回文本拆成正文与脚注。
- **摘要**（`sidekick_brief` 工具）：纯确定性代码从主会话日志抽取——目标、最近用户/助手消息、最近工具调用与失败、待办列表、改动文件、重复调用（疑似死循环）、最后 turn 结束原因、用量。

主会话日志里只会留下两类 **log-only**（不进模型上下文）的记录：命令的 `command/run`/`command/done`，以及子代理目录的 `subagent/catalog`。

## 已知限制

- 每次提问约 5–15k token，记在副驾自己的用量上（首个问题最高，因为继承了主会话的系统提示词）。
- 它只看得到有界摘要，窗口之外的细节会漏；它不是调试器，也不读完整对话。
- 只给建议，不能替你执行任何操作。
- 首次使用时才启动，不会为每个会话自动运行。
- 依赖内置子代理后端；纯 CLI/无 Web GUI 的部署没有面板。

## 开发

- 无构建步骤、无运行时依赖：`index.js` 是 ESM Host 插件，`client.js` 是 `window.__ModuleLoader__.load({ id, factory })` 形式的手写浏览器 bundle（只 `require('react')`）。
- **`client.js` 的 `id` 必须等于 `package.json` 的 `name`**，否则页面不会挂载它。
- 改代码后：重载插件行（禁用再启用）让 Host 重新加载；Client 侧会随模块图更新重新挂载。
- 语法检查：`node --check index.js`、`node --check client.js`。

```
index.js          Host 半边：子代理生命周期、摘要、/sidekick 命令
client.js         Client 半边：输入框上方面板
cordis.patch.yml  插件行
locale/*.json     插件管理里的名称/描述
docs/DETAIL.md    插件详情页
icon.svg          图标
```

## 卸载

插件管理里移除 **副驾**，或 `remove_bundle` 目标 `dsh-sidekick`；本包不写任何持久状态，会话里遗留的副驾子会话可以随会话一起归档。

## 许可证

[MIT](LICENSE)。图标为本项目原创。
