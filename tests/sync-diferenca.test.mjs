import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mergeConcurrentTables } from '../api/state.js'

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const gerente = { role: 'gerente' }

test('juntar: a mesa juntada não recupera do banco os itens entregues à principal', () => {
  const current = [{ id: 'm4', number: '4', status: 'ocupada', items: [{ id: 'x', lineId: 'a', qty: 1 }] }]
  const merged = mergeConcurrentTables(current, [{ id: 'm4', number: '4', status: 'juntada', mergedTo: 'm3', items: [] }], gerente)
  assert.deepEqual(merged[0].items, [])
})

test('separar: a principal não recupera os itens que voltaram para a outra mesa', () => {
  const current = [{ id: 'm3', number: '3', status: 'ocupada', mergedTableNumbers: ['4'], items: [{ id: 'p', lineId: 'p1', qty: 1 }, { id: 'x', lineId: 'a', qty: 1, originTable: '4' }] }]
  const merged = mergeConcurrentTables(current, [{ id: 'm3', number: '3', mergedTableIds: [], mergedTableNumbers: [], items: [{ id: 'p', lineId: 'p1', qty: 1 }] }], gerente)
  assert.deepEqual(merged[0].items.map(i => i.lineId), ['p1'])
})

test('mensagem só com os campos alterados mantém itens e demais campos da mesa', () => {
  const current = [{ id: 'm1', number: '1', status: 'conta', peopleCount: 4, items: [{ id: 'c', lineId: 'l1', qty: 2 }] }]
  const merged = mergeConcurrentTables(current, [{ id: 'm1', number: '1', customerName: 'Ana' }], gerente)
  assert.equal(merged[0].status, 'conta')
  assert.equal(merged[0].peopleCount, 4)
  assert.equal(merged[0].customerName, 'Ana')
  assert.deepEqual(merged[0].items.map(i => i.lineId), ['l1'])
})

test('aparelho envia só o que mudou (mesas e demais dados)', () => {
  const app = read('src/App.jsx')
  assert.match(app, /function changedTablePatches\(/)
  assert.match(app, /function buildChangedPayload\(/)
  assert.match(app, /rememberSyncedTables\(nextTables, \{ replace: true \}\)/)
  assert.doesNotMatch(app, /saveRemoteState\(\{ users, tables, settings/)
  assert.match(read('src/pages/Mesas.jsx'), /saveRemoteState\(\{ tables: \[billedTable\] \}\)/)
})

test('envio para a cozinha não é desmarcado por cópia antiga de outro garçom', () => {
  const current = [{ id: 'm10', number: '10', status: 'enviado', items: [{ id: 'c', lineId: 'l1', qty: 1, sentQty: 1, lastPrintJobId: 'j1' }] }]
  const merged = mergeConcurrentTables(current, [{ id: 'm10', number: '10', items: [{ id: 'c', lineId: 'l1', qty: 1, sentQty: 0 }] }], { role: 'garcom' })
  assert.equal(merged[0].items[0].sentQty, 1)
  assert.equal(merged[0].items[0].lastPrintJobId, 'j1')
})
