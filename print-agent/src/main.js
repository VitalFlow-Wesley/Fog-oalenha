import { app, BrowserWindow, ipcMain } from 'electron'
import Store from 'electron-store'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const agentDir = path.dirname(fileURLToPath(import.meta.url))

const store = new Store({
  defaults: {
    // O agente é sempre local. A fila e a impressão não dependem da internet.
    apiUrl: process.env.FOGAO_PRINT_API_URL || 'http://127.0.0.1:3000/api/print-jobs',
    agentToken: '',
    cashierPrinterName: process.env.FOGAO_CASHIER_PRINTER_NAME || 'POS-80',
    kitchenPrinterIp: process.env.FOGAO_KITCHEN_PRINTER_IP || '192.168.1.110',
    kitchenPrinterPort: 9100,
    simulationMode: process.env.FOGAO_PRINT_SIMULATION_MODE === 'true',
    pollingIntervalMs: 2500,
  },
})

if (process.env.FOGAO_PRINT_API_URL) store.set('apiUrl', process.env.FOGAO_PRINT_API_URL)
if (process.env.FOGAO_PRINT_AGENT_TOKEN) store.set('agentToken', process.env.FOGAO_PRINT_AGENT_TOKEN)
if (process.env.FOGAO_CASHIER_PRINTER_NAME) store.set('cashierPrinterName', process.env.FOGAO_CASHIER_PRINTER_NAME)
if (process.env.FOGAO_KITCHEN_PRINTER_IP) store.set('kitchenPrinterIp', process.env.FOGAO_KITCHEN_PRINTER_IP)
if (process.env.FOGAO_KITCHEN_PRINTER_PORT) store.set('kitchenPrinterPort', Number(process.env.FOGAO_KITCHEN_PRINTER_PORT))
if (process.env.FOGAO_PRINT_SIMULATION_MODE) store.set('simulationMode', process.env.FOGAO_PRINT_SIMULATION_MODE === 'true')

