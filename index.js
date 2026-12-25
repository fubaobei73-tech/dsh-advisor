/**
 * dsh-sidekick — Host half.
 *
 * Starts one read-only observer subagent ("sidekick") per main session, on first use, and
 * answers questions about that session through a `/sidekick` slash command. The child agent:
 *
 * - is a managed, continuable local subagent created with `delivery: 'caller'`, so no completion
 *   notice is ever delivered into the main session and the main conversation spends zero tokens;
 * - receives exactly one tool, `sidekick_brief`, which returns a bounded, machine-built digest of
 *   the main session log (goal, recent turns, tool calls, failures, todos, touched files, usage);
 * - has every global tool denied and a hard guard installed, so it cannot read or write files,
 *   run commands, spawn anything, or message the main agent;
 * - gets its own prompt section describing the answer contract.
 *
 * The plugin never touches the main conversation: no prompt sections, no tool registrations, no
 * inbox injection, no request interception. The only durable trace in the main session is the
 * log-only `command/run`/`command/done` pair and the log-only `subagent/catalog` fact.
 */

import { randomUUID } from 'node:crypto'

export const name = 'sidekick'
export const inject = ['commands', 'subagents', 'agents', 'tools']

/**
 * Name of the single tool installed into the observer child. A shared constant keeps the tool
 * registration, the restriction guard, and the prompt section aligned.
 */
const BRIEF_TOOL = 'sidekick_brief'

/** Reserved command verbs; anything else after the command name is treated as a question. */
const VERB_STATUS = 'status'
const VERB_RESET = 'reset'
const VERB_STOP = 'stop'
const VERB_BRIEF = 'brief'
const VERB_ASK = 'ask'

/** Defaults for every tunable. A configuration layer may replace any of them in `cordis.patch.yml`. */
const DEFAULTS = {
  /** Registered subagent provider name; the shipped in-process spawn backend is `spawn`. */
  provider: 'spawn',
  /** Optional child model route overrides. Empty strings mean "inherit the parent route". */
  model: '',
  reasoningEffort: '',
  /** Display label recorded in the parent's subagent catalog. */
  label: 'Sidekick \u526f\u9a7e',
  /** Hard cap on answer characters returned to the UI. */
  maxAnswerChars: 3000,
  /** Hard cap on the whole digest handed to the child, in characters. */
  briefChars: 4500,
  /** Number of trailing session events the digest scans. */
  briefEvents: 400,
  /** Recent tool calls listed in the digest. */
  recentActions: 14,
  /** How long to wait for the child's answer before returning an error. */
  answerTimeoutMs: 120000,
  /** Extra tool names the child may keep, on top of `sidekick_brief`. */
  extraTools: [],
}

/**
 * Normalize the raw plugin configuration. DSH accepts the row's `config` as plain YAML, so every
 * field is parsed defensively: an unusable value falls back to its default instead of failing
 * activation of the whole plugin.
 * @param {unknown} raw - the `config` object from the loader row.
 * @returns {typeof DEFAULTS} a complete, validated configuration.
 */
function readSettings(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const settings = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = input[key]
    if (value === undefined || value === null) continue
    const fallback = DEFAULTS[key]
    if (typeof fallback === 'number') {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) settings[key] = value
      continue
    }
    if (typeof fallback === 'string') {
      if (typeof value === 'string') settings[key] = value
      continue
    }
    if (Array.isArray(fallback) && Array.isArray(value)) {
      settings[key] = value.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
    }
  }
  if (settings.provider.trim() === '') settings.provider = DEFAULTS.provider
  settings.extraTools = settings.extraTools.filter((tool) => tool !== BRIEF_TOOL)
  return settings
}

// ---------------------------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------------------------

/**
 * Flatten a content-block array to its text. Reasoning, tool calls, and attachments are ignored.
 * @param {unknown} blocks - message content.
 * @returns {string} joined trimmed text, or an empty string.
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Collapse whitespace and cap a value for one-line display.
 * @param {unknown} value - any value; non-strings are stringified.
 * @param {number} max - maximum output length, ellipsis included.
 * @returns {string} the clipped single-line text.
 */
