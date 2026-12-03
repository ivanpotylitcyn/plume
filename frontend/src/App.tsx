// Каркас витрин (VS Code-подобный): панель режимов (Codicons) + список режима +
// рабочее поле (одно, без вкладок). Навигация по сущностям, проект — ось.
// Строки состояния нет (UI_GUIDE §11). Список режима — единый шаблон (§7).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { api, setUnauthorizedHandler, type User, type ProjectRow, type ItemRow,
  type KittingRow, type ReceiptRow, type PurchaseRow,
  type TransferRow, type WriteoffRow, type ReassignmentRow, type ProcurementRow,
  type InventoryRow, type RelocationRow, type LocationRow, type RequisitionRow,
  type StockRow, type CounterpartyRow } from './api'
import { Login } from './Login'
import { Dropdown } from './Dropdown'
import { CommandPalette, type PaletteEntry } from './CommandPalette'
import { DialogHost } from './DialogHost'
import { ProjectView } from './ProjectView'
import { ItemView } from './ItemView'
import { LibraryImportView } from './LibraryImportView'
import { PurchaseView } from './PurchaseView'
import { ProcurementView } from './ProcurementView'
import { OrderForm } from './OrderForm'
import { ORDER_ICON, ORDER_KINDS, ORDER_LABEL, type OrderKind } from './orders'
import { LocationView } from './LocationView'
import { LotView } from './LotView'
import { CounterpartyView } from './CounterpartyView'
import { AccountView } from './AccountView'
import { applyTheme } from './core/theme'
import { parsePath, pathOf, type Mode, type Sel } from './core/route'
import { ItemGlyph, LotGlyph, newestFirst, num, ProcurementGlyph, PurchaseGlyph, StatusGlyph,
  statusTone } from './status'
import { AnchoredMenu } from './AnchoredMenu'
import { Sash, loadSide, saveSide, type Side } from './Sash'

// Волна 13, Ф1b (флагман): 6 складских документов свёрнуты в один режим «Ордера».
// Их detail-вьюхи остаются раздельными (диспетчер по kind), но список/иконка/форма
// создания — единые. Procurement/Purchase — вне (лотов не трогают).
// Волна 17: справочник изделий разделён на два режима — по оси `native`, ровно как
// её описывает модель ([models.py] «режимы Изделия (native) / Компоненты (not native)»)
// и UI_GUIDE §7. `products` — «Изделия»: наше авторское (`native=true`), без фильтра
// категорий и синка; NewItem там по умолчанию `native=true`. `items` — «Компоненты»:
// покупное (`native=false`), фильтр по категории, синк с библиотекой.
// В волну 17 второй фильтр не поставили («оставить как есть»), и «Компоненты» год
// показывали ВЕСЬ справочник — наши приборы дублировались в оба режима, да ещё с
// глифом синка (`sync-ignored`), который для авторского изделия ничего не значит.
// Замечено Иваном 2026-07-30, поправлено тем же днём: режим = ровно своя половина оси.
// Волна 20: режим «Контрагенты» — внешняя сторона документооборота (поставщик/заказчик)
// стала полноценной сущностью со своей формой, а не только записью в пикерах.
//
// 2026-08-07: сами типы `Mode`/`Sel` уехали в `core/route` — вместе с адресом страницы,
// который их теперь и кодирует. Здесь остаётся только работа с ними.

// Виды ордера и их подписи живут рядом с типом (`./OrderForm`) — их читает и этот
// список, и ленты, где вид приходит данными (движения изделия).
// Ключи detail-выбора, относящиеся к ордеру (для подсветки строки в едином списке).
const ORDER_SEL_KINDS = new Set(ORDER_KINDS.map(k => k.kind as string))

// Нормализованная строка единого списка ордеров.
interface OrderEntry {
  kind: OrderKind; id: number; code: string; name: string
  projectCode: string; locked: boolean; hasFiles: boolean; date: string | null
}

