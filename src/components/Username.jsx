import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { apiFetch } from '../backends/api.js'
import { cls } from '../lib/format.js'
import { USERNAME_MAX, USERNAME_MIN, normalizeUsername, usernameProblem } from '../lib/username.js'
import { Icon } from './Icon.jsx'

/** How a username is shown everywhere: @name. */
export const at = (username) => `@${username}`

export const USERNAME_RULES = `${USERNAME_MIN}–${USERNAME_MAX} characters: lowercase letters, numbers, "_" and ".", starting with a letter.`

const CHECK_DELAY = 300 // ms without typing before asking the server
const asList = (value) => (Array.isArray(value) ? value : [])

/** While typing: lower case, without a leading "@" (or spaces). normalizeUsername gives the final form. */
const asTyped = (raw) => String(raw).replace(/^[\s@]+/, '').toLowerCase()

/** A text box with a fixed "@" in front that lower-cases and drops a leading "@" as you type. */
export const UsernameInput = forwardRef(function UsernameInput({ value, onChange, ...rest }, ref) {
  const inputRef = useRef(null)
  const caret = useRef(null) // where the caret belongs after a rewrite (React would move it to the end)
  useImperativeHandle(ref, () => inputRef.current, [])

  useLayoutEffect(() => {
    const el = inputRef.current
    if (caret.current !== null && el && document.activeElement === el) el.setSelectionRange(caret.current, caret.current)
    caret.current = null
  }, [value])

  function change(e) {
    const raw = e.target.value
    const next = asTyped(raw)
    const removed = raw.length - next.length // only ever from the start
    caret.current = next !== raw && next !== value ? Math.max(0, (e.target.selectionStart ?? raw.length) - removed) : null
    onChange(next)
  }

  return (
    <span className="username-input">
      <span className="username-at" aria-hidden="true">
        @
      </span>
      <input
        ref={inputRef}
        className="input"
        value={value}
        onChange={change}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        maxLength={64}
        {...rest}
      />
    </span>
  )
})

/**
 * Live check of a username someone is choosing: the shared rules first, then, once typing pauses,
 * whether it is free (GET /api/username). The request for older text is cancelled and its reply
 * ignored, so a slow answer can't overwrite a newer one.
 *  fetcher: apiFetch (works signed out) or the session's api
 *  optional: leaving it empty is fine (the server makes one up)
 *  current: your username now (choosing it again changes nothing)
 *  conflict: { username, message, suggestions, taken } when a submit was refused for that name
 *            (taken: a 409; otherwise the server found a problem with it)
 * Returns { name, state, message, suggestions, ok }; ok: the form may be sent with this value.
 *  state: 'empty' | 'invalid' (rules) | 'refused' (server) | 'checking' | 'available' | 'taken' | 'current'
 *         | 'unchecked' (the check failed, e.g. 429; the server still checks on submit)
 */
export function useUsernameCheck(value, { fetcher = apiFetch, optional = false, current = '', conflict = null } = {}) {
  const name = normalizeUsername(value)
  const problem = name ? usernameProblem(name) : null
  const ask = Boolean(name) && !problem && name !== current
  const [reply, setReply] = useState(null) // the latest answer from the server, for reply.name
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  useEffect(() => {
    if (!ask) return undefined
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetcherRef.current(`/api/username?name=${encodeURIComponent(name)}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        setReply({ name, available: Boolean(res?.available), problem: res?.problem || '', suggestions: asList(res?.suggestions) })
      } catch (err) {
        if (!controller.signal.aborted) setReply({ name, error: err.message })
      }
    }, CHECK_DELAY)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [name, ask])

  const answer = reply?.name === name ? reply : null
  let result
  if (!name) result = { state: 'empty', message: '' }
  else if (problem) result = { state: 'invalid', message: problem }
  else if (name === current) result = { state: 'current', message: `${at(name)} is your username now.` }
  else if (conflict?.username === name) {
    result = conflict.taken
      ? { state: 'taken', message: conflict.message || `${at(name)} is taken.`, suggestions: conflict.suggestions }
      : { state: 'refused', message: conflict.message }
  } else if (!answer) result = { state: 'checking', message: `Checking ${at(name)}…` }
  else if (answer.error) result = { state: 'unchecked', message: `Couldn't check ${at(name)} just now. ${answer.error}` }
  else if (answer.problem) result = { state: 'refused', message: answer.problem }
  else if (answer.available) result = { state: 'available', message: `${at(name)} is available.` }
  else result = { state: 'taken', message: `${at(name)} is taken.`, suggestions: answer.suggestions }

  const ok = result.state === 'available' || result.state === 'unchecked' || (result.state === 'empty' && optional)
  return { name, ...result, suggestions: asList(result.suggestions).slice(0, 3), ok }
}

/**
 * Label, @-box, a live status line and suggestion chips, for a `check` from useUsernameCheck.
 * Rule problems are quiet hints while you type and become errors once you move on (or showErrors,
 * after a refused submit); the server's answers count straight away. Other props go to the input.
 */
export const UsernameField = forwardRef(function UsernameField(
  { id, label = 'Username', value, onChange, check, hint = USERNAME_RULES, showErrors = false, className, ...rest },
  ref,
) {
  const statusId = useId()
  const inputRef = useRef(null)
  const [movedOn, setMovedOn] = useState(false)
  useImperativeHandle(ref, () => inputRef.current, [])

  const tone =
    { available: 'ok', taken: 'error', refused: 'error', invalid: movedOn || showErrors ? 'error' : 'hint' }[check.state] || 'hint'
  const message = check.state === 'empty' ? hint : check.message
  const { suggestions } = check

  function choose(suggestion) {
    onChange(suggestion)
    inputRef.current?.focus()
  }

  return (
    <div className={cls('field', className)}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <UsernameInput
        ref={inputRef}
        id={id}
        value={value}
        onChange={onChange}
        onBlur={() => setMovedOn(true)}
        aria-describedby={statusId}
        aria-invalid={tone === 'error' || undefined}
        {...rest}
      />
      <p id={statusId} className={cls('username-status', `is-${tone}`)} aria-live="polite">
        {tone === 'ok' && <Icon name="check" size={14} />}
        <span>
          {message}
          {suggestions.length > 0 && <span className="sr-only"> Suggestions: {suggestions.map(at).join(', ')}.</span>}
        </span>
      </p>
      {suggestions.length > 0 && (
        <div className="username-suggestions">
          <span className="muted" aria-hidden="true">
            Try
          </span>
          {suggestions.map((s) => (
            <button key={s} type="button" className="chip chip-sm" onClick={() => choose(s)} aria-label={`Use ${at(s)}`}>
              {at(s)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
})