function clip(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}\u2026` : flat
}

/**
 * Parse a tool-call argument string, tolerating the streaming partials a crashed call may leave.
 * @param {unknown} raw - the raw JSON argument text.
 * @returns {unknown} the parsed value, or undefined.
 */
function parseArguments(raw) {
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * Render one tool-call argument object as a compact hint of what the call was about.
 * @param {string} name - tool name.
 * @param {unknown} args - parsed arguments.
 * @returns {string} a short, single-line hint.
 */
function describeCall(name, args) {
  const record = args !== null && typeof args === 'object' ? args : {}
  const candidates = [
    record.command, record.path, record.file_path, record.filePath, record.query, record.pattern,
    record.url, record.todos, record.prompt, record.description, record.name, record.task,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return clip(candidate, 110)
    if (Array.isArray(candidate) && candidate.length > 0) {
      const first = candidate.find((entry) => entry !== null && typeof entry === 'object')
      if (first !== undefined) return clip(`${candidate.length}\u9879`, 40)
    }
  }
  const keys = Object.keys(record)
  if (keys.length === 0) return ''
  return clip(keys.join(','), 60)
}

/**
 * Collect file paths a tool call touched.
 * @param {string} name - tool name.
 * @param {unknown} args - parsed arguments.
 * @returns {string[]} absolute-or-relative paths mentioned by the call.
 */
function touchedPaths(name, args) {
  const record = args !== null && typeof args === 'object' ? args : {}
  const paths = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '' && !paths.includes(value)) paths.push(value)
  }
  push(record.path)
  push(record.file_path)
  push(record.filePath)
  if (Array.isArray(record.edits)) {
    for (const edit of record.edits) if (edit !== null && typeof edit === 'object') push(edit.path)
  }
  if (Array.isArray(record.files)) for (const file of record.files) push(file)
  if (name === 'apply_patch' && typeof record.input === 'string') {
    for (const match of record.input.matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+)/g)) push(match[1].trim())
  }
  return paths
}

/**
 * Sum token usage across the assistant messages in the digest window.
 * @param {object|undefined} usage - one TokenUsage record.
 * @param {{ input: number, output: number, total: number }} acc - accumulator.
 * @returns {void}
 */
function addUsage(usage, acc) {
  if (usage === null || typeof usage !== 'object') return
  const input = Number(usage.inputTokens) || 0
  const output = Number(usage.outputTokens) || 0
  acc.input += input
  acc.output += output
  acc.total += Number(usage.totalTokens) || input + output
}

/**
 * Format a token count compactly.
 * @param {number} value - token count.
 * @returns {string} `812`, `12.3k`, or `1.2M`.
 */
function formatTokens(value) {
  const count = Number(value) || 0
  if (count >= 1000000) return `${(count / 1000000).toFixed(1)}M`
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

/**
 * Format a duration compactly.
 * @param {number} ms - milliseconds.
 * @returns {string} `12s`, `3m 4s`, or `1h 12m`.
 */
function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * Build a user-role message the way first-party plugins do (`createUserMessage` is not importable
 * from a profile-installed bundle, and identity is simply a fresh UUID).
 * @param {string} text - prompt text.
 * @returns {object} one frozen-shaped user message.
 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * Render a failure for a user-facing command result.
 * @param {unknown} error - thrown value.
 * @returns {string} a single line.
 */
function errorText(error) {
  if (error instanceof Error) return clip(error.message || error.name, 300)
  return clip(String(error), 300)
}

// ---------------------------------------------------------------------------------------------
// The digest
// ---------------------------------------------------------------------------------------------

/**
 * Build the bounded digest of the main session that the observer child reads instead of the
 * transcript. Deterministic, synchronous, and cheap: it scans one trailing window plus the head of
 * the log for the original goal.
 * @param {object} services - `{ ctx, settings }` host handles.
 * @param {object} session - the main session.
 * @param {object} parentAgent - the live main agent.
 * @param {object|undefined} turnBoundary - `ctx.agents.turnBoundaryOf(session)` result.
 * @returns {string} the digest text.
 */
function buildDigest(services, session, parentAgent, turnBoundary) {
  const { ctx, settings } = services
  const seqEnd = Number(session.seq) || 0
  const windowStart = Math.max(0, seqEnd - settings.briefEvents)
  let events = []
  try {
    events = session.snapshotEvents(windowStart, seqEnd)
  } catch {
    events = []
  }

  const result = {
    goal: '',
    lastUser: '',
    users: [],
    assistants: [],
    calls: [],
    errors: [],
    paths: [],
    todos: null,
    lastTurnEnd: undefined,
    usage: { input: 0, output: 0, total: 0 },
    latestEventTime: 0,
    repeats: [],
  }

  try {
    const head = session.snapshotEvents(0, Math.min(seqEnd, 200))
    for (const event of head) {
      if (event.type !== 'user/message') continue
      const text = textOf(event.data?.content)
      if (text !== '') {
        result.goal = text
        break
      }
    }
  } catch {
    result.goal = ''
  }

  const callsById = new Map()
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue
    result.latestEventTime = Number(event.time) || result.latestEventTime
    switch (event.type) {
      case 'user/message': {
        const text = textOf(event.data?.content)
        if (text !== '') result.users.push(text)
        break
      }
      case 'assistant/message': {
        const text = textOf(event.data?.message?.content)
        if (text !== '') result.assistants.push(text)
        addUsage(event.data?.usage, result.usage)
        break
      }
      case 'tool/call': {
        const toolName = typeof event.data?.name === 'string' ? event.data.name : '?'
        const args = parseArguments(event.data?.arguments)
        const call = { name: toolName, hint: describeCall(toolName, args), failed: false, detail: '' }
        result.calls.push(call)
        if (event.data?.callId !== undefined) callsById.set(event.data.callId, call)
        for (const path of touchedPaths(toolName, args)) {
          if (!result.paths.includes(path)) result.paths.push(path)
        }
        break
      }
      case 'tool/result': {
        const call = callsById.get(event.data?.message?.toolCallId)
        const failed = event.data?.message?.isError === true || event.data?.error !== undefined
        if (failed) {
          const info = event.data?.error
          const detail = info !== null && typeof info === 'object'
            ? clip([info.name, info.code, info.reason].filter((part) => typeof part === 'string' && part !== '').join(' / '), 120)
            : clip(textOf(event.data?.message?.content), 120)
          if (call !== undefined) {
            call.failed = true
            call.detail = detail
          }
          result.errors.push({ name: call?.name ?? 'tool', detail: detail || '(no detail)' })
        }
        break
      }
      case 'todo/write': {
        if (Array.isArray(event.data?.todos)) result.todos = event.data.todos
        break
      }
      case 'turn/end': {
        result.lastTurnEnd = event.data?.reason
        break
      }
      default:
        break
    }
  }

  result.lastUser = result.users.length > 0 ? result.users[result.users.length - 1] : ''
  const lastAssistant = result.assistants.length > 0 ? result.assistants[result.assistants.length - 1] : ''

  // Repeated identical calls are the cheapest reliable signal of a loop or a stuck retry.
  const signatures = new Map()
  for (const call of result.calls.slice(-12)) {
    const signature = `${call.name}::${call.hint}`
    signatures.set(signature, (signatures.get(signature) ?? 0) + 1)
  }
  for (const [signature, count] of signatures) {
    if (count >= 3) result.repeats.push(`${signature.split('::')[0]} \u00d7${count}`)
  }

  const turn = turnBoundary ?? { lastTurn: 0, lastStepBoundary: null }
  const header = session.header ?? {}
  const status = typeof parentAgent?.status === 'string' ? parentAgent.status : 'unknown'
  const startedAt = Number(header.createdAt) || 0
  const age = startedAt > 0 ? formatDuration(Date.now() - startedAt) : 'unknown'
  const stepText = turn.lastStepBoundary !== null && turn.lastStepBoundary !== undefined
    ? `${turn.lastStepBoundary.kind}@${turn.lastStepBoundary.seq}`
    : 'none'

  const lines = []
  lines.push('[MAIN SESSION DIGEST] you are observing this session, not participating in it.')
  lines.push(`session=${String(session.id ?? '').slice(0, 8)} preset=${clip(header.agentPreset ?? 'default', 40)} status=${status} turn=${turn.lastTurn ?? 0} lastStep=${stepText} age=${age}`)
  const cwd = typeof header.cwd === 'string' ? header.cwd : ''
  if (cwd !== '') lines.push(`cwd=${cwd}`)
  lines.push('')
  lines.push(`GOAL (first user message): ${clip(result.goal, 500) || '(none yet)'}`)
  if (result.lastUser !== '') lines.push(`LAST USER MESSAGE: ${clip(result.lastUser, 400)}`)
  lines.push(`LAST ASSISTANT MESSAGE: ${clip(lastAssistant, 700) || '(no assistant message yet)'}`)

  if (result.lastTurnEnd !== undefined && result.lastTurnEnd !== null) {
    const kind = typeof result.lastTurnEnd === 'object' ? result.lastTurnEnd.kind : String(result.lastTurnEnd)
    const detail = kind === 'error' && typeof result.lastTurnEnd.error === 'object'
      ? `: ${clip(result.lastTurnEnd.error?.message ?? '', 160)}`
      : kind === 'aborted' && typeof result.lastTurnEnd.reason === 'object'
        ? `: ${clip(result.lastTurnEnd.reason?.kind ?? '', 60)}`
        : ''
    lines.push(`LAST TURN CLOSED AS: ${kind}${detail}`)
  }

  if (result.calls.length > 0) {
    lines.push('')
    lines.push(`RECENT TOOL CALLS (last ${Math.min(result.calls.length, settings.recentActions)}, oldest first):`)
    const shown = result.calls.slice(-settings.recentActions)
    for (const call of shown) {
      const outcome = call.failed ? ` \u2192 ERROR ${call.detail}` : ' \u2192 ok'
      lines.push(`- ${call.name} ${call.hint}${outcome}`)
    }
  }

  if (result.errors.length > 0) {
    lines.push('')
    lines.push(`FAILED TOOL RESULTS (last ${Math.min(result.errors.length, 6)}):`)
    for (const failure of result.errors.slice(-6)) lines.push(`- ${failure.name}: ${failure.detail}`)
  }

  if (Array.isArray(result.todos) && result.todos.length > 0) {
    lines.push('')
    lines.push('TODO LIST (last write):')
    for (const todo of result.todos.slice(0, 12)) {
      const status = typeof todo?.status === 'string' ? todo.status : '?'
      lines.push(`- [${status}] ${clip(todo?.content ?? '', 100)}`)
    }
  }

  if (result.paths.length > 0) {
    lines.push('')
    lines.push(`FILES TOUCHED (${result.paths.length}):`)
    for (const path of result.paths.slice(-12)) lines.push(`- ${clip(path, 140)}`)
  }

  if (result.repeats.length > 0) {
    lines.push('')
    lines.push(`REPEATED IDENTICAL CALLS (possible loop): ${result.repeats.join('; ')}`)
  }

  let pressure = ''
  try {
    const meter = ctx.get('tokenMeter')
    const reading = meter?.contextPressure?.(session)
    if (reading !== undefined && reading !== null && Number.isFinite(Number(reading.pressureTokens))) {
      pressure = ` pressure=${formatTokens(reading.pressureTokens)}/${formatTokens(reading.contextWindow ?? 0)}`
    }
  } catch {
    pressure = ''
  }
  lines.push('')
  lines.push(`USAGE IN WINDOW: in=${formatTokens(result.usage.input)} out=${formatTokens(result.usage.output)} total=${formatTokens(result.usage.total)}${pressure}`)
  if (result.latestEventTime > 0) {
    lines.push(`LAST ACTIVITY: ${formatDuration(Date.now() - result.latestEventTime)} ago`)
  }
  lines.push('[END DIGEST]')

  const text = lines.join('\n')
  return text.length > settings.briefChars ? `${text.slice(0, settings.briefChars)}\n[\u2026digest truncated]` : text
}

// ---------------------------------------------------------------------------------------------
// Planner prompt
// ---------------------------------------------------------------------------------------------

/**
 * The prompt section installed on the observer child only. It states the role, the single allowed
 * tool, the answer contract, and the hard prohibitions.
 * @param {object} settings - resolved configuration.
 * @returns {string} the section text.
 */
function rolePrompt(settings) {
  return [
    '# Role: DSH Sidekick — read-only observer',
    '',
    'You are a separate, read-only observer of the main DSH session. You never perform work for it.',
    '',
    '## What you can see',
    `- You cannot see the main conversation. Call the \`${BRIEF_TOOL}\` tool to get a bounded, machine-built digest of the main session: goal, recent turns, tool calls, failures, todo list, touched files, token usage.`,
    `- Call \`${BRIEF_TOOL}\` once before every answer; it is cheap and always current. Never call it twice for one question.`,
    '- You have no other tools. You cannot read or write files, run commands, delegate, or message the main agent. Do not claim or attempt any of that.',
    '',
    '## What the user wants from you',
    'Short, concrete, decision-useful answers about: where the work actually stands, whether something looks wrong (failed tools, loops, contradictions, missing verification, risky actions), what to do next, and occasionally whether the overall direction is sound.',
    '',
    '## Answer contract',
    '- Start with one verdict line: the single most useful sentence.',
    '- Then at most three short bullets, in the language of the question, labelled as needed: current state, risk, next action.',
    '- Prefer concrete nouns from the digest (file paths, tool names, error codes, turn numbers). Never give generic advice that would fit any project.',
    '- Recommend at most 3 next actions, highest value first, each one concrete enough to act on immediately.',
    '- Never invent progress, never restate the digest, never claim you ran or checked anything.',
    '- If the digest does not contain what the question needs, say in one line what is missing instead of guessing.',
    `- Keep the whole answer under ${Math.max(60, Math.round(settings.maxAnswerChars / 16))} words unless the user explicitly asks for detail.`,
    '- Answer in the language of the question. If the question is Chinese, answer in Chinese.',
    '',
    '## Style',
    'Direct, calm, no flattery, no preamble, no closing offer to help further.',
  ].join('\n')
}