export default function App() {
  // Аутентификация (волна 12): undefined = грузим me(); null = не залогинен → Login.
  const [user, setUser] = useState<User | null | undefined>(undefined)
  // Стартовая форма — из АДРЕСА (2026-08-07): пришли по ссылке из чата — откроется она,
  // а не дефолтный проект. Разбираем ОДИН раз, до первого рендера, поэтому автовыбор
  // проекта ниже (он ставит `sel` только пустому) ссылку не перебивает. Неизвестный
  // путь → дефолт: чужая ссылка с опечаткой не должна ронять приложение.
  const [start] = useState(() => parsePath(window.location.pathname, 'projects'))
  const [mode, setMode] = useState<Mode>(start?.mode ?? 'projects')
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [items, setItems] = useState<ItemRow[]>([])
  const [kittings, setKittings] = useState<KittingRow[]>([])
  const [receipts, setReceipts] = useState<ReceiptRow[]>([])
  const [purchases, setPurchases] = useState<PurchaseRow[]>([])
  const [transfers, setTransfers] = useState<TransferRow[]>([])
  const [writeoffs, setWriteoffs] = useState<WriteoffRow[]>([])
  const [reassignments, setReassignments] = useState<ReassignmentRow[]>([])
  const [procurements, setProcurements] = useState<ProcurementRow[]>([])
  const [inventories, setInventories] = useState<InventoryRow[]>([])
  const [relocations, setRelocations] = useState<RelocationRow[]>([])
  const [requisitions, setRequisitions] = useState<RequisitionRow[]>([])
  const [stockRows, setStockRows] = useState<StockRow[]>([])
  const [locationRows, setLocationRows] = useState<LocationRow[]>([])
  const [counterparties, setCounterparties] = useState<CounterpartyRow[]>([])
  const [sel, setSel] = useState<Sel>(start?.sel ?? null)
  // §5 (Ф9): «только что создан» — единственный документ, что открывается в правке.
  // Помечается в onCreated-потоках, гаснет как только выбор ушёл с него (эффект ниже).
  const [justCreated, setJustCreated] = useState<{ kind: string; id: number } | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  // Волна 25, Ф1: желаемая ширина списка режима и признак «скрыт» — на устройство.
  const appRef = useRef<HTMLDivElement>(null)
  const [side, setSide] = useState<Side>(loadSide)
  useEffect(() => saveSide(side), [side])
  const toggleSide = () => setSide(s => ({ ...s, hidden: !s.hidden }))

  // История навигации ведётся АДРЕСОМ (2026-08-07). Раньше рядом с браузерной жил свой
  // стек состояний `{mode, sel}`, и он был вторым источником правды о том, где мы были;
  // теперь форму восстанавливает сам путь, а стек снят. Побочно заработало браузерное
  // «Вперёд» — раньше оно молчало, потому что откатывать было некуда.
  const prevRef = useRef<{ mode: Mode; sel: Sel } | null>(null)
  const skipRef = useRef(false)   // сменили форму САМИ (popstate / автовыбор) — не пушить

  const reloadKittings = useCallback(() => api.kittings().then(setKittings), [])
  const reloadReceipts = useCallback(() => api.receipts().then(setReceipts), [])
  const reloadPurchases = useCallback(() => api.purchases().then(setPurchases), [])
  const reloadTransfers = useCallback(() => api.transfers().then(setTransfers), [])
  const reloadWriteoffs = useCallback(() => api.writeoffs().then(setWriteoffs), [])
  const reloadReassignments = useCallback(() => api.reassignments().then(setReassignments), [])
  const reloadProcurements = useCallback(() => api.procurements().then(setProcurements), [])
  const reloadInventories = useCallback(() => api.inventories().then(setInventories), [])
  const reloadRelocations = useCallback(() => api.relocations().then(setRelocations), [])
  const reloadRequisitions = useCallback(() => api.requisitions().then(setRequisitions), [])
  // Волна 27: список «Склада» — следствие ордеров, поэтому перечитывается при входе в
  // режим и после правки любого ордера (см. `reloadOrderKind`).
  const reloadStock = useCallback(() => api.stock().then(setStockRows), [])
  const reloadLocations = useCallback(() => api.locations().then(setLocationRows), [])
  const reloadCounterparties = useCallback(
    () => api.counterparties().then(setCounterparties), [])
  const reloadProjects = useCallback(() => api.projects().then(setProjects), [])
  const reloadItems = useCallback(() => api.items().then(setItems), [])

  // На старте: узнать «кто я» + завести хук на протухшую сессию (401 в любом
  // запросе → назад на логин). Регистрируем один раз.
  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null))
    // Волна 21: тема приезжает этим же ответом (без второго round-trip) и применяется
    // до первого рендера приложения. Экран логина темы не знает и остаётся на
    // дефолтной — у входа нет владельца, показывать чей-то вкус там неоткуда.
    api.me().then(u => { if (u) applyTheme(u.theme); setUser(u) }).catch(() => setUser(null))
  }, [])

  // Данные грузим только под логином (и перезагружаем при смене пользователя).
  useEffect(() => {
    if (!user) return
    api.projects().then(ps => {
      setProjects(ps)
      const ext = ps.find(p => p.kind === 'external') ?? ps[0]
      setSel(s => {
        if (s) return s
        skipRef.current = true   // стартовый автовыбор — не пункт истории
        return ext ? { kind: 'project', id: ext.id } : s
      })
    })
    api.items().then(setItems)
    reloadKittings()
    reloadReceipts()
    reloadPurchases()
    reloadTransfers()
    reloadWriteoffs()
    reloadReassignments()
    reloadProcurements()
    reloadInventories()
    reloadRelocations()
    reloadRequisitions()
    reloadLocations()
    reloadCounterparties()
    reloadStock()
  }, [user, reloadKittings, reloadReceipts, reloadPurchases, reloadTransfers,
      reloadWriteoffs, reloadReassignments, reloadProcurements, reloadInventories,
      reloadRelocations, reloadRequisitions, reloadLocations, reloadCounterparties,
      reloadStock])

  useEffect(() => { if (user && mode === 'stock') reloadStock() }, [user, mode, reloadStock])

  // Смена формы → новый адрес. `pushState` кладёт запись в браузерную историю (её
  // «Назад» придёт к нам через `popstate`), `replaceState` — когда форму выбрали НЕ
  // руками: стартовый автовыбор проекта и откат по popstate адрес уточняют, но новым
  // шагом истории не являются.
  useEffect(() => {
    const cur = { mode, sel }
    const path = pathOf(cur)
    const prev = prevRef.current
    if (skipRef.current || !prev) {
      skipRef.current = false
      prevRef.current = cur
      window.history.replaceState(null, '', path)
      return
    }
    if (prev.mode !== mode || prev.sel !== sel)
      window.history.pushState(null, '', path)
    prevRef.current = cur
  }, [mode, sel])

  // Браузерный «Назад»/«Вперёд» (и Cmd+[ / Cmd+]) → адрес уже сменился, применяем его.
  // Форму восстанавливает путь, а не собственная память: одна дорога, нечему разойтись.
  useEffect(() => {
    const onPop = () => {
      const route = parsePath(window.location.pathname, mode)
      if (!route) return
      skipRef.current = true
      setMode(route.mode)
      setSel(route.sel)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [mode])

  // Alt+← СНЯТ (правка Ивана 2026-08-08). Alt+стрелка — системный жест выделения слова,
  // и перехват отбрасывал человека назад прямо посреди набора текста. Своего сокращения
  // «назад» у нас больше нет: браузерные «Назад»/«Вперёд» (и Cmd+[ / Cmd+]) работают
  // сами — с адресом у каждой формы им и не нужен наш посредник.

  // Адрес изделия называет ФОРМУ, но не режим: наше авторское живёт в «Изделиях»,
  // покупное — в «Компонентах», и ось `native` видна только когда список доехал.
  // Правим ровно один раз, на старте по ссылке; дальше режим принадлежит человеку.
  const startItemFixed = useRef(false)
  useEffect(() => {
    if (startItemFixed.current || items.length === 0) return
    startItemFixed.current = true
    const s = start?.sel
    if (s && s.kind === 'item' && items.find(i => i.id === s.id)?.native) {
      skipRef.current = true
      setMode('products')
    }
  }, [items, start])

  // Палитра ⌘K (§8): глобальный поиск-переход.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault(); setPaletteOpen(o => !o)
      }
      // ⌘B / Ctrl+B — список режима, как в VS Code. По физической клавише: в русской
      // раскладке `e.key` здесь «и».
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === 'KeyB') {
        e.preventDefault(); setSide(s => ({ ...s, hidden: !s.hidden }))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Метка «только что создан» гаснет, как только выбор ушёл с этого документа —
  // повторный заход в него уже откроется в просмотре, как любой существующий.
  useEffect(() => {
    if (justCreated && !(sel && 'id' in sel &&
        sel.kind === justCreated.kind && sel.id === justCreated.id))
      setJustCreated(null)
  }, [sel, justCreated])
  const isFresh = (kind: string, id: number) =>
    justCreated?.kind === kind && justCreated.id === id

  // Ф12e: «＋ Новый» = POST пустым телом → пометить «только что создан» (Ф9 откроет
  // в правке) → перезагрузить список → открыть форму. Один сценарий на 13 кнопок:
  // раньше у каждой была своя форма создания со своими полями и своим `onCreated`.
  const born = (path: string, kind: string, reload: () => void,
                open: (id: number) => void, body: object = {}) =>
    api.born(path, body).then(({ id }) => {
      reload()
      setJustCreated({ kind, id })
      open(id)
    })

  const openProject = (id: number) => { setMode('projects'); setSel({ kind: 'project', id }) }
  // Переход на форму изделия ведёт в ТОТ режим, которому эта строка принадлежит по оси
  // `native` (2026-07-30, вместе с фильтром «Компонентов»): раньше любая ссылка кидала
  // в «Компоненты», и это сходило с рук, пока там лежал весь справочник. Теперь наш
  // прибор в списке компонентов не значится — открытый из BOM, он оказался бы выбранным
  // в режиме, где его строки нет. Неизвестный id (список ещё не доехал) → «Компоненты»,
  // как было: покупных подавляющее большинство.
  const openItem = (id: number) => {
    setMode(items.find(i => i.id === id)?.native ? 'products' : 'items')
    setSel({ kind: 'item', id })
  }
  // 6 складских документов открываются в едином режиме «Ордера» (Ф1b-флагман).
  // Общий вход по виду — для лент, где вид приходит данными (движения изделия).
  const openOrder = (kind: OrderKind, id: number) => { setMode('orders'); setSel({ kind, id }) }
  const openKitting = (id: number) => { setMode('orders'); setSel({ kind: 'kitting', id }) }
  const openReceipt = (id: number) => { setMode('orders'); setSel({ kind: 'receipt', id }) }
  const openTransfer = (id: number) => { setMode('orders'); setSel({ kind: 'transfer', id }) }
  const openWriteoff = (id: number) => { setMode('orders'); setSel({ kind: 'writeoff', id }) }
  const openReassignment = (id: number) => { setMode('orders'); setSel({ kind: 'reassignment', id }) }
  const openInventory = (id: number) => { setMode('orders'); setSel({ kind: 'inventory', id }) }
  const openRelocation = (id: number) => { setMode('orders'); setSel({ kind: 'relocation', id }) }
  const openRequisition = (id: number) => { setMode('orders'); setSel({ kind: 'requisition', id }) }
  const openLot = (id: number) => { setMode('stock'); setSel({ kind: 'lot', id }) }
  const openLocation = (id: number) => { setMode('locations'); setSel({ kind: 'location', id }) }
  const openPurchase = (id: number) => { setMode('purchases'); setSel({ kind: 'purchase', id }) }
  const openProcurement = (id: number) => { setMode('procurements'); setSel({ kind: 'procurement', id }) }
  const openCounterparty = (id: number) => { setMode('counterparties'); setSel({ kind: 'counterparty', id }) }

  // Единый фид ордеров: 6 списков нормализуются в общую строку. Новейшие сверху
  // (`newestFirst`, одно правило с закупками и заказами). Диспетчер открытия — по kind.
  const orderEntries = useMemo<OrderEntry[]>(() => {
    const es: OrderEntry[] = []
    receipts.forEach(r => es.push({ kind: 'receipt', id: r.id, code: r.code || r.number,
      name: r.contractor_name, projectCode: r.project_code, locked: r.locked,
      hasFiles: r.has_files, date: r.date }))
    kittings.forEach(k => es.push({ kind: 'kitting', id: k.id, code: k.code || k.target_code,
      name: k.target_description, projectCode: k.project_code, locked: k.locked,
      hasFiles: k.has_files, date: k.date }))
    transfers.forEach(t => es.push({ kind: 'transfer', id: t.id, code: t.code || t.number,
      name: t.project_code, projectCode: t.project_code, locked: t.locked,
      hasFiles: t.has_files, date: t.date }))
    reassignments.forEach(r => es.push({ kind: 'reassignment', id: r.id, code: r.code || r.number,
      name: r.project_code, projectCode: r.project_code, locked: r.locked,
      hasFiles: r.has_files, date: r.date }))
    writeoffs.forEach(w => es.push({ kind: 'writeoff', id: w.id, code: w.code || w.number,
      name: w.reason, projectCode: w.project_code, locked: w.locked,
      hasFiles: w.has_files, date: w.date }))
    inventories.forEach(i => es.push({ kind: 'inventory', id: i.id, code: i.code || i.number,
      name: i.description, projectCode: i.project_code, locked: i.locked,
      hasFiles: i.has_files, date: i.date }))
    relocations.forEach(r => es.push({ kind: 'relocation', id: r.id, code: r.code || r.number,
      name: r.project_code, projectCode: r.project_code, locked: r.locked,
      hasFiles: r.has_files, date: r.date }))
    requisitions.forEach(r => es.push({ kind: 'requisition', id: r.id, code: r.code || r.number,
      name: r.location_code, projectCode: r.project_code, locked: r.locked,
      hasFiles: r.has_files, date: r.date }))
    return es.sort(newestFirst)
  }, [receipts, kittings, transfers, reassignments, writeoffs, inventories, relocations,
      requisitions])

  const openOrderEntry = (e: OrderEntry) => openOrder(e.kind, e.id)
  // Ф2i: перезагрузить фид нужного вида ордера — единый колбэк для <OrderForm>.
  const reloadOrderKind = (k: OrderKind) => {
    reloadStock()
    return ({
      receipt: reloadReceipts, kitting: reloadKittings, transfer: reloadTransfers,
      reassignment: reloadReassignments, writeoff: reloadWriteoffs, inventory: reloadInventories,
      relocation: reloadRelocations, requisition: reloadRequisitions,
    }[k])()
  }
  // Ф12e: рождение ордера выбранного вида. Маршруты множественные — словарь один
  // на семь видов (`kind` ↔ путь API), сценарий общий (`born`).
  const ORDER_PATH: Record<OrderKind, string> = {
    receipt: 'receipts', kitting: 'kittings', transfer: 'transfers',
    reassignment: 'reassignments', writeoff: 'writeoffs', inventory: 'inventories',
    relocation: 'relocations', requisition: 'requisitions',
  }
  const bornOrder = (k: OrderKind, body?: object) =>
    born(ORDER_PATH[k], k, () => reloadOrderKind(k), id => openOrder(k, id), body)
  // Ключ выбранного ордера для подсветки строки (id пересекаются между таблицами).
  const orderSelKey = sel && ORDER_SEL_KINDS.has(sel.kind) && 'id' in sel
    ? `${sel.kind}:${sel.id}` : null

  const doLogout = () => { api.logout().catch(() => {}); setUser(null) }

  // Записи палитры ⌘K: проекты, изделия и документы — по коду/номеру/названию.
  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    const e: PaletteEntry[] = []
    projects.forEach(p => e.push({ key: `p${p.id}`, code: p.code, name: p.description,
      kind: 'Проект', open: () => openProject(p.id) }))
    items.forEach(i => e.push({ key: `i${i.id}`, code: i.code, name: i.description,
      kind: 'Изделие', open: () => openItem(i.id) }))
    receipts.forEach(r => e.push({ key: `r${r.id}`, code: r.code || r.number, name: r.contractor_name,
      kind: 'Поставка', open: () => openReceipt(r.id) }))
    transfers.forEach(t => e.push({ key: `t${t.id}`, code: t.code || t.number, name: t.project_code,
      kind: 'Передача', open: () => openTransfer(t.id) }))
    writeoffs.forEach(w => e.push({ key: `w${w.id}`, code: w.code || w.number, name: w.project_code,
      kind: 'Списание', open: () => openWriteoff(w.id) }))
    reassignments.forEach(r => e.push({ key: `q${r.id}`, code: r.code || r.number, name: r.project_code,
      kind: 'Перевод', open: () => openReassignment(r.id) }))
    inventories.forEach(i => e.push({ key: `v${i.id}`, code: i.code || i.number, name: i.project_code,
      kind: 'Инвентаризация', open: () => openInventory(i.id) }))
    purchases.forEach(p => e.push({ key: `u${p.id}`, code: p.code || `Заказ #${p.id}`, name: p.project_code,
      kind: 'Заказ', open: () => openPurchase(p.id) }))
    kittings.forEach(k => e.push({ key: `k${k.id}`, code: k.code || k.target_code, name: k.target_description,
      kind: 'Комплектация', open: () => openKitting(k.id) }))
    relocations.forEach(r => e.push({ key: `l${r.id}`, code: r.code || r.number, name: r.project_code,
      kind: 'Перемещение', open: () => openRelocation(r.id) }))
    requisitions.forEach(r => e.push({ key: `rq${r.id}`, code: r.code || r.number, name: r.location_code,
      kind: 'Требование', open: () => openRequisition(r.id) }))
    locationRows.forEach(l => e.push({ key: `loc${l.id}`, code: l.code, name: l.description,
      kind: 'Локация', open: () => openLocation(l.id) }))
    // Волна 27: партии ищутся по PN и наименованию — «сколько у нас лотов этого контроллера».
    stockRows.forEach(r => e.push({ key: `lot${r.id}`, code: r.code || r.description || r.item_code,
      name: r.description || r.item_code, kind: 'Партия', open: () => openLot(r.id) }))
    // Волна 20: контрагент ищется по коду-жаргону («КОМПЭЛ»), как и всё остальное;
    // у старых записей кода может не быть — тогда в палитру идёт описание.
    counterparties.forEach(cp => e.push({ key: `cp${cp.id}`, code: cp.code || cp.description,
      name: cp.description, kind: 'Контрагент', open: () => openCounterparty(cp.id) }))
    return e
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, items, receipts, transfers, writeoffs, reassignments, inventories,
      purchases, kittings, relocations, requisitions, locationRows, stockRows, counterparties])

  // Гейт аутентификации: загрузка → логин → приложение.
  if (user === undefined)
    return <div className="login-screen"><div className="login-sub">Загрузка…</div></div>
  if (user === null)
    return <Login onSuccess={setUser} />

  return (
    <div ref={appRef} className={'app' + (side.hidden ? ' side-hidden' : '')}
      style={side.w == null ? undefined : { '--side-w': side.w + 'px' } as CSSProperties}>
      <div className="activity">
        {/* Клик по АКТИВНОМУ режиму сворачивает/разворачивает список (как в VS Code);
            по другому — переключает режим и показывает спрятанный список. */}
        {MODES.map(m => (
          <button key={m.mode} className={mode === m.mode ? 'active' : ''}
            title={m.title} onClick={() => {
              if (mode === m.mode) { toggleSide(); return }
              setMode(m.mode)
              if (side.hidden) setSide(s => ({ ...s, hidden: false }))
            }}>
            <span className={`ci ci-${m.icon}`} />
          </button>
        ))}
        <span className="spacer" />
        {/* Волна 21: здесь стоял «Выход» — теперь «Аккаунт», а выход переехал в команды
            его формы. Кнопка получает `.active` по `sel` (аккаунт — не режим), и строка
            в списке подсветку теряет: это уже валидное состояние (так же после удаления
            сущности). */}
        <button className={sel?.kind === 'account' ? 'active' : ''}
          title={`${user.full_name} — аккаунт, тема интерфейса, выход`}
          onClick={() => setSel({ kind: 'account' })}>
          <span className="ci ci-account" /></button>
      </div>

      <div className="sidebar">
        {mode === 'projects' &&
          <ModeList heading="Проекты" newLabel="Новый проект"
            onNew={() => born('projects', 'project', reloadProjects, openProject)}
            selId={sel?.kind === 'project' ? sel.id : null}
            onSelect={id => setSel({ kind: 'project', id })}
            rows={[...projects].map(p => ({ id: p.id, code: p.code, name: p.description,
              // Ф1b: замок-проекция (unlock=активный / lock=архивный); цвет=worst-of
              // здоровья проекта (`_project_health`), null → нейтральный.
              glyph: <StatusGlyph locked={p.locked} tone={p.health ? statusTone(p.health) : 'none'}
                title={p.locked ? 'архивный (закрыт)' : 'активный'} /> }))} />}

        {/* Режим «Изделия» (волна 17): только производимые. Фильтр категорий — как у
            «Компонентов» (2026-10-15: категории разделены по оси, у изделий свои).
            Открывает ту же форму изделия (sel.kind='item'). */}
        {mode === 'products' &&
          <ModeList heading="Изделия" newLabel="Новое изделие" categoryFilter
            onNew={() => born('items', 'item', reloadItems,
              id => { setMode('products'); setSel({ kind: 'item', id }) }, { native: true })}
            selId={sel?.kind === 'item' ? sel.id : null}
            onSelect={id => setSel({ kind: 'item', id })}
            rows={[...items].filter(i => i.native)
              .sort((a, b) => a.code.localeCompare(b.code)).map(i => ({
                id: i.id, code: i.code, name: i.description, category: i.category?.description,
                glyph: <StatusGlyph locked={i.locked} /> }))} />}

        {mode === 'items' &&
          <ModeList heading="Компоненты" newLabel="Новый компонент" categoryFilter
            onNew={() => born('items', 'item', reloadItems, openItem)}
            selId={sel?.kind === 'item' ? sel.id : null}
            onSelect={id => setSel({ kind: 'item', id })}
            // Синхронизация нужна куда реже остального (решение Ивана 2026-10-15):
            // глиф-команда в заголовке списка, без подписи (она в `title`) — канон
            // команды-глифа (UI_GUIDE §9.1). Открывает экран, поэтому, пока он открыт,
            // глиф горит выделением, как выбранная строка.
            headAction={
              <button className={'fh-ctl icon' + (sel?.kind === 'library-sync' ? ' on' : '')}
                title="Синхронизация с библиотекой"
                onClick={() => setSel({ kind: 'library-sync' })}>
                <span className="ci ci-sync" />
              </button>}
            rows={[...items].filter(i => !i.native)
              .sort((a, b) => a.code.localeCompare(b.code)).map(i => ({
                id: i.id, code: i.code, name: i.description, category: i.category?.description,
                // Ф5 (волна 23): библиотечный — стрелки, ручной — замок (`ItemGlyph`).
                glyph: <ItemGlyph native={false} synced={i.synced} locked={i.locked} /> }))} />}

        {/* Волна 20: глиф строки = СТОРОНА контрагента по фактам документооборота
            (своей оси фиксации у справочника нет) — семейство `fold-*`, см. `SideGlyph`. */}
        {mode === 'counterparties' &&
          <ModeList heading="Контрагенты" newLabel="Новый контрагент"
            onNew={() => born('counterparties', 'counterparty', reloadCounterparties,
              openCounterparty)}
            selId={sel?.kind === 'counterparty' ? sel.id : null}
            onSelect={id => setSel({ kind: 'counterparty', id })}
            rows={[...counterparties].map(cp => ({
              id: cp.id, code: cp.code || cp.description, name: cp.description,
              glyph: <SideGlyph supply={cp.has_supply} shipment={cp.has_shipment} />,
            }))} />}

        {mode === 'orders' &&
          <OrderList entries={orderEntries} selKey={orderSelKey}
            onNew={bornOrder} onSelect={openOrderEntry} />}

        {mode === 'stock' &&
          <StockList rows={stockRows} locations={locationRows}
            selId={sel?.kind === 'lot' ? sel.id : null} onSelect={openLot} />}

        {/* Волна 27: «Склады» → «Локации». Центральный — первым и с подписью роли. */}
        {mode === 'locations' &&
          <ModeList heading="Локации" newLabel="Новая локация"
            onNew={() => born('locations', 'location', reloadLocations, openLocation)}
            selId={sel?.kind === 'location' ? sel.id : null}
            onSelect={id => setSel({ kind: 'location', id })}
            rows={[...locationRows].sort((a, b) => Number(b.central) - Number(a.central))
              .map(l => ({ id: l.id, code: l.code, name: l.description,
                glyph: <span className="ci sg ci-location"
                  title={l.central ? 'Центральный склад' : 'наша локация'} />,
                tag: l.central ? 'центральный' : undefined }))} />}

        {mode === 'purchases' &&
          <ModeList heading="Заказы" newLabel="Новый заказ — из закупки" projectFilter
            // Волна 24: заказ рождается только из закупки — «＋» ведёт в «Закупки».
            onNew={() => { setMode('procurements'); setSel(null) }}
            selId={sel?.kind === 'purchase' ? sel.id : null}
            onSelect={id => setSel({ kind: 'purchase', id })}
            rows={[...purchases].sort(newestFirst).map(p => ({
              id: p.id, code: p.code || `Заказ #${p.id}`, name: p.project_code, projectCode: p.project_code,
              // Волна 24 → 2026-10-20 (решения Ивана): глиф заказа — ось фиксации, знак —
              // печать: оранжевый `unverified` — черновик, денег не потратили; зелёный
              // `verified` — обязательство возникло, трата учтена, ждём компоненты. Покрытие
              // лотами (бывший цвет) смущало — оно живёт в форме. Зелёной печать
              // становится только с файлом-подтверждением (`PurchaseGlyph`); закрытый
              // поставками целиком — заполненная `verified-filled` (2026-10-20).
              glyph: <PurchaseGlyph locked={p.locked} files={p.files} coverage={p.coverage} />,
            }))} />}

        {mode === 'procurements' &&
          <ModeList heading="Закупки" newLabel="Новая закупка" projectFilter
            onNew={() => born('procurements', 'procurement', reloadProcurements, openProcurement)}
            selId={sel?.kind === 'procurement' ? sel.id : null}
            onSelect={id => setSel({ kind: 'procurement', id })}
            rows={[...procurements].sort(newestFirst).map(p => ({
              id: p.id, code: p.code || `Закупка #${p.id}`, name: p.description,
              projectCode: p.project_code,      // волна 24: закупка проектная
              // Замок — фиксация; зелёный — только закрытая заказами целиком (2026-10-20).
              glyph: <ProcurementGlyph locked={p.locked} closed={p.closed} />,
            }))} />}
      </div>

      <Sash app={appRef} side={side} onCommit={setSide} />

      <div className="work">
        {/* Одна форма на ВСЕ проекты, включая внутренние склады (Ф12c): кастомный
            экран остатков и панель закрытия свёрнуты в её табы. */}
        {sel?.kind === 'project' &&
          <ProjectView key={sel.id} projectId={sel.id} items={items}
            isNew={isFresh('project', sel.id)}
            openItem={openItem}
            openOrder={openOrder} openPurchase={openPurchase}
            openProcurement={openProcurement} openCounterparty={openCounterparty}
            openLot={openLot}
            onChanged={() => { reloadProjects(); reloadWriteoffs(); reloadReassignments() }}
            onDeleted={() => { reloadProjects(); setSel(null) }} />}
        {sel?.kind === 'item' && <ItemView itemId={sel.id} items={items} projects={projects}
          isNew={isFresh('item', sel.id)}
          openItem={openItem} openOrder={openOrder}
          createKitting={body => bornOrder('kitting', body)}
          openProcurement={openProcurement} openPurchase={openPurchase} openProject={openProject}
          openCounterparty={openCounterparty} openLot={openLot} onChanged={reloadItems}
          onDeleted={() => setSel(null)} />}
        {sel?.kind === 'library-sync' &&
          <LibraryImportView onApplied={reloadItems} openItem={openItem} />}
        {/* Ф2i: единый вход detail-формы «Ордера» вместо шести условных веток. */}
        {sel && ORDER_SEL_KINDS.has(sel.kind) && (() => {
          const o = sel as { kind: OrderKind; id: number }
          return <OrderForm kind={o.kind} id={o.id} items={items}
            isNew={isFresh(o.kind, o.id)}
            openItem={openItem} openPurchase={openPurchase} openProject={openProject}
            openCounterparty={openCounterparty} openLot={openLot} openLocation={openLocation}
            openRequisition={openRequisition}
            createReceiptRequisition={receiptId =>
              born(`receipts/${receiptId}/requisition`, 'requisition',
                () => reloadOrderKind('requisition'), openRequisition)}
            onChanged={() => reloadOrderKind(o.kind)}
            onDeleted={() => { reloadOrderKind(o.kind); setSel(null) }} />
        })()}
        {sel?.kind === 'purchase' &&
          <PurchaseView purchaseId={sel.id} items={items} procurements={procurements} openItem={openItem}
            isNew={isFresh('purchase', sel.id)}
            openReceipt={openReceipt} openProject={openProject}
            openCounterparty={openCounterparty}
            openProcurement={id => { reloadProcurements(); openProcurement(id) }}
            onChanged={() => { reloadPurchases(); reloadProcurements() }}
            onDeleted={() => { reloadPurchases(); setSel(null) }} />}
        {sel?.kind === 'procurement' &&
          <ProcurementView procurementId={sel.id} items={items}
            openItem={openItem} openProject={openProject}
            openCounterparty={openCounterparty}
            isNew={isFresh('procurement', sel.id)}
            openPurchase={id => { reloadPurchases(); openPurchase(id) }}
            // «Новый заказ» (волна 24): родился — пометить свежим (откроется в правке),
            // как рождение по «＋ Новый».
            onPurchaseBorn={id => { reloadPurchases(); setJustCreated({ kind: 'purchase', id })
              openPurchase(id) }}
            onChanged={() => { reloadProcurements(); reloadPurchases() }}
            onDeleted={() => { reloadProcurements(); setSel(null) }} />}
        {sel?.kind === 'lot' &&
          <LotView lotId={sel.id} openItem={openItem} openProject={openProject}
            openOrder={openOrder} openLot={openLot} />}
        {sel?.kind === 'location' &&
          <LocationView locationId={sel.id} openItem={openItem} openLot={openLot}
            openOrder={openOrder}
            isNew={isFresh('location', sel.id)} onChanged={reloadLocations}
            onDeleted={() => { reloadLocations(); setSel(null) }} />}
        {sel?.kind === 'counterparty' &&
          <CounterpartyView counterpartyId={sel.id}
            isNew={isFresh('counterparty', sel.id)}
            openPurchase={openPurchase}
            openOrder={openOrder}
            onChanged={reloadCounterparties}
            onDeleted={() => { reloadCounterparties(); setSel(null) }} />}
        {/* Аккаунт (волна 21): форма «я сам» — фиксации и корзины у неё нет, зато есть
            тема интерфейса и выход. Смена имени тут же обновляет подпись в панели
            режимов (и сбрасывает кэш справочника авторов — внутри вьюхи). */}
        {sel?.kind === 'account' &&
          <AccountView
            openProcurement={openProcurement} openPurchase={openPurchase}
            openOrder={openOrder} onLogout={doLogout}
            onChanged={full_name => setUser(u => u && { ...u, full_name })} />}
        {!sel && <div className="empty">Выберите объект слева · {KBD} — быстрый переход</div>}
      </div>

      {paletteOpen &&
        <CommandPalette entries={paletteEntries} onClose={() => setPaletteOpen(false)} />}
      {/* Фирменные окна вместо confirm()/alert() (волна 23, Ф1): хост один на продукт. */}
      <DialogHost />
    </div>
  )
}

