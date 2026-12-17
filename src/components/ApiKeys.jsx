import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { downloadFile } from '../lib/io.js'
import { Icon } from './Icon.jsx'
import { LiveMessage } from './LiveMessage.jsx'
import { formatDay } from './Person.jsx'

// Account → API keys: keys that let your own scripts list, check, add and update your jobs through /api/v1
// (server/app.js), without opening ReferBuddy. A key is shown once, when it's made: the server keeps only a
// fingerprint of it.

const NAME_MAX = 60
const EXPIRY_CHOICES = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
]
const ACCESS_LABEL = { write: 'Read and write', read: 'Read only' }
const asList = (value) => (Array.isArray(value) ? value : [])
const isExpired = (key) => Boolean(key.expiresAt) && Date.parse(key.expiresAt) <= Date.now()
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'key'

/** Ready-to-run examples that add one job, for the API at `base` (…/api/v1). */
function examples(base, key = 'YOUR_API_KEY') {
  return [
    {
      title: 'Terminal (macOS, Linux, Git Bash)',
      code: `curl -X POST ${base}/jobs \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"company": "Acme", "role": "Software Engineer", "jobLink": "https://acme.example/jobs/123", "status": "Directly applied"}'`,
    },
    {
      title: 'PowerShell (Windows)',
      code: `$headers = @{ Authorization = "Bearer ${key}" }
$job = @{ company = "Acme"; role = "Software Engineer"; jobLink = "https://acme.example/jobs/123"; status = "Directly applied" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "${base}/jobs" -Headers $headers -ContentType "application/json" -Body $job`,
    },
    {
      title: 'Python',
      code: `import requests  # pip install requests

API = "${base}"
HEADERS = {"Authorization": "Bearer ${key}"}

job = {
    "company": "Acme",
    "role": "Software Engineer",
    "jobLink": "https://acme.example/jobs/123",
    "status": "Directly applied",
}
res = requests.post(f"{API}/jobs", json=job, headers=HEADERS)
print(res.status_code, res.json())  # 201 and "created", or 200 and "duplicate"`,
    },
    {
      title: 'JavaScript (Node 18 or later)',
      code: `const res = await fetch('${base}/jobs', {
  method: 'POST',
  headers: { Authorization: 'Bearer ${key}', 'Content-Type': 'application/json' },
  body: JSON.stringify({ company: 'Acme', role: 'Software Engineer', jobLink: 'https://acme.example/jobs/123', status: 'Directly applied' }),
})
console.log(res.status, await res.json()) // 201 and "created", or 200 and "duplicate"`,
    },
  ]
}

const ENDPOINTS = [
  ['GET', '/jobs', 'Your jobs, newest first. Add ?status=Rejected for the jobs in one status.'],
  ['GET', '/jobs/check?link=…', '"Already applied?" Also ?jobId=…, or ?company=…&role=…. Says whether it\'s tracked, and which jobs match.'],
  ['GET', '/jobs/{id}', 'One job.'],
  [
    'POST',
    '/jobs',
    'Add a job, or up to 50 as { "jobs": [ … ] }. A job you already track is skipped and returned ("result": "duplicate"). Send "onDuplicate": "update" to update it instead, or "add" to add it anyway.',
  ],
  ['PATCH', '/jobs/{id}', 'Change some of a job\'s fields, e.g. { "status": "Got referral" }. A new status goes into its history.'],
  ['GET', '/statuses', 'Your statuses.'],
]

/** The text file "Download" saves: the key, what it can do, and examples with the key filled in. */
function keyFile({ key, apiKey, base }) {
  const expires = apiKey.expiresAt ? formatDay(apiKey.expiresAt) : 'never'
  return [
    `ReferBuddy API key: ${apiKey.name}`,
    `Access: ${ACCESS_LABEL[apiKey.access]}. Created ${formatDay(apiKey.createdAt)}; expires ${expires}.`,
    '',
    'Keep it secret, like a password: anyone with it can read and change your job applications.',
    'Delete it in ReferBuddy (Account → API keys) if it might have leaked.',
    '',
    key,
    '',
    `API: ${base}`,
    'Send the key in a header with every request: Authorization: Bearer <key>',
    '',
    ...examples(base, key).flatMap(({ title, code }) => [`--- ${title} ---`, code, '']),
    `More, with every endpoint: ReferBuddy → Account → API keys → "How to use the API".`,
    '',
  ].join('\n')
}

