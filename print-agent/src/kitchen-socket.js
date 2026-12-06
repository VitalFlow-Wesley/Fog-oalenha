import net from 'node:net'

// Acesso à impressora de rede da cozinha (ESC/POS pela porta 9100).
//
// Essas impressoras costumam atender UMA conexão por vez. Por isso:
//  - todo acesso passa por uma fila única, com uma pausa entre conexões;
//  - cada conexão só termina quando o fechamento é concluído;
//  - só se tenta de novo quando NADA foi enviado (nunca duplica pedido).

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const defaults = {
  connectTimeoutMs: 8000,
  writeTimeoutMs: 8000,
  closeTimeoutMs: 3000,
  probeTimeoutMs: 700,
  minGapMs: 400,
  attempts: 3,
  retryDelayMs: 1000,
}

let queue = Promise.resolve()
let lastReleasedAt = 0

function withKitchenLock(task, minGapMs) {
  const run = queue.then(async () => {
    const wait = minGapMs - (Date.now() - lastReleasedAt)
    if (wait > 0) await sleep(wait)
    try { return await task() } finally { lastReleasedAt = Date.now() }
  })
  queue = run.catch(() => {})
  return run
}

// DLE EOT 4: true = sem papel, false = com papel, null = impressora não respondeu.
function probePaperOut(host, port, probeTimeoutMs) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Só libera depois de a conexão fechar de verdade, para a próxima não esbarrar nela.
      socket.once('close', () => resolve(value))
      socket.end()
      setTimeout(() => socket.destroy(), 500)
    }
    const timer = setTimeout(() => finish(null), probeTimeoutMs)
    socket.on('connect', () => socket.write(Buffer.from([0x10, 0x04, 0x04])))
    socket.on('data', data => {
      const status = data?.[0]
      finish(Number.isInteger(status) ? Boolean(status & 0x08) : null)
    })
    socket.on('error', () => finish(null))
  })
}

function sendOnce(host, port, payload, options) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port })
    let phase = 'connect' // connect -> write -> close
    let done = false
    let timer = null
    const finish = error => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ error, phase })
    }
    const arm = (ms, message) => {
      clearTimeout(timer)
      timer = setTimeout(() => finish(new Error(message)), ms)
    }
    arm(options.connectTimeoutMs, 'Tempo esgotado ao conectar na impressora da cozinha.')

    socket.on('connect', () => {
      phase = 'write'
      arm(options.writeTimeoutMs, 'A impressora da cozinha não confirmou o recebimento do pedido. Confira se ele saiu antes de reenviar.')
      socket.write(payload, error => {
        if (error) return finish(error)
        phase = 'close'
        clearTimeout(timer)
        // Dados entregues: se o fechamento demorar, considera-se concluído.
        timer = setTimeout(() => finish(null), options.closeTimeoutMs)
        socket.end()
      })
    })
    socket.on('error', error => {
      // Depois que os dados foram entregues, um reset da impressora ao fechar não é falha.
      finish(phase === 'close' ? null : error)
    })
    socket.on('close', () => {
      finish(phase === 'close' ? null : new Error('A impressora da cozinha encerrou a conexão antes de receber o pedido completo. Confira se ele saiu antes de reenviar.'))
    })
  })
}

export function checkKitchenPaperOut(host, port, overrides = {}) {
  const options = { ...defaults, ...overrides }
  return withKitchenLock(() => probePaperOut(host, port, options.probeTimeoutMs), options.minGapMs)
}

export function sendToKitchenPrinter(host, port, payload, overrides = {}) {
  const options = { ...defaults, ...overrides }
  const log = overrides.log || (() => {})
  return withKitchenLock(async () => {
    let lastError
    for (let attempt = 1; attempt <= options.attempts; attempt++) {
      const { error, phase } = await sendOnce(host, port, payload, options)
      if (!error) return
      lastError = error
      // Só repete se a conexão nem chegou a abrir: nada foi enviado, então não há risco de duplicar.
      if (phase !== 'connect' || attempt === options.attempts) throw error
      log(`cozinha: tentativa ${attempt}/${options.attempts} falhou (${error.message}); tentando de novo`)
      await sleep(options.retryDelayMs * attempt)
    }
    throw lastError
  }, options.minGapMs)
}