// Панель режимов (§2): Codicons, монохром. Порядок = поток жизненного цикла изделия
// (планирование → исполнение → приёмка → сборка → выбытие → сверка).
// Волна 20: «Контрагенты» стоят на СТЫКЕ справочников и закупочного контура (решение
// Ивана 2026-07-30) — это последний справочник «что и с кем», после которого начинается
// поток денег и документов (Закупки → Заказы → Ордера).
const MODES: { mode: Mode; icon: string; title: string }[] = [
  { mode: 'projects',     icon: 'flag',          title: 'Проекты — дефицит, панель проекта' },
  { mode: 'products',     icon: 'rocket',        title: 'Изделия — производимые (приборы/сборки), состав, остатки' },
  { mode: 'items',        icon: 'chip',          title: 'Компоненты — весь справочник, категории, синк с библиотекой' },
  { mode: 'counterparties', icon: 'call-outgoing', title: 'Контрагенты — поставщики и заказчики, что привезли и что им передали' },
  { mode: 'procurements', icon: 'law',           title: 'Закупки — что покупаем для проекта; отсюда рождаются заказы' },
  { mode: 'purchases',    icon: 'package',       title: 'Заказы — обязательства поставщику' },
  { mode: 'orders',       icon: 'notebook',      title: 'Ордера — поставки, комплектации, передачи, переводы, списания, инвентаризации, перемещения' },
  { mode: 'stock',        icon: 'layers',        title: 'Склад — партии: что лежит, где и чьё' },
  { mode: 'locations',    icon: 'location',      title: 'Локации — места хранения: Центральный склад и наши кабинеты' },
]

