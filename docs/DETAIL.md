# 副驾（Sidekick）

![副驾面板：输入框上方的只读观察顾问](panel.png)

主会话的只读观察子代理：另起一个独立的 DSH 子代理，看一份机器生成的会话摘要并回答你的问题，不参与、也不打断主任务。

## 它做什么

- 首次提问时由 Host 按需启动一个独立的子代理，之后继续使用它；它不会自动运行。
- 唯一的工具是一份机器生成的会话摘要，包含目标、最近的对话、工具调用、报错、待办、改动过的文件和 token 用量。
- 其余工具全部移除：它不能读写文件、运行命令，也不能给主会话发消息。
- 它的完成通知不会回到主会话，也从不会向主会话注入任何内容，因此不会打断正在进行的任务，主会话的模型 token 消耗为零。
- 在输入框上方的「副驾」面板里对话：四个快捷按钮分别是「现在在做什么」「下一步建议」「有问题吗」「总体看法」，也可以自由提问；回答刻意保持简短。
- 同一个子代理也会出现在会话头部的内置子代理目录里，可以在那里把它当作独立对话打开。

## 限制

- 它只看得到那份有界摘要，看不到完整对话记录；摘要窗口之外的细节可能漏掉。
- 它只提供建议，不能执行任何操作。
- 回答会消耗 token，单独记在副驾子代理的用量里，不占用主会话的 token。
- 它在你第一次使用时才启动，不会自动运行。

## English

A read-only observer subagent: on first use the Host starts a separate DSH subagent that reads a machine-built digest of the session and answers your questions without joining or interrupting the work.

- It starts on demand on first use and is reused afterwards; it never starts automatically.
- Its only tool is the session digest: goal, recent turns, tool calls, errors, todos, touched files and token usage.
- Every other tool is removed, so it cannot read or write files, run commands, or message the main agent.
- Its completion notices never reach the main session, and it never injects anything into it, so the running task is undisturbed and the main conversation spends no model tokens.
- Use the Sidekick panel in the composer dock above the message input: the four quick actions are "What's happening", "What's next", "Any problems" and "Big picture"; free-form questions are allowed, and answers are kept deliberately short.
- The same subagent also appears in the built-in subagent catalog in the session header, where it can be opened as its own conversation.

Limitations: it sees only the bounded digest and can miss detail outside that window; it is advisory only and cannot act; its answers still cost tokens, billed to the sidekick subagent's own usage rather than the main conversation; it starts on first use, not automatically.
