/**
 * dsh-sidekick -- Client half for the DeepSeek Harness Web GUI. A hand-written classic-script
 * bundle: one compact strip in `conversation.input.dock` above the composer that expands into
 * a bounded panel and asks the Host via `/sidekick ask ...`. No JSX, no build step; `react` only.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidekick',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    /** Locale namespace shared with the dictionaries registered in `apply`. */
    const NS = 'sidekick'

    /** Chinese baseline dictionary (every key here exists in EN as well). */
    const ZH = {
      title: '副驾', subtitle: '只读观察顾问',
      open: '展开', collapse: '收起',
      ask: '问一句', placeholder: '问副驾：现在在做什么？下一步该干嘛？',
      send: '发送', thinking: '思考中',
      thinkingElapsed: '思考中… {seconds}s',
      statusIdle: '随时待命', statusBusy: '思考中', statusOffline: '未连接',
      emptyTitle: '这里是副驾',
      emptyBody: '一个独立的只读子代理，看着主会话的进展，回答你的问题，不参与、不打断主任务。',
      quickCurrent: '现在在做什么', quickNext: '下一步建议',
      quickRisks: '有问题吗', quickView: '总体看法',
      errorGeneric: '副驾暂时不可用', retry: '重试',
      footerNote: '只读 · 不影响主任务',
    }

    /** English baseline dictionary. */
    const EN = {
      title: 'Sidekick', subtitle: 'Read-only observer',
      open: 'Open', collapse: 'Collapse',
      ask: 'Ask', placeholder: 'Ask the sidekick…',
      send: 'Send', thinking: 'Thinking',
      thinkingElapsed: 'Thinking… {seconds}s',
      statusIdle: 'Standing by', statusBusy: 'Thinking', statusOffline: 'Not connected',
      emptyTitle: 'This is your sidekick',
      emptyBody: 'A separate read-only subagent that watches this session and answers your questions without touching the work.',
      quickCurrent: "What's happening", quickNext: "What's next",
      quickRisks: 'Any problems', quickView: 'Big picture',
      errorGeneric: 'Sidekick is unavailable', retry: 'Retry',
      footerNote: 'Read-only · never touches the work',
    }

    /** Quick chips are always submitted in Chinese: the sidekick answers in kind. */
    const QUICK_QUESTIONS = [
      { key: 'quickCurrent', question: '现在主会话进行到哪一步了？用一句话说明，再列 1-2 条关键依据。' },
      { key: 'quickNext', question: '下一步最应该做什么？给出 1-3 条按优先级排序的具体建议。' },
      { key: 'quickRisks', question: '当前有没有错误、风险、遗漏或自相矛盾的地方？没有就直说没有。' },
      { key: 'quickView', question: '你怎么看这个项目当前的方向和进展？简短评价，别客套。' },
    ]

    const MAX_MESSAGES = 40
    const MIN_INPUT_HEIGHT = 32
    const MAX_INPUT_HEIGHT = 80
    const ELAPSED_INTERVAL = 200
    const FOOTER_PATTERN = /^—\s*副驾\s*·/

    /**
     * Per-session state lives at module scope so the dock can remount (session switches,
     * layout changes) without losing an open conversation, an in-flight request, or the
     * last question the Retry action needs.
     */
    const SESSION_STATE = new Map()
    const SESSION_LISTENERS = new Map()

    function readState(sessionId) {
      let state = SESSION_STATE.get(sessionId)
      if (state === undefined) {
        state = { open: false, messages: [], pending: false, startedAt: 0, lastQuestion: '' }
        SESSION_STATE.set(sessionId, state)
      }
      return state
    }

    function writeState(sessionId, patch) {
      const next = Object.assign({}, readState(sessionId), patch)
      SESSION_STATE.set(sessionId, next)
      const listeners = SESSION_LISTENERS.get(sessionId)
      if (listeners !== undefined) {
        listeners.forEach(function (listener) {
          try { listener(next) } catch (error) { /* one broken observer must not break the rest */ }
        })
      }
      return next
    }

    function appendMessage(sessionId, message) {
      const messages = readState(sessionId).messages.concat([message])
      const capped = messages.length > MAX_MESSAGES ? messages.slice(messages.length - MAX_MESSAGES) : messages
      return writeState(sessionId, { messages: capped })
    }

    function useSessionState(sessionId) {
      const [snapshot, setSnapshot] = useState(function () { return readState(sessionId) })
      useEffect(function () {
        let listeners = SESSION_LISTENERS.get(sessionId)
        if (listeners === undefined) {
          listeners = new Set()
          SESSION_LISTENERS.set(sessionId, listeners)
        }
        listeners.add(setSnapshot)
        setSnapshot(readState(sessionId))
        return function () {
          listeners.delete(setSnapshot)
          if (listeners.size === 0) SESSION_LISTENERS.delete(sessionId)
        }
      }, [sessionId])
      return snapshot
    }

    /** Read one optional service without assuming it is mounted in this tree. */
    function readService(ctx, name) {
      try {
        if (ctx !== undefined && ctx !== null && typeof ctx.get === 'function') {
          const service = ctx.get(name)
          if (service !== undefined && service !== null) return service
        }
      } catch (error) { /* absent service */ }
      return undefined
    }

    /** Read the Remote service; the plugin declares `remote` in its inject list. */
    function readRemote(ctx) {
      try {
        const remote = ctx.remote
        if (remote === undefined || remote === null) return undefined
        const commands = remote.commands
        if (commands === undefined || commands === null || typeof commands.execute !== 'function') return undefined
        return remote
      } catch (error) {
        return undefined
      }
    }

    /** Browser-dictionary fallback used when the locale seat cannot answer. */
    function browserDictionary() {
      try {
        const language = typeof navigator !== 'undefined' && navigator !== null ? String(navigator.language || '') : ''
        return language.toLowerCase().indexOf('zh') === 0 ? ZH : EN
      } catch (error) {
        return EN
      }
    }

    function createTranslate(ctx) {
      let bound
      try { bound = ctx.locale.bind(NS) } catch (error) { bound = undefined }
      return function translate(key, params) {
        if (typeof bound === 'function') {
          try {
            const value = params === undefined ? bound(key) : bound(key, params)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch (error) { /* fall through to the local dictionary */ }
        }
        const dictionary = browserDictionary()
        const fallback = Object.prototype.hasOwnProperty.call(dictionary, key) ? dictionary[key] : EN[key]
        return typeof fallback === 'string' ? fallback : key
      }
    }

    /** Force one re-render when the locale revision changes (dictionaries land after mount). */
    function useLocaleTick(ctx) {
      const [, setTick] = useState(0)
      useEffect(function () {
        let off
        try {
          const locale = readService(ctx, 'locale')
          if (locale !== undefined && typeof locale.subscribe === 'function') {
            off = locale.subscribe(function () { setTick(function (value) { return value + 1 }) })
          }
        } catch (error) { off = undefined }
        return function () {
          if (typeof off !== 'function') return
          try { off() } catch (error) { /* already disposed */ }
        }
      }, [ctx])
    }

    /**
     * Split the optional metadata footer off a Host answer. The footer is the last
     * non-blank line, starts with `— 副驾 · `, and is separated by one blank line.
     */
    function splitAnswer(value) {
      const text = typeof value === 'string' ? value : ''
      const lines = text.split('\n')
      let last = lines.length - 1
      while (last >= 0 && lines[last].trim() === '') last -= 1
      if (last >= 0 && FOOTER_PATTERN.test(lines[last].trim())) {
        let end = last
        while (end > 0 && lines[end - 1].trim() === '') end -= 1
        return { text: lines.slice(0, end).join('\n').replace(/\s+$/, ''), meta: lines[last].trim() }
      }
      return { text: text.replace(/\s+$/, ''), meta: '' }
    }

    /** Best-effort user-facing detail for a failed RemoteResult. */
    function failureDetail(reply) {
      if (reply === null || typeof reply !== 'object') return ''
      const error = reply.error
      if (error === null || typeof error !== 'object') return ''
      if (typeof error.message === 'string' && error.message !== '') return error.message
      if (typeof error.code === 'string' && error.code !== '') return error.code
      return ''
    }

    /** 16px inline icons drawn with `currentColor`; decorative only. */
    function IconSpark() {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, focusable: false },
        h('path', {
          d: 'M8 1.6l1.7 4.7 4.7 1.7-4.7 1.7L8 14.4l-1.7-4.7L1.6 8l4.7-1.7L8 1.6Z',
          fill: 'currentColor', stroke: 'currentColor', strokeWidth: 0.6, strokeLinejoin: 'round',
        }))
    }

    function IconChevron(props) {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', 'aria-hidden': true, focusable: false },
        h('path', {
          d: props.up ? 'M4.1 9.9 8 6l3.9 3.9' : 'M4.1 6.1 8 10l3.9-3.9',
          stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    function IconSend() {
      return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', 'aria-hidden': true, focusable: false },
        h('path', {
          d: 'M8 13.2V3.6M4.3 7.3 8 3.6l3.7 3.7',
          stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    /** All component CSS; rendered as a <style> element so unmounting removes it. */
    const CSS = `
.dsh-sidekick-root {
  box-sizing: border-box; display: flex; flex: none; flex-direction: column; margin: 0 auto; overflow: hidden;
  width: calc(100% - var(--dsh-composer-side-clearance, 16px) - var(--dsh-composer-side-clearance, 16px));
  max-width: var(--dsh-composer-card-max-width, 952px); border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family, inherit);
  font-size: 13px; line-height: 1.5;
}
.dsh-sidekick-root[data-open='true'] { max-height: 46vh; margin-bottom: 8px; }
.dsh-sidekick-bar {
  box-sizing: border-box; display: flex; flex: none; align-items: center; gap: 6px;
  height: 34px; padding: 0 6px 0 10px;
}
.dsh-sidekick-toggle {
  display: flex; flex: 1 1 auto; align-items: center; gap: 7px; min-width: 0; height: 26px;
  margin-left: -4px; padding: 0 4px; border: 0; border-radius: var(--dsw-radius-sm, 8px);
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.dsh-sidekick-icon { display: grid; flex: none; place-items: center; width: 16px; height: 16px; color: var(--dsw-alias-brand-primary); }
.dsh-sidekick-title {
  flex: none; overflow: hidden; font-size: 13px; font-weight: 500;
  line-height: 24px; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-sidekick-sub {
  flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 20px; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-sidekick-status {
  display: inline-flex; flex: 0 1 auto; align-items: center; gap: 5px; min-width: 0; margin-left: auto;
  color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums;
  line-height: 20px; white-space: nowrap;
}
.dsh-sidekick-status-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dsh-sidekick-dot { flex: none; width: 6px; height: 6px; border-radius: 999px; background: var(--dsw-alias-state-idle-primary); }
.dsh-sidekick-status[data-status='busy'] .dsh-sidekick-dot { background: var(--dsw-alias-brand-primary); }
.dsh-sidekick-status[data-status='offline'] .dsh-sidekick-dot { background: transparent; box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); }
.dsh-sidekick-ask {
  flex: none; height: 24px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; line-height: 1; cursor: pointer;
}
.dsh-sidekick-iconbtn {
  display: grid; flex: none; place-items: center; width: 24px; height: 24px; padding: 0; border: 0;
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
.dsh-sidekick-toggle:focus-visible, .dsh-sidekick-ask:focus-visible,
.dsh-sidekick-iconbtn:focus-visible, .dsh-sidekick-chip:focus-visible, .dsh-sidekick-send:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px;
}
.dsh-sidekick-body {
  display: flex; flex: 1 1 auto; flex-direction: column; gap: 10px; min-height: 0; overflow-y: auto;
  padding: 10px 12px 12px; border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-sidekick-empty { display: flex; flex-direction: column; gap: 6px; padding-top: 2px; }
.dsh-sidekick-empty-title { font-size: 13px; font-weight: 500; }
.dsh-sidekick-empty-body { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.dsh-sidekick-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
.dsh-sidekick-chip {
  height: 26px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
  background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 1; cursor: pointer;
}
.dsh-sidekick-chip:disabled { opacity: 0.55; cursor: default; }
.dsh-sidekick-note { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; }
.dsh-sidekick-msg { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-sidekick-msg[data-role='user'] { align-items: flex-end; }
.dsh-sidekick-bubble {
  max-width: 100%; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere;
  white-space: pre-wrap; word-break: break-word;
}
.dsh-sidekick-msg[data-role='user'] .dsh-sidekick-bubble {
  max-width: 88%; padding: 5px 10px; border-radius: 10px 10px 2px 10px; background: var(--dsw-alias-bg-layer-2);
}
.dsh-sidekick-msg[data-error='true'] .dsh-sidekick-bubble { color: var(--dsw-alias-state-error-primary); }
.dsh-sidekick-detail {
  color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.6;
  overflow-wrap: anywhere; white-space: pre-wrap; word-break: break-word;
}
.dsh-sidekick-meta { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; white-space: pre-wrap; }
.dsh-sidekick-retry {
  align-self: flex-start; height: 24px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; line-height: 1; cursor: pointer;
}
.dsh-sidekick-pending {
  display: flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary);
  font-size: 12px; font-variant-numeric: tabular-nums;
}
.dsh-sidekick-spinner {
  flex: none; width: 12px; height: 12px; border: 1.5px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary); border-radius: 999px;
  animation: dsh-sidekick-spin 0.9s linear infinite;
}
@keyframes dsh-sidekick-spin { to { transform: rotate(360deg); } }
.dsh-sidekick-compose {
  display: flex; flex: none; flex-direction: column; gap: 6px; padding: 8px 10px 10px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsh-sidekick-inputrow { display: flex; align-items: flex-end; gap: 8px; }
.dsh-sidekick-input {
  box-sizing: border-box; flex: 1 1 auto; min-width: 0; min-height: 32px; max-height: 80px;
  padding: 5px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; line-height: 20px; overflow-y: hidden; resize: none;
}
.dsh-sidekick-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
.dsh-sidekick-input:focus-visible {
  border-color: var(--dsw-alias-brand-primary);
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px;
}
.dsh-sidekick-send {
  display: grid; flex: none; place-items: center; width: 30px; height: 30px; padding: 0; border: 0;
  border-radius: 999px; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-layer-1); cursor: pointer;
}
.dsh-sidekick-send:disabled { opacity: 0.35; cursor: default; }
@media (hover: hover) {
  .dsh-sidekick-toggle:hover { background: var(--dsw-alias-bg-layer-2); }
  .dsh-sidekick-ask:hover, .dsh-sidekick-retry:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); }
  .dsh-sidekick-iconbtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
  .dsh-sidekick-chip:hover:not(:disabled) {
    background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary);
  }
  .dsh-sidekick-send:hover:not(:disabled) { opacity: 0.88; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-sidekick-spinner { animation-duration: 2.4s; }
}
`

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        try {
          ctx.locale.register(NS, 'zh', ZH)
          ctx.locale.register(NS, 'en', EN)
        } catch (error) { /* the local dictionary fallback in createTranslate still works */ }
        const t = createTranslate(ctx)

        function elapsedLabel(seconds) {
          return String(t('thinkingElapsed', { seconds: seconds.toFixed(1) })).replace('{seconds}', seconds.toFixed(1))
        }

        /** Append one failure: the Host sentence verbatim when it already opens with the generic label. */
        function fail(sessionId, detail) {
          const generic = t('errorGeneric')
          const body = typeof detail === 'string' && detail !== '' && detail.indexOf(generic) === 0 ? detail : generic
          const message = { role: 'sidekick', text: body, error: true, at: Date.now() }
          if (body === generic && typeof detail === 'string' && detail !== '') message.detail = detail
          appendMessage(sessionId, message)
          writeState(sessionId, { pending: false, startedAt: 0 })
        }

        /** Interpret the RemoteResult and append the sidekick reply. */
        function settle(sessionId, reply) {
          if (reply === null || typeof reply !== 'object') return fail(sessionId, '')
          if (reply.ok === false) return fail(sessionId, failureDetail(reply))
          const value = reply.value
          if (value === null || typeof value !== 'object') return fail(sessionId, '')
          const result = value.result
          if (result === null || typeof result !== 'object') return fail(sessionId, '')
          if (result.kind === 'error') return fail(sessionId, typeof result.text === 'string' ? result.text : '')
          const answer = splitAnswer(result.text)
          if (answer.text === '' && answer.meta === '') return fail(sessionId, '')
          appendMessage(sessionId, { role: 'sidekick', text: answer.text, meta: answer.meta, at: Date.now() })
          writeState(sessionId, { pending: false, startedAt: 0 })
        }

        /** Send one question through `/sidekick ask ...`; never throws. */
        async function ask(sessionId, rawQuestion) {
          const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : ''
          if (sessionId === '' || question === '') return
          if (readState(sessionId).pending) return
          const remote = readRemote(ctx)
          if (remote === undefined) {
            writeState(sessionId, { open: true })
            return
          }
          const startedAt = Date.now()
          appendMessage(sessionId, { role: 'user', text: question, at: startedAt })
          writeState(sessionId, { open: true, pending: true, startedAt: startedAt, lastQuestion: question })
          let reply
          try {
            reply = await remote.commands.execute(sessionId, '/sidekick ask ' + question, [])
          } catch (error) {
            const failure = { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
            fail(sessionId, failure.error.message)
            return failure
          }
          settle(sessionId, reply)
          return reply
        }

        /**
         * Contain a render failure in this one entry: the slot keeps its cell, the app keeps
         * running, and the panel degrades to a quiet retry line instead of a blank hole.
         */
        function SidekickDock(props) {
          try {
            return renderDock(props)
          } catch (error) {
            try { console.error('sidekick: dock render failed', error) } catch (ignored) { /* no console */ }
            return h('div', { className: 'dsh-sidekick-root', 'data-open': 'false', 'data-error': 'true' },
              h('div', { className: 'dsh-sidekick-bar' },
                h('span', { className: 'dsh-sidekick-icon' }, h(IconSpark, null)),
                h('span', { className: 'dsh-sidekick-title' }, 'Sidekick'),
                h('span', { className: 'dsh-sidekick-status', 'data-status': 'offline' },
                  h('span', { className: 'dsh-sidekick-dot', 'aria-hidden': true }),
                  h('span', { className: 'dsh-sidekick-status-text' }, 'unavailable'))))
          }
        }

        function renderDock(props) {
          const sessionId = props !== null && props !== undefined && typeof props.sessionId === 'string'
            ? props.sessionId
            : ''
          const snapshot = useSessionState(sessionId)
          const [draft, setDraft] = useState('')
          const [elapsed, setElapsed] = useState(0)
          const [focusToken, setFocusToken] = useState(0)
          const bodyRef = useRef(null)
          const inputRef = useRef(null)
          const focusedTokenRef = useRef(0)
          useLocaleTick(ctx)

          const open = snapshot.open === true
          const pending = snapshot.pending === true
          const online = readRemote(ctx) !== undefined
          const canSend = online && !pending && draft.trim() !== ''
          const state = !online ? 'offline' : (pending ? 'busy' : 'idle')
          const toggleLabel = open ? t('collapse') : t('open')

          // Elapsed clock only runs while a request is in flight.
          useEffect(function () {
            if (!pending) {
              setElapsed(0)
              return undefined
            }
            const read = function () { setElapsed((Date.now() - snapshot.startedAt) / 1000) }
            read()
            const timer = setInterval(read, ELAPSED_INTERVAL)
            return function () { clearInterval(timer) }
          }, [pending, snapshot.startedAt])

          // Keep the transcript pinned to the newest message, and on every expand.
          useEffect(function () {
            const body = bodyRef.current
            if (body === null) return
            body.scrollTop = body.scrollHeight
          }, [open, snapshot.messages.length, pending])

          // One row growing to four rows, then scrolling; also re-measured on reopen.
          useEffect(function () {
            const input = inputRef.current
            if (input === null) return
            input.style.height = 'auto'
            const next = Math.max(MIN_INPUT_HEIGHT, Math.min(MAX_INPUT_HEIGHT, input.scrollHeight))
            input.style.height = next + 'px'
            input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden'
          }, [draft, open])

          // Explicit "ask" requests move focus into the composer; plain expands do not.
          useEffect(function () {
            if (focusToken === 0 || focusToken === focusedTokenRef.current) return
            focusedTokenRef.current = focusToken
            const input = inputRef.current
            if (input !== null && open) input.focus()
          }, [focusToken, open])

          function toggle() {
            writeState(sessionId, { open: !open })
          }

          function requestAsk() {
            if (!open) writeState(sessionId, { open: true })
            setFocusToken(function (value) { return value + 1 })
          }

          function submit() {
            if (!canSend) return
            const question = draft.trim()
            if (question === '') return
            setDraft('')
            void ask(sessionId, question)
          }

          function sendQuick(question) {
            if (!online || pending) return
            void ask(sessionId, question)
          }

          function retryLast() {
            if (!online || pending) return
            const question = snapshot.lastQuestion
            if (typeof question === 'string' && question !== '') void ask(sessionId, question)
          }

          function onDraftChange(event) {
            setDraft(event.target.value)
          }

          function onInputKeyDown(event) {
            if (event.key !== 'Enter' || event.shiftKey) return
            const native = event.nativeEvent
            if ((native !== undefined && native !== null && native.isComposing === true) || event.keyCode === 229) return
            event.preventDefault()
            submit()
          }

          function onRootKeyDown(event) {
            if (event.key !== 'Escape' || !open) return
            event.stopPropagation()
            writeState(sessionId, { open: false })
          }

          const statusWord = pending ? elapsedLabel(elapsed) : (state === 'offline' ? t('statusOffline') : t('statusIdle'))
          const bar = h('div', { className: 'dsh-sidekick-bar' },
            h('button', {
              type: 'button', className: 'dsh-sidekick-toggle', title: toggleLabel, onClick: toggle,
              'aria-expanded': open ? 'true' : 'false', 'aria-label': toggleLabel,
            },
              h('span', { className: 'dsh-sidekick-icon' }, h(IconSpark, null)),
              h('span', { className: 'dsh-sidekick-title' }, t('title')),
              open ? h('span', { className: 'dsh-sidekick-sub' }, t('subtitle')) : null,
              h('span', { className: 'dsh-sidekick-status', 'data-status': state },
                h('span', { className: 'dsh-sidekick-dot', 'aria-hidden': true }),
                h('span', { className: 'dsh-sidekick-status-text' }, statusWord))),
            !open ? h('button', { type: 'button', className: 'dsh-sidekick-ask', 'aria-label': t('ask'), onClick: requestAsk }, t('ask')) : null,
            h('button', { type: 'button', className: 'dsh-sidekick-iconbtn', 'aria-label': toggleLabel, tabIndex: -1, onClick: toggle },
              h(IconChevron, { up: !open })))

          const empty = h('div', { className: 'dsh-sidekick-empty' },
            h('div', { className: 'dsh-sidekick-empty-title' }, t('emptyTitle')),
            h('div', { className: 'dsh-sidekick-empty-body' }, t('emptyBody')),
            h('div', { className: 'dsh-sidekick-chips' }, QUICK_QUESTIONS.map(function (item) {
              return h('button', {
                key: item.key, type: 'button', className: 'dsh-sidekick-chip',
                disabled: !online || pending, onClick: function () { sendQuick(item.question) },
              }, t(item.key))
            })),
            h('div', { className: 'dsh-sidekick-note' }, t('footerNote')))

          const messages = snapshot.messages.map(function (message, index) {
            const failed = message.error === true
            const canRetry = failed && !pending && typeof snapshot.lastQuestion === 'string' && snapshot.lastQuestion !== ''
            return h('div', {
              key: 'message-' + index, className: 'dsh-sidekick-msg',
              'data-role': message.role === 'user' ? 'user' : 'sidekick', 'data-error': failed ? 'true' : undefined,
            },
              h('div', { className: 'dsh-sidekick-bubble' }, message.text),
              typeof message.detail === 'string' && message.detail !== '' ? h('div', { className: 'dsh-sidekick-detail' }, message.detail) : null,
              typeof message.meta === 'string' && message.meta !== '' ? h('div', { className: 'dsh-sidekick-meta' }, message.meta) : null,
              canRetry ? h('button', { type: 'button', className: 'dsh-sidekick-retry', onClick: retryLast }, t('retry')) : null)
          })

          // Not a live region on purpose: this row re-renders every 200ms and a polite
          // region would announce each tick. The bar's status word carries the state.
          const body = h('div', { className: 'dsh-sidekick-body', ref: bodyRef },
            snapshot.messages.length === 0 ? empty : messages,
            pending ? h('div', { className: 'dsh-sidekick-pending' },
              h('span', { className: 'dsh-sidekick-spinner', 'aria-hidden': true }),
              h('span', null, elapsedLabel(elapsed))) : null)

          const compose = h('div', { className: 'dsh-sidekick-compose' },
            h('div', { className: 'dsh-sidekick-inputrow' },
              h('textarea', {
                className: 'dsh-sidekick-input', ref: inputRef, rows: 1, value: draft, spellCheck: false,
                placeholder: t('placeholder'), 'aria-label': t('ask'), onChange: onDraftChange, onKeyDown: onInputKeyDown,
              }),
              h('button', {
                type: 'button', className: 'dsh-sidekick-send', title: t('send'), 'aria-label': t('send'),
                disabled: !canSend, onClick: submit,
              }, h(IconSend, null))))

          return h('div', {
            className: 'dsh-sidekick-root', 'data-open': open ? 'true' : 'false',
            role: 'region', 'aria-label': t('title'), onKeyDown: onRootKeyDown,
          },
            h('style', null, CSS),
            bar,
            open ? body : null,
            open ? compose : null)
        }

        ctx.slots.inject('conversation.input.dock', function () {
          return ctx.slots.register({ name: 'conversation.input.dock', id: 'sidekick', order: 20 }, SidekickDock)
        })
      },
    }
  },
})
