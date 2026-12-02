import test from 'node:test'
import assert from 'node:assert/strict'
import { callerAllowed } from './flow.mjs'
import { loadConfig } from './config.mjs'

test('VG_ALLOW_ALL: будь-який зовнішній дзвінок приймаємо; без прапорця — лише список; внутрішні — за старими правилами', () => {
  const all = loadConfig({ VG_ALLOW_ALL: '1' })
  assert.equal(all.allowAll, true)
  assert.equal(callerAllowed({ number: '+380501112233', gcid: '7032292574' }, all), true)
  assert.equal(callerAllowed({ number: '0501112233', gcid: '7032292574' }, all), true)
  const off = loadConfig({})
  assert.equal(off.allowAll, false)
  assert.equal(callerAllowed({ number: '+380501112233', gcid: '7032292574' }, off), false)
  const star = loadConfig({ VG_ALLOWED_CALLERS: '*,+380670000255' })
  assert.equal(star.allowAll, true)
  assert.deepEqual(star.allowedCallers, ['+380670000255'])
  const internal = loadConfig({ VG_ALLOW_ALL: '1', VG_ALLOWED_INTERNAL: '906' })
  assert.equal(callerAllowed({ number: '907', gcid: null }, internal), false)
  assert.equal(callerAllowed({ number: '906', gcid: null }, internal), true)
  assert.equal(loadConfig({ VG_ALLOW_ALL: '0' }).allowAll, false)
})