/** The key just made: the only time it is shown, with Copy and Download. */
function NewKey({ created, base, onDone }) {
  const inputRef = useRef(null)
  const titleId = useId()
  const [note, setNote] = useState('')

  useEffect(() => {
    inputRef.current?.focus() // selects it too (onFocus), ready to copy
  }, [created])

  async function copy() {
    try {
      await navigator.clipboard.writeText(created.key)
      setNote('Copied.')
    } catch {
      inputRef.current?.select()
      setNote("Couldn't copy it automatically. It's selected, so copy it yourself.")
    }
  }

  function download() {
    downloadFile(`referbuddy-api-key-${slug(created.apiKey.name)}.txt`, keyFile({ ...created, base }), 'text/plain;charset=utf-8')
    setNote('Downloaded. Keep the file somewhere safe.')
  }

  return (
    <div className="secret-box" role="group" aria-labelledby={titleId}>
      <p id={titleId}>
        <strong>Your new key "{created.apiKey.name}"</strong>
      </p>
      <div className="add-row">
        <input
          ref={inputRef}
          className="input mono"
          readOnly
          value={created.key}
          onFocus={(e) => e.target.select()}
          aria-labelledby={titleId}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="button" className="btn" onClick={copy}>
          <Icon name="copy" /> Copy
        </button>
        <button type="button" className="btn" onClick={download}>
          <Icon name="download" /> Download
        </button>
      </div>
      <p className="field-hint">
        Copy or download it now: it won't be shown again (ReferBuddy keeps only a fingerprint of it). Keep it secret, like
        a password.
      </p>
      <p className="field-hint live-slot" aria-live="polite">
        {note}
      </p>
      <div className="btn-row">
        <button type="button" className="btn btn-sm" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  )
}

/** One saved key: its name, last characters, access and dates, and Delete. */
function KeyRow({ apiKey, busy, onDelete }) {
  const expired = isExpired(apiKey)
  return (
    <li className="api-key">
      <div className="api-key-main">
        <p className="api-key-name">
          <strong>{apiKey.name}</strong> <code className="api-key-hint">rb_…{apiKey.hint}</code>
          <span className={`tag${apiKey.access === 'write' ? ' tag-accent' : ''}`}>{ACCESS_LABEL[apiKey.access]}</span>
          {expired && <span className="tag tag-expired">Expired</span>}
        </p>
        <p className="field-hint">
          Created {formatDay(apiKey.createdAt)} · {apiKey.lastUsedAt ? `Last used ${formatDay(apiKey.lastUsedAt)}` : 'Never used'} ·{' '}
          {apiKey.expiresAt ? `${expired ? 'Expired' : 'Expires'} ${formatDay(apiKey.expiresAt)}` : 'Never expires'}
        </p>
      </div>
      <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => onDelete(apiKey)} disabled={busy}>
        <Icon name="trash" /> Delete<span className="sr-only"> {apiKey.name}</span>
      </button>
    </li>
  )
}