/**
 * The initial task of a freshly created observer child: it carries the user's first question.
 * @param {string} question - the user's question.
 * @returns {string} the activation prompt.
 */
function activationPrompt(question) {
  return [
    'You have just been started as the sidekick for this session.',
    `Call \`${BRIEF_TOOL}\` once, then answer this question from the user following your answer contract:`,
    '',
    question,
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------------------------

/**
 * Host entry point.
 * @param {object} ctx - the plugin context.
 * @param {unknown} rawConfig - the loader row's `config`.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const settings = readSettings(rawConfig)
  const services = { ctx, settings }

  /** parentSessionId -> { childId, activation, provider } */
  const children = new Map()
  /** childSessionId -> { parentId, session } */
  const briefSources = new Map()
  /** childSessionId -> the per-child effect disposer */
  const childDisposers = new Map()
  /** plugin-scoped cancellation for child creation, independent of any one caller */
  const lifecycle = new AbortController()

  /**
   * Tear down one observer child and forget it.
   * @param {string} parentId - the main session id that owns the child.
   * @param {boolean} forgetOnly - keep the child alive but drop our bookkeeping.
   * @returns {Promise<void>} resolves after the activation is disposed.
   */
  async function dropChild(parentId, forgetOnly = false) {
    const state = children.get(parentId)
    if (state === undefined) return
    children.delete(parentId)
    briefSources.delete(state.childId)
    const dispose = childDisposers.get(state.childId)
    if (dispose !== undefined) {
      childDisposers.delete(state.childId)
      try {
        dispose()
      } catch {
        // The child context may already be unwound; nothing left to release.
      }
    }
    if (forgetOnly) return
    try {
      await state.activation?.dispose?.()
    } catch {
      // A failed cleanup must not break the command that asked for the reset.
    }
  }

  /**
   * Compose the observer child the moment its agent is created, before its first step. This is the
   * documented per-agent extension point: everything registered on `agent.ctx` is removed with the
   * agent.
   * @param {object} agent - the freshly created child agent.
   * @param {string} parentId - the main session id that owns it.
   * @returns {void}
   */
  function composeChild(agent, parentId) {
    const source = briefSources.get(agent.id) ?? { parentId, session: undefined }
    briefSources.set(agent.id, source)

    const briefTool = {
      name: BRIEF_TOOL,
      description: `Return a compact, machine-built digest of the main session this sidekick observes (goal, recent turns, tool calls and failures, todo list, touched files, token usage). Call it once before answering, and again only if the user asks about something that changed meanwhile.`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          properties: {
            brief: { type: 'string' },
            unavailable: { type: 'boolean' },
          },
          required: ['brief'],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: typeof value?.brief === 'string' && value.brief !== ''
            ? value.brief
            : 'The main session digest is currently unavailable.',
        }],
      },
      execute: () => {
        const current = briefSources.get(agent.id)
        const session = current?.session
        const parent = current?.parentId !== undefined ? ctx.agents.get(current.parentId) : undefined
        if (session === undefined || session === null) {
          return Promise.resolve({
            brief: 'The main session is not attached to this sidekick right now, so no digest is available. Answer only from your earlier conversation, and say that the live state is unavailable.',
            unavailable: true,
          })
        }
        let turnBoundary
        try {
          turnBoundary = ctx.agents.turnBoundaryOf(session)
        } catch {
          turnBoundary = undefined
        }
        return Promise.resolve({
          brief: buildDigest({ ctx, settings }, session, parent, turnBoundary),
        })
      },
    }

    const disposeEffect = agent.ctx.effect(() => {
      const disposers = []
      const keep = new Set([BRIEF_TOOL, ...settings.extraTools])
      try {
        disposers.push(agent.ctx.systemPrompt.section({
          name: 'sidekick:role',
          order: 1000,
          text: rolePrompt(settings),
        }))
      } catch (error) {
        ctx.logger?.warn?.(`sidekick: could not install the observer prompt section: ${errorText(error)}`)
      }
      try {
        disposers.push(agent.ctx.tools.register(briefTool))
      } catch (error) {
        ctx.logger?.warn?.(`sidekick: could not register ${BRIEF_TOOL}: ${errorText(error)}`)
      }
      try {
        const deny = ctx.tools.definitions()
          .map((definition) => definition.name)
          .filter((toolName) => typeof toolName === 'string' && !keep.has(toolName))
        if (deny.length > 0) disposers.push(agent.ctx.tools.restrict({ deny }))
      } catch (error) {
        ctx.logger?.warn?.(`sidekick: could not restrict the observer tool set: ${errorText(error)}`)
      }
      try {
        disposers.push(agent.ctx.tools.guard((execution) => (
          keep.has(execution.name)
            ? undefined
            : { reason: `The sidekick is read-only: only ${BRIEF_TOOL} is available in this agent.` }
        )))
      } catch (error) {
        ctx.logger?.warn?.(`sidekick: could not install the observer tool guard: ${errorText(error)}`)
      }
      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // Individual teardown failures must not stop the rest.
          }
        }
      }
    })
    childDisposers.set(agent.id, disposeEffect)
  }

  ctx.on('agent/created', ({ agent }) => {
    const parentId = briefSources.get(agent.id)?.parentId
    if (parentId === undefined) return
    try {
      composeChild(agent, parentId)
    } catch (error) {
      ctx.logger?.warn?.(`sidekick: observer composition failed: ${errorText(error)}`)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = childDisposers.get(agent.id)
    if (dispose !== undefined) {
      childDisposers.delete(agent.id)
      try {
        dispose()
      } catch {
        // Already unwound with the agent context.
      }
    }
    const state = children.get(agent.id)
    if (state !== undefined) {
      // The main session is being torn down; release its observer without touching the log.
      children.delete(agent.id)
      briefSources.delete(state.childId)
      Promise.resolve(state.activation?.dispose?.()).catch(() => {})
    }
  })

  /**
   * Resolve a registered provider: the configured name first, then the two shipped local backends.
   * @returns {string|undefined} a registered provider name.
   */
  function resolveProvider() {
    const preferred = [settings.provider, 'spawn', 'fork']
    for (const candidate of preferred) {
      if (typeof candidate === 'string' && candidate !== '' && ctx.subagents.getProvider(candidate) !== undefined) return candidate
    }
    return undefined
  }

  /**
   * Start the observer child with the user's first question as its activation prompt.
   * The subagent runtime disposes a local child once its run settles, so this runs once per
   * observer; every later question continues the durable child session instead.
   * @param {object} parentAgent - the live main agent.
   * @param {string} childId - the identity reserved for the child before creation.
   * @param {string} question - the question that becomes the activation prompt.
   * @returns {Promise<{ activation: object, provider: string }>} the managed activation.
   */
  async function startChild(parentAgent, childId, question) {
    const provider = resolveProvider()
    if (provider === undefined) throw new Error('没有可用的子代理后端（需要 @deepseek-ai/dsh-subagent-spawn-in-process）')

    const agentOptions = {}
    if (settings.model.trim() !== '') {
      agentOptions.model = settings.model.trim()
      // A model override needs a provider route; reuse the main session's route, which is also
      // the route the child would inherit anyway.
      try {
        const selection = parentAgent.model?.current?.()
        if (typeof selection?.provider === 'string') agentOptions.provider = selection.provider
      } catch {
        // Without a resolvable provider the loop reports the route failure to the caller.
      }
    }
    if (settings.reasoningEffort.trim() !== '') agentOptions.reasoningEffort = settings.reasoningEffort.trim()

    // Agent names are permanent within one creator's catalog, and a reset starts a second
    // observer, so a fixed name collides on the second attempt. Try the friendly name first,
    // then a unique one, then let the manager assign `agent-N`.
    const names = ['sidekick', `sidekick-${randomUUID().slice(0, 4)}`, undefined]
    let activation
    let lastError
    for (const name of names) {
      try {
        activation = await ctx.subagents.startActivation({
          provider,
          childId,
          label: settings.label,
          ...name === undefined ? {} : { name },
          prompt: [{ type: 'text', text: activationPrompt(question) }],
          parent: parentAgent,
          agentOptions,
          // The observer itself sits at depth 1; allow it and nothing below it (no delegation).
          maxDepth: 1,
          signal: lifecycle.signal,
          delivery: 'caller',
        })
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        if (!/DUPLICATE_AGENT_NAME|name/i.test(errorText(error))) break
      }
    }
    if (activation === undefined) throw lastError ?? new Error('子代理启动失败')
    return { activation, provider }
  }

  /**
   * Watch one child session for the answer of the turn that is about to start. Delivery is
   * live-only, so the caller must make sure no earlier turn is still running before subscribing.
   * @param {string} childId - the observer session id.
   * @param {AbortSignal} signal - caller cancellation.
   * @returns {{ promise: Promise<object>, cancel: (reason?: string) => void }} the waiter.
   */
  function createReplyWaiter(childId, signal) {
    const outcome = { text: '', usage: undefined, turnEnd: undefined }
    let settled = false
    let resolvePromise
    let rejectPromise
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    // A cancelled/aborted/timed-out waiter may never be awaited (e.g. when startChild
    // fails and createChildAndAsk rethrows the original error). Attach a no-op handler
    // so the rejection cannot surface as an unhandled rejection and take down the host.
    void promise.catch(() => {})
    const cleanup = () => {
      try {
        off()
      } catch {
        // The session registry may already be unwound.
      }
      clearTimeout(timer)
      try {
        signal.removeEventListener('abort', onAbort)
      } catch {
        // A foreign AbortSignal implementation without listener support.
      }
    }
    const settle = () => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(outcome)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    }
    const off = ctx.on('session/event', (session, event) => {
      if (String(session?.id ?? '') !== String(childId)) return
      if (event?.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content)
        if (text !== '') {
          outcome.text = text
          outcome.usage = event.data?.usage
        }
        return
      }
      if (event?.type === 'turn/end') {
        outcome.turnEnd = event.data?.reason
        settle()
      }
    })
    const onAbort = () => fail(new Error('已取消'))
    const timer = setTimeout(
      () => fail(new Error(`等待副驾回答超时（${Math.round(settings.answerTimeoutMs / 1000)} 秒）`)),
      settings.answerTimeoutMs,
    )
    if (typeof timer.unref === 'function') timer.unref()
    if (signal.aborted) {
      fail(new Error('已取消'))
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    return { promise, cancel: (reason = '副驾请求已取消') => fail(new Error(reason)) }
  }

  /**
   * Wait for a child that is still running an earlier question.
   * @param {object} live - the live child agent.
   * @param {AbortSignal} signal - caller cancellation.
   * @returns {Promise<void>} resolves when the child is idle.
   */
  function waitIdle(live, signal) {
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        try {
          off()
        } catch {
          // Registry gone during teardown.
        }
        clearTimeout(timer)
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {
          // Ignore a foreign signal implementation.
        }
      }
      const finish = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const off = ctx.on('agent/status', (payload) => {
        if (payload?.agent?.id !== live.id) return
        if (payload.status === 'idle') finish()
      })
      const onAbort = () => fail(new Error('已取消'))
      const timer = setTimeout(() => {
        const error = new Error('副驾上一个问题仍在进行，请稍后再问。')
        error.timeout = true
        fail(error)
      }, settings.answerTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      if (signal.aborted) {
        fail(new Error('已取消'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (live.status === 'idle') finish()
    })
  }

  /**
   * Ask the existing observer child a follow-up question.
   * @param {object} parentAgent - the live main agent.
   * @param {object} state - the tracked observer state.
   * @param {string} question - the question.
   * @param {AbortSignal} signal - caller cancellation.
   * @returns {Promise<object>} the waiter outcome.
   */
  async function continueChild(parentAgent, state, question, signal) {
    const childId = state.childId
    const source = briefSources.get(childId)
    if (source !== undefined) source.session = parentAgent.session
    const live = ctx.agents.get(childId)
    if (live !== undefined && live.status === 'running') await waitIdle(live, signal)
    const waiter = createReplyWaiter(childId, signal)
    try {
      const current = ctx.agents.get(childId)
      if (current !== undefined) {
        current.followup(userMessage(question))
      } else {
        // The runtime disposes a local child after each run, so continue its durable session.
        await ctx.subagents.sendMessage(parentAgent, childId, [{ type: 'text', text: question }], { signal })
      }
    } catch (error) {
      waiter.cancel()
      const failure = new Error(`无法继续此前的副驾子会话：${errorText(error)}`)
      failure.resumeFailure = true
      throw failure
    }
    return waiter.promise
  }

  /**
   * Create the observer child and ask the first question.
   * @param {object} parentAgent - the live main agent.
   * @param {string} question - the question.
   * @param {AbortSignal} signal - caller cancellation.
   * @returns {Promise<object>} the waiter outcome.
   */
  async function createChildAndAsk(parentAgent, question, signal) {
    const childId = randomUUID()
    briefSources.set(childId, { parentId: parentAgent.id, session: parentAgent.session })
    const waiter = createReplyWaiter(childId, signal)
    let started
    try {
      started = await startChild(parentAgent, childId, question)
    } catch (error) {
      waiter.cancel()
      briefSources.delete(childId)
      throw error
    }
    children.set(parentAgent.id, { childId, activation: started.activation, provider: started.provider })
    return waiter.promise
  }

  /**
   * Ask the observer one question and wait for its answer.
   * @param {object} invocation - the command invocation.
   * @param {string} question - the user's question.
   * @returns {Promise<{ kind: 'success', text: string } | { kind: 'error', text: string }>} the command result.
   */
  async function ask(invocation, question) {
    const parentAgent = invocation.agent
    if (parentAgent === undefined) return { kind: 'error', text: '副驾需要绑定一个会话才能工作。' }
    const signal = invocation.signal ?? new AbortController().signal
    const startedAt = Date.now()

    let outcome
    const existing = children.get(parentAgent.id)
    if (existing !== undefined) {
      try {
        outcome = await continueChild(parentAgent, existing, question, signal)
      } catch (error) {
        if (error?.resumeFailure !== true) throw error
        ctx.logger?.warn?.(`sidekick: ${errorText(error)}`)
        await dropChild(parentAgent.id)
      }
    }
    if (outcome === undefined) outcome = await createChildAndAsk(parentAgent, question, signal)

    if (typeof outcome.text !== 'string' || outcome.text === '') {
      const reason = outcome.turnEnd !== null && typeof outcome.turnEnd === 'object' ? outcome.turnEnd.kind : undefined
      return {
        kind: 'error',
        text: reason === 'error'
          ? '副驾本轮请求失败（模型或工具报错），请稍后重试。'
          : '副驾没有给出回答（可能是子代理运行失败，或模型返回了空内容）。',
      }
    }
    const elapsed = formatDuration(Date.now() - startedAt)
    const usage = outcome.usage
    const tokens = usage !== null && typeof usage === 'object'
      ? Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
      : 0
    const body = outcome.text.length > settings.maxAnswerChars
      ? `${outcome.text.slice(0, settings.maxAnswerChars)}\u2026`
      : outcome.text
    const footer = `\u2014 \u526f\u9a7e \u00b7 ${elapsed}${tokens > 0 ? ` \u00b7 ${formatTokens(tokens)} tok` : ''}`
    return { kind: 'success', text: `${body}\n\n${footer}` }
  }

  /**
   * One-line status for the command and for the panel's diagnostics.
   * @param {object} invocation - the command invocation.
   * @returns {string} a short status line.
   */
  function statusLine(invocation) {
    const parentId = invocation.agent?.id
    const state = parentId !== undefined ? children.get(parentId) : undefined
    if (state === undefined) return '副驾尚未启动。第一次提问时会创建只读观察子代理。'
    const child = ctx.agents.get(state.childId)
    const status = child?.status ?? '离线'
    return `副驾已就位（${status}）· 子会话 ${String(state.childId).slice(0, 8)} · 提供者 ${state.provider} · 只读`
  }

  /**
   * The `/sidekick` command handler.
   * @param {object} invocation - `{ agent, rawInput, signal, attachments }`.
   * @returns {Promise<object>} a normalized command result.
   */
  async function handler(invocation) {
    const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const lower = raw.toLowerCase()
    let verb = ''
    let question = raw
    if ([VERB_BRIEF, VERB_STATUS, VERB_RESET, VERB_STOP].includes(lower)) {
      verb = lower
      question = ''
    } else if (lower.startsWith(`${VERB_ASK} `) || lower === VERB_ASK) {
      verb = VERB_ASK
      question = raw.slice(VERB_ASK.length).trim()
    }

    try {
      if (verb === VERB_STATUS) return { kind: 'success', text: statusLine(invocation) }
      if (verb === VERB_RESET) {
        const had = invocation.agent !== undefined && children.has(invocation.agent.id)
        if (invocation.agent !== undefined) await dropChild(invocation.agent.id)
        return { kind: 'success', text: had ? '副驾已重置，下个问题会创建新的观察子代理。' : '副驾尚未启动，无需重置。' }
      }
      if (verb === VERB_STOP) {
        const had = invocation.agent !== undefined && children.has(invocation.agent.id)
        if (invocation.agent !== undefined) await dropChild(invocation.agent.id)
        return { kind: 'success', text: had ? '副驾已关闭。' : '副驾尚未启动。' }
      }
      const finalQuestion = question === ''
        ? '现在主会话进行到哪一步了？下一步最应该做什么？各用一句话回答。'
        : question
      return await ask(invocation, finalQuestion)
    } catch (error) {
      ctx.logger?.warn?.(`sidekick: ${errorText(error)}`)
      return { kind: 'error', text: `副驾暂时不可用：${errorText(error)}` }
    }
  }

  ctx.effect(() => {
    const disposeCommand = ctx.commands.register({
      name: 'sidekick',
      description: 'Ask the read-only sidekick about this session: progress, problems, and next steps. Answering costs no tokens in this conversation.',
      input: { hint: '[问题]（留空=现状与下一步）| status | reset | stop' },
      handler,
    })
    return () => {
      try {
        disposeCommand()
      } catch {
        // Registry teardown order is not guaranteed during profile unload.
      }
    }
  }, 'sidekick: /sidekick command')

  ctx.effect(() => () => {
    try {
      lifecycle.abort(new Error('sidekick plugin unloaded'))
    } catch {
      // Older runtimes reject an AbortSignal reason; aborting still matters.
      lifecycle.abort()
    }
    for (const parentId of [...children.keys()]) void dropChild(parentId)
  }, 'sidekick: dispose observer children')
}
