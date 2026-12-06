// Supervisor do servidor local: inicia o app (local-server/app.js) e o reinicia
// se ele cair, com espera crescente para não entrar em loop acelerado.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const appPath = fileURLToPath(new URL('./app.js', import.meta.url))
const EXIT_CONFIG = 78 // erro de configuração: reiniciar não adianta
const STABLE_AFTER_MS = 60_000
const MAX_DELAY_MS = 30_000

let child = null
let stopping = false
let failures = 0

function log(message) {
  process.stdout.write(`[${new Date().toISOString()}] [supervisor] ${message}\n`)
}

function start() {
  const startedAt = Date.now()
  child = spawn(process.execPath, [appPath], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: process.env })

  child.on('error', error => log(`Falha ao iniciar o servidor: ${error.message}`))
  child.on('exit', (code, signal) => {
    child = null
    if (stopping) process.exit(0)
    if (code === 0) process.exit(0)
    if (code === EXIT_CONFIG) {
      log('Servidor encerrou por erro de configuração; não será reiniciado. Veja as mensagens acima.')
      process.exit(EXIT_CONFIG)
    }
    failures = Date.now() - startedAt > STABLE_AFTER_MS ? 1 : failures + 1
    const delay = Math.min(MAX_DELAY_MS, 1000 * 2 ** (failures - 1))
    log(`Servidor parou (código ${code ?? signal}). Reiniciando em ${delay / 1000}s (falha nº ${failures}).`)
    setTimeout(start, delay)
  })
}

function stop(signal) {
  if (stopping) return
  stopping = true
  log(`Encerrando (${signal})...`)
  if (!child) process.exit(0)
  child.kill('SIGTERM')
  setTimeout(() => process.exit(1), 10_000).unref()
}

process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))

start()
