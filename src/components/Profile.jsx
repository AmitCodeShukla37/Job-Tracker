import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { colorVar } from '../lib/constants.js'
import { cls, formatDate, safeHref } from '../lib/format.js'
import { computeProfile, filterApplications, percentLabel } from '../lib/profileStats.js'
import { Icon } from './Icon.jsx'
import { Avatar, Headline } from './Person.jsx'
import { ReferrerLink } from './Referrer.jsx'
import { StatusChip } from './Status.jsx'
import './Profile.css'

/**
 * Profile overview: details, progress (headline numbers and two charts), referral contacts,
 * companies applied to and previous applications. Nothing here edits anything.
 *
 * <Profile
 *   person={{ name, username, email?, memberSince?,     // email / memberSince only on your own profile
 *             id | userId, avatarVersion, company, jobTitle, college }}  // photo and headline (details only)
 *   counts={{ followers, following } | null}           // null while loading (or when loading failed)
 *   countsFailed={false}                                // true: loading the counts failed (says so, not "loading")
 *   onRetryCounts={() => {}}                            // offered as "Try again" when countsFailed
 *   jobs={[...]}                                        // yours (full) or theirs (no notes / history)
 *   statuses={[{ id, label, color }]}                   // the owner's statuses, in their order
 *   readOnly={false}                                    // true on someone else's profile
 *   onOpenPeople={(tab) => {}}                          // 'followers' | 'following'; your own profile only
 * />
 *
 * Every number comes from lib/profileStats.js (definitions there). Notes are never shown, and links
 * are rendered only when they are http(s).
 */

const NONE = []
const PREVIEW = 10 // previous applications listed before "Show all"