// Глиф строки контрагента: ось СТОРОНЫ (единственная его ось — замка у справочника
// нет). Семейство `fold-*` (решение Ивана 2026-07-30): одна форма с направлением
// внутри — `fold-down` (к нам едет), `fold-up` (от нас уходит), `fold` (в обе
// стороны). Направление читается СРАВНЕНИЕМ строк списка, а не припоминанием иконки,
// и глифы не занимают формы, уже говорящие о другом (`inbox`/`export` — виды ордера).
//
// Ф3: сторона — ФАКТ (движок считает по документам), а не заявленная роль. Пустой
// контрагент — нейтральный `fold`: он заведён, но с ним ещё ничего не было, и это
// нормальная строка справочника, а не ошибка заполнения.
function SideGlyph({ supply, shipment }: { supply: boolean; shipment: boolean }) {
  const [icon, tone, title] = supply && shipment
    ? ['fold', 'sg-ok', 'и привозит нам, и принимает от нас']
    : supply ? ['fold-down', 'sg-ok', 'привозит нам — закупки, заказы, поставки']
    : shipment ? ['fold-up', 'sg-ok', 'ему передаём — накладные']
    : ['fold', 'sg-none', 'документов с ним ещё не было']
  return <span className={`ci sg ci-${icon} ${tone}`} title={title} />
}

