// Email: the link that confirms someone's address, and the note that tells someone who is away that people
// wrote to them. Sent over SMTP (nodemailer) with the settings from config.js mailConfigFromEnv().
// An email never carries what a message says, only who wrote: messages are stored encrypted, and an email
// (plain text, kept in inboxes) would undo that.

const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 }

/** Sends through SMTP: { transport: a connection URL or { host, port, secure, auth }, from }. */
export function createMailer({ transport, from }) {
  let transporter = null
  return {
    from,
    async send({ to, subject, text, html }) {
      if (!transporter) {
        const { default: nodemailer } = await import('nodemailer')
        transporter = nodemailer.createTransport(typeof transport === 'string' ? { url: transport, ...TIMEOUTS } : { ...transport, ...TIMEOUTS })
      }
      await transporter.sendMail({ from, to, subject, text, html })
    },
  }
}

/** On your computer without SMTP settings ("npm run dev"): emails are printed in the terminal instead of sent. */
export function createLogMailer(log = console.log) {
  return {
    from: 'ReferBuddy (printed here, not sent)',
    async send({ to, subject, text }) {
      log(`\n  ---- Email (not sent: no SMTP settings) ----\n  To: ${to}\n  Subject: ${subject}\n\n${text.replace(/^/gm, '  ')}\n  -------------------------------------------\n`)
    },
  }
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
/** One line, so a name can never start a new header or paragraph. */
const oneLine = (s) => String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const who = ({ name, username }) => (oneLine(name) ? `${oneLine(name)} (@${username})` : `@${username}`)
const firstName = (name) => oneLine(name).split(' ')[0]

/** A simple, readable HTML version of the same email (every value escaped). */
function htmlEmail({ greeting, lines, button, footer }) {
  const p = (text) => `<p style="margin:0 0 14px">${escapeHtml(text)}</p>`
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f1;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0b0b0b">
<div style="max-width:520px;margin:0 auto;background:#fcfcfb;border:1px solid rgba(11,11,11,.1);border-radius:12px;padding:24px">
<p style="margin:0 0 16px;font-weight:700;color:#256abf">ReferBuddy</p>
${p(greeting)}${lines.map(p).join('')}
<p style="margin:20px 0"><a href="${escapeHtml(button.href)}" style="display:inline-block;padding:10px 16px;background:#256abf;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(button.label)}</a></p>
<p style="margin:16px 0 0;font-size:12px;color:#696863">${escapeHtml(footer)}</p>
</div></body></html>`
}

/**
 * The away-email: who wrote while they were away (senders: [{ name, username, count }], newest first),
 * never what they wrote.
 */
export function awayEmail({ name, senders, appUrl }) {
  const total = senders.reduce((n, s) => n + s.count, 0)
  const [first] = senders
  const subject =
    senders.length === 1
      ? `${oneLine(first.name) || `@${first.username}`} sent you ${total === 1 ? 'a message' : `${total} messages`} on ReferBuddy`
      : `${plural(total, 'new message')} from ${senders.length} people on ReferBuddy`
  const shown = senders.slice(0, 5).map((s) => `${who(s)}: ${plural(s.count, 'message')}`)
  const more = senders.length - 5
  if (more > 0) shown.push(more === 1 ? 'and 1 more person' : `and ${more} more people`)
  const greeting = firstName(name) ? `Hi ${firstName(name)},` : 'Hi,'
  const intro = 'While you were away, you got new messages on ReferBuddy:'
  const footer =
    "You get one email like this each time you're away and someone writes to you, and no more until you're back. " +
    "Turn it off in ReferBuddy under Account → Notifications."
  const text = [greeting, '', intro, ...shown.map((line) => `  • ${line}`), '', `Read them: ${appUrl}`, '', footer].join('\n')
  const html = htmlEmail({ greeting, lines: [intro, ...shown.map((line) => `• ${line}`)], button: { href: appUrl, label: 'Open ReferBuddy' }, footer })
  return { subject, text, html }
}

/** The link that confirms an address (valid for `hours`). */
export function verifyEmail({ name, link, hours }) {
  const greeting = firstName(name) ? `Hi ${firstName(name)},` : 'Hi,'
  const intro = 'Confirm this email address for your ReferBuddy account, so ReferBuddy can tell you about new messages while you are away.'
  const footer = `The link works once, for ${plural(hours, 'hour')}. If you didn't ask for this, ignore this email: nothing is sent to this address unless it is confirmed.`
  const text = [greeting, '', intro, '', `Confirm: ${link}`, '', footer].join('\n')
  const html = htmlEmail({ greeting, lines: [intro], button: { href: link, label: 'Confirm my email' }, footer })
  return { subject: 'Confirm your email for ReferBuddy', text, html }
}