let mainWindow
let pollingTimer
let isPolling = false

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 880,
    height: 680,
    minWidth: 760,
    minHeight: 560,
    webPreferences: {
      preload: path.join(agentDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow.loadFile(path.join(agentDir, 'renderer', 'index.html'))
}

function emitStatus(message, level = 'info') {
  process.stdout.write(`[PRINT] ${message}\n`)
  mainWindow?.webContents.send('agent:status', {
    message,
    level,
    at: new Date().toISOString(),
  })
}

function authHeaders() {
  const token = String(store.get('agentToken') || '').trim()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function apiRequest(method, body, query = '') {
  const url = `${store.get('apiUrl')}${query}`
  const response = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `Erro HTTP ${response.status}`)
  return payload
}

function money(value) {
  // ESC/POS thermal printers do not reliably decode the non-breaking space
  // emitted by Intl for Brazilian currency ("R$\u00a06,00"). Keep the receipt
  // strictly ASCII so it prints as "R$ 6,00", never "R$â6,00".
  return `R$ ${Number(value || 0).toFixed(2).replace('.', ',')}`
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

function textLine(text = '', width = 42) {
  const normalized = String(text).replace(/\s+/g, ' ').trim()
  if (normalized.length <= width) return normalized
  const parts = []
  for (let index = 0; index < normalized.length; index += width) {
    parts.push(normalized.slice(index, index + width))
  }
  return parts.join('\n')
}

function buildCashierText(job) {
  if (job.kind === 'daily_closing') return buildDailyClosingText(job)
  if (job.kind === 'report') return buildReportText(job)
  const isPartialPayment = job.kind === 'partial_payment'
  const paymentLabels = { dinheiro: 'DINHEIRO', pix: 'PIX', credito: 'CREDITO', debito: 'DEBITO', outros: 'OUTROS' }
  const lines = [
    '\x1B\x40',
    '\x1B\x61\x01',
    '================================\n',
    '         FOGAO A LENHA          \n',
    isPartialPayment ? '   PAGAMENTO PARCIAL           \n' : '      CONTA DO CLIENTE          \n',
    '================================\n',
    '\x1B\x61\x00',
    `Mesa: ${job.tableNumber || '-'}\n`,
    job.waiterName ? `Garcom: ${job.waiterName}\n` : '',
    '--------------------------------\n',
  ]

  for (const item of job.items || []) {
    const qty = Number(item.qty ?? item.quantity ?? 1)
    lines.push(textLine(`${qty}x ${item.name || 'Item'}`) + '\n')
    lines.push(`  ${money(Number(item.price || 0) * qty)}\n`)
    if (item.observation) lines.push(textLine(`OBS: ${item.observation}`) + '\n')
  }

  lines.push('--------------------------------\n')
  lines.push('\x1B\x61\x01')
  lines.push(isPartialPayment ? 'VALOR PAGO\n' : 'TOTAL DA CONTA\n')
  lines.push('\x1B\x21\x30')
  lines.push(`${money(job.total)}\n`)
  lines.push('\x1B\x21\x00')
  if (isPartialPayment) {
    lines.push(`Forma: ${paymentLabels[String(job.paymentMethod || '').toLowerCase()] || 'OUTROS'}\n`)
    lines.push(`Pessoas que sairam: ${Number(job.guests || 0)}\n`)
    lines.push(`Saldo restante na mesa: ${money(job.remainingTotal)}\n`)
    if (Number(job.remainingGuests || 0)) lines.push(`Pessoas permanecem: ${Number(job.remainingGuests)}\n`)
  }
  lines.push('Obrigado pela preferencia!\n\n\n\n')
  lines.push('\x1D\x56\x41\x00')
  return lines.join('')
}

function ascii(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

function buildReportText(job) {
  const payload = job.report || {}
  const closing = payload.selectedClosing || null
  const isClosingHistory = payload.mode === 'fechamentos' && closing
  const isComplete = payload.mode === 'completo'
  const report = payload.report || {}
  const lines = [
    '\x1B\x40', '\x1B\x61\x01',
    '================================\n',
    isClosingHistory ? '      HISTORICO DE CAIXA\n' : isComplete ? '       RELATORIO COMPLETO\n' : '       RELATORIO SIMPLES\n',
    '         FOGAO A LENHA\n',
    '================================\n', '\x1B\x61\x00',
    `Data: ${ascii(payload.dateLabel || '-')}\n`,
    job.waiterName ? `Operador: ${textLine(ascii(job.waiterName))}\n` : '',
    '--------------------------------\n',
  ]
  const add = (label, value) => lines.push(`${ascii(label)} ${value}\n`)

  if (isClosingHistory) {
    const payments = closing.payments || {}
    const informed = Number(closing.informedTotal ?? Object.values(payments).reduce((sum, value) => sum + Number(value || 0), 0))
    add('Faturamento:', money(closing.total))
    add('Informado:', money(informed))
    add('Diferenca:', money(closing.difference ?? informed - Number(closing.total || 0)))
    add('Comandas:', Number(closing.tableCount || 0))
    add('Itens:', Number(closing.itemCount || 0))
    lines.push('--------------------------------\nRECEBIMENTOS\n')
    add('Dinheiro:', money(payments.dinheiro))
    add('PIX:', money(payments.pix))
    add('Cartao:', money(payments.cartao))
    add('Outros:', money(payments.outros))
    if (closing.note) add('Obs:', textLine(ascii(closing.note), 34))
  } else {
    add('Faturamento:', money(report.total))
    add('Pedidos:', Number(report.ordersQty || 0))
    add('Comandas distintas:', Number(report.attendedTables || 0))
    add('Ticket medio:', money(report.ticket))
    lines.push('--------------------------------\nPOR SETOR\n')
    for (const sector of (report.sectors || []).slice(0, 6)) add(`${sector.name} (${Number(sector.qty || 0)}):`, money(sector.total))
    const products = report.topProductsByQty || []
    if (products.length) {
      lines.push('--------------------------------\nMAIS VENDIDOS\n')
      for (const product of products.slice(0, 5)) add(`${Number(product.qty || 0)}x ${textLine(ascii(product.name), 23)}:`, money(product.total))
    }
    if (isComplete) {
      const categories = report.categories || []
      if (categories.length) {
        lines.push('--------------------------------\nCATEGORIAS\n')
        for (const category of categories.slice(0, 6)) add(`${category.name} (${Number(category.qty || 0)}):`, money(category.total))
      }
      const revenue = report.topProductsByRevenue || []
      if (revenue.length) {
        lines.push('--------------------------------\nMAIOR FATURAMENTO\n')
        for (const product of revenue.slice(0, 5)) add(`${Number(product.qty || 0)}x ${textLine(ascii(product.name), 20)}:`, money(product.total))
      }
      if (payload.includeClosedTables) {
        const closedTables = payload.closedTables || []
        lines.push('--------------------------------\nFECHAMENTOS DO DIA\n')
        if (closedTables.length) {
          for (const table of closedTables.slice(0, 12)) add(`Mesa ${table.tableNumber || '-'} ${textLine(ascii(table.waiterName || ''), 14)}:`, money(table.total))
        } else {
          lines.push('Nenhum fechamento no periodo.\n')
        }
      }
    }
  }
  lines.push('\x1B\x61\x01', 'Relatorio gerado pelo sistema.\n\n\n\n', '\x1D\x56\x41\x00')
  return lines.join('')
}

function buildDailyClosingText(job) {
  const closing = job.closing || {}
  const payments = closing.payments || {}
  const lines = [
    '\x1B\x40', '\x1B\x61\x01',
    '================================\n',
    '       FECHAMENTO DE CAIXA\n',
    '         FOGAO A LENHA\n',
    '================================\n', '\x1B\x61\x00',
    `Data: ${closing.date || '-'}\n`,
    job.waiterName ? `Operador: ${textLine(job.waiterName)}\n` : '',
    '--------------------------------\n',
    `Faturamento: ${money(closing.total)}\n`,
    `Informado: ${money(closing.informedTotal)}\n`,
    `Diferenca: ${money(closing.difference)}\n`,
    '--------------------------------\n',
    `Comandas fechadas: ${Number(closing.closedTables || 0)}\n`,
    `Mesas abertas: ${Number(closing.openTables || 0)}\n`,
    `Itens vendidos: ${Number(closing.totalOrders || 0)}\n`,
    `Ticket medio: ${money(closing.ticketAverage)}\n`,
    '--------------------------------\n',
    'RECEBIMENTOS\n',
    `Dinheiro: ${money(payments.dinheiro)}\n`,
    `PIX: ${money(payments.pix)}\n`,
    `Cartao: ${money(payments.cartao)}\n`,
    `Outros: ${money(payments.outros)}\n`,
  ]
  if (closing.topWaiter?.name) lines.push(`Garcom destaque: ${textLine(closing.topWaiter.name)}\n`)
  for (const item of (closing.topProducts || []).slice(0, 5)) lines.push(`${Number(item.qty || 0)}x ${textLine(item.name || 'Produto', 29)} ${money(item.total)}\n`)
  if (closing.note) lines.push(`Obs: ${textLine(closing.note)}\n`)
  lines.push('\n\n\n\n', '\x1D\x56\x41\x00')
  return lines.join('')
}

function buildKitchenText(job) {
  const isCancellation = job.kind === 'cancellation'
  const reservation = job.kind === 'reservation' ? job.reservation : null
  const ticketTitle = isCancellation ? 'CANCELAMENTO\nNAO PREPARAR\n' : reservation ? 'RESERVA\nPEDIDO PARA PREPARO\n' : 'PEDIDO PARA PREPARO\n'
  const lines = [
    '\x1B\x40',
    '\x1B\x61\x01',
    '\x1D\x21\x11',
    'FOGÃO A LENHA\n',
    '\x1D\x21\x00',
    ticketTitle,
    '\x1B\x61\x00',
    '------------------------------------------\n',
    `Mesa: ${job.tableNumber || '-'}\n`,
    job.customerName ? `Cliente: ${job.customerName}\n` : '',
    reservation ? `Atendimento: ${reservation.type === 'retirada' ? 'RETIRADA' : 'MESA'}\n` : '',
    reservation?.scheduledAt ? `Reserva para: ${new Date(reservation.scheduledAt).toLocaleString('pt-BR')}\n` : '',
    job.waiterName ? `Garçom: ${job.waiterName}\n` : '',
    job.guests ? `Pessoas: ${job.guests}\n` : '',
    reservation?.note ? `Obs. reserva: ${textLine(reservation.note)}\n` : '',
    `Horário: ${new Date(job.createdAt || Date.now()).toLocaleString('pt-BR')}\n`,
    '------------------------------------------\n',
  ]

  for (const item of job.items || []) {
    lines.push('\x1D\x21\x01')
    lines.push(textLine(`${item.qty ?? item.quantity ?? 1}x ${item.name || 'Item'}`) + '\n')
    lines.push('\x1D\x21\x00')
    if (item.observation) lines.push(textLine(`OBS: ${item.observation}`) + '\n')
    if (isCancellation && item.cancellationReason) lines.push(textLine(`MOTIVO: ${item.cancellationReason}`) + '\n')
    lines.push('\n')
  }

  lines.push('------------------------------------------\n')
  lines.push(`Pedido: ${job._id || job.dedupeKey || '-'}\n\n\n`)
  lines.push('\x1D\x56\x00')
  return Buffer.from(lines.join(''), 'latin1')
}

function paperProblem(status) {
  const text = JSON.stringify(status || '').toUpperCase()
  return ['PAPER_OUT', 'PAPER OUT', 'OUT_OF_PAPER', 'OUT OF PAPER', 'PAPER_EMPTY', 'PAPER EMPTY', 'PAPER_JAM', 'PAPER JAM'].some(signal => text.includes(signal))
}

async function kitchenPaperOut(host, port) {
  // ESC/POS DLE EOT 4 consulta o sensor de papel. Algumas impressoras TCP não
  // respondem a esse comando; nesse caso null significa "status indisponível",
  // jamais "tem papel".
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.destroy()
      resolve(value)
    }
    const timeout = setTimeout(() => finish(null), 700)
    socket.on('connect', () => socket.write(Buffer.from([0x10, 0x04, 0x04])))
    socket.on('data', data => {
      const status = data?.[0]
      // Bit 3 do retorno DLE EOT 4 indica fim do papel em ESC/POS compatível.
      finish(Number.isInteger(status) ? Boolean(status & 0x08) : null)
    })
    socket.on('error', () => finish(null))
  })
}