// Сочетание для палитры под ОС: мак — ⌘K, остальные — Ctrl+K (слушаем оба, см. эффект выше).
const KBD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl+K'

// Единый список режима (§7): призрачный «＋ Новая…» первым, строка = глиф · моно-код
// (подписи нет), фильтр-строка и — где есть проект — дропдаун по проекту.
interface ListRow {
  id: number; code: string; name: string; glyph: ReactNode; projectCode?: string; category?: string
  tag?: string                 // подпись справа (роль строки — «центральный»)
}
// Ф12e: `newSel` больше нет — «Новый» не выбирает форму создания, а рождает
// сущность и уводит в её каноничную форму, так что подсвечивать нечего.
function ModeList({ heading, newLabel, onNew, rows, selId, onSelect, projectFilter, categoryFilter, headAction }: {
  heading: string; newLabel: string; onNew: () => void
  rows: ListRow[]; selId: number | null; onSelect: (id: number) => void
  projectFilter?: boolean; categoryFilter?: boolean; headAction?: ReactNode
}) {
  const [q, setQ] = useState('')
  const [proj, setProj] = useState('')
  const [cat, setCat] = useState('')
  useEffect(() => { setQ(''); setProj(''); setCat('') }, [heading])

  const projOptions = useMemo(() => {
    if (!projectFilter) return []
    return [...new Set(rows.map(r => r.projectCode).filter((x): x is string => !!x))].sort()
  }, [rows, projectFilter])

  const catOptions = useMemo(() => {
    if (!categoryFilter) return []
    return [...new Set(rows.map(r => r.category).filter((x): x is string => !!x))].sort()
  }, [rows, categoryFilter])

  // Фильтр показываем, только когда выбирать есть из чего (одно значение на весь
  // список — не выбор): признак нужен и разметке строки, и решению её рисовать.
  const projFilterOn = projectFilter && projOptions.length > 1
  const catFilterOn = categoryFilter && catOptions.length > 1

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return rows.filter(r =>
      (!proj || r.projectCode === proj) &&
      (!cat || r.category === cat) &&
      (!s || r.code.toLowerCase().includes(s) || r.name.toLowerCase().includes(s)))
  }, [rows, q, proj, cat])

  return (
    <>
      <h2>{heading}{headAction}</h2>
      <div className="list-filters">
        <input className="list-filter" value={q} placeholder="фильтр — код или название"
          onChange={e => setQ(e.target.value)} />
        {/* Выпадающие — своей строкой, как у ордеров: один занимает её целиком, два
            делят пополам. Пустая строка не рисуется (фильтр появляется, только когда
            есть из чего выбирать). */}
        {(projFilterOn || catFilterOn) &&
          <div className="list-filter-row">
            {projFilterOn &&
              <Dropdown className="list-proj" value={proj} onPick={v => setProj(String(v))}
                options={[{ value: '', label: 'все проекты' },
                  ...projOptions.map(p => ({ value: p, label: p }))]} />}
            {catFilterOn &&
              <Dropdown className="list-proj" value={cat} onPick={v => setCat(String(v))}
                options={[{ value: '', label: 'все категории' },
                  ...catOptions.map(c => ({ value: c, label: c }))]} />}
          </div>}
      </div>
      <div className="list-scroll">
        <div className="tree-item new" onClick={onNew}>
          <span className="ci ci-add" /><span className="code">{newLabel}</span>
        </div>
        {shown.map(r => (
          <div key={r.id} className={'tree-item' + (selId === r.id ? ' sel' : '')}
            onClick={() => onSelect(r.id)}>
            {r.glyph}
            <span className="code" title={r.code}>{r.code}</span>
            {r.tag && <span className="row-tag">{r.tag}</span>}
          </div>
        ))}
        {shown.length === 0 && <div className="list-empty">ничего не найдено</div>}
      </div>
    </>
  )
}

