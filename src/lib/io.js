import { STATUSES_VERSION, upgradeStatuses } from './constants.js'
import { sanitizeJob, sanitizeStatus } from './jobs.js'
import { getReferrer } from './referrer.js'

export function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function backupJson(jobs, statuses) {
  return JSON.stringify(
    { app: 'job-tracker', version: 1, exportedAt: new Date().toISOString(), statusesVersion: STATUSES_VERSION, statuses, jobs },
    null,
    2,
  )
}

export function parseBackup(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('That file is not valid JSON.')
  }
  if (!data || !Array.isArray(data.jobs)) throw new Error('That file is not a Job Tracker backup.')
  const statuses = Array.isArray(data.statuses) ? data.statuses.map(sanitizeStatus).filter(Boolean) : []
  return {
    jobs: data.jobs.map(sanitizeJob).filter(Boolean),
    // [] means "the file has no statuses": importing keeps the current ones
    statuses: statuses.length ? upgradeStatuses(statuses, data.statusesVersion) : [],
  }
}

const csvCell = (v) => {
  let s = String(v ?? '')
  // A leading = + - @ (or tab/CR) would make Excel/Sheets run the cell as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function jobsCsv(jobs, statusById) {
  const cols = [
    ['Company', (j) => j.company],
    ['Role', (j) => j.role],
    ['Job ID', (j) => j.jobId],
    ['Job link', (j) => j.jobLink],
    ['Status', (j) => statusById.get(j.status)?.label || ''],
    ['Applied on', (j) => j.appliedOn],
    ['Location', (j) => j.location],
    ['Source', (j) => j.source],
    ['Referred by', (j) => getReferrer(j).name],
    ['Referrer LinkedIn', (j) => getReferrer(j).url],
    ['Notes', (j) => j.notes],
    ['Added', (j) => j.createdAt],
    ['Last updated', (j) => j.updatedAt],
  ]
  const lines = [cols.map(([h]) => h).join(',')]
  for (const j of jobs) lines.push(cols.map(([, get]) => csvCell(get(j))).join(','))
  return `﻿${lines.join('\r\n')}` // BOM so Excel reads UTF-8
}

export const dateStamp = () => new Date().toISOString().slice(0, 10)
