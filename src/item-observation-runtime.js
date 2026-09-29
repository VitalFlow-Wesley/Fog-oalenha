const TABLES_KEY = 'fogao-tables-v1'

function readTables() {
  try {
    const value = JSON.parse(localStorage.getItem(TABLES_KEY) || '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function currentTableNumber(drawer) {
  const subtitle = drawer.querySelector('.tableCustomerSubtitle')?.textContent || ''
  const title = drawer.querySelector('.commandTitleRow h2')?.textContent || ''
  const match = `${subtitle} ${title}`.match(/Mesa\s+(\d+)/i)
  return match?.[1]?.padStart(2, '0') || ''
}

function saveObservation(drawer, itemIndex, observation) {
  // A comanda informa o id da mesa; o número no título só serve de reserva
  // para versões antigas (mesas com nome, como "Varanda", não têm número).
  const tableId = drawer.dataset.tableId || ''
  const tableNumber = tableId ? '' : currentTableNumber(drawer)
  if (!tableId && !tableNumber) return false

  const tables = readTables()
  let changed = false
  const nextTables = tables.map(table => {
    if (tableId ? String(table.id) !== tableId : String(table.number || '').padStart(2, '0') !== tableNumber) return table
    if (!Array.isArray(table.items) || !table.items[itemIndex]) return table

    const items = table.items.map((item, index) => (
      index === itemIndex ? { ...item, observation: observation.trim() } : item
    ))
    changed = true
    return { ...table, items }
  })

  if (!changed) return false
  localStorage.setItem(TABLES_KEY, JSON.stringify(nextTables))
  window.dispatchEvent(new Event('fogao-tables-updated'))
  return true
}

function createEditor(drawer, itemElement, itemIndex) {
  if (itemElement.dataset.observationEditor === 'true') return

  const info = itemElement.querySelector('.commandItemInfo')
  if (!info) return

  const oldObservation = Array.from(info.querySelectorAll('small')).find(element => (
    element.textContent.trim().toLowerCase().startsWith('obs.:')
  ))
  const currentValue = oldObservation
    ? oldObservation.textContent.replace(/^obs\.:\s*/i, '').trim()
    : ''

  if (oldObservation) oldObservation.remove()

  const wrapper = document.createElement('label')
  wrapper.className = 'commandItemObservationEditor'

  const label = document.createElement('span')
  label.textContent = 'Observação'

  const input = document.createElement('input')
  input.type = 'text'
  input.maxLength = 100
  input.value = currentValue
  input.placeholder = 'Ex.: sem açúcar, mal passado, sem cebola'
  input.setAttribute('aria-label', 'Observação deste item')

  let originalValue = currentValue
  const commit = () => {
    const nextValue = input.value.trim()
    if (nextValue === originalValue) return
    if (!saveObservation(drawer, itemIndex, nextValue)) return
    originalValue = nextValue
    input.dataset.saved = 'true'
    window.setTimeout(() => delete input.dataset.saved, 700)
  }

  input.addEventListener('blur', commit)
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      input.blur()
    }
  })

  wrapper.append(label, input)
  info.append(wrapper)
  itemElement.dataset.observationEditor = 'true'
}

function enhanceCommandDrawer() {
  const drawer = document.querySelector('.commandDrawer')
  if (!drawer) return

  const oldGeneralObservation = drawer.querySelector('.commandObs')
  if (oldGeneralObservation) oldGeneralObservation.remove()

  drawer.querySelectorAll('.commandItem').forEach((itemElement, itemIndex) => {
    createEditor(drawer, itemElement, itemIndex)
  })
}

let scheduled = false
function scheduleEnhance() {
  if (scheduled) return
  scheduled = true
  requestAnimationFrame(() => {
    scheduled = false
    enhanceCommandDrawer()
  })
}

const observer = new MutationObserver(scheduleEnhance)
observer.observe(document.documentElement, { childList: true, subtree: true })

document.addEventListener('click', scheduleEnhance, true)
window.addEventListener('fogao-tables-updated', scheduleEnhance)
window.setTimeout(scheduleEnhance, 300)