async function printCashier(job) {
  const jobTag = `job=${job._id || job.dedupeKey || '-'}`
  if (store.get('simulationMode')) {
    emitStatus(`${jobTag} Simulação: conta da mesa ${job.tableNumber} enviada ao caixa.`)
    return 'SIMULAÇÃO - CAIXA'
  }

  const deviceName = String(store.get('cashierPrinterName') || '').trim()
  if (!deviceName) throw new Error('Impressora do caixa não configurada.')

  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  })
  try {
    await printWindow.loadFile(path.join(agentDir, 'renderer', 'qz-print.html'))
    const result = await printWindow.webContents.executeJavaScript(`
      (async () => {
        if (!window.qz) throw new Error('QZ Tray indisponível no agente local.')
        const apiBase = ${JSON.stringify(String(store.get('apiUrl')).replace('/api/print-jobs', ''))}
        const agentToken = ${JSON.stringify(String(store.get('agentToken') || ''))}
        const authHeaders = agentToken ? { Authorization: 'Bearer ' + agentToken } : {}
        qz.security.setCertificatePromise(resolve => {
          fetch(apiBase + '/api/qz-certificate', { cache: 'no-store', headers: authHeaders })
            .then(response => response.ok ? response.text() : '')
            .then(certificate => resolve(String(certificate || '').trim()))
            .catch(() => resolve(''))
        })
        qz.security.setSignaturePromise(toSign => (resolve, reject) => {
          fetch(apiBase + '/api/qz-sign', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ request: toSign }),
          })
            .then(response => response.ok ? response.json() : Promise.reject(new Error('Assinatura QZ indisponível.')))
            .then(payload => payload?.signature ? resolve(payload.signature) : reject(new Error('Assinatura QZ vazia.')))
            .catch(reject)
        })
        if (qz.security.setSignatureAlgorithm) qz.security.setSignatureAlgorithm('SHA512')
        const within = (promise, label) => Promise.race([
          promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Tempo esgotado no QZ Tray: ' + label)), 12000)),
        ])
        if (!qz.websocket.isActive()) await within(qz.websocket.connect(), 'conexão')
        const requested = ${JSON.stringify(deviceName)}
        const found = await within(qz.printers.find(requested), 'localização da impressora')
        const names = Array.isArray(found) ? found : [found]
        if (!names.includes(requested)) throw new Error('Impressora do caixa não encontrada: ' + requested)
        await within(qz.printers.startListening([requested]), 'status da impressora').catch(() => null)
        const beforeStatus = await within(qz.printers.getStatus(), 'leitura de papel').catch(() => null)
        const paperProblem = status => /PAPER[_ ]OUT|OUT[_ ]OF[_ ]PAPER|PAPER[_ ]EMPTY|PAPER[_ ]JAM/i.test(JSON.stringify(status || ''))
        if (paperProblem(beforeStatus)) throw new Error('Impressora do caixa sem papel ou com atolamento.')
        const config = qz.configs.create(requested)
        await within(qz.print(config, [${JSON.stringify(buildCashierText(job))}]), 'envio RAW')
        const afterStatus = await within(qz.printers.getStatus(), 'confirmação de papel').catch(() => null)
        if (paperProblem(afterStatus)) throw new Error('Impressora do caixa sem papel ou com atolamento.')
        return requested
      })()
    `)
    if (result !== deviceName) throw new Error(`Impressora do caixa não encontrada: ${deviceName}`)
    emitStatus(`${jobTag} setor=caixa method=qz-raw printer=${deviceName}`)
    emitStatus(`${jobTag} printer found`)
    emitStatus(`${jobTag} sent`)
  } finally {
    if (!printWindow.isDestroyed()) printWindow.close()
  }

  return deviceName
}

