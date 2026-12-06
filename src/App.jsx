import { useEffect, useRef, useState } from 'react'
import Sidebar from './components/Sidebar.jsx'
import Login from './pages/Login.jsx'
import Dashboard from './pages/Dashboard.jsx'
import Mesas from './pages/Mesas.jsx'
import Relatorios from './pages/Relatorios.jsx'
import Usuarios from './pages/Usuarios.jsx'
import PedidosCozinha from './pages/PedidosCozinha.jsx'
import Fechamento from './pages/Fechamento.jsx'
import Reservas from './pages/Reservas.jsx'
import { initialTables } from './data/mockData.js'
import { initialUsers } from './data/users.js'
import { loadRemoteState, saveRemoteState } from './services/appStateApi.js'
import { repairData, repairText } from './text-normalizer.js'
import { loadRuntimeConfig } from './services/runtimeConfig.js'
import { enqueuePrintJob } from './services/printQueueApi.js'

const SESSION_KEY = 'fogao-a-lenha-session'
const USERS_KEY = 'fogao-users-v1'
const TABLES_KEY = 'fogao-tables-v1'
const SETTINGS_KEY = 'fogao-settings-v1'
const PRODUCTS_KEY = 'fogao-products-v1'
const SALES_KEY = 'fogao-sales-history-v1'
const CLOSINGS_KEY = 'fogao-closings-v1'
const FINANCIAL_HISTORY_RESET_KEY = 'fogao-financial-history-reset-v1'
const CLOSED_TABLES_KEY = 'fogao-closed-tables-v1'
const RESERVATIONS_KEY = 'fogao-reservations-v1'
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000
const REMOTE_POLL_INTERVAL_MS = 4000
const LOCAL_EDIT_GRACE_MS = 2500

const initialSettings = {
  establishmentName: 'Fogão a Lenha',
  printers: [],
  kitchenPrinterId: '',
  cashierPrinterId: '',
  grillPrinterId: '',
  juicePrinterId: '',
  printKitchenItems: true,
  printBarItems: false,
  cancelPassword: '1234',
  cancelUpdatedBy: 'Sistema'
}

function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = repairData(JSON.parse(raw))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Mantem o app funcionando mesmo se o navegador bloquear armazenamento.
  }
}

function waiterOperationalSettings(settings = {}) {
  const allowed = [
    'establishmentName',
    'printers',
    'kitchenPrinterId',
    'cashierPrinterId',
    'grillPrinterId',
    'juicePrinterId',
    'printKitchenItems',
    'printBarItems',
    'printFullReceipt',
    'allowReprint',
    'receiptMessage',
  ]
  return {
    ...Object.fromEntries(allowed.filter(key => key in settings).map(key => [key, settings[key]])),
    cancelPassword: null,
    cancelUpdatedBy: null,
  }
}

function publicClientUser(user) {
  if (!user) return null
  const { password, senha, ...safeUser } = user
  return safeUser
}

function isSameData(current, next) {
  try {
    return JSON.stringify(current) === JSON.stringify(next)
  } catch {
    return false
  }
}

function dateKey(value = new Date()) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function tableTotal(table) {
  return (table.items || []).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0)
}

function getPeopleCount(table = {}) {
  return Math.max(1, Number(table.peopleCount ?? table.guests ?? 1) || 1)
}

function hasTableMovement(table) {
  return table.status !== 'livre' || tableTotal(table) > 0 || Number(table.guests || 0) > 0 || Boolean(table.items?.length)
}

function getTableWaiter(table) {
  return repairText(table.waiterName || table.kitchenWaiterName || table.openedByName || table.createdByName || 'Sem garçom')
}

function getConfiguredPrinterName(settings, type) {
  const printers = settings?.printers || []
  const printerId = type === 'kitchen' ? settings?.kitchenPrinterId : settings?.cashierPrinterId
  const selected = printers.find(printer => printer.id === printerId)
  return selected?.name || selected?.label || printers[0]?.name || (type === 'kitchen' ? 'Cozinha' : 'Caixa')
}

function buildSalesRecord(table, type, closingDate) {
  const now = new Date()
  return {
    id: `${type}-${table.id || table.number}-${now.getTime()}`,
    date: dateKey(closingDate || now),
    closedAt: now.toISOString(),
    closedAtLabel: now.toLocaleString('pt-BR'),
    type,
    tableId: table.id,
    tableNumber: table.number,
    customerName: repairText(table.customerName || ''),
    guests: getPeopleCount(table),
    peopleCount: getPeopleCount(table),
    waiterName: getTableWaiter(table),
    total: tableTotal(table),
    items: (table.items || []).map(item => ({
      id: item.id,
      name: repairText(item.name || 'Produto'),
      qty: Number(item.qty || 0),
      price: Number(item.price || 0),
      category: repairText(item.category || 'Outros'),
      sector: repairText(item.sector || item.localSaida || ''),
      localSaida: repairText(item.localSaida || item.sector || ''),
      imprimeCozinha: Boolean(item.imprimeCozinha),
      observation: repairText(item.observation || ''),
      lineId: item.lineId,
      launchedByName: repairText(item.launchedByName || item.waiterName || table.waiterName || ''),
      launchedAt: item.launchedAt || null,
    })),
  }
}

