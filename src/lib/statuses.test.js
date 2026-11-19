import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_STATUSES, STATUSES_VERSION, upgradeStatuses } from './constants.js'
import { backupJson, parseBackup } from './io.js'

const V1 = [
  { id: 'directly-applied', label: 'Directly applied', color: 'blue' },
  { id: 'asked-referral', label: 'Asked for referral', color: 'orange' },
  { id: 'got-referral', label: 'Got referral', color: 'aqua' },
  { id: 'applied-referral', label: 'Applied with referral', color: 'yellow' },
  { id: 'accepted-oa', label: 'Accepted for OA', color: 'violet' },
  { id: 'rejected', label: 'Rejected', color: 'red' },
]
const labels = (list) => list.map((s) => s.label)

test('defaults include "Nobody gave referral" right after "Got referral"', () => {
  const l = labels(DEFAULT_STATUSES)
  assert.equal(l.indexOf('Nobody gave referral'), l.indexOf('Got referral') + 1)
  assert.equal(new Set(DEFAULT_STATUSES.map((s) => s.id)).size, DEFAULT_STATUSES.length)
  assert.equal(new Set(DEFAULT_STATUSES.map((s) => s.color)).size, DEFAULT_STATUSES.length)
})

test('missing or empty lists get the defaults', () => {
  assert.equal(upgradeStatuses(undefined), DEFAULT_STATUSES)
  assert.equal(upgradeStatuses([], 1), DEFAULT_STATUSES)
})

test('an untouched v1 list becomes the current defaults', () => {
  assert.deepEqual(upgradeStatuses(V1), DEFAULT_STATUSES)
  assert.deepEqual(upgradeStatuses(V1, 1), DEFAULT_STATUSES)
})

test('a customised v1 list keeps its edits and gains the new status after "Got referral"', () => {
  const custom = [...V1.slice(0, 5), { id: 'x', label: 'Interview', color: 'green' }, V1[5]]
  custom[0] = { ...custom[0], label: 'Applied directly' }
  const up = upgradeStatuses(custom, 1)
  assert.deepEqual(labels(up), [
    'Applied directly', 'Asked for referral', 'Got referral', 'Nobody gave referral',
    'Applied with referral', 'Accepted for OA', 'Interview', 'Rejected',
  ])
  assert.equal(up.find((s) => s.id === 'no-referral').color, 'magenta') // yellow is taken in v1
})

test('lists without "Got referral" get the new status at the end', () => {
  const up = upgradeStatuses([{ id: 'a', label: 'Applied', color: 'blue' }], 1)
  assert.deepEqual(labels(up), ['Applied', 'Nobody gave referral'])
  assert.equal(up[1].color, 'yellow')
})

test('not added twice (matched by id or label), and never re-added once a v2 list drops it', () => {
  const byLabel = [{ id: 'mine', label: 'nobody gave referral ', color: 'red' }]
  assert.equal(upgradeStatuses(byLabel, 1), byLabel)
  const v2WithoutIt = V1.slice(0, 3)
  assert.equal(upgradeStatuses(v2WithoutIt, STATUSES_VERSION), v2WithoutIt)
})

test('backups record the status version and old backups are upgraded on import', () => {
  const exported = JSON.parse(backupJson([], DEFAULT_STATUSES))
  assert.equal(exported.statusesVersion, STATUSES_VERSION)
  const oldBackup = JSON.stringify({ jobs: [], statuses: V1 })
  assert.deepEqual(parseBackup(oldBackup).statuses, DEFAULT_STATUSES)
  const noStatuses = JSON.stringify({ jobs: [] })
  assert.deepEqual(parseBackup(noStatuses).statuses, [])
})