async function printKitchen(job) {
  const jobTag = `job=${job._id || job.dedupeKey || '-'}`
  if (store.get('simulationMode')) {
    emitStatus(`Simulação: pedido da mesa ${job.tableNumber} enviado à cozinha.`)
    return 'SIMULAÇÃO - COZINHA'
  }

  const host = String(store.get('kitchenPrinterIp') || '').trim()
  const port = Number(store.get('kitchenPrinterPort') || 9100)
  if (!host) throw new Error('IP da impressora da cozinha não configurado.')

  const paperOut = await kitchenPaperOut(host, port)
  if (paperOut === true) throw new Error('Impressora da cozinha sem papel.')
  if (paperOut === false) emitStatus(`${jobTag} cozinha paper=ok`)
  else emitStatus(`${jobTag} cozinha paper=status-indisponivel`, 'warning')

  const payload = buildKitchenText(job)
  emitStatus(`${jobTag} setor=cozinha method=raw target=${host}:${port}`)
  emitStatus(`${jobTag} connected: connecting`)

  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(new Error('Tempo esgotado ao conectar na impressora da cozinha.'))
    }, 5000)

    socket.on('connect', () => {
      emitStatus(`${jobTag} connected`)
      emitStatus(`${jobTag} sent: ESC/POS`)
      socket.write(payload, error => {
        clearTimeout(timeout)
        socket.end()
        if (error) reject(error)
        else resolve()
      })
    })

    socket.on('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
  })

  return `${host}:${port}`
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Confirma o resultado ao servidor com novas tentativas: a rede local ou o
// servidor podem oscilar por alguns segundos (ex.: reinício automático).
async function reportStatus(body, attempts = 6) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await apiRequest('PATCH', body) } catch (error) {
      lastError = error
      // 409: o job já mudou de estado; repetir não adianta.
      if (/não está mais aguardando/i.test(error.message)) throw error
      if (attempt < attempts) await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)))
    }
  }
  throw lastError
}