const str = (v) => (v == null ? '' : String(v).trim())
const count = (n) => Number(n || 0).toLocaleString()
const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`
const toCount = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 'YYYY-MM-DD' as a local date (no timezone shift). */
function localDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(y, m - 1, d)
}

const shortDay = (ymd) => localDate(ymd).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

/** "17–23 Nov"; with the year when the week isn't (all) in the current year. */
function weekRange(week, thisYear) {
  const a = localDate(week.start)
  const b = localDate(week.end)
  const options = { day: 'numeric', month: 'short' }
  if (a.getFullYear() !== thisYear || b.getFullYear() !== thisYear) options.year = 'numeric'
  try {
    return new Intl.DateTimeFormat(undefined, options).formatRange(a, b)
  } catch {
    return `${a.toLocaleDateString(undefined, options)} – ${b.toLocaleDateString(undefined, options)}`
  }
}

function monthYear(iso) {
  const d = new Date(str(iso))
  return str(iso) && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : ''
}

/** A dash for "nothing here" that screen readers read as "None". */
function None() {
  return (
    <>
      <span className="muted" aria-hidden="true">
        —
      </span>
      <span className="sr-only">None</span>
    </>
  )
}

// details={false}: leave out the name/avatar/counts header when the page already shows one (someone's profile page).
export default function Profile({
  person,
  counts = null,
  countsFailed = false,
  onRetryCounts,
  jobs = NONE,
  statuses = NONE,
  readOnly = false,
  onOpenPeople,
  details = true,
}) {
  const titleId = useId()
  const jobList = Array.isArray(jobs) ? jobs : NONE
  const statusList = Array.isArray(statuses) ? statuses : NONE
  const stats = useMemo(() => computeProfile(jobList, statusList, { useHistory: !readOnly }), [jobList, statusList, readOnly])
  const statusById = useMemo(() => new Map(statusList.filter(Boolean).map((s) => [s.id, s])), [statusList])
  const name = str(person?.name)
  const username = str(person?.username)
  const who = name || (username ? `@${username}` : 'This person')
  const section = { stats, statusById, readOnly, who }

  return (
    <section
      className="profile-overview"
      aria-labelledby={details ? titleId : undefined}
      aria-label={details ? undefined : `${who === 'This person' ? 'Profile' : `${who}'s`} overview`}
    >
      {details && (
        <Details
          titleId={titleId}
          person={person}
          name={name}
          username={username}
          email={readOnly ? '' : str(person?.email)}
          since={readOnly ? '' : monthYear(person?.memberSince)}
          counts={counts}
          countsFailed={Boolean(countsFailed)}
          onRetryCounts={typeof onRetryCounts === 'function' ? onRetryCounts : null}
          onOpenPeople={!readOnly && typeof onOpenPeople === 'function' ? onOpenPeople : null}
        />
      )}
      <Progress {...section} />
      <ReferralContacts {...section} />
      <Companies {...section} />
      <PreviousApplications {...section} />
    </section>
  )
}

/* ---------- 1. Details ---------- */

function Details({ titleId, person, name, username, email, since, counts, countsFailed, onRetryCounts, onOpenPeople }) {
  return (
    <header className="card profile-details">
      <Avatar person={{ ...person, name, username }} className="profile-avatar" />
      <div className="profile-ident">
        <h2 id={titleId} className="profile-title">
          {name || (username ? `@${username}` : 'Profile')}
        </h2>
        <Headline person={person} className="profile-headline" />
        {name && username && <p className="profile-handle">@{username}</p>}
        {(email || since) && (
          <p className="profile-meta">
            {email && (
              <span className="profile-email">
                <Icon name="at" size={14} />
                <span className="profile-email-text">
                  <span className="sr-only">Email: </span>
                  {email}
                </span>
              </span>
            )}
            {since && <span>Member since {since}</span>}
          </p>
        )}
        <FollowCounts counts={counts} failed={countsFailed} onRetry={onRetryCounts} onOpen={onOpenPeople} />
      </div>
    </header>
  )
}

function FollowCounts({ counts, failed, onRetry, onOpen }) {
  // Nothing is loading any more, so no busy skeleton (it would never finish): say so instead.
  if (!counts && failed) {
    return (
      <p className="profile-follow">
        <span>Couldn't load follower counts.</span>
        {onRetry && (
          <button type="button" className="profile-textbtn" onClick={onRetry}>
            Try again
          </button>
        )}
      </p>
    )
  }
  if (!counts) {
    return (
      <p className="profile-follow" aria-busy="true">
        <span className="sr-only">Loading follower counts…</span>
        <span aria-hidden="true">
          <span className="profile-skeleton" /> followers <span className="profile-sep">·</span> <span className="profile-skeleton" />{' '}
          following
        </span>
      </p>
    )
  }
  const followers = toCount(counts.followers)
  const following = toCount(counts.following)
  const items = [
    { tab: 'followers', n: followers, word: followers === 1 ? 'follower' : 'followers' },
    { tab: 'following', n: following, word: 'following' },
  ]
  return (
    <p className="profile-follow">
      {items.map(({ tab, n, word }, i) => (
        <Fragment key={tab}>
          {i > 0 && (
            <span className="profile-sep" aria-hidden="true">
              ·
            </span>
          )}
          {onOpen ? (
            <button type="button" className="profile-follow-btn" onClick={() => onOpen(tab)}>
              <strong>{count(n)}</strong> {word}
            </button>
          ) : (
            <span>
              <strong>{count(n)}</strong> {word}
            </span>
          )}
        </Fragment>
      ))}
    </p>
  )
}

/* ---------- 2. Progress ---------- */

function Progress({ stats, readOnly, who }) {
  const headingId = useId()
  const { kpis, weeks, breakdown, referralFlow } = stats
  const total = kpis.total
  const share = (n) => (total ? `${percentLabel(n, total)} of applications` : '')
  const month = new Date().toLocaleDateString(undefined, { month: 'long' })
  const tiles = [
    { label: 'Total applications', value: total, sub: kpis.companies ? `At ${plural(kpis.companies, 'company', 'companies')}` : '' },
    { label: 'Active', value: kpis.active, sub: 'Not rejected' },
    { label: 'With a referral', value: kpis.withReferral, sub: share(kpis.withReferral) },
    { label: 'Reached OA', value: kpis.reachedOa, sub: share(kpis.reachedOa) },
    { label: 'Rejected', value: kpis.rejected, sub: share(kpis.rejected) },
    { label: 'Applied this month', value: kpis.appliedThisMonth, sub: `In ${month}` },
  ]

  return (
    <section className="card profile-panel" aria-labelledby={headingId}>
      <h3 id={headingId}>{readOnly ? 'Progress' : 'Your progress'}</h3>
      <dl className="profile-kpis">
        {tiles.map((t) => (
          <div key={t.label} className="profile-kpi">
            <dt>{t.label}</dt>
            <dd className="profile-kpi-value">{count(t.value)}</dd>
            {t.sub && <dd className="profile-kpi-sub">{t.sub}</dd>}
          </div>
        ))}
      </dl>
      {referralFlow && kpis.referralAsks > 0 && (
        <p className="profile-conversion">
          <strong>
            {count(kpis.referralGot)} of {plural(kpis.referralAsks, 'referral ask')}
          </strong>{' '}
          got a referral ({percentLabel(kpis.referralGot, kpis.referralAsks)})
          {kpis.referralWaiting > 0 && <span className="muted"> · {count(kpis.referralWaiting)} still waiting for an answer</span>}
        </p>
      )}
      {total === 0 ? (
        <p className="profile-empty">
          {readOnly ? `${who} hasn't added any applications yet.` : 'Your charts appear here once you add applications.'}
        </p>
      ) : (
        <div className="profile-charts">
          <WeeklyFigure weeks={weeks} />
          <StatusFigure rows={breakdown} total={total} />
        </div>
      )}
    </section>
  )
}