// Список режима «Склад» (волна 27): партии. Строка = глиф партии (форма — изделие/
// компонент, цвет — как дела: минус > ждёт Требования > есть > исчерпана) · PN (пусто —
// наименование) · остаток справа. Фильтры: категория (обе стороны справочника — на
// складе всё вместе), локация («в каком кабинете искать»), проект («чья») и наличие
// (по умолчанию — что лежит; исчерпанные — чтобы открыть паспорт старой партии).
const STOCK_STATES = [
  { value: 'live', label: 'на складе' },
  { value: 'exhausted', label: 'исчерпанные' },
  { value: 'all', label: 'все партии' },
]

function StockList({ rows, locations, selId, onSelect }: {
  rows: StockRow[]; locations: LocationRow[]
  selId: number | null; onSelect: (id: number) => void
}) {
  const [q, setQ] = useState('')
  const [cat, setCat] = useState('')
  const [loc, setLoc] = useState('')
  const [proj, setProj] = useState('')
  const [state, setState] = useState('live')

  const catOptions = useMemo(() =>
    [...new Set(rows.map(r => r.category).filter((x): x is string => !!x))].sort(), [rows])
  const projOptions = useMemo(() =>
    [...new Set(rows.map(r => r.project_code))].sort(), [rows])
  const locOptions = useMemo(() =>
    [...locations].sort((a, b) => Number(b.central) - Number(a.central)), [locations])

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return rows.filter(r =>
      (state === 'all' || (state === 'live') !== r.exhausted) &&
      (!cat || r.category === cat) &&
      (!proj || r.project_code === proj) &&
      (!loc || r.places.some(p => String(p.location_id) === loc)) &&
      (!s || [r.code, r.description, r.item_code].some(x => x.toLowerCase().includes(s))))
  }, [rows, q, cat, proj, loc, state])

  return (
    <>
      <h2>Склад</h2>
      <div className="list-filters">
        <input className="list-filter" value={q} placeholder="фильтр — PN, наименование, код"
          onChange={e => setQ(e.target.value)} />
        <div className="list-filter-row">
          <Dropdown className="list-proj" value={state} onPick={v => setState(String(v))}
            options={STOCK_STATES} />
          <Dropdown className="list-proj" value={loc} onPick={v => setLoc(String(v))}
            options={[{ value: '', label: 'все локации' },
              ...locOptions.map(l => ({ value: String(l.id), label: l.code }))]} />
        </div>
        <div className="list-filter-row">
          <Dropdown className="list-proj" value={cat} onPick={v => setCat(String(v))}
            options={[{ value: '', label: 'все категории' },
              ...catOptions.map(c => ({ value: c, label: c }))]} />
          <Dropdown className="list-proj" value={proj} onPick={v => setProj(String(v))}
            options={[{ value: '', label: 'все проекты' },
              ...projOptions.map(p => ({ value: p, label: p }))]} />
        </div>
      </div>
      <div className="list-scroll">
        {shown.map(r => {
          // Строка — Part Number (2026-10-22, решение Ивана); пустой — «без PN», а не
          // подстановка наименования: его видно в подсказке и в форме лота.
          return (
            <div key={r.id} className={'tree-item' + (selId === r.id ? ' sel' : '')}
              onClick={() => onSelect(r.id)}
              title={[r.item_code, r.description, r.project_code].filter(Boolean).join(' · ')}>
              <LotGlyph native={r.item_native} liveQty={r.live_qty} central={r.on_central} />
              {r.code ? <span className="code" title={r.code}>{r.code}</span>
                : <span className="code no-code">без PN</span>}
              <span className="row-tag">{num(r.live_qty)} {r.uom}</span>
            </div>
          )
        })}
        {shown.length === 0 && <div className="list-empty">ничего не найдено</div>}
      </div>
    </>
  )
}