async function processJob(job) {
  const jobTag = `job=${job._id || '-'}`
  emitStatus(`${jobTag} recebido tipo=${job.type} setor=${job.type === 'cashier' || job.type === 'bill' ? 'caixa' : 'cozinha'}`)
  try {
    await apiRequest('PATCH', { id: job._id, status: 'printing', agentId: 'fogao-a-lenha-local' })
  } catch (error) {
    // Outro ciclo já assumiu o job (ou o servidor oscilou): não imprime e segue para o próximo.
    emitStatus(`${jobTag} ignorado: ${error.message}`, 'warning')
    return
  }

  let printer
  try {
    printer = job.type === 'cashier' || job.type === 'bill'
      ? await printCashier(job)
      : await printKitchen(job)
  } catch (error) {
    await reportStatus({ id: job._id, status: 'error', error: error.message }).catch(() => {})
    emitStatus(`${jobTag} failure status=failed reason=${error.message}`, 'error')
    return
  }

  // O papel já saiu. Se a confirmação falhar, NUNCA marcar como "falhou": isso
  // faria a tela mostrar erro e convidaria a reimprimir (duplicando o pedido).
  try {
    await reportStatus({ id: job._id, status: 'printed', printer })
    emitStatus(`${jobTag} success status=printed printer=${printer}`, 'success')
  } catch (error) {
    emitStatus(`${jobTag} impresso, mas não foi possível confirmar ao servidor: ${error.message}`, 'warning')
  }
}

