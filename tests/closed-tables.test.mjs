import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeConcurrentTables } from '../api/state.js'

const admin = { role: 'admin' }
const A = { id: 'mesa-A', number: 'Wesley teste', status: 'ocupada', items: [{ id: 'bebida-cafe', lineId: 'l1', qty: 1 }] }
const B = { id: 'mesa-B', number: 'Wesley Teste', status: 'ocupada', items: [{ id: 'cuscuz-ovo', lineId: 'l2', qty: 1 }] }
const closedA = { id: 'closed-table-mesa-A-1', tableId: 'mesa-A', tableNumber: 'Wesley teste', closedByMode: 'mesa' }

test('mesa fechada não volta, mesmo se um salvamento concorrente a reinserir no banco', () => {
  const merged = mergeConcurrentTables([A, B], [B], admin, [], [closedA])
  assert.deepEqual(merged.map(t => t.id), ['mesa-B'])
})

test('mesa aberta por outro garçom continua preservada', () => {
  const merged = mergeConcurrentTables([A, B], [B], admin, [], [])
  assert.deepEqual(merged.map(t => t.id).sort(), ['mesa-A', 'mesa-B'])
})

test('pagamento parcial não fecha a mesa', () => {
  const partial = { ...closedA, closedByMode: 'mesa_parcial' }
  const merged = mergeConcurrentTables([A, B], [B], admin, [], [partial])
  assert.deepEqual(merged.map(t => t.id).sort(), ['mesa-A', 'mesa-B'])
})

test('campos soltos de uma mesa que não existe mais não recriam a mesa pela metade', () => {
  const result = mergeConcurrentTables([], [{ id: 'sumiu', number: '9', waiterName: null }], admin)
  assert.deepEqual(result, [])
  const created = mergeConcurrentTables([], [{ id: 'nova', number: '9', status: 'ocupada', items: [] }], admin)
  assert.equal(created.length, 1)
})