// В едином списке ордеров ключ строки — `kind:id`: идентификаторы разных видов могут совпадать.
function OrderList({ entries, selKey, onSelect, onNew }: {
  entries: OrderEntry[]; selKey: string | null
  onSelect: (e: OrderEntry) => void; onNew: (kind: OrderKind) => void
}) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [proj, setProj] = useState('')
  // Ф12e: вид ордера — единственное, что нельзя добрать фолбэком (это КОД, не
  // данные: по нему фильтруют proxy-менеджеры и стерегут CHECK). Поэтому вместо
  // преформы — меню на кнопке: клик по виду сразу рождает документ.
  const [menu, setMenu] = useState(false)
  const newBtn = useRef<HTMLDivElement>(null)
  const menuBox = useRef<HTMLDivElement>(null)
  // Клик мимо / Esc закрывают меню. Мимо — это мимо ОБОИХ: и кнопки, и самого меню.
  // Меню — портал в `body` (`AnchoredMenu`), поэтому для документа его строка лежит
  // «вне кнопки»: без проверки по `menuBox` этот обработчик успевал закрыть меню на
  // `mousedown`, React снимал строку с DOM, и `click` до неё уже не доходил — вид
  // выбрать было нельзя. `preventDefault` на строке тут не спасает: он не гасит
  // всплытие. Кнопку тоже пропускаем — иначе она закрывала бы меню здесь и тут же
  // открывала в своём `onClick`.
  useEffect(() => {
    if (!menu) return
    const off = (e: MouseEvent) => {
      const t = e.target as Node
      if (!newBtn.current?.contains(t) && !menuBox.current?.contains(t))
        setMenu(false)
    }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false) }
    document.addEventListener('mousedown', off)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', off)
      document.removeEventListener('keydown', esc)
    }
  }, [menu])

  const kindOptions = useMemo(() =>
    ORDER_KINDS.filter(k => entries.some(e => e.kind === k.kind)), [entries])
  const projOptions = useMemo(() =>
    [...new Set(entries.map(e => e.projectCode).filter(Boolean))].sort(), [entries])

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return entries.filter(e =>
      (!kind || e.kind === kind) &&
      (!proj || e.projectCode === proj) &&
      (!s || e.code.toLowerCase().includes(s) || e.name.toLowerCase().includes(s)))
  }, [entries, q, kind, proj])

  return (
    <>
      <h2>Ордера</h2>
      <div className="list-filters">
        <input className="list-filter" value={q} placeholder="фильтр — № или название"
          onChange={e => setQ(e.target.value)} />
        <div className="list-filter-row">
          <Dropdown className="list-proj" value={kind} onPick={v => setKind(String(v))}
            options={[{ value: '', label: 'все типы' },
              ...kindOptions.map(k => ({ value: k.kind, label: k.label }))]} />
          {projOptions.length > 1 &&
            <Dropdown className="list-proj" value={proj} onPick={v => setProj(String(v))}
              options={[{ value: '', label: 'все проекты' },
                ...projOptions.map(p => ({ value: p, label: p }))]} />}
        </div>
      </div>
      <div className="list-scroll">
        <div ref={newBtn} className="tree-item new" onClick={() => setMenu(m => !m)}>
          <span className="ci ci-add" /><span className="code">Новый ордер</span>
          <span className="ci ci-chevron-down" />
        </div>
        {menu &&
          <AnchoredMenu anchor={newBtn} boxRef={menuBox} className="typeahead-menu">
            {ORDER_KINDS.map(k => (
              <div key={k.kind} className="typeahead-item"
                onClick={() => { setMenu(false); onNew(k.kind) }}>
                <span className={`ci ci-${ORDER_ICON[k.kind]}`} aria-hidden="true" />
                <span className="code">{k.label}</span>
              </div>
            ))}
          </AnchoredMenu>}
        {shown.map(e => {
          const key = `${e.kind}:${e.id}`
          const issues = [!e.locked && 'Ордер расфиксирован', !e.hasFiles && 'Нет вложений']
            .filter(Boolean)
          const status = issues.join(' · ') || 'Ордер зафиксирован, есть вложения'
          return (
            <div key={key} className={'tree-item' + (selKey === key ? ' sel' : '')}
              onClick={() => onSelect(e)} title={`${ORDER_LABEL[e.kind]} · ${status}`}>
              <span className={`ci sg ci-${ORDER_ICON[e.kind]} ${issues.length ? 'sg-wip' : 'sg-ok'}`}
                role="img" aria-label={status} title={status} />
              <span className="code" title={[e.code, status].filter(Boolean).join(' · ')}>{e.code}</span>
              <span className="row-tag">{ORDER_LABEL[e.kind]}</span>
            </div>
          )
        })}
        {shown.length === 0 && <div className="list-empty">ничего не найдено</div>}
      </div>
    </>
  )
}