// Jobs que ficaram em "processando" (agente fechado no meio da impressão) não
// voltam sozinhos para a fila, para não imprimir em duplicidade. Depois de 2
// minutos são marcados como falha, com aviso para conferir o papel.
const STUCK_PROCESSING_MS = 2 * 60 * 1000
async function recoverStuckJobs() {
  const jobs = await apiRequest('GET', null, '?status=processing&limit=20')
  for (const job of jobs) {
    const startedAt = new Date(job.startedAt || job.updatedAt || 0).getTime()
    if (!startedAt || Date.now() - startedAt < STUCK_PROCESSING_MS) continue
    await apiRequest('PATCH', { id: job._id, status: 'error', error: 'Impressão interrompida. Confira se o papel saiu antes de tentar de novo.' }).catch(() => {})
    emitStatus(`job=${job._id} preso em processando; marcado como falha para conferência.`, 'warning')
  }
}

async function poll() {
  if (isPolling) return
  isPolling = true

  try {
    const jobs = await apiRequest('GET', null, '?status=pending&limit=10')
    for (const job of jobs) await processJob(job)
    if (jobs.length) mainWindow?.webContents.send('agent:jobs-processed', jobs.length)
    await recoverStuckJobs().catch(() => {})
  } catch (error) {
    emitStatus(`Fila indisponível: ${error.message}`, 'error')
  } finally {
    isPolling = false
  }
}

function restartPolling() {
  clearInterval(pollingTimer)
  const interval = Math.max(1000, Number(store.get('pollingIntervalMs') || 2500))
  pollingTimer = setInterval(poll, interval)
  poll()
}

ipcMain.handle('settings:get', () => store.store)
ipcMain.handle('settings:save', (_event, settings) => {
  store.set(settings)
  restartPolling()
  return store.store
})
ipcMain.handle('printers:list', async () => {
  const win = new BrowserWindow({ show: false })
  const printers = await win.webContents.getPrintersAsync()
  win.close()
  return printers
})
ipcMain.handle('agent:test-cashier', async () => printCashier({
  type: 'cashier',
  tableNumber: 'TESTE',
  customerName: 'Cliente teste',
  waiterName: 'Sistema',
  items: [{ quantity: 1, name: 'Teste de impressão', price: 1, total: 1 }],
  total: 1,
}))
ipcMain.handle('agent:test-kitchen', async () => printKitchen({
  type: 'kitchen',
  tableNumber: 'TESTE',
  customerName: 'Cliente teste',
  waiterName: 'Sistema',
  guests: 1,
  items: [{ quantity: 1, name: 'Teste de impressão', observation: 'Acentuação: ç ã é ó' }],
  createdAt: new Date().toISOString(),
}))
ipcMain.handle('agent:poll-now', poll)

app.whenReady().then(() => {
  createWindow()
  app.setLoginItemSettings({ openAtLogin: true })
  restartPolling()
})

app.on('window-all-closed', () => {
  clearInterval(pollingTimer)
  if (process.platform !== 'darwin') app.quit()
})