function buildClosedTableRecord(table, mode, { closingDate, payments, closedBy, observation } = {}) {
  const now = new Date()
  const total = tableTotal(table)
  return {
    id: `closed-table-${table.id || table.number}-${now.getTime()}`,
    date: dateKey(closingDate || now),
    closedAt: now.toISOString(),
    closedAtLabel: now.toLocaleString('pt-BR'),
    tableId: table.id,
    tableNumber: table.number,
    customerName: repairText(table.customerName || ''),
    waiterName: getTableWaiter(table),
    guests: getPeopleCount(table),
    peopleCount: getPeopleCount(table),
    previousStatus: table.status || 'ocupada',
    total,
    items: (table.items || []).map(item => {
      const qty = Number(item.qty || 0)
      const price = Number(item.price || 0)
      return {
        id: item.id,
        name: repairText(item.name || 'Produto'),
        qty,
        price,
        total: qty * price,
        category: repairText(item.category || 'Outros'),
        sector: repairText(item.sector || item.localSaida || ''),
        localSaida: repairText(item.localSaida || item.sector || ''),
        observation: repairText(item.observation || ''),
        lineId: item.lineId,
        launchedByName: repairText(item.launchedByName || item.waiterName || table.waiterName || ''),
        launchedAt: item.launchedAt || null,
      }
    }),
    payments: payments || null,
    closedBy: closedBy || 'Operador',
    closedByMode: mode,
    observation: observation || '',
  }
}

function mergeClosedTableHistory(records, history) {
  const seen = new Set()
  return [...records, ...(history || [])]
    .filter(record => {
      if (!record?.id || seen.has(record.id)) return false
      seen.add(record.id)
      return true
    })
    .slice(0, 2000)
}

function closedTableTotal(record) {
  if (Number(record?.total || 0) > 0) return Number(record.total || 0)
  return (record?.items || []).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0)
}

function closedTableItemsQty(record) {
  return (record?.items || []).reduce((sum, item) => sum + Number(item.qty || 0), 0)
}

function isEmptyFreeTable(table = {}) {
  return (
    table.status === 'livre' &&
    tableTotal(table) === 0 &&
    Number(table.guests || 0) === 0 &&
    Number(table.peopleCount || 0) === 0 &&
    !table.items?.length &&
    !table.kitchenSent &&
    !table.billRequested &&
    !table.mergedTo &&
    !table.mergedTableIds?.length
  )
}

function cleanSalonTables(value) {
  return Array.isArray(value) ? value.filter(table => !isEmptyFreeTable(table)) : []
}

function getSavedSession(users) {
  try {
    const rawSession = localStorage.getItem(SESSION_KEY)
    if (!rawSession) return null

    const session = JSON.parse(rawSession)
    if (!session?.userId || !session?.expiresAt) return null

    if (Date.now() > session.expiresAt) {
      localStorage.removeItem(SESSION_KEY)
      return null
    }

    const user = users.find(item => item.id === session.userId && item.active)
    if (!user) {
      localStorage.removeItem(SESSION_KEY)
      return null
    }

    return publicClientUser(user)
  } catch {
    localStorage.removeItem(SESSION_KEY)
    return null
  }
}

function saveSession(user) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({
    userId: user.id,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_DURATION_MS,
  }))
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY)
}

