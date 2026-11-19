// npm run set-password         create or change your login in the local database (creates the pepper in .env the first time)
// npm run set-password:show    the same, showing the password as you type
// npm run set-password:vercel  the same for your Vercel deployment, using the settings pulled into .env.production.local
import { createInterface } from 'node:readline/promises'
import path from 'node:path'
import { ROOT, createPepper, databaseConfig, envFile, envFileChosen, loadEnv, readPepper } from './config.js'
import { openDatabase } from './db.js'
import { hashPassword, passwordProblem } from './password.js'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SHOW_PASSWORD = process.argv.includes('--show')

async function askVisible(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

/** Read a password from the terminal; each character is echoed as * (or as itself with --show). */
function askPassword(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process
    stdout.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const chars = []
    let escape = 0 // 1: just saw ESC, 2: inside an escape sequence (arrow keys etc. are ignored)
    const done = (fn) => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      stdout.write('\n')
      fn()
    }
    function onData(chunk) {
      for (const ch of chunk) {
        if (escape === 1) {
          escape = ch === '[' || ch === 'O' ? 2 : 0
          continue
        }
        if (escape === 2) {
          if (ch >= '@' && ch <= '~') escape = 0
          continue
        }
        if (ch === '\u001b') escape = 1
        else if (ch === '\r' || ch === '\n') return done(() => resolve(chars.join('')))
        else if (ch === '\u0003' || ch === '\u0004') return done(() => reject(new Error('Cancelled.')))
        else if (ch === '\u007f' || ch === '\b') {
          if (chars.length) {
            chars.pop()
            stdout.write('\b \b')
          }
        } else if (ch >= ' ') {
          chars.push(ch)
          stdout.write(SHOW_PASSWORD ? ch : '*')
        }
      }
      escape = 0 // a key's escape sequence arrives in one chunk; a lone Esc must not eat the next key
    }
    stdin.on('data', onData)
  })
}

async function readPipedLines() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.split(/\r?\n/)
}

function checkEmail(email) {
  if (!EMAIL.test(email) || email.length > 320) throw new Error('That does not look like an email address.')
}

async function main() {
  const file = envFile()
  loadEnv(file)
  const database = databaseConfig()
  if (envFileChosen() && !database.remote) {
    throw new Error(
      `No Turso database address (TURSO_DATABASE_URL or another *_URL starting with libsql://) is in ${path.relative(ROOT, file)}.\n` +
        'Pull your Vercel settings first: npx vercel env pull .env.production.local --environment=production\n' +
        '(If the Turso variables were marked Sensitive in Vercel, they stay hidden: turn that off, or copy them from turso.tech.)',
    )
  }

  // The hosted database must use the pepper the deployment uses, so never invent one for it.
  let pepper = readPepper(file)
  if (!pepper && database.remote) {
    if (!process.stdin.isTTY) {
      throw new Error(
        `JOB_TRACKER_PEPPER is not in ${path.relative(ROOT, file)}.\n` +
          'Add it in Vercel (Settings > Environment Variables; make one with "npm run pepper"), pull the settings again\n' +
          '(npx vercel env pull .env.production.local --environment=production) and re-run this command.',
      )
    }
    // Vercel does not hand back "Sensitive" variables, so ask for it instead.
    console.log(`JOB_TRACKER_PEPPER is not in ${path.relative(ROOT, file)} (Vercel keeps Sensitive values hidden).`)
    const pasted = (await askPassword('Paste the JOB_TRACKER_PEPPER value you set in Vercel: ')).trim()
    process.env.JOB_TRACKER_PEPPER = pasted
    pepper = readPepper(file) // validates the format
    if (!pepper) throw new Error('No pepper given.')
  }

  const repo = openDatabase(database)
  try {
    await repo.ready
    const existing = await repo.getAccount()
    let email, password, repeat
    if (process.stdin.isTTY) {
      console.log(`${existing ? `Changing the login for ${existing.email}` : 'Create your Job Tracker login'} (database: ${database.label}).`)
      email = (await askVisible(`Email${existing ? ` [${existing.email}]` : ''}: `)) || existing?.email || ''
      checkEmail(email)
      if (!SHOW_PASSWORD) console.log('(Each character shows as *. To see the password as you type, run: npm run set-password:show)')
      password = await askPassword('Password (at least 12 characters): ')
      const problem = passwordProblem(password, email)
      if (problem) throw new Error(problem)
      repeat = await askPassword('Repeat password: ')
    } else {
      if (process.env.MSYSTEM) {
        console.error('Tip: Git Bash cannot hide what you type. Run this in PowerShell or Command Prompt instead.')
        process.stdout.write('Email, then password, then the password again (one per line):\n')
      }
      // Non-interactive: email, password and (optionally) the repeat on separate lines of stdin.
      const lines = await readPipedLines()
      email = (lines[0] || '').trim() || existing?.email || ''
      password = lines[1] || ''
      repeat = lines[2] || password // the repeat line is optional (a trailing newline leaves it empty)
      checkEmail(email)
      const problem = passwordProblem(password, email)
      if (problem) throw new Error(problem)
    }
    if (password !== repeat) throw new Error('The passwords did not match.')

    const created = !pepper
    if (created) pepper = createPepper(file)

    await repo.setAccount(email, await hashPassword(password, pepper))
    console.log(`\nSaved. Sign in as ${email}. Any open sessions were signed out.`)
    if (created) {
      console.log(
        `A new password pepper was written to ${path.relative(ROOT, file)}. Back it up somewhere safe, separately from the\n` +
          'data/ folder: without it the password cannot be checked and you would have to run this command again.',
      )
    }
  } finally {
    repo.close()
  }
}

main().catch((err) => {
  console.error(`\n${err.message}`)
  process.exit(1)
})