/** A chart with its title, and a toggle between the chart and the same numbers as a table. */
function ChartFigure({ title, subtitle, table, children }) {
  const titleId = useId()
  const [asTable, setAsTable] = useState(false)
  const showTable = Boolean(asTable && table)
  return (
    <figure className="profile-chart" aria-labelledby={titleId}>
      <div className="profile-chart-head">
        <div className="profile-chart-titles">
          <h4 id={titleId} className="profile-chart-title">
            {title}
          </h4>
          {subtitle && <p className="profile-chart-sub">{subtitle}</p>}
        </div>
        {table && (
          <button type="button" className="profile-textbtn" onClick={() => setAsTable((v) => !v)}>
            {showTable ? 'Show as chart' : 'Show as table'}
          </button>
        )}
      </div>
      {showTable ? table : children}
    </figure>
  )
}

/** [ref, width in px] of an element, kept up to date as it resizes. */
function useWidth() {
  const ref = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const measure = () => setWidth(Math.floor(el.getBoundingClientRect().width))
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

/**
 * Hover / focus tooltips for the marks of one chart. The chart is a single tab stop: once it has
 * keyboard focus, the arrow keys (and Home / End) move between marks and Escape hides the tip; the
 * mark's value is also announced. Pointer: hover shows a mark's tip; on touch, a tap pins it until
 * the next tap elsewhere.
 * Returns { active, target, mark, said }: target goes on the focusable chart element, mark(i) on
 * each mark's hit area, said is the text for a polite live region.
 */
function useBarTips(size, { initial, describe }) {
  const ref = useRef(null)
  const cursorRef = useRef(null) // the keyboard position, current even between renders (quick key presses)
  const [hover, setHover] = useState(null)
  const [cursor, setCursorState] = useState(null)
  const [focused, setFocused] = useState(false)
  const [said, setSaid] = useState('')
  const clamp = (i) => Math.min(size - 1, Math.max(0, i))
  const setCursor = (i) => {
    cursorRef.current = i
    setCursorState(i)
  }

  useEffect(() => {
    if (hover == null) return undefined
    const away = (e) => {
      if (!ref.current?.contains(e.target)) setHover(null)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [hover])

  function go(i) {
    const next = clamp(i)
    setCursor(next)
    setHover(null)
    setSaid(describe(next))
  }

  const target = {
    ref,
    tabIndex: 0,
    onFocus: (e) => {
      setFocused(true)
      let keyboard = true
      try {
        keyboard = e.currentTarget.matches(':focus-visible')
      } catch {
        // :focus-visible unsupported: treat focus as keyboard focus
      }
      if (keyboard && cursorRef.current == null) setCursor(clamp(initial))
    },
    onBlur: () => {
      setFocused(false)
      setSaid('')
    },
    onKeyDown: (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
      const at = cursorRef.current
      if (step) go(at == null ? initial : at + step)
      else if (e.key === 'Home') go(0)
      else if (e.key === 'End') go(size - 1)
      else if (e.key === 'Escape' && (at != null || hover != null)) {
        setCursor(null)
        setHover(null)
      } else return
      e.preventDefault()
    },
    onPointerLeave: (e) => {
      if (e.pointerType !== 'touch') setHover(null)
    },
  }
  const mark = (i) => ({
    onPointerEnter: (e) => {
      if (e.pointerType !== 'touch') setHover(i)
    },
    onPointerDown: (e) => {
      if (e.pointerType === 'touch') setHover((h) => (h === i ? null : i))
    },
  })
  const raw = hover ?? (focused ? cursor : null)
  return { active: raw != null && raw < size ? raw : null, target, mark, said }
}

/** Tooltip: the value first, then what it is, keyed with a short line in the mark's colour. */
function Tip({ x, y, align, color, value, label }) {
  return (
    <div className={cls('profile-tip', `is-${align}`)} style={{ left: `${x}px`, top: `${y}px`, '--chip': color }} aria-hidden="true">
      <span className="profile-tip-value">{value}</span>
      <span className="profile-tip-label">
        <span className="profile-tip-key" />
        {label}
      </span>
    </div>
  )
}

const tipAlign = (x, width) => (x < 90 ? 'start' : x > width - 90 ? 'end' : 'center')

/** Round tick values: 0..max in steps of 1 up to 5, else ~4 steps of 1/2/5 x 10^n. */
function niceScale(max) {
  if (max <= 5) return { top: Math.max(1, max), step: 1 }
  const rough = max / 4
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rough)
  return { top: Math.ceil(max / step) * step, step }
}

const r2 = (v) => Math.round(v * 100) / 100

/** A column standing on the baseline: square at the bottom, 4px rounded at the top. */
function columnPath(x, top, w, base) {
  const r = Math.min(4, w / 2, base - top)
  return (
    `M${r2(x)},${r2(base)}V${r2(top + r)}A${r2(r)},${r2(r)} 0 0 1 ${r2(x + r)},${r2(top)}` +
    `H${r2(x + w - r)}A${r2(r)},${r2(r)} 0 0 1 ${r2(x + w)},${r2(top + r)}V${r2(base)}Z`
  )
}

function WeeklyFigure({ weeks }) {
  const thisYear = new Date().getFullYear()
  const n = weeks.length
  const total = weeks.reduce((sum, w) => sum + w.count, 0)
  const names = weeks.map((w, i) => (i === n - 1 ? `This week (${weekRange(w, thisYear)})` : weekRange(w, thisYear)))
  const busiest = weeks.reduce((best, w, i) => (w.count > weeks[best].count ? i : best), 0)
  const summary = total
    ? `Column chart of applications per week for the last ${n} weeks. ${plural(total, 'application')} in all. ` +
      `Busiest week: ${names[busiest]}, ${count(weeks[busiest].count)}. This week so far: ${count(weeks[n - 1].count)}.`
    : ''
  const table = (
    <ScrollTable label="Applications per week">
      <table className="profile-table">
        <caption className="sr-only">Applications per week, last {n} weeks</caption>
        <thead>
          <tr>
            <th scope="col">Week (Monday to Sunday)</th>
            <th scope="col" className="profile-num">
              Applications
            </th>
          </tr>
        </thead>
        <tbody>
          {weeks.map((w, i) => (
            <tr key={w.start}>
              <th scope="row" className="profile-nowrap">
                {names[i]}
              </th>
              <td className="profile-num">{count(w.count)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollTable>
  )
  return (
    <ChartFigure
      title="Applications per week"
      subtitle={total ? `${plural(total, 'application')} in the last ${n} weeks, by date applied` : `Last ${n} weeks`}
      table={total ? table : null}
    >
      {total ? (
        <WeeklyChart weeks={weeks} names={names} label={summary} />
      ) : (
        <p className="profile-empty">No applications in the last {n} weeks.</p>
      )}
    </ChartFigure>
  )
}

const PLOT_TOP = 14 // room above the tallest column
const PLOT_HEIGHT = 176
const AXIS_BAND = 24 // the week labels under the baseline
const MAX_BAR = 24

function WeeklyChart({ weeks, names, label }) {
  const [plotRef, width] = useWidth()
  const hintId = useId()
  const n = weeks.length
  const tips = useBarTips(n, {
    initial: n - 1,
    describe: (i) => `${names[i]}: ${plural(weeks[i].count, 'application')}`,
  })
  const { active } = tips

  const { top, step } = niceScale(Math.max(...weeks.map((w) => w.count)))
  const ticks = []
  for (let t = 0; t <= top; t += step) ticks.push(t)
  const gutter = 10 + String(top).length * 7 // y-axis labels
  const band = width > gutter ? (width - gutter) / n : 0
  const barW = Math.max(2, Math.min(MAX_BAR, Math.round(band * 0.56)))
  const base = PLOT_TOP + PLOT_HEIGHT
  const height = base + AXIS_BAND
  const y = (v) => base - (v / top) * PLOT_HEIGHT
  const cx = (i) => gutter + band * (i + 0.5)
  const labelEvery = Math.max(1, Math.ceil(56 / Math.max(band, 1))) // always including this week

  return (
    <div className="profile-plot" ref={plotRef}>
      {band > 0 && (
        <svg className="profile-svg" width={width} height={height} role="img" aria-label={label} aria-describedby={hintId} {...tips.target}>
          {active != null && (
            <rect className="profile-band" x={r2(gutter + band * active + 1)} y={PLOT_TOP - 8} width={r2(band - 2)} height={PLOT_HEIGHT + 8} rx="4" />
          )}
          {ticks.map((t) => (
            <g key={t}>
              {t > 0 && <line className="profile-gridline" x1={gutter} x2={width} y1={r2(y(t))} y2={r2(y(t))} />}
              <text className="profile-tick" x={gutter - 8} y={r2(y(t))} dy="0.32em" textAnchor="end">
                {t}
              </text>
            </g>
          ))}
          {weeks.map(
            (w, i) => w.count > 0 && <path key={w.start} className="profile-col" d={columnPath(cx(i) - barW / 2, y(w.count), barW, base)} />,
          )}
          <line className="profile-axisline" x1={gutter} x2={width} y1={base} y2={base} />
          {weeks.map(
            (w, i) =>
              (n - 1 - i) % labelEvery === 0 && (
                <text key={w.start} className="profile-tick" x={r2(cx(i))} y={base + 16} textAnchor="middle">
                  {shortDay(w.start)}
                </text>
              ),
          )}
          {weeks.map((w, i) => (
            <rect key={w.start} className="profile-hit" x={r2(gutter + band * i)} y="0" width={r2(band)} height={height} {...tips.mark(i)} />
          ))}
        </svg>
      )}
      <p id={hintId} className="sr-only">
        Use the arrow keys to read each week.
      </p>
      <p className="sr-only" aria-live="polite">
        {tips.said}
      </p>
      {active != null && band > 0 && (
        <Tip
          x={r2(cx(active))}
          y={r2(y(weeks[active].count))}
          align={tipAlign(cx(active), width)}
          color="var(--c-blue)"
          value={plural(weeks[active].count, 'application')}
          label={names[active]}
        />
      )}
    </div>
  )
}

function StatusFigure({ rows, total }) {
  const summary =
    `Bar chart of applications by current status: ` +
    rows.map((r) => `${r.label} ${count(r.count)} (${percentLabel(r.count, total)})`).join(', ') +
    '.'
  const table = (
    <ScrollTable label="Applications by status">
      <table className="profile-table">
        <caption className="sr-only">Applications by current status</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col" className="profile-num">
              Applications
            </th>
            <th scope="col" className="profile-num">
              Share
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.unknown ? 'unknown-status' : `s-${r.id}`}>
              <th scope="row">
                <span className="profile-dot" style={{ '--chip': colorVar(r.color) }} aria-hidden="true" />
                {r.label}
              </th>
              <td className="profile-num">{count(r.count)}</td>
              <td className="profile-num">{percentLabel(r.count, total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollTable>
  )
  return (
    <ChartFigure title="Status breakdown" subtitle={`Where all ${plural(total, 'application')} stand now`} table={table}>
      <StatusChart rows={rows} total={total} label={summary} />
    </ChartFigure>
  )
}

function StatusChart({ rows, total, label }) {
  const max = Math.max(1, ...rows.map((r) => r.count))
  const hintId = useId()
  const tips = useBarTips(rows.length, {
    initial: 0,
    describe: (i) => `${rows[i].label}: ${plural(rows[i].count, 'application')}, ${percentLabel(rows[i].count, total)}`,
  })
  const { active } = tips
  const plotRef = useRef(null)
  const barRefs = useRef([])
  const [tip, setTip] = useState(null)

  // Place the tip at the end of the active bar (measured, since the rows are laid out by CSS).
  useLayoutEffect(() => {
    const plot = plotRef.current
    const bar = active == null ? null : barRefs.current[active]
    if (!plot || !bar) {
      setTip(null)
      return
    }
    const p = plot.getBoundingClientRect()
    const b = bar.getBoundingClientRect()
    const x = b.left - p.left + (b.width * rows[active].count) / max
    setTip({ index: active, x: r2(x), y: r2(b.top - p.top), align: tipAlign(x, p.width) })
  }, [active, rows, max])

  return (
    <div className="profile-plot" ref={plotRef}>
      <div className="profile-srows" role="img" aria-label={label} aria-describedby={hintId} {...tips.target}>
        {rows.map((r, i) => {
          const pct = (r.count / max) * 100
          return (
            <div
              key={r.unknown ? 'unknown-status' : `s-${r.id}`}
              className={cls('profile-srow', active === i && 'is-active')}
              style={{ '--chip': colorVar(r.color) }}
              {...tips.mark(i)}
            >
              <span className="profile-slabel">{r.label}</span>
              <svg
                ref={(el) => {
                  barRefs.current[i] = el
                }}
                className="profile-sbar"
                focusable="false"
              >
                {r.count > 0 && (
                  <>
                    <rect width={`${r2(pct)}%`} height="100%" rx="4" />
                    <rect width={`${r2(pct / 2)}%`} height="100%" />
                  </>
                )}
              </svg>
              <span className="profile-sfig">
                <span className="profile-sfig-n">{count(r.count)}</span>
                <span className="profile-sfig-p">{percentLabel(r.count, total)}</span>
              </span>
            </div>
          )
        })}
      </div>
      <p id={hintId} className="sr-only">
        Use the arrow keys to read each status.
      </p>
      <p className="sr-only" aria-live="polite">
        {tips.said}
      </p>
      {tip && tip.index === active && rows[active] && (
        <Tip
          x={tip.x}
          y={tip.y}
          align={tip.align}
          color={colorVar(rows[active].color)}
          value={`${plural(rows[active].count, 'application')} · ${percentLabel(rows[active].count, total)}`}
          label={rows[active].label}
        />
      )}
    </div>
  )
}

/* ---------- Tables ---------- */

/** Wide tables scroll sideways inside this box; when they do, it can be focused to scroll with the keyboard. */
function ScrollTable({ label, children }) {
  const ref = useRef(null)
  const [overflows, setOverflows] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const check = () => setOverflows(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', check)
      return () => window.removeEventListener('resize', check)
    }
    const observer = new ResizeObserver(check)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [])
  const scrollable = overflows ? { tabIndex: 0, role: 'region', 'aria-label': `${label} (scrolls sideways)` } : {}
  return (
    <div ref={ref} className="profile-table-wrap" {...scrollable}>
      {children}
    </div>
  )
}

/* ---------- 3. Referral contacts ---------- */

function ReferralContacts({ stats, statusById, readOnly, who }) {
  const headingId = useId()
  const { contacts } = stats
  return (
    <section className="card profile-panel" aria-labelledby={headingId}>
      <h3 id={headingId}>
        Referral contacts {contacts.length > 0 && <span className="profile-h-count">{count(contacts.length)}</span>}
      </h3>
      {contacts.length === 0 ? (
        <p className="profile-empty">
          {readOnly
            ? `${who} hasn't recorded any referral contacts yet.`
            : 'No referral contacts yet. When you note who referred you (or who you asked) on an application, they show up here.'}
        </p>
      ) : (
        <ScrollTable label="Referral contacts">
          <table className="profile-table">
            <caption className="sr-only">Referral contacts, most applications first</caption>
            <thead>
              <tr>
                <th scope="col">Contact</th>
                <th scope="col">Companies asked about</th>
                <th scope="col" className="profile-num">
                  Applications
                </th>
                <th scope="col">Latest status</th>
              </tr>
            </thead>
            <tbody>
              {contacts.map((c) => (
                <tr key={c.key}>
                  <th scope="row" className="profile-person">
                    <ReferrerLink referrer={c.referrer} />
                  </th>
                  <td className="profile-wrap">{c.companies.length ? c.companies.join(', ') : <None />}</td>
                  <td className="profile-num">{count(c.count)}</td>
                  <td>
                    <StatusChip status={statusById.get(c.latestStatus)} small />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </section>
  )
}

/* ---------- 4. Companies applied ---------- */

function Companies({ stats, statusById, readOnly, who }) {
  const headingId = useId()
  const { companies } = stats
  return (
    <section className="card profile-panel" aria-labelledby={headingId}>
      <h3 id={headingId}>
        Companies applied {companies.length > 0 && <span className="profile-h-count">{count(companies.length)}</span>}
      </h3>
      {companies.length === 0 ? (
        <p className="profile-empty">
          {readOnly ? `${who} hasn't applied anywhere yet.` : 'No companies yet. Every company you apply to is listed here.'}
        </p>
      ) : (
        <ScrollTable label="Companies applied">
          <table className="profile-table">
            <caption className="sr-only">Companies applied to, most recent first</caption>
            <thead>
              <tr>
                <th scope="col">Company</th>
                <th scope="col" className="profile-num">
                  Applications
                </th>
                <th scope="col">Roles</th>
                <th scope="col">Last applied</th>
                <th scope="col">Latest status</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.key || 'no-company'}>
                  <th scope="row" className="profile-company">
                    {c.name || <span className="muted">No company given</span>}
                  </th>
                  <td className="profile-num">{count(c.count)}</td>
                  <td className="profile-wrap">{c.roles.length ? c.roles.join(', ') : <None />}</td>
                  <td className="profile-nowrap">{c.lastApplied ? formatDate(c.lastApplied) : <None />}</td>
                  <td>
                    <StatusChip status={statusById.get(c.latestStatus)} small />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </section>
  )
}

/* ---------- 5. Previous applications ---------- */

function PreviousApplications({ stats, statusById, readOnly, who }) {
  const headingId = useId()
  const tableId = useId()
  const [query, setQuery] = useState('')
  const [showAll, setShowAll] = useState(false)
  const all = stats.applications
  const matches = useMemo(() => filterApplications(all, query, statusById), [all, query, statusById])
  const shown = showAll ? matches : matches.slice(0, PREVIEW)
  const q = query.trim()

  return (
    <section className="card profile-panel" aria-labelledby={headingId}>
      <div className="profile-head">
        <h3 id={headingId}>
          Previous applications {all.length > 0 && <span className="profile-h-count">{count(all.length)}</span>}
        </h3>
        {all.length > 0 && (
          <div className="profile-filter">
            <Icon name="search" />
            <input
              className="input input-sm"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by company, role, status…"
              aria-label="Filter previous applications"
              aria-controls={matches.length ? tableId : undefined}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        )}
      </div>

      {all.length === 0 ? (
        <p className="profile-empty">
          {readOnly ? `${who} hasn't added any applications yet.` : 'No applications yet. Everything you apply to is listed here, newest first.'}
        </p>
      ) : matches.length === 0 ? (
        <p className="profile-empty">No applications match “{q}”.</p>
      ) : (
        <ScrollTable label="Previous applications">
          <table id={tableId} className="profile-table">
            <caption className="sr-only">Previous applications, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Company</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Applied</th>
                <th scope="col">
                  <span className="sr-only">Job posting</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((a, i) => {
                const title = `${a.role || 'Untitled role'} at ${a.company || 'unknown company'}`
                const href = safeHref(a.link)
                return (
                  <tr key={a.id || `row-${i}`}>
                    <th scope="row" className="profile-company">
                      {a.company || <None />}
                    </th>
                    <td className="profile-role">{a.role || <span className="muted">Untitled role</span>}</td>
                    <td>
                      <StatusChip status={statusById.get(a.status)} small />
                    </td>
                    <td className="profile-nowrap">{a.appliedOn ? formatDate(a.appliedOn) : <None />}</td>
                    <td className="profile-linkcell">
                      {href && (
                        <a
                          className="icon-btn"
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Job posting for ${title} (opens in a new tab)`}
                          title="Open job posting"
                        >
                          <Icon name="external" />
                        </a>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </ScrollTable>
      )}

      <p className="sr-only" role="status">
        {q ? `${plural(matches.length, 'application')} ${matches.length === 1 ? 'matches' : 'match'} “${q}”.` : ''}
      </p>
      {matches.length > PREVIEW && (
        <div className="profile-foot">
          <span className="muted">
            Showing {count(shown.length)} of {count(matches.length)}
          </span>
          <button type="button" className="btn btn-sm" aria-expanded={showAll} aria-controls={tableId} onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Show fewer' : `Show all (${count(matches.length)})`}
          </button>
        </div>
      )}
    </section>
  )
}