/** How to call the API from a script: every endpoint, the fields of a job, and examples for this site. */
function ApiGuide({ base }) {
  return (
    <details className="api-guide">
      <summary>How to use the API</summary>
      <p>
        Send your key with every request, in the header <code>Authorization: Bearer YOUR_API_KEY</code>, to addresses
        starting with <code>{base}</code>. Requests with content send JSON (<code>Content-Type: application/json</code>).
      </p>
      <dl className="api-endpoints">
        {ENDPOINTS.map(([method, path, what]) => (
          <div key={method + path}>
            <dt>
              <code>
                {method} {path}
              </code>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
      <p>
        <strong>A job's fields</strong> (all text, all optional, but a job needs a company, role, jobId or jobLink):{' '}
        <code>company</code>, <code>role</code>, <code>jobId</code>, <code>jobLink</code>, <code>location</code>,{' '}
        <code>source</code>, <code>referrer</code>, <code>referrerLinkedIn</code>, <code>notes</code>, <code>appliedOn</code>{' '}
        (a date like 2026-12-17; today if left out) and <code>status</code> (its name, like "Got referral", in any letter
        case; your first status if left out).
      </p>
      <p>
        <strong>Duplicates:</strong> the same job link (tracking parameters don't matter) or job ID always counts as a job you
        already track; the same company and role counts when one of the two has no link or job ID.
      </p>
      <p>
        <strong>Limits:</strong> 60 requests a minute per key. Deleting jobs isn't possible through the API. When something's
        wrong, the reply has a status code and <code>{'{ "error": "…" }'}</code> saying what.
      </p>
      {examples(base).map(({ title, code }) => (
        <div key={title} className="api-example">
          <p className="field-label">{title}</p>
          <pre className="code-block">
            <code>{code}</code>
          </pre>
        </div>
      ))}
    </details>
  )
}

/** Account → API keys. api: the signed-in fetch (authedFetch). */
export function ApiKeysSection({ api }) {
  const ids = { title: useId(), name: useId(), nameError: useId(), access: useId(), expiry: useId() }
  const base = `${window.location.origin}/api/v1`
  const [keys, setKeys] = useState({ status: 'loading', list: [], max: 10, error: '' })
  const [form, setForm] = useState({ name: '', access: 'write', expiry: '90' })
  const [nameError, setNameError] = useState('')
  const [busy, setBusy] = useState('') // 'create', or 'delete:<id>'
  const [created, setCreated] = useState(null) // { key, apiKey }: shown until Done
  const [message, setMessage] = useState(null)
  const nameRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const res = await api('/api/account/api-keys')
      setKeys({ status: 'ready', list: asList(res?.keys), max: Number(res?.max) || 10, error: '' })
    } catch (err) {
      setKeys((cur) => ({ ...cur, status: 'error', error: err.message }))
    }
  }, [api])

  useEffect(() => {
    load()
  }, [load])

  async function create(event) {
    event.preventDefault()
    if (busy) return
    const name = form.name.replace(/\s+/g, ' ').trim()
    setMessage(null)
    if (!name) {
      setNameError('Give the key a name, such as "Laptop script".')
      return nameRef.current?.focus()
    }
    setNameError('')
    setBusy('create')
    try {
      const res = await api('/api/account/api-keys', {
        method: 'POST',
        body: { name, access: form.access, days: form.expiry === 'never' ? null : Number(form.expiry) },
      })
      setCreated(res)
      setKeys((cur) => ({ ...cur, list: [res.apiKey, ...cur.list] }))
      setForm((cur) => ({ ...cur, name: '' }))
    } catch (err) {
      if (err.data?.field === 'name') {
        setNameError(err.message)
        nameRef.current?.focus()
      } else setMessage({ kind: 'error', text: err.message })
    } finally {
      setBusy('')
    }
  }

  async function remove(apiKey) {
    if (!window.confirm(`Delete the key "${apiKey.name}"? Scripts using it stop working at once.`)) return
    setBusy(`delete:${apiKey.id}`)
    setMessage(null)
    try {
      await api(`/api/account/api-keys/${apiKey.id}`, { method: 'DELETE' })
      setKeys((cur) => ({ ...cur, list: cur.list.filter((k) => k.id !== apiKey.id) }))
      if (created?.apiKey.id === apiKey.id) setCreated(null)
      setMessage({ kind: 'success', text: `Deleted "${apiKey.name}".` })
    } catch (err) {
      setMessage({ kind: 'error', text: err.message })
    } finally {
      setBusy('')
    }
  }

  const atLimit = keys.list.length >= keys.max

  return (
    <section className="account-section" aria-labelledby={ids.title}>
      <h2 id={ids.title}>API keys</h2>
      <p className="muted intro">
        Let your own scripts add and update your job applications, for example from a terminal or a Python script,
        without opening ReferBuddy. A key reaches only your jobs and statuses, never your messages, the people you follow
        or your account, and it can't delete anything.
      </p>

      {created && (
        <NewKey
          created={created}
          base={base}
          onDone={() => {
            setCreated(null)
            nameRef.current?.focus()
          }}
        />
      )}

      {keys.status === 'error' && (
        <p className="alert alert-error" role="alert">
          {keys.error}{' '}
          <button type="button" className="link-btn" onClick={load}>
            Try again
          </button>
        </p>
      )}
      {keys.status === 'ready' && keys.list.length > 0 && (
        <ul className="api-key-list" aria-label="Your API keys">
          {keys.list.map((k) => (
            <KeyRow key={k.id} apiKey={k} busy={busy === `delete:${k.id}`} onDelete={remove} />
          ))}
        </ul>
      )}
      {keys.status === 'ready' && keys.list.length === 0 && !created && <p className="field-hint">You have no API keys yet.</p>}

      {keys.status === 'ready' &&
        (atLimit ? (
          <p className="field-hint">You have {keys.max} keys, the most you can have. Delete one to create another.</p>
        ) : (
          <form className="api-key-form" onSubmit={create} noValidate>
            <div className="field">
              <label className="field-label" htmlFor={ids.name}>
                Name
              </label>
              <input
                id={ids.name}
                ref={nameRef}
                className="input"
                value={form.name}
                maxLength={NAME_MAX}
                placeholder="e.g. Laptop script"
                onChange={(e) => {
                  const name = e.target.value
                  setForm((cur) => ({ ...cur, name }))
                  if (nameError) setNameError('')
                }}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? ids.nameError : undefined}
                autoComplete="off"
              />
              {nameError && (
                <span id={ids.nameError} className="field-error">
                  {nameError}
                </span>
              )}
            </div>
            <div className="field">
              <label className="field-label" htmlFor={ids.access}>
                Can
              </label>
              <select id={ids.access} className="input" value={form.access} onChange={(e) => setForm((cur) => ({ ...cur, access: e.target.value }))}>
                <option value="write">Read and write: list, add and update jobs</option>
                <option value="read">Read only: list and check jobs</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor={ids.expiry}>
                Expires after
              </label>
              <select id={ids.expiry} className="input" value={form.expiry} onChange={(e) => setForm((cur) => ({ ...cur, expiry: e.target.value }))}>
                {EXPIRY_CHOICES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="btn-row">
              <button type="submit" className="btn btn-primary" disabled={busy === 'create'}>
                {busy === 'create' ? 'Creating…' : 'Create key'}
              </button>
            </div>
          </form>
        ))}
      <LiveMessage message={message} />
      <ApiGuide base={base} />
    </section>
  )
}