export default function App() {
  const [page, setPage] = useState('mesas')
  const [tables, setTables] = useState(() => cleanSalonTables(readStored(TABLES_KEY, initialTables)))
  const [users, setUsers] = useState(() => readStored(USERS_KEY, initialUsers))
  const [settings, setSettings] = useState(() => ({ ...initialSettings, ...readStored(SETTINGS_KEY, initialSettings) }))
  const [reservations, setReservations] = useState(() => readStored(RESERVATIONS_KEY, []))
  const latestReservationsRef = useRef(reservations)
  latestReservationsRef.current = reservations
  const [currentUser, setCurrentUser] = useState(() => getSavedSession(readStored(USERS_KEY, initialUsers)))
  const [runtimeConfig, setRuntimeConfig] = useState({ mode: 'online', label: 'Sistema online', onlineUrl: window.location.origin, localUrl: '' })
  const remoteLoadedRef = useRef(false)
  const saveTimerRef = useRef(null)
  const applyingRemoteRef = useRef(false)
  const lastLocalChangeRef = useRef(0)
  const pollingInFlightRef = useRef(false)
  const saveLatestRef = useRef(null)
  const syncProductsRef = useRef(null)
  const productsRetryRef = useRef(null)
  // Última versão de cada mesa sabidamente igual à do servidor. Cada
  // salvamento envia só o que este aparelho mudou (mesas e campos), para que
  // uma cópia antiga não desfaça "conta solicitada", junção de mesas,
  // pessoas ou nome alterados em outro aparelho.
  const syncedTablesRef = useRef(new Map())

  function rememberSyncedTables(list, { replace = false } = {}) {
    if (replace) syncedTablesRef.current = new Map()
    for (const table of Array.isArray(list) ? list : []) {
      const key = String(table?.id ?? '')
      if (key) syncedTablesRef.current.set(key, JSON.stringify(table))
    }
  }

  function changedTablePatches(list) {
    const patches = []
    for (const table of Array.isArray(list) ? list : []) {
      const key = String(table?.id ?? '')
      const json = JSON.stringify(table)
      const baseJson = key ? syncedTablesRef.current.get(key) : undefined
      if (baseJson === json) continue
      if (!baseJson) { patches.push(table); continue }
      let base
      try { base = JSON.parse(baseJson) } catch { patches.push(table); continue }
      const patch = { id: table.id, number: table.number }
      for (const field of new Set([...Object.keys(base), ...Object.keys(table)])) {
        if (field === 'id' || field === 'number') continue
        if (JSON.stringify(base[field]) !== JSON.stringify(table[field])) patch[field] = table[field] === undefined ? null : table[field]
      }
      // Sem itens na mensagem o servidor mantém os itens atuais; ao liberar
      // a mesa os itens precisam ir junto.
      if (patch.status === 'livre' && !('items' in patch)) patch.items = table.items || []
      patches.push(patch)
    }
    return patches
  }

  // Mesma ideia para os demais dados: só vai ao servidor o que mudou aqui.
  const syncedJsonRef = useRef({})
  function rememberSyncedValues(values) {
    for (const [key, value] of Object.entries(values || {})) {
      if (value !== undefined) syncedJsonRef.current[key] = JSON.stringify(value)
    }
  }

  function currentSyncValues() {
    return {
      users,
      settings,
      reservations,
      products: readStored(PRODUCTS_KEY, []),
      salesHistory: readStored(SALES_KEY, []),
      closings: readStored(CLOSINGS_KEY, []),
      closedTablesHistory: readStored(CLOSED_TABLES_KEY, []),
    }
  }

  function buildChangedPayload(values) {
    const patches = changedTablePatches(tables)
    const keys = currentUser?.role === 'garcom' ? ['reservations'] : Object.keys(values)
    const payload = {}
    for (const key of keys) {
      if (values[key] === undefined) continue
      if (syncedJsonRef.current[key] !== JSON.stringify(values[key])) payload[key] = values[key]
    }
    if (patches.length) payload.tables = patches
    return { payload, patches }
  }

  saveLatestRef.current = (...args) => saveChangedState(...args)

  function saveChangedState(values = currentSyncValues()) {
    const { payload, patches } = buildChangedPayload(values)
    if (!Object.keys(payload).length) return Promise.resolve(null)
    const sent = tables.filter(table => patches.some(patch => String(patch.id) === String(table.id)))
    const { tables: _sentTables, ...sentValues } = payload
    return saveRemoteState(payload).then(result => {
      if (result) {
        rememberSyncedTables(sent)
        rememberSyncedValues(sentValues)
      }
      return result
    })
  }

  useEffect(() => {
    let active = true
    loadRuntimeConfig().then(config => { if (active) setRuntimeConfig(config) })
    return () => { active = false }
  }, [])

  function restrictWaiterLocalData(user, sourceSettings = settings) {
    const safeUser = publicClientUser(user)
    const waiterUsers = safeUser ? [safeUser] : []
    const safeSettings = waiterOperationalSettings(sourceSettings)
    setUsers(waiterUsers)
    setSettings(safeSettings)
    writeStored(USERS_KEY, waiterUsers)
    writeStored(SETTINGS_KEY, safeSettings)
    writeStored(SALES_KEY, [])
    writeStored(CLOSINGS_KEY, [])
    writeStored(CLOSED_TABLES_KEY, [])
    writeStored(RESERVATIONS_KEY, [])
    window.dispatchEvent(new Event('fogao-closed-tables-updated'))
    return safeUser
  }

  useEffect(() => {
    if (!currentUser) return
    let cancelled = false
    fetch('/api/auth/session', { cache: 'no-store' })
      .then(response => {
        if (!response.ok && !cancelled) {
          clearSession()
          setCurrentUser(null)
          setPage('mesas')
        }
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [currentUser?.id])

  function applyRemoteState(remote, { fillMissing = false } = {}) {
    const localUsers = readStored(USERS_KEY, initialUsers)
    const localTables = cleanSalonTables(readStored(TABLES_KEY, []))
    const localSettings = { ...initialSettings, ...readStored(SETTINGS_KEY, initialSettings) }
    const localProducts = readStored(PRODUCTS_KEY, [])
    const localSalesHistory = readStored(SALES_KEY, [])
    const localClosings = readStored(CLOSINGS_KEY, [])
    const localClosedTables = readStored(CLOSED_TABLES_KEY, [])
    const localReservations = readStored(RESERVATIONS_KEY, [])
    const financialHistoryResetAt = String(remote.financialHistoryResetAt || '')
    const useRemoteFinancialHistory = Boolean(financialHistoryResetAt)
    if (useRemoteFinancialHistory) localStorage.setItem(FINANCIAL_HISTORY_RESET_KEY, financialHistoryResetAt)
    const missingRemoteState = {}

    applyingRemoteRef.current = true

    if (Array.isArray(remote.users)) {
      const nextUsers = remote.users.length ? remote.users : localUsers
      if (!isSameData(localUsers, nextUsers)) {
        setUsers(nextUsers)
        writeStored(USERS_KEY, nextUsers)
      }
      if (fillMissing && !remote.users.length && Array.isArray(localUsers) && localUsers.length) missingRemoteState.users = localUsers
    } else if (fillMissing && Array.isArray(localUsers) && localUsers.length) {
      missingRemoteState.users = localUsers
    }

    if (Array.isArray(remote.tables)) {
      const nextTables = cleanSalonTables(remote.tables)
      rememberSyncedTables(nextTables, { replace: true })
      if (!isSameData(remote.tables, nextTables)) missingRemoteState.tables = nextTables
      if (!isSameData(localTables, nextTables)) {
        setTables(nextTables)
        writeStored(TABLES_KEY, nextTables)
        window.dispatchEvent(new Event('fogao-tables-updated'))
      }
    } else if (fillMissing && localTables.length) {
      setTables(localTables)
      missingRemoteState.tables = localTables
    }

    if (remote.settings && Object.keys(remote.settings).length) {
      const nextSettings = repairData({ ...initialSettings, ...remote.settings })
      if (!isSameData(localSettings, nextSettings)) {
        setSettings(nextSettings)
        writeStored(SETTINGS_KEY, nextSettings)
      }
    } else if (fillMissing) {
      missingRemoteState.settings = localSettings
    }

    if (Array.isArray(remote.products)) {
      const products = repairData(remote.products.length ? remote.products : localProducts)
      if (!isSameData(localProducts, products)) {
        writeStored(PRODUCTS_KEY, products)
        writeStored('fogao-a-lenha-products-settings', products)
        window.dispatchEvent(new Event('fogao-products-updated'))
      }
      if (fillMissing && !remote.products.length && Array.isArray(localProducts) && localProducts.length) missingRemoteState.products = localProducts
    } else if (fillMissing && Array.isArray(localProducts) && localProducts.length) {
      missingRemoteState.products = localProducts
    }

    if (Array.isArray(remote.salesHistory)) {
      const salesHistory = useRemoteFinancialHistory ? remote.salesHistory : (remote.salesHistory.length ? remote.salesHistory : localSalesHistory)
      if (!isSameData(localSalesHistory, salesHistory)) writeStored(SALES_KEY, salesHistory)
      if (fillMissing && !useRemoteFinancialHistory && !remote.salesHistory.length && Array.isArray(localSalesHistory) && localSalesHistory.length) missingRemoteState.salesHistory = localSalesHistory
    } else if (fillMissing && Array.isArray(localSalesHistory) && localSalesHistory.length) {
      missingRemoteState.salesHistory = localSalesHistory
    }

    if (Array.isArray(remote.closings)) {
      const closings = useRemoteFinancialHistory ? remote.closings : (remote.closings.length ? remote.closings : localClosings)
      if (!isSameData(localClosings, closings)) writeStored(CLOSINGS_KEY, closings)
      if (fillMissing && !useRemoteFinancialHistory && !remote.closings.length && Array.isArray(localClosings) && localClosings.length) missingRemoteState.closings = localClosings
    } else if (fillMissing && Array.isArray(localClosings) && localClosings.length) {
      missingRemoteState.closings = localClosings
    }

    if (Array.isArray(remote.closedTablesHistory)) {
      const closedTablesHistory = useRemoteFinancialHistory ? remote.closedTablesHistory : (remote.closedTablesHistory.length ? remote.closedTablesHistory : localClosedTables)
      if (!isSameData(localClosedTables, closedTablesHistory)) {
        writeStored(CLOSED_TABLES_KEY, closedTablesHistory)
        window.dispatchEvent(new Event('fogao-closed-tables-updated'))
      }
      if (fillMissing && !useRemoteFinancialHistory && !remote.closedTablesHistory.length && Array.isArray(localClosedTables) && localClosedTables.length) missingRemoteState.closedTablesHistory = localClosedTables
    } else if (fillMissing && Array.isArray(localClosedTables) && localClosedTables.length) {
      missingRemoteState.closedTablesHistory = localClosedTables
    }

    if (Array.isArray(remote.reservations)) {
      if (!isSameData(localReservations, remote.reservations)) {
        setReservations(remote.reservations)
        writeStored(RESERVATIONS_KEY, remote.reservations)
      }
      if (fillMissing && !remote.reservations.length && localReservations.length) missingRemoteState.reservations = localReservations
    } else if (fillMissing && localReservations.length) {
      missingRemoteState.reservations = localReservations
    }

    // O que acabou de vir do servidor passa a ser a referência do que já
    // está sincronizado (evita reenviar a mesma coisa de volta).
    rememberSyncedValues({
      ...(Array.isArray(remote.users) && remote.users.length ? { users: remote.users } : {}),
      ...(remote.settings && Object.keys(remote.settings).length ? { settings: repairData({ ...initialSettings, ...remote.settings }) } : {}),
      ...(Array.isArray(remote.reservations) ? { reservations: remote.reservations } : {}),
      ...(Array.isArray(remote.products) ? { products: readStored(PRODUCTS_KEY, []) } : {}),
      ...(Array.isArray(remote.salesHistory) ? { salesHistory: readStored(SALES_KEY, []) } : {}),
      ...(Array.isArray(remote.closings) ? { closings: readStored(CLOSINGS_KEY, []) } : {}),
      ...(Array.isArray(remote.closedTablesHistory) ? { closedTablesHistory: readStored(CLOSED_TABLES_KEY, []) } : {}),
    })

    window.setTimeout(() => {
      applyingRemoteRef.current = false
    }, 150)

    return missingRemoteState
  }

  useEffect(() => {
    if (!currentUser) {
      remoteLoadedRef.current = false
      return
    }
    let cancelled = false

    async function hydrateFromMongo() {
      try {
        if (currentUser.role === 'garcom') restrictWaiterLocalData(currentUser)
        const remote = await loadRemoteState()
        if (cancelled) return

        const missingRemoteState = applyRemoteState(remote, { fillMissing: true })
        // O servidor só aceita mesas e reservas vindas de um garçom; enviar o
        // resto gerava um erro 400 inofensivo, mas ruidoso, a cada login.
        if (currentUser.role === 'garcom') {
          for (const key of Object.keys(missingRemoteState)) if (!['tables', 'reservations'].includes(key)) delete missingRemoteState[key]
        }

        if (Object.keys(missingRemoteState).length) {
          await saveRemoteState(missingRemoteState)
        }
      } catch (error) {
        console.warn('MongoDB indisponivel, usando dados locais:', error.message)
      } finally {
        if (!cancelled) remoteLoadedRef.current = true
      }
    }

    hydrateFromMongo()
    return () => { cancelled = true }
  }, [currentUser?.id])

  useEffect(() => writeStored(TABLES_KEY, tables), [tables])
  useEffect(() => writeStored(USERS_KEY, users), [users])
  useEffect(() => writeStored(SETTINGS_KEY, settings), [settings])
  useEffect(() => writeStored(RESERVATIONS_KEY, reservations), [reservations])

  useEffect(() => {
    const syncTablesFromStorage = () => {
      const storedTables = cleanSalonTables(readStored(TABLES_KEY, []))
      if (!Array.isArray(storedTables)) return
      setTables(storedTables)
    }

    window.addEventListener('fogao-tables-updated', syncTablesFromStorage)
    return () => window.removeEventListener('fogao-tables-updated', syncTablesFromStorage)
  }, [])

  useEffect(() => {
    let stopped = false

    async function pollRemoteState() {
      if (stopped || !remoteLoadedRef.current || pollingInFlightRef.current || applyingRemoteRef.current) return
      if (Date.now() - lastLocalChangeRef.current < LOCAL_EDIT_GRACE_MS) return

      pollingInFlightRef.current = true
      const startedAt = Date.now()

      try {
        const remote = await loadRemoteState()
        if (stopped) return
        if (lastLocalChangeRef.current > startedAt) return
        applyRemoteState(remote)
      } catch (error) {
        console.warn('Nao foi possivel atualizar dados em tempo real:', error.message)
      } finally {
        pollingInFlightRef.current = false
      }
    }

    const interval = window.setInterval(pollRemoteState, REMOTE_POLL_INTERVAL_MS)
    window.addEventListener('focus', pollRemoteState)
    document.addEventListener('visibilitychange', pollRemoteState)

    return () => {
      stopped = true
      window.clearInterval(interval)
      window.removeEventListener('focus', pollRemoteState)
      document.removeEventListener('visibilitychange', pollRemoteState)
    }
  }, [])

  useEffect(() => {
    if (!remoteLoadedRef.current) return
    // Nada mudou em relação ao servidor (ex.: veio da sincronização): não
    // salva. Uma edição feita logo depois de uma sincronização é detectada
    // pela diferença e salva normalmente (antes podia ser ignorada).
    if (!Object.keys(buildChangedPayload(currentSyncValues()).payload).length) return
    lastLocalChangeRef.current = Date.now()
    // Um salvamento já agendado não é reiniciado a cada mudança: com vários
    // pedidos em andamento a tela muda o tempo todo e o salvamento ficava
    // sendo adiado. Ao disparar, ele envia o estado mais recente da tela.
    if (saveTimerRef.current) return
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      saveLatestRef.current().catch(error => {
        console.warn('Nao foi possivel salvar no MongoDB:', error.message)
      })
    }, 650)
  }, [users, tables, settings, reservations])

  useEffect(() => () => {
    clearTimeout(saveTimerRef.current)
    saveTimerRef.current = null
  }, [])

  useEffect(() => {
    if (!remoteLoadedRef.current) return
    const syncProducts = () => {
      // Durante a aplicação dos dados do servidor estes eventos são disparados
      // antes de a tela receber as mesas novas: salvar aqui mandaria de volta
      // uma cópia antiga das mesas (apagando itens lançados por outro garçom).
      if (applyingRemoteRef.current) {
        // Tenta de novo depois, já com as mesas atualizadas na tela (caso
        // algo tenha mudado de verdade neste aparelho nesse meio tempo).
        clearTimeout(productsRetryRef.current)
        productsRetryRef.current = setTimeout(() => syncProductsRef.current?.(), 400)
        return
      }
      if (!Object.keys(buildChangedPayload(currentSyncValues()).payload).length) return
      lastLocalChangeRef.current = Date.now()
      saveChangedState().catch(error => {
        console.warn('Nao foi possivel salvar produtos no MongoDB:', error.message)
      })
    }

    syncProductsRef.current = syncProducts
    window.addEventListener('fogao-products-updated', syncProducts)
    window.addEventListener('fogao-sales-history-updated', syncProducts)
    window.addEventListener('fogao-closings-updated', syncProducts)
    window.addEventListener('fogao-closed-tables-updated', syncProducts)
    return () => {
      window.removeEventListener('fogao-products-updated', syncProducts)
      window.removeEventListener('fogao-sales-history-updated', syncProducts)
      window.removeEventListener('fogao-closings-updated', syncProducts)
      window.removeEventListener('fogao-closed-tables-updated', syncProducts)
    }
  }, [users, tables, settings, reservations])

  useEffect(() => {
    if (!currentUser) return
    const interval = setInterval(() => {
      const savedUser = getSavedSession(users)
      if (!savedUser) {
        setCurrentUser(null)
        setPage('mesas')
      }
    }, 60 * 1000)

    return () => clearInterval(interval)
  }, [currentUser, users])

  function handleLogin(user) {
    if (user.role === 'garcom') {
      user = restrictWaiterLocalData(user)
    }
    saveSession(user)
    setCurrentUser(user)
    setPage('mesas')
  }

  function handleLogout() {
    fetch('/api/auth/logout', { method: 'POST' }).catch(() => {})
    clearSession()
    setCurrentUser(null)
    setPage('mesas')
  }

  async function handleCloseCash({ date, payments, note }) {
    const closingDate = dateKey(date)
    const activeTables = tables.filter(hasTableMovement)
    const closedTablesAlreadyInDay = readStored(CLOSED_TABLES_KEY, [])
      .filter(record => record?.date === closingDate && record.closedByMode !== 'fechamento_caixa')
    const salesRecords = activeTables
      .map(table => buildSalesRecord(table, 'caixa_fechado', closingDate))
      .filter(record => record.items.length && record.total > 0)
    const activeTotal = activeTables.reduce((sum, table) => sum + tableTotal(table), 0)
    const closedTablesTotal = closedTablesAlreadyInDay.reduce((sum, record) => sum + closedTableTotal(record), 0)
    const total = activeTotal + closedTablesTotal
    const informedTotal = Object.values(payments || {}).reduce((sum, value) => sum + Number(value || 0), 0)
    const nextTables = []
    // Fechar o caixa encerra todas as mesas do salão (inclusive as juntadas).
    const resetIds = new Set(tables.map(table => table.id).filter(id => id !== undefined && id !== null && id !== ''))
    const nextSalesHistory = [...salesRecords, ...readStored(SALES_KEY, [])].slice(0, 2000)
    const closedTableRecords = activeTables
      .map(table => buildClosedTableRecord(table, 'fechamento_caixa', {
        closingDate,
        payments,
        closedBy: currentUser?.name || currentUser?.username || 'Operador',
        observation: note,
      }))
    const nextClosedTablesHistory = mergeClosedTableHistory(closedTableRecords, readStored(CLOSED_TABLES_KEY, []))
    const attendedTableCount = new Set([
      ...activeTables.map(table => String(table.number || table.id || '')),
      ...closedTablesAlreadyInDay.map(record => String(record.tableNumber || record.tableId || record.id || '')),
    ]).size
    const closingRecord = {
      id: `closing-${Date.now()}`,
      date: closingDate,
      closedAt: new Date().toISOString(),
      closedAtLabel: new Date().toLocaleString('pt-BR'),
      operatorName: currentUser?.name || currentUser?.username || 'Operador',
      total,
      informedTotal,
      difference: informedTotal - total,
      payments: payments || {},
      note: note || '',
      tableCount: attendedTableCount,
      itemCount: salesRecords.reduce((sum, record) => sum + record.items.reduce((itemSum, item) => itemSum + Number(item.qty || 0), 0), 0) + closedTablesAlreadyInDay.reduce((sum, record) => sum + closedTableItemsQty(record), 0),
      tables: activeTables,
      closedTables: closedTablesAlreadyInDay,
    }
    const nextClosings = [closingRecord, ...readStored(CLOSINGS_KEY, [])].slice(0, 120)

    writeStored(SALES_KEY, nextSalesHistory)
    writeStored(CLOSINGS_KEY, nextClosings)
    writeStored(CLOSED_TABLES_KEY, nextClosedTablesHistory)
    writeStored(TABLES_KEY, nextTables)
    setTables(nextTables)
    window.dispatchEvent(new Event('fogao-sales-history-updated'))
    window.dispatchEvent(new Event('fogao-closings-updated'))
    window.dispatchEvent(new Event('fogao-closed-tables-updated'))

    await saveRemoteState({
      users,
      tables: nextTables,
      removedTableIds: [...resetIds],
      settings,
      products: readStored(PRODUCTS_KEY, []),
      salesHistory: nextSalesHistory,
      closings: nextClosings,
      closedTablesHistory: nextClosedTablesHistory,
    })

    return closingRecord
  }

  async function handleCloseTable(tableId) {
    const localTable = tables.find(item => item.id === tableId)
    if (!localTable) return null
    // Confere a mesa no servidor antes de fechar: um item que outro garçom
    // acabou de lançar entra na conta em vez de se perder no fechamento.
    let table = localTable
    try {
      const remote = await loadRemoteState()
      const remoteTable = Array.isArray(remote?.tables) ? remote.tables.find(item => String(item.id) === String(tableId)) : null
      if (remoteTable) {
        const keyOf = item => item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`
        const removed = new Set([...(remoteTable.removedItemIds || []), ...(localTable.removedItemIds || [])])
        const localKeys = new Set((localTable.items || []).map(keyOf))
        const extra = (remoteTable.items || []).filter(item => !localKeys.has(keyOf(item)) && !removed.has(keyOf(item)))
        if (extra.length) table = { ...localTable, items: [...(localTable.items || []), ...extra] }
      }
    } catch {
      // Sem conexão: fecha com o que está na tela, como antes.
    }

    const shouldRecord = table.items?.length && tableTotal(table) > 0
    const salesRecord = shouldRecord ? buildSalesRecord(table, 'mesa_fechada', new Date()) : null
    const closedTableRecord = shouldRecord ? buildClosedTableRecord(table, 'mesa', {
      closedBy: currentUser?.name || currentUser?.username || 'Operador',
    }) : null
    const resetIds = new Set([table.id, ...(table.mergedTableIds || [])])
    const nextTables = tables.filter(item => !resetIds.has(item.id))
    const currentSalesHistory = readStored(SALES_KEY, [])
    const nextSalesHistory = salesRecord ? [salesRecord, ...currentSalesHistory].slice(0, 2000) : currentSalesHistory
    const nextClosedTablesHistory = closedTableRecord ? mergeClosedTableHistory([closedTableRecord], readStored(CLOSED_TABLES_KEY, [])) : readStored(CLOSED_TABLES_KEY, [])

    if (salesRecord) writeStored(SALES_KEY, nextSalesHistory)
    if (closedTableRecord) writeStored(CLOSED_TABLES_KEY, nextClosedTablesHistory)
    writeStored(TABLES_KEY, nextTables)
    setTables(nextTables)
    if (salesRecord) window.dispatchEvent(new Event('fogao-sales-history-updated'))
    if (closedTableRecord) window.dispatchEvent(new Event('fogao-closed-tables-updated'))

    // Só a remoção desta mesa: as demais seguem como estão no servidor.
    await saveRemoteState({
      users,
      tables: [],
      removedTableIds: [...resetIds],
      settings,
      products: readStored(PRODUCTS_KEY, []),
      salesHistory: nextSalesHistory,
      closings: readStored(CLOSINGS_KEY, []),
      closedTablesHistory: nextClosedTablesHistory,
    })
    rememberSyncedTables(nextTables, { replace: true })

    return salesRecord
  }

  async function handlePartialCloseTable(tableId, { items, guests, paymentMethod }) {
    const table = tables.find(item => item.id === tableId)
    if (!table || !Array.isArray(items) || !items.length) return null

    const selectedByLine = new Map(items.map(item => [item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`, Number(item.qty || 0)]))
    const paidItems = table.items.map(item => {
      const key = item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`
      const qty = Math.max(0, Math.min(Number(item.qty || 0), Number(selectedByLine.get(key) || 0)))
      return { ...item, qty }
    }).filter(item => item.qty > 0)
    if (!paidItems.length) return null

    const paidTotal = paidItems.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0)
    const remainingItems = table.items.map(item => {
      const key = item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`
      return { ...item, qty: Number(item.qty || 0) - Number(selectedByLine.get(key) || 0) }
    }).filter(item => item.qty > 0)
    const leavingGuests = Math.max(1, Math.min(getPeopleCount(table), Number(guests) || 1))
    const remainingGuests = Math.max(1, getPeopleCount(table) - leavingGuests)
    const partialTable = { ...table, items: paidItems, guests: leavingGuests, peopleCount: leavingGuests }
    const payments = { [paymentMethod || 'outros']: paidTotal }
    const salesRecord = buildSalesRecord(partialTable, 'mesa_parcial', new Date())
    const closedTableRecord = buildClosedTableRecord(partialTable, 'mesa_parcial', {
      payments,
      closedBy: currentUser?.name || currentUser?.username || 'Operador',
      observation: `Pagamento parcial; ${leavingGuests} pessoa(s) saíram.`,
    })
    const nextTable = {
      ...table,
      items: remainingItems,
      removedItemIds: (table.removedItemIds || []).concat(
        table.items.filter(item => !remainingItems.some(nextItem => (nextItem.lineId || `${nextItem.id}-${nextItem.observation || ''}-${nextItem.originTable || ''}-${nextItem.launchedByName || ''}`) === (item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`))).map(item => item.lineId || `${item.id}-${item.observation || ''}-${item.originTable || ''}-${item.launchedByName || ''}`)
      ),
      guests: remainingGuests,
      peopleCount: remainingGuests,
      status: remainingItems.length ? 'ocupada' : 'ocupada',
      billRequested: false,
      partialPayments: [...(table.partialPayments || []), {
        id: closedTableRecord.id,
        date: closedTableRecord.closedAt,
        total: paidTotal,
        paymentMethod: paymentMethod || 'outros',
        guests: leavingGuests,
        closedBy: closedTableRecord.closedBy,
      }],
    }
    const nextTables = tables.map(item => item.id === tableId ? nextTable : item)
    const nextSalesHistory = [salesRecord, ...readStored(SALES_KEY, [])].slice(0, 2000)
    const nextClosedTablesHistory = mergeClosedTableHistory([closedTableRecord], readStored(CLOSED_TABLES_KEY, []))

    writeStored(TABLES_KEY, nextTables)
    writeStored(SALES_KEY, nextSalesHistory)
    writeStored(CLOSED_TABLES_KEY, nextClosedTablesHistory)
    setTables(nextTables)
    window.dispatchEvent(new Event('fogao-sales-history-updated'))
    window.dispatchEvent(new Event('fogao-closed-tables-updated'))
    const partialSaved = await saveRemoteState({
      users,
      tables: [nextTable],
      settings,
      products: readStored(PRODUCTS_KEY, []),
      salesHistory: nextSalesHistory,
      closings: readStored(CLOSINGS_KEY, []),
      closedTablesHistory: nextClosedTablesHistory,
    })
    if (partialSaved) rememberSyncedTables([nextTable])

    // O pagamento já está gravado antes de colocar o comprovante na fila. Se
    // a POS-80 estiver indisponível, o caixa continua correto e o operador
    // recebe o erro real para reimprimir depois, sem refazer a cobrança.
    let printJob = null
    let printError = ''
    try {
      printJob = await enqueuePrintJob({
        type: 'bill',
        kind: 'partial_payment',
        title: 'COMPROVANTE DE PAGAMENTO PARCIAL',
        table: partialTable,
        items: paidItems,
        printerName: getConfiguredPrinterName(settings, 'cashier'),
        waiterName: currentUser?.name || currentUser?.username || 'Atendente',
        total: paidTotal,
        paymentMethod: paymentMethod || 'outros',
        remainingTotal: tableTotal(nextTable),
        remainingGuests,
        dedupeKey: `partial-payment-${closedTableRecord.id}`,
      })
    } catch (error) {
      printError = error?.message || 'Não foi possível criar o comprovante de pagamento parcial.'
    }

    return { ...closedTableRecord, printJob, printError }
  }

  async function activateReservation(reservation, { tableNumber = '', requestBill = false } = {}) {
    if (!reservation?.id) return null
    const reservationItems = (reservation.items || []).map(item => ({
      ...item,
      qty: Number(item.qty || 0),
      lineId: item.lineId || `reservation-${reservation.id}-${item.id}-${Date.now()}`,
      reservationId: reservation.id,
      reservationCustomer: reservation.customerName,
      sentQty: Number(item.sentQty || 0),
    })).filter(item => item.qty > 0)
    if (!reservationItems.length) throw new Error('Inclua pelo menos um item na reserva antes de movimentá-la.')

    const normalizedNumber = String(tableNumber || '').trim()
    let target = normalizedNumber ? tables.find(table => String(table.number) === normalizedNumber && table.status !== 'juntada') : null
    if (!target) {
      const number = normalizedNumber || `RET-${reservation.customerName || 'CLIENTE'}`.slice(0, 28)
      target = {
        id: `reservation-table-${reservation.id}-${Date.now()}`,
        number,
        status: requestBill ? 'conta' : 'ocupada',
        guests: Math.max(1, Number(reservation.peopleCount || 1)),
        peopleCount: Math.max(1, Number(reservation.peopleCount || 1)),
        customerName: reservation.customerName || 'Cliente reserva',
        openedAt: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
        items: [], kitchenSent: false, billRequested: Boolean(requestBill),
        reservationSource: reservation.id,
        reservationType: reservation.type,
      }
    }
    const movedTable = {
      ...target,
      status: requestBill ? 'conta' : (target.status === 'conta' ? 'conta' : 'ocupada'),
      billRequested: Boolean(target.billRequested || requestBill),
      customerName: target.customerName || reservation.customerName,
      items: [...(target.items || []), ...reservationItems],
    }
    const nextTables = tables.some(table => table.id === target.id)
      ? tables.map(table => table.id === target.id ? movedTable : table)
      : [...tables, movedTable]
    const nextReservations = reservations.map(item => item.id === reservation.id ? {
      ...item,
      status: requestBill ? 'conta_solicitada' : 'transferida',
      activatedAt: new Date().toISOString(),
      activatedBy: currentUser?.name || currentUser?.username || 'Atendente',
      activatedTableId: movedTable.id,
      activatedTableNumber: movedTable.number,
    } : item)
    setTables(nextTables)
    setReservations(nextReservations)
    writeStored(TABLES_KEY, nextTables)
    writeStored(RESERVATIONS_KEY, nextReservations)
    const reservationSaved = await saveRemoteState({ tables: [movedTable], reservations: nextReservations })
    if (reservationSaved) rememberSyncedTables([movedTable])

    if (requestBill) {
      const cashierPrinterName = getConfiguredPrinterName(settings, 'cashier')
      const total = tableTotal(movedTable)
      const job = await enqueuePrintJob({
        type: 'bill', title: 'CONTA DO CLIENTE', table: movedTable, items: movedTable.items,
        printerName: cashierPrinterName, waiterName: currentUser?.name || currentUser?.username || 'Atendente', total,
        dedupeKey: `reservation-bill-${reservation.id}-${Date.now()}`,
      })
      return { table: movedTable, job }
    }
    return { table: movedTable }
  }

  async function persistReservations(nextReservations) {
    lastLocalChangeRef.current = Date.now()
    latestReservationsRef.current = nextReservations
    setReservations(nextReservations)
    writeStored(RESERVATIONS_KEY, nextReservations)
    await saveRemoteState({ reservations: nextReservations })
    return nextReservations
  }

  // Altera uma reserva sobre a lista MAIS RECENTE (e não sobre uma cópia tirada
  // quando a impressão começou), para que o retorno da impressora nunca desfaça
  // reservas criadas ou alteradas enquanto o pedido estava na fila.
  async function patchReservation(id, patch) {
    const base = latestReservationsRef.current
    if (!base.some(item => item.id === id)) return base
    const next = base.map(item => item.id === id ? { ...item, ...patch } : item)
    return persistReservations(next)
  }

  if (!currentUser) return <Login onLogin={handleLogin} runtimeConfig={runtimeConfig} />

  return (
    <div className="appShell">
      <Sidebar page={page} setPage={setPage} currentUser={currentUser} onLogout={handleLogout} runtimeConfig={runtimeConfig} />
      <main className="content">
        {page === 'dashboard' && <Dashboard tables={tables} setPage={setPage} />}
        {page === 'mesas' && <Mesas tables={tables} setTables={setTables} users={users} currentUser={currentUser} settings={settings} onCloseTable={handleCloseTable} onPartialCloseTable={handlePartialCloseTable} />}
        {page === 'reservas' && <Reservas reservations={reservations} setReservations={setReservations} tables={tables} currentUser={currentUser} onActivate={activateReservation} onPersistReservations={persistReservations} onPatchReservation={patchReservation} />}
        {page === 'pedidos-cozinha' && <PedidosCozinha tables={tables} reservations={reservations} currentUser={currentUser} settings={settings} onPatchReservation={patchReservation} />}
        {page === 'relatorios' && <Relatorios tables={tables} settings={settings} currentUser={currentUser} />}
        {page === 'fechamento' && <Fechamento tables={tables} currentUser={currentUser} settings={settings} onCloseCash={handleCloseCash} />}
        {page === 'usuarios' && <Usuarios users={users} setUsers={setUsers} tables={tables} setTables={setTables} currentUser={currentUser} settings={settings} setSettings={setSettings} />}
      </main>
    </div>
  )
}
