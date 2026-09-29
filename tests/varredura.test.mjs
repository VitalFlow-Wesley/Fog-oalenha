import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mergeHistory } from '../api/state.js'

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('histórico: cópia antiga de um aparelho não apaga fechamento feito em outro', () => {
  const existing = [{ id: 'b', closedAt: '2026-09-29T10:00:00Z' }, { id: 'a', closedAt: '2026-09-29T09:00:00Z' }]
  const staleIncoming = [{ id: 'a', closedAt: '2026-09-29T09:00:00Z' }]
  assert.deepEqual(mergeHistory(existing, staleIncoming).map(r => r.id), ['b', 'a'])
  const newer = [{ id: 'c', closedAt: '2026-09-29T11:00:00Z' }, ...existing]
  assert.deepEqual(mergeHistory(existing, newer).map(r => r.id), ['c', 'b', 'a'])
  assert.equal(mergeHistory([], Array.from({ length: 5 }, (_, i) => ({ id: String(i), closedAt: new Date(2026, 0, i + 1).toISOString() })), 3).length, 3)
})

test('banco: mesas com o mesmo nome não se sobrescrevem (id é a identidade)', () => {
  assert.match(read('lib/mongo.js'), /collectionName === 'tables' && !key\?\.startsWith\('id:'\)/)
})

test('mesas: não cria duas comandas com o mesmo nome e confere no servidor', () => {
  const mesas = read('src/pages/Mesas.jsx')
  assert.match(mesas, /function findTableByName\(/)
  assert.match(mesas, /Abrir mesa existente/)
  assert.match(mesas, /await loadRemoteState\(\)\.catch/)
  assert.match(mesas, /data-table-id=\{String\(table\.id\)\}/)
  assert.match(mesas, /foi fechada em outro aparelho/)
})

test('acessos: login repetido é recusado', () => {
  const settings = read('src/pages/Usuarios.jsx')
  assert.match(settings, /Já existe um usuário com esse login/)
})

test('fechar caixa não quebra por variável inexistente', () => {
  const app = read('src/App.jsx')
  const start = app.indexOf('async function handleCloseCash')
  const body = app.slice(start, app.indexOf('async function handleCloseTable'))
  assert.match(body, /const resetIds = new Set\(/)
})

test('observação e nome do cliente usam o id da mesa (mesas com nome funcionam)', () => {
  assert.match(read('src/item-observation-runtime.js'), /drawer\.dataset\.tableId/)
  assert.match(read('src/table-customer-name-runtime.js'), /element\?\.dataset\?\.tableId/)
  assert.match(read('src/components/TableCard.jsx'), /data-table-id=/)
})

test('envio para a cozinha não é desmarcado por cópia antiga de outro garçom', async () => {
  const { mergeConcurrentTables } = await import('../api/state.js')
  const current = [{ id: 'm10', number: '10', status: 'enviado', items: [{ id: 'c', lineId: 'l1', qty: 1, sentQty: 1, lastPrintJobId: 'j1' }] }]
  const merged = mergeConcurrentTables(current, [{ id: 'm10', number: '10', items: [{ id: 'c', lineId: 'l1', qty: 1, sentQty: 0 }] }], { role: 'garcom' })
  assert.equal(merged[0].items[0].sentQty, 1)
})

test('aviso de impressão não recria a mesa sem mudança (não trava a sincronização)', () => {
  const mesas = read('src/pages/Mesas.jsx')
  const start = mesas.indexOf('function trackPrintJob')
  const body = mesas.slice(start, mesas.indexOf('\n  }\n', start))
  assert.match(body, /return changed \? next : prev/)
  assert.match(body, /previous\._id === nextJob\._id/)
})

test('salvamento agendado não é adiado a cada mudança e usa o estado mais recente', () => {
  const app = read('src/App.jsx')
  assert.match(app, /if \(saveTimerRef\.current\) return/)
  assert.match(app, /saveLatestRef\.current\(\)/)
  assert.doesNotMatch(app, /return \(\) => clearTimeout\(saveTimerRef\.current\)\n  \}, \[users, tables, settings, reservations\]\)/)
})

test('eventos de produtos durante a sincronização não reenviam mesas antigas', () => {
  const app = read('src/App.jsx')
  const start = app.indexOf('const syncProducts = () => {')
  assert.match(app.slice(start, start + 600), /if \(applyingRemoteRef\.current\) \{/)
})

test('janelas da comanda ficam acima da comanda no celular', () => {
  assert.match(read('src/restaurant-tables.css'), /\.authModalOverlay \{ z-index: 200000 !important; \}/)
})
