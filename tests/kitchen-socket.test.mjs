import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { sendToKitchenPrinter, checkKitchenPaperOut } from '../print-agent/src/kitchen-socket.js'

const fast = { connectTimeoutMs: 400, writeTimeoutMs: 400, closeTimeoutMs: 300, probeTimeoutMs: 150, minGapMs: 30, retryDelayMs: 20 }

function listen(handler) {
  return new Promise(resolve => {
    const server = net.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}
const close = server => new Promise(resolve => server.close(resolve))

test('cozinha: envia o pedido e conclui', async () => {
  const received = []
  const server = await listen(socket => { socket.on('data', d => received.push(d)) })
  try {
    await sendToKitchenPrinter('127.0.0.1', server.address().port, Buffer.from('PEDIDO'), fast)
    await new Promise(r => setTimeout(r, 50))
    assert.equal(Buffer.concat(received).toString(), 'PEDIDO')
  } finally { await close(server) }
})

test('cozinha: impressora que atende uma conexão por vez não derruba pedidos seguidos', async () => {
  let active = 0, refused = 0, printed = 0
  const server = await listen(socket => {
    if (active > 0) { refused++; socket.destroy(); return }
    active++
    socket.on('data', d => { if (String(d).startsWith('P')) printed++ })
    socket.on('close', () => { active-- })
  })
  const port = server.address().port
  try {
    // sonda de papel + 3 pedidos disparados ao mesmo tempo
    await Promise.all([
      checkKitchenPaperOut('127.0.0.1', port, fast),
      ...[1, 2, 3].map(n => sendToKitchenPrinter('127.0.0.1', port, Buffer.from('P' + n), fast)),
    ])
    assert.equal(refused, 0, 'nenhuma conexão pode chegar com outra ainda aberta')
    assert.equal(printed, 3)
  } finally { await close(server) }
})

test('cozinha: tenta de novo quando a conexão não abre e não duplica', async () => {
  // reserva uma porta livre e a fecha para obter "conexão recusada"
  const probe = await listen(() => {})
  const port = probe.address().port
  await close(probe)
  const logs = []
  await assert.rejects(sendToKitchenPrinter('127.0.0.1', port, Buffer.from('X'), { ...fast, log: m => logs.push(m) }))
  assert.equal(logs.length, 2, 'tentativas 1 e 2 registradas; a 3ª propaga o erro')

  // a impressora volta no meio das tentativas: o pedido sai uma única vez
  const received = []
  let server
  setTimeout(async () => { server = await listen(s => s.on('data', d => received.push(d))); }, 0)
  await new Promise(r => setTimeout(r, 20))
  const port2 = server.address().port
  try {
    await sendToKitchenPrinter('127.0.0.1', port2, Buffer.from('UNICO'), fast)
    await new Promise(r => setTimeout(r, 50))
    assert.equal(Buffer.concat(received).toString(), 'UNICO')
  } finally { await close(server) }
})

test('cozinha: reset da impressora depois de receber o pedido não vira falha', async () => {
  let got = ''
  const server = await listen(socket => {
    socket.on('data', d => { got += d; socket.resetAndDestroy ? socket.resetAndDestroy() : socket.destroy() })
  })
  try {
    await sendToKitchenPrinter('127.0.0.1', server.address().port, Buffer.from('OK'), fast)
    assert.equal(got, 'OK')
  } finally { await close(server) }
})

test('cozinha: sonda de papel entende sem papel, com papel e sem resposta', async () => {
  const mk = byte => listen(socket => socket.on('data', () => { if (byte !== null) socket.write(Buffer.from([byte])) }))
  const out = await mk(0x08), ok = await mk(0x00), silent = await mk(null)
  try {
    assert.equal(await checkKitchenPaperOut('127.0.0.1', out.address().port, fast), true)
    assert.equal(await checkKitchenPaperOut('127.0.0.1', ok.address().port, fast), false)
    assert.equal(await checkKitchenPaperOut('127.0.0.1', silent.address().port, fast), null)
  } finally { await close(out); await close(ok); await close(silent) }
})
