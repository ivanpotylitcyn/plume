// API-клиент витрин волны 1. Все эндпоинты — read-only проекции движка.
import type { ThemeSlug } from './core/theme'
import type { OrderKind } from './orders'

export type Status = 'available' | 'on_order' | 'to_order'

// Смысл стоимости строки (2026-08-07): `overpaid` — взято больше чем в полтора раза от
// нужды (красный), `costly` — по Парето: строки, вместе дающие 80% стоимости набора
// (₽ перед суммой), `null` —
// ничего примечательного. Считает движок, знак выбирает вью ([[engine-view-seam]]).
export type CostStatus = 'overpaid' | 'costly' | null

// Замок изделия (волна 17; строка → bool в волне 19, Ф1c): `locked` = форма
// read-only (свойства+BOM), мутации гейтятся бэком. Ось общая для ВСЕХ сущностей —
// изделия, ордеров, закупки, заказа, проекта: одно поле, один глагол, один глиф.
// Подписи («Зафиксировать»/«Расфиксировать») живут здесь, во вью, а не в БД.

// ── Авторство шапки (волна 13, Ф2j) — единый пикер автора, редактируемо под
//    замком на всех ордерах/закупках. `UserRow` — справочник пикера. ──
export interface UserRow {
  id: number; username: string; full_name: string; is_superuser: boolean
}
export interface Authored { user_id: number; user_name: string }

export interface ProjectRow {
  id: number; code: string; description: string; kind: string; locked: boolean
  health: Status | null   // Ф1b: worst-of здоровья для цвета в списке (null — неприменимо)
}
export interface ProjectDetail extends ProjectRow {
  budget: number | null; started: string | null
}
// Закупочный контур проекта (табы «Закупки»/«Заказы»/«Поставки»): соседние уровни
// одного контура едут одним ответом — форма спрашивает их всегда вместе.
export interface ProjectSupply {
  procurements: FeedProcurementRow[]; purchases: FeedPurchaseRow[]; receipts: FeedReceiptRow[]
}
// Категория изделия (волна 15): FK-справочник. Волна 19 Ф10: единый интерфейс
// идентичности `code` + `description` (`label`→`description`, `icon` удалён).
// `native` — сторона категории (2026-10-15): категории изделий / компонентов, как и
// сама ось у `Item`. Пикер в форме изделия берёт только свою сторону.
export interface Category {
  id: number; code: string; description: string; native: boolean
}
export interface ItemRow {
  // `id` — PK (FK-ссылки/мутации); `code` — бизнес-ключ (канон библиотеки).
  id: number; code: string; description: string; category: Category | null
  uom: string; temperature: string; native: boolean; synced: boolean; used: boolean; locked: boolean
}

// Узел дерева аккордеона прибора (Ф5b): плоский pre-order с `depth`. Лист (покупной)
// несёт покрытие; узел-подсборка (`is_leaf=false`) — структурный (без покрытия), статус
// = worst-of поддерева. Купить можно только листья → заказ живёт в своде «Потребность».
export interface DeficitTreeNode {
  component_id: number; component_code: string; component_description: string; uom: string
  component_native: boolean; component_synced: boolean; component_locked: boolean
  need: number; depth: number; is_leaf: boolean
  // Баланс несёт только ЛИСТ: узел-подсборка — структурная строка (`is_leaf: false`),
  // у неё нет ни чисел покрытия, ни статуса.
  kitted?: number; in_stock?: number; on_order?: number; balance?: number
  planned?: number          // доля плана в «Заказе» (волна 24) — тон ящика
  status?: Status; anomaly?: boolean
  est_cost: number          // 2026-10-20: оценка узла в приборе (кол-во × оценка по составу)
}
export interface DeficitDemand {
  demand_id: number; target_id: number; target_code: string; target_description: string
  target_native: boolean; target_synced: boolean; target_locked: boolean
  qty: number; device: { done: number; wip: number; not_started: number }
  status: Status; badge: Status; tree: DeficitTreeNode[]
  cost: number; cost_status: CostStatus   // 2026-10-20: кол-во × оценка прибора + Парето
}
// Свод потребности по компонентам на весь проект (секция «Потребность»).
// Четыре сырых члена + невязка: `(kitted + in_stock + on_order) − need = balance`.
// `status` — тон БАЛАНСА (минус красный / ноль оранжевый / плюс зелёный), `supply` —
// ось снабжения для цвета прибора и проекта. Два разных вопроса, два поля.
export interface DeficitComponent {
  component_id: number; component_code: string; component_description: string; uom: string
  component_native: boolean; component_synced: boolean; component_locked: boolean
  component_category: string | null      // класс изделия — фильтр колонки «Компонент»
  need: number; kitted: number; in_stock: number; on_order: number; balance: number
  // Волна 24: «Заказ» = заказано + в плане; `planned` — его доля, держащаяся только на
  // зафиксированной закупке (ящик оранжевый), `wip` — незакрытая комплектация.
  planned: number; wip: number
  status: Status; supply: Status; anomaly: boolean
  // Деньги строки (волна 23, Ф2): оценка Item — для Потр./Заказа/Баланса (`null` — без
  // оценки); факт партий — для Компл./Склада. Суммы над колонками считает `NeedSums`.
  price: number | null; kitted_cost: number; in_stock_cost: number
  // Деньги ОБЕЩАННОЙ доли «Заказа» (2026-10-19): ещё не приехавшее по зафиксированным
  // заказам, по счёту. Та же доля количеств, что в `on_order`, поэтому сумма над
  // «Заказом» раскладывается без остатка: обещанное + план (по оценке).
  ordered_cost: number
  // План позиции (2026-10-19): потрачено по ней (по счёту / УПД без заказа) + ещё не
  // покрытое по оценке — то же правило, что «план» бюджета. `unestimated` — непокрытое
  // есть, а оценки нет (тот же признак, что «без оценки» в шапке проекта).
  spent_cost: number; plan_cost: number; unestimated: boolean
  // 2026-10-20: колонка «Оценка» = `plan_cost`, отметка Парето; над «Потр.» — Σ `need_cost`
  // (чистая потребность: нужда × оценка, без запаса; `null` — без оценки).
  need_cost: number | null; cost_status: CostStatus
}
export interface Deficit {
  project_id: number; project_code: string; project_name: string
  demands: DeficitDemand[]
  components: DeficitComponent[]
  // Траты вне потребности (куплено не по BOM): Σ `plan_cost` строк + это = план бюджета.
  outside_spent: number; outside_plan: number
  // Масштаб работы (волна 23, Ф4): штуки наших изделий по дереву, по категориям канона;
  // `forms` — формы числа (один / два / пять) для склонения в мете.
  scale: { category: string | null; count: number; forms: [string, string, string] }[]
}

export interface Budget {
  project_id: number; project_code: string; project_name: string
  budget: number | null      // бюджет на материалы (может быть не задан)
  spent: number              // ★ потрачено (факт: обязательства по счёту + УПД без заказа)
  plan: number               // прогноз полной стоимости («факт где есть, оценка где нет»)
  compass: number | null     // budget − plan (запас/перерасход); null без бюджета
  unestimated: string[]      // коды покупных позиций без estimated_cost
  // Волна 26: доли освоения (null — знаменателя нет) и «сверх потребности» с раскладкой.
  spent_of_budget: number | null; spent_of_plan: number | null
  need: number               // чистая потребность: нужда по BOM × оценка, без запаса
  over_need: number | null   // план / потребность − 1 (+0.22 = +22%)
  reserve: number; outside: number; price_gap: number   // раскладка plan − need
}

// `StockMap`/`StockMapRow` («карта остатков по складам-проектам») сняты 2026-08-11:
// эндпойнта под них на бэкенде так и не появилось, а роль карты взяла на себя вкладка
// «Склад» формы проекта. Тип, описывающий ответ, которого никто не запрашивает, —
// обещание чужого контракта; понадобится карта — опишем по факту ручки.
// Лента движений изделия (волна 19, Ф12a): ВСЕ ордера, коснувшиеся его партий —
// рождение (`born`, знак +) и движения существующих партий (`move`, знак в `qty`).
// Пришла на смену узкой `ItemShipment` (только передачи).
export interface ItemMovement {
  event: 'born' | 'move'
  kind: string; document_id: number; code: string | null; number: string
  date: string | null; locked: boolean; project_code: string
  lot_id: number; lot_description: string; lot_label: string; qty: number
}
// Блок «Деньги» изделия (волна 26). Покупное: ★ последняя цена по счёту; производимое:
// ★ живой роллап по составу. Поля другой ветки не приходят.
export interface PriceDoc {
  kind: 'purchase' | 'receipt'; id: number; code: string | null; date: string | null
  contractor_code: string; contractor_name: string
}
export interface ItemMoney {
  native: boolean; estimate: number | null; stock_value: number
  last?: number | null; last_doc?: PriceDoc; avg?: number | null; max?: number | null
  facts?: number; estimate_drift?: number | null; estimate_off?: boolean
  rollup?: number; incomplete?: string[]; estimate_stale?: boolean
  top?: { id: number; code: string; qty: number; cost: number }[]
}
// Узел аккордеона «Состава» (2026-10-20): pre-order + `depth`; `qty` — НАКОПЛЕННОЕ, штук
// на одно изделие формы, поэтому оценки детей в сумме дают оценку узла.
export interface BomTreeNode {
  component_id: number; component_code: string; component_description: string; uom: string
  component_native: boolean; component_synced: boolean; component_locked: boolean
  qty: number; depth: number; is_leaf: boolean; cost: number | null
}
export interface ItemDetail {
  id: number; code: string; description: string; category: Category | null
  uom: string; temperature: string; native: boolean; synced: boolean; used: boolean; locked: boolean
  estimated_cost: number | null
  money: ItemMoney           // волна 26: блок «Деньги»
  bom_stock: ItemBomStock | null
  bom: { id: number; component_id: number; component_code: string;
         component_description: string; component_uom: string;
         // `component_category` — код категории (null у изделия без неё): фильтр
         // колонки «Компонент» на вкладке «Состав».
         component_category: string | null;
         component_native: boolean; component_synced: boolean; component_locked: boolean;
         qty: number
         // 2026-10-20: оценка строки (кол-во × оценка/роллап компонента) + отметка Парето.
         cost: number | null; cost_status: CostStatus
         tree: BomTreeNode[] }[]   // поддерево своего компонента (аккордеон, 2026-10-20)
  where_used: { parent_id: number; parent_code: string; parent_description: string; qty: number
                parent_native: boolean; parent_synced: boolean; parent_locked: boolean }[]
  // `origin_locked` (Ф15): партия черновика лежит в этом списке, но НЕ на складе —
  // остатка у неё нет вовсе (не «исчерпана»), вью гасит колонку и тон глифа.
  lots: { id: number; project_code: string; origin: string; origin_locked: boolean
          qty_born: number
          live_qty: number; cost: number; unit_cost: number | null
          lot_code: string; lot_description: string }[]
  movements: ItemMovement[]
  // 2026-10-20: где покупная позиция в плане и в заказах (у производимого — пусто).
  procurements: ItemProcurementRow[]; purchases: ItemPurchaseRow[]
}
interface BomStockQuantity {
  free: number
  reserved: number
  kits: number
  expected: number
  in_progress: number
}
export interface ItemBomStock {
  rows: Record<number, {
    total: {
      qty: number; kits: number
      locations: { code: string; qty: number; reserved: number }[]
      project_reserves: { code: string; qty: number }[]
    }
    projects: Partial<Record<number, BomStockQuantity>>
  }>
  total_kits: number | null
  project_kits: Partial<Record<number, number>>
}
// Строка плана позиции с шапкой своей закупки: `qty` — сколько решили купить,
// `ordered` — сколько из этого взяли ЗАФИКСИРОВАННЫЕ заказы.
export interface ItemProcurementRow {
  id: number; code: string | null; description: string; project_code: string
  date: string | null; locked: boolean; closed: boolean
  qty: number; ordered: number
}
// Строка заказа позиции с шапкой заказа: `received` — по зафиксированным поставкам,
// `price` — цена всей строки по счёту (`null` — ещё не известна).
export interface ItemPurchaseRow {
  id: number; code: string | null; description: string; project_id: number; project_code: string
  date: string | null; locked: boolean; files: number
  coverage: Status   // закрытость ВСЕГО заказа поставками (печать), не этой строки
  contractor_id: number | null; contractor_code: string; contractor_name: string
  qty: number; received: number; price: number | null
}

// ── Синхронизация справочника с библиотекой Altium (волна 15) ──
// Диф-строка: `status` задаёт действие/флаг; `incoming` — из библиотеки (нет у
// gone/orphan), `current` — из БД (нет у new), `changes` — что отличается (только changed).
// `mark` (Ф3a, волна 19) — содержимое совпадает с библиотекой, но изделие ещё не
// помечено библиотечным (`synced=false`) → подтвердить = пометить `synced` (замок не
// трогаем). Путь бэкфилла после Ф3a: существующие библиотечные метятся первым синком.
export type LibraryStatus = 'new' | 'changed' | 'mark' | 'gone' | 'orphan' | 'same'
export interface LibrarySnapshot {
  description: string; temperature: string; category: string
  native?: boolean; synced?: boolean; locked?: boolean
}
export interface LibraryChange { old: string; new: string }
export interface LibraryDiffRow {
  status: LibraryStatus; code: string; item_id: number | null
  incoming?: LibrarySnapshot; current?: LibrarySnapshot
  changes?: Partial<Record<'description' | 'temperature' | 'category', LibraryChange>>
}
export interface LibraryDiff { rows: LibraryDiffRow[] }
// Окно перед фиксацией (волна 23, Ф1): последствия живыми числами + честный отказ
// движка (пробная фиксация с откатом). `warn` — строка-предупреждение.
export interface FixationPreview {
  title: string; verb: string
  lines: { text: string; warn?: boolean }[]
  refusal: string | null
}
export interface LibraryApplySummary { created: number; updated: number; marked: number; deleted: number }
// Роллап стоимости: детальный экран изделия + сводка пересчёта.
export interface RollupResult {
  estimated_cost: number | null; updated: string[]; incomplete: string[]
}
export type ItemDetailWithRollup = ItemDetail & { rollup: RollupResult }

// ── Волна 27: место партии и «Куда» ордера ──
// Пикеры строк расхода отдают ПАРЫ «лот @ локация» (выбор строки = выбор лота И места
// списания); `live_qty` такой строки — остаток в этом месте.
export interface LotPlace {
  location_id: number; location_code: string; location_central: boolean
}
// «Куда» в шапке ордера (поставка, комплектация, инвентаризация, требование).
export interface LocationHead {
  location_id: number | null; location_code: string; location_description: string
  location_central: boolean
}
// Требование, которое привезло лоты комплектации (выводится, связи в схеме нет).
export interface RequisitionRef {
  id: number; code: string | null; number: string; date: string | null
}

// ── Форма комплектации (волна 2 — записываемое ядро) ──
export interface KittingRow {
  has_files: boolean
  id: number; code: string | null; project_code: string
  target_code: string; target_description: string
  qty: number; locked: boolean; date: string | null
}
export interface CandidateLot extends LotPlace {
  lot_id: number; live_qty: number; cost: number; unit_cost: number | null
  item_code: string; lot_code: string; origin: string; lot_description: string; item_native: boolean
}
export interface RealLine {
  id: number; lot_id: number; lot_label: string; qty: number; date: string | null
  location_code: string          // волна 27: откуда списали
}
export interface Ghost {
  status: Status; have: number; on_order: number; to_order: number
  candidate_lots: CandidateLot[]
}
export interface KittingFormRow {
  component_id: number; component_code: string; component_description: string; uom: string
  component_category: string | null      // класс компонента — фильтр колонки
  component_native: boolean; component_synced: boolean; component_locked: boolean
  need: number; pierced: number; remaining: number
  reserved: number; reserved_by_others: number
  real_lines: RealLine[]; ghost: Ghost | null
}
export interface BornLot {
  id: number; qty: number; cost: number; unit_cost: number | null
  lot_description: string; lot_code: string
}
export interface KittingForm extends Authored, LocationHead {
  id: number; locked: boolean; code: string | null; description: string
  project_id: number; project_code: string
  target_id: number | null; target_code: string; target_description: string; uom: string
  qty: number | null; date: string | null; worst_status: Status
  rows: KittingFormRow[]; born_lots: BornLot[]
  has_reservations: boolean
  requisitions: RequisitionRef[]   // волна 27: Требования для акта
  total_cost: number           // волна 26: ★ израсходовано на сумму
}

// ── Контрагенты (волна 13, Ф2f+ — единая сущность документооборота) ──
// `has_*` — СТОРОНЫ ПО ФАКТАМ (волна 20, Ф3, вместо снесённых ролей-флагов): что-то у
// него покупали / что-то ему передавали. Считает движок, вью только читает: глиф
// строки справочника и порядок в пикере («свои» для этого вида ордера — наверх).
export interface CounterpartyRow {
  id: number; code: string | null; description: string; inn: string
  has_supply: boolean; has_shipment: boolean
}

// ── Форма контрагента (волна 20 — режим «Контрагенты») ──
// Обе стороны документооборота: `null` = «движений нет» (решает движок).
export interface UomQty { uom: string; qty: number }
// `draft_*` — сколько документов стороны ещё черновики: они считаются документами,
// но в материальный итог не входят (замок гейтит склад, Ф15).
export interface CounterpartySupply {
  purchases: number; open_purchases: number
  receipts: number; draft_receipts: number
  lots: number; qty_by_uom: UomQty[]; total: number
  awaiting: number             // волна 26: ★ ждём от него (обязательства без УПД)
}
export interface CounterpartyShipment {
  transfers: number; draft_transfers: number
  lots: number; qty_by_uom: UomQty[]; total: number
}
// Волна 21: строки лент закупок и заказов стали ОБЩИМИ — их отдаёт и форма контрагента
// («у кого покупаем»), и форма аккаунта («что я вёл»). Движок это уже так и считает
// (`_procurement_rows` / `_purchase_rows` берут queryset), поэтому имена без приставки
// `Cp`: смысл строки один, отличается только вопрос, который к ней задают.
export interface FeedProcurementRow {
  id: number; code: string | null; description: string
  date: string | null; locked: boolean; lines: number; qty: number
  project_code: string                   // волна 24: закупка проектная
  closed: boolean                        // закрыта обязательствами (цвет замка)
  total?: number; rest_unestimated?: string[]
}
// Обе стороны — в строке: лента контрагента показывает проект, лента проекта —
// поставщика. Деньги заказа — ОЦЕНКА (`Σ qty × estimated_cost`), позиции без неё
// перечислены кодами: неполная сумма не выдаёт себя за полную.
export interface FeedPurchaseRow extends Omit<FeedProcurementRow, 'closed'> {
  project_code: string; coverage: Status; files: number
  contractor_id: number | null; contractor_code: string; contractor_name: string
  estimate: number; unestimated: string[]
}
// Строка ленты поставок — общая для форм контрагента и проекта (деньги здесь ФАКТ:
// `Lot.unit_cost` из УПД).
export interface FeedReceiptRow {
  id: number; code: string | null; description: string
  number: string; date: string | null
  locked: boolean; project_code: string; purchase_id: number | null
  contractor_id: number | null; contractor_code: string; contractor_name: string
  lots: number; total: number
}
export interface CpTransferRow {
  id: number; code: string | null; number: string; date: string | null
  locked: boolean; project_code: string; lines: number; qty: number; total: number
}
export interface CounterpartyForm {
  id: number; code: string | null; description: string; inn: string
  website: string; contact_person: string
  supply: CounterpartySupply | null
  shipment: CounterpartyShipment | null
  purchases: FeedPurchaseRow[]          // волна 24: закупок у контрагента нет
  receipts: FeedReceiptRow[]; transfers: CpTransferRow[]
}

// ── Приход / УПД (волна 3 — записываемое ядро) ──
export interface ReceiptRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string
  contractor_code: string; contractor_name: string
  project_code: string; locked: boolean; lines: number
}
export interface VatTerms {
  vat_mode: 'included' | 'excluded'
  vat_category: 'unknown' | 'exempt' | 'taxable'
  vat_rate: string | null
}
export interface VatFacts extends VatTerms {
  document_amount: string | null; vat_amount: string | null
  vat_amount_manual: boolean
  net_amount: string | null; gross_amount: string | null; vat_difference: string | null
}
export interface VatSummary extends VatTerms {
  document_total: string | null; document_vat_total: string | null
  net_amount: string | null; vat_amount: string | null; gross_amount: string
  unknown_rows: number; total_gap: string | null; vat_gap: string | null
}
export type VatPatch = Partial<VatTerms & {
  document_amount: string | null; vat_amount: string | null
  document_total: string | null; document_vat_total: string | null
  apply_to_lines: boolean
}>
export interface ReceiptLot extends VatFacts {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  id: number; item_id: number; item_code: string; item_description: string; uom: string
  item_category: string | null           // класс изделия — фильтр колонки
  // Волна 26: стоимость строки УПД первична, цена штуки — производная (`unit_cost`).
  qty: number; live_qty: number; cost: number; unit_cost: number | null; lot_description: string
  lot_code: string; consumed: boolean
}
export interface ReceiptRequisitionRef extends RequisitionRef {
  locked: boolean
}
export interface ReceiptForm extends Authored, LocationHead {
  vat: VatSummary
  id: number; number: string; date: string
  code: string | null; description: string
  contractor_id: number | null; contractor_code: string; contractor_name: string
  contractor_mismatch: boolean   // Ф17: «кто привёз» ≠ «у кого купили» (флаг от движка)
  project_id: number; project_code: string; project_name: string
  purchase_id: number | null
  can_create_requisition: boolean
  requisitions: (ReceiptRequisitionRef & { lines: number })[]
  issued_lots: number
  locked: boolean; total_cost: number; lots: ReceiptLot[]
  // Волна 26: сверка с заказом (null — не из заказа): по его счёту и расхождение УПД.
  by_order: number | null; order_gap: number | null
}

// ── Заказ / Purchase (волна 4 — записываемое ядро) ──
export interface PurchaseRow {
  id: number; code: string | null; description: string
  project_code: string; locked: boolean
  date: string | null; lines: number
  files: number      // 2026-10-20: вложения — подтверждение из оффлайна (цвет печати)
  coverage: Status   // покрытие лотами: `available` — закрыт поставками (печать заполнена)
}
export interface PurchaseFormLine extends VatFacts {
  id: number; item_id: number; item_code: string; item_description: string; uom: string
  item_category: string | null           // класс изделия — фильтр колонки
  item_native: boolean; item_synced: boolean; item_locked: boolean
  qty: number; received: number; remaining: number; status: Status
  // Цена ВСЕЙ строки по счёту (волна 24) — рубли и копейки за строку целиком; `null` —
  // ещё не известна. Обязательна к фиксации. Цена штуки выводится делением (`unit_price`).
  price: number | null; unit_price: number | null
  cost_status: CostStatus   // 2026-10-20: Парето по цене строки — «тяжёлое» и мелочи
  receipts: LineReceiptRow[]   // Ф6: чем строка закрыта (обычно одна накладная)
}
export interface LineReceiptRow {
  receipt_id: number; number: string; date: string; qty: number
}
export interface PurchaseReceiptRow {
  id: number; code: string | null; number: string; date: string
  locked: boolean; contractor_code: string; contractor_name: string; lines: number
}
export interface PurchaseForm extends Authored {
  vat: VatSummary
  id: number; locked: boolean; project_id: number; project_code: string
  // Волна 24: заказ рождается из закупки (она обязательна), проект — через неё.
  // Контрагент — только у заказа («у кого купили»), выбирается в его форме.
  project_name: string; procurement_id: number; procurement_code: string | null
  contractor_id: number | null; contractor_code: string; contractor_name: string
  code: string | null; description: string; date: string | null
  editable: boolean; worst_status: Status
  total_ordered: number; total_received: number
  // Деньги заказа (волна 24): сумма цен строк по счёту + коды строк без цены (сумма по
  // ним неполна — вью показывает счётчик). Потребности и переплаты у заказа нет.
  estimate: number; unestimated: string[]
  received_money: number; awaiting_money: number   // волна 26: получено + ждём = счёт
  rows: PurchaseFormLine[]; receipts: PurchaseReceiptRow[]
}
export interface ProjectPurchaseRow {
  id: number; locked: boolean; date: string | null; files: number; coverage: Status
  code: string | null; description: string; lines: number
}

// ── Передача / Transfer (волна 5 — записываемое ядро) ──
export interface TransferRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string; project_code: string
  locked: boolean; lines: number
}
export interface AvailableLot extends LotPlace {
  item_native: boolean
  lot_id: number; item_id: number; item_code: string; item_description: string; uom: string
  live_qty: number; origin: string; lot_code: string; lot_description: string
}
export interface TransferFormLine {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  id: number; lot_id: number; lot_label: string; origin: string | null
  item_id: number; item_code: string
  item_description: string; uom: string; qty: number; display_name: string
  lot_live_qty: number; lot_description: string
}
export interface TransferForm extends Authored {
  id: number; number: string; date: string
  code: string | null; description: string
  contractor_id: number | null; contractor_code: string; contractor_name: string
  project_id: number; project_code: string; project_name: string; locked: boolean
  total_qty: number; lines: TransferFormLine[]
  total_cost: number           // волна 26: ★ сумма движений документа
}

// ── Списание / Writeoff (волна 6 — записываемое ядро) ──
export interface WriteoffRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string; project_code: string
  reason: string; locked: boolean; lines: number
}
export interface WriteoffFormLine {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  id: number; lot_id: number; lot_label: string; origin: string | null
  item_id: number; item_code: string
  item_description: string; uom: string; qty: number; lot_live_qty: number
  lot_description: string
}
export interface WriteoffForm extends Authored {
  id: number; number: string; date: string; reason: string
  code: string | null; description: string
  project_id: number; project_code: string; project_name: string
  locked: boolean; total_qty: number; lines: WriteoffFormLine[]
  total_cost: number           // волна 26: ★ сумма движений документа
}

// ── Перевод / Reassignment (волна 6 — записываемое ядро) ──
export interface ReassignmentRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string; project_code: string
  locked: boolean; lines: number
}
export interface AllAvailableLot extends LotPlace {
  item_native: boolean
  lot_id: number; item_id: number; item_code: string; item_description: string; uom: string
  live_qty: number; origin: string; project_id: number; project_code: string
  lot_code: string; lot_description: string
}
export interface ReassignmentFormLine {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  id: number; source_lot_id: number; lot_label: string; origin: string | null
  source_project_code: string
  item_id: number; item_code: string; item_description: string; uom: string
  qty: number; source_live_qty: number; born_lot_id: number | null
  lot_description: string
}
export interface ReassignmentForm extends Authored {
  id: number; number: string; date: string
  code: string | null; description: string
  project_id: number; project_code: string; project_name: string
  locked: boolean; total_qty: number; lines: ReassignmentFormLine[]
  total_cost: number           // волна 26: ★ сумма движений документа
}

// ── Место хранения / Location (волна 13 Ф3 пикер, Ф4 сущность «Склады») ──
export interface LocationRow { id: number; code: string; description: string; central: boolean }
export interface LocationStockLot {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  lot_id: number; lot_label: string; lot_code: string; lot_description: string; origin: string | null
  item_id: number; item_code: string; item_description: string; uom: string; qty: number
  cost: number                 // волна 26: стоимость лежащего здесь
  project_id: number; project_code: string; project_name: string
}
export interface LocationForm {
  id: number; code: string; description: string; central: boolean
  orders: LocationOrderRow[]   // волна 27: требования и перемещения с её участием
  stock: LocationStockLot[]
  total_cost: number           // волна 26: ★ лежит на сумму
}

// ── Перемещение / Relocation (волна 13 Ф3 — записываемое ядро) ──
export interface RelocationRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string; project_code: string
  locked: boolean; lines: number
}
export interface RelocationMove {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  lot_id: number; lot_label: string; origin: string | null
  item_id: number; item_code: string
  item_description: string; uom: string; qty: number
  from_location_id: number | null; from_location: string
  to_location_id: number | null; to_location: string
  from_live_qty: number; to_live_qty: number
}
export interface RelocationForm extends Authored {
  id: number; number: string; date: string
  code: string | null; description: string
  project_id: number; project_code: string; project_name: string
  locked: boolean; total_qty: number; moves: RelocationMove[]
  total_cost: number           // волна 26: ★ сумма движений документа
}
export interface LotLocation {
  location_id: number; code: string; description: string; qty: number
}
export interface RelocationSourceLot {
  item_native: boolean
  lot_id: number; item_id: number; item_code: string; item_description: string; uom: string
  live_qty: number; lot_code: string; lot_description: string
  by_location: LotLocation[]
}

// ── Склад и форма лота (волна 27) ──
export interface StockPlace extends LotPlace { qty: number }
export interface StockRow {
  id: number; code: string; description: string
  item_id: number; item_code: string; item_description: string; item_native: boolean
  category: string | null; uom: string
  project_id: number; project_code: string
  live_qty: number; places: StockPlace[]
  exhausted: boolean; on_central: boolean; anomaly: boolean
}
export interface DocRef {
  kind: string; id: number; code: string | null; number: string; date: string | null
  locked: boolean; label: string
}
export interface LotRef {
  id: number; code: string; description: string; item_id: number; item_code: string
  item_native: boolean; label: string
}
export interface LotMoneyPart { qty: number; cost: number }
export interface LotMoney {
  born: LotMoneyPart & { unit_cost: number | null }
  kitted: LotMoneyPart; transferred: LotMoneyPart; written_off: LotMoneyPart
  reassigned: LotMoneyPart
  remaining: LotMoneyPart & { places: (StockPlace & { cost: number })[] }
}
export interface LotHistoryRow {
  id: number; event: 'born' | 'move' | 'out' | 'in'; document: DocRef
  location_code: string; location_central: boolean; qty: number; cost: number
  related: LotRef[]
}
export interface LotUsageRow {
  id: number; document: DocRef; target_code: string; target_id: number | null
  qty: number; cost: number; devices: LotRef[]
}
export interface LotCompositionRow {
  id: number; lot: LotRef; uom: string; qty: number; cost: number
  children: LotCompositionRow[]
}
export interface LotForm {
  id: number; code: string; description: string; label: string
  item_id: number; item_code: string; item_description: string; item_native: boolean
  uom: string; project_id: number; project_code: string
  origin: DocRef; predecessor: LotRef | null; draft: boolean
  money: LotMoney; history: LotHistoryRow[]; usage: LotUsageRow[]
  composition: LotCompositionRow[]; composable: boolean
}
export interface LocationOrderRow extends DocRef {
  project_code: string; qty_in: number; qty_out: number
}

// ── Требование / Requisition (волна 27: Центральный → наша локация, официально) ──
export interface RequisitionRow {
  has_files: boolean
  id: number; code: string | null; number: string; date: string; project_code: string
  location_code: string; locked: boolean; lines: number
}
export interface RequisitionLine {
  lot_id: number; lot_label: string; lot_code: string; lot_description: string
  origin: string | null; item_id: number; item_code: string; item_native: boolean
  item_description: string; uom: string; qty: number
  central_live_qty: number; dest_live_qty: number
}
export interface RequisitionForm extends Authored, LocationHead {
  id: number; number: string; date: string
  code: string | null; description: string
  project_id: number; project_code: string; project_name: string
  locked: boolean; central_id: number; central_code: string
  total_qty: number; lines: RequisitionLine[]
  total_cost: number
}

// ── Инвентаризация / Inventory (волна 9 — записываемое ядро) ──
export interface InventoryRow {
  has_files: boolean
  id: number; code: string | null; description: string
  number: string; date: string; project_code: string
  locked: boolean; lines: number
}
export interface InventoryFormLot {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  id: number; item_id: number; item_code: string; item_description: string; uom: string
  qty: number; live_qty: number; cost: number; unit_cost: number | null; lot_description: string
  lot_code: string; predecessor_id: number | null; predecessor_label: string
  consumed: boolean
}
export interface InventoryForm extends Authored, LocationHead {
  id: number; number: string; date: string
  code: string | null; description: string
  project_id: number; project_code: string; project_name: string
  locked: boolean; total_cost: number; lots: InventoryFormLot[]
}
export interface WrittenOffLot {
  lot_id: number; item_id: number; item_code: string; item_description: string; uom: string
  written_qty: number; project_code: string; unit_cost: number | null
  cost: number; qty: number; lot_description: string; lot_code: string
}

// ── Панель закрытия проекта (волна 6) ──
export interface ResidualLot {
  item_native: boolean          // волна 27: глиф партии — изделие/компонент
  lot_id: number; lot_label: string; origin: string | null; item_id: number; item_code: string
  item_description: string; uom: string; live_qty: number; anomaly: boolean
}
// Черновой закрывающий документ (волна 19, Ф15): мост панели («списать»/«на баланс»)
// кладёт остаток в расфиксированный ордер, а склад тот двигает только на фиксации —
// панель показывает такие документы, иначе кнопка выглядит несработавшей.
export interface ClosingDraft {
  document_id: number; kind: string; code: string; number: string; qty: number
}
export interface ProjectClosure {
  project_id: number; project_code: string; project_name: string; kind: string
  locked: boolean; closed: string | null; is_external: boolean
  residuals: ResidualLot[]; residual_positive: number; anomaly_count: number
  closing_drafts: ClosingDraft[]
  can_close: boolean; blocker: string
}

// ── Потребность закупки (2026-08-11; до неё — таб «К закупке», а до него экран-фантом
//    «Командный свод») ──
// Строка — ТА ЖЕ, что в «Потребности» проекта (`DeficitComponent`): одна витрина на
// продукт. Волна 24: витрина живёт только в закупке (у заказа снята) и считает по её
// проекту. Своё здесь одно поле — `in_lines`: взята ли
// позиция в строки документа. Булево намеренно: количество живёт в табе «Строки», и
// дублировать его тут значило бы завести второе место правды.
export interface DemandRow extends DeficitComponent {
  in_lines: boolean
}
export interface Demand { rows: DemandRow[]; outside_spent: number; outside_plan: number }

// ── Закупка (волна 7; с волны 24 — источник правды, однопроектная) ──

export interface ProcurementRow {
  id: number; locked: boolean; date: string | null
  closed: boolean    // 2026-10-20: план целиком взят зафиксированными заказами (цвет замка)
  code: string | null; description: string; lines: number; project_code: string
}
export interface ProcurementFormLine {
  id: number; item_id: number; item_code: string; item_description: string
  item_category: string | null           // класс изделия — фильтр колонки
  item_native: boolean; item_synced: boolean; item_locked: boolean
  uom: string; qty: number
}
export interface ProcurementForm extends Authored {
  id: number; locked: boolean; date: string | null
  code: string | null; description: string; editable: boolean
  // Волна 24: проект — верхний якорь; меняется, пока у закупки нет заказов. Контрагента
  // у закупки нет — он только у заказа.
  project_id: number; project_code: string; project_name: string
  project_orders: { id: number; code: string }[]
  project_receipts: { id: number; code: string }[]
  total_qty: number
  // Панель бюджета — см. `PurchaseForm`. Нужда — по проекту закупки.
  demand: number; estimate: number; overpay: number; unestimated: string[]
  // Волна 26: ★ закупка = заказано по счёту + остаток по оценке; is_fact — всё заказано.
  ordered: number; rest: number; total: number; is_fact: boolean
  rest_unestimated: string[]; invoice_gap: number | null
  lines: ProcurementFormLine[]
}

// ── Распределение строки плана по заказам (волна 24 — только чтение) ──
// Ячейка: заказ, взявший эту позицию, и сколько он взял. Правится в форме заказа.
export interface AllocationCell {
  purchase_id: number; purchase_code: string; locked: boolean; files: number
  coverage: Status   // печать заказа: закрыт ли поставками целиком
  contractor_id: number | null; contractor_code: string; contractor_name: string
  qty: number; price: number | null; cost: number | null
}
// Строка плана несёт баланс ПРОЕКТА закупки по изделию — то же число, что в его
// «Потребности» (проект один, поэтому баланс наконец честный и у строки плана).
export interface AllocationRow {
  line_id: number; item_id: number; item_code: string; item_description: string
  item_category: string | null           // класс изделия — фильтр колонки
  uom: string; qty: number; allocated: number; remaining: number; status: Status
  need: number; kitted: number; in_stock: number; on_order: number; planned: number
  balance: number; balance_status: Status
  cost: number | null; overpay_at: number; cost_status: CostStatus
  orders: AllocationCell[]
}
export interface AllocationFanRow {
  purchase_id: number; purchase_code: string; locked: boolean; files: number
  coverage: Status
  contractor_id: number | null; contractor_code: string; contractor_name: string
  lines: number; total: number
  estimate: number; unestimated: string[]
}
// Позиция, которую заказ может взять строкой-призраком (волна 24): строка его закупки
// с остатком > 0, которой в заказе ещё нет. `remaining` — количество по умолчанию.
export interface PurchaseCandidate {
  item_id: number; item_code: string; item_description: string; uom: string
  remaining: number
}
export interface Allocation {
  id: number; locked: boolean
  rows: AllocationRow[]; fan: AllocationFanRow[]
}

// ── Вложения (волна 11): PDF/сканы к документам и изделиям ──
export interface AttachmentRow {
  id: number; filename: string; size: number; content_type: string
  description: string; uploaded_at: string; user: string; url: string
  // Состояние файла на диске против записи в БД (волна 19, Ф12a) — цвет глифа строки:
  // ok = совпадает, changed = размер/время не те, missing = файла нет.
  state: 'ok' | 'changed' | 'missing'
}

// ── Аутентификация (волна 12) ──
// `theme` (волна 21) приезжает первым же запросом старта (`me()`), чтобы тема
// применилась без второго round-trip. В справочнике пикера (`UserRow`) её нет: чужие
// настройки интерфейса вью знать незачем.
export interface User {
  id: number; username: string; full_name: string; is_superuser: boolean
  theme: ThemeSlug
}

// ── Форма аккаунта (волна 21 — «я сам») ──
// Титула-поля здесь нет: `username` идёт в титул формы и полем не рисуется (он задаётся
// админкой, значит степенью свободы этой формы не является). Пара `code`+`description`
// не нарушена, а расщеплена по ДНК Django: идентичность — `username`, литературное
// имя — `first_name`+`last_name`, `full_name` — их склейка (её считает движок).
// Смешанный фид ордеров: вид ордера — КОЛОНКА, а не раздел (один таб вместо семи).
export interface AccountDocumentRow {
  id: number; kind: OrderKind; code: string | null; number: string
  description: string; date: string | null; locked: boolean; project_code: string
}
export interface AccountForm {
  username: string; first_name: string; last_name: string; email: string
  full_name: string
  // Приставка профиля: тема и телефон. Телефон приходит уже в готовом виде
  // («+7 985 963 42 31») — нормализует его движок на записи, вью не форматирует.
  theme: ThemeSlug; phone: string
  procurements: FeedProcurementRow[]; purchases: FeedPurchaseRow[]
  documents: AccountDocumentRow[]
}

// Сессия истекла посреди работы → App перекинет на логин. get/send/upload зовут
// этот хук на 401 (кроме me(), где 401 = «просто не залогинен», ожидаемо).
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: () => void) { onUnauthorized = fn }

function getCookie(name: string): string | null {
  const m = document.cookie.match('(^|;)\\s*' + name + '\\s*=\\s*([^;]+)')
  return m ? decodeURIComponent(m[2]) : null
}

async function get<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
  if (r.status === 401 || r.status === 403) { onUnauthorized?.(); throw new Error('unauthorized') }
  if (!r.ok) throw new Error(`${r.status} ${url}`)
  return r.json()
}

// Мутации: JSON + CSRF-токен из cookie (если есть). В dev фронт анонимен —
// DRF не форсит CSRF; на проде (сессия admin) токен подхватится автоматически.
async function send<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const csrf = getCookie('csrftoken')
  if (csrf) headers['X-CSRFToken'] = csrf
  const r = await fetch(url, {
    method, headers, credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (r.status === 401 || r.status === 403) { onUnauthorized?.(); throw new Error('unauthorized') }
  if (!r.ok) {
    let msg = `${r.status} ${url}`
    try { const j = await r.json(); if (j.detail) msg = j.detail } catch { /* no body */ }
    throw new Error(msg)
  }
  return r.status === 204 ? (undefined as T) : r.json()
}

// Загрузка файла (multipart): Content-Type НЕ ставим — браузер сам добавит
// boundary. CSRF-токен подхватываем как в send() (на проде — сессия admin).
async function upload<T>(url: string, file: File, description?: string): Promise<T> {
  const fd = new FormData()
  fd.append('file', file)
  if (description) fd.append('description', description)
  const headers: Record<string, string> = { Accept: 'application/json' }
  const csrf = getCookie('csrftoken')
  if (csrf) headers['X-CSRFToken'] = csrf
  const r = await fetch(url, { method: 'POST', headers, credentials: 'same-origin', body: fd })
  if (r.status === 401 || r.status === 403) { onUnauthorized?.(); throw new Error('unauthorized') }
  if (!r.ok) {
    let msg = `${r.status} ${url}`
    try { const j = await r.json(); if (j.detail) msg = j.detail } catch { /* no body */ }
    throw new Error(msg)
  }
  return r.json()
}

// Мульти-файл загрузка (несколько `files` + произвольные текстовые поля): для
// синхронизации с библиотекой (диф/применение). Content-Type НЕ ставим — браузер
// сам добавит boundary; CSRF-токен как в send()/upload().
async function uploadMulti<T>(url: string, files: File[], fields?: Record<string, string>): Promise<T> {
  const fd = new FormData()
  for (const f of files) fd.append('files', f)
  for (const [k, v] of Object.entries(fields || {})) fd.append(k, v)
  const headers: Record<string, string> = { Accept: 'application/json' }
  const csrf = getCookie('csrftoken')
  if (csrf) headers['X-CSRFToken'] = csrf
  const r = await fetch(url, { method: 'POST', headers, credentials: 'same-origin', body: fd })
  if (r.status === 401 || r.status === 403) { onUnauthorized?.(); throw new Error('unauthorized') }
  if (!r.ok) {
    let msg = `${r.status} ${url}`
    try { const j = await r.json(); if (j.detail) msg = j.detail } catch { /* no body */ }
    throw new Error(msg)
  }
  return r.json()
}

export const api = {
  // ── Аутентификация (волна 12) ──
  // me() зовётся на старте: 401 = не залогинен (null, без хука), заодно ставит
  // CSRF-cookie. Собственный fetch (не get()), чтобы 401 не дёргал onUnauthorized.
  me: async (): Promise<User | null> => {
    const r = await fetch('/api/auth/me/', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin' })
    if (r.status === 401) return null
    if (!r.ok) throw new Error(`${r.status} /api/auth/me/`)
    return r.json()
  },
  login: (username: string, password: string) =>
    send<User>('POST', '/api/auth/login/', { username, password }),
  logout: () => send<void>('POST', '/api/auth/logout/'),
  // Справочник пользователей — пикер авторства шапки ордера (Ф2j).
  users: () => get<UserRow[]>('/api/users/'),

  // ── Аккаунт (волна 21) ──
  // Адреса без `pk` — не лаконичность, а гарантия: движок работает с `request.user`,
  // и чужой профиль просто нечем указать. Пароль — отдельным POST: это единственная
  // правка продукта, которую ПОДТВЕРЖДАЮТ, а не коммитят по уходу фокуса.
  account: () => get<AccountForm>('/api/account/'),
  updateAccount: (b: Partial<{
    first_name: string; last_name: string; email: string; theme: ThemeSlug
    phone: string
  }>) => send<AccountForm>('PATCH', '/api/account/', b),
  changePassword: (b: { current: string; new: string; repeat: string }) =>
    send<void>('POST', '/api/account/password/', b),

  // ── Рождение сущности по клику (волна 19, Ф12e) ──
  // Двенадцать `create*` со своими телами схлопнулись в один вызов: форм создания
  // больше нет, «＋ Новый» рождает пустую сущность, а обязательные поля добирает
  // фолбэком бэкенд («Поставка 12») или требует к фиксации. Тело — только там, где
  // клик несёт смысл сверх «создай» (режим «Изделия» → `native`).
  // Ответ проекции нам не нужен целиком: открываем форму по `id`, она грузит себя.
  born: (path: string, body: object = {}) =>
    send<{ id: number }>('POST', `/api/${path}/`, body),

  projects: () => get<ProjectRow[]>('/api/projects/'),
  items: () => get<ItemRow[]>('/api/items/'),
  categories: () => get<Category[]>('/api/categories/'),
  // Гигиена текста поля ДО сохранения (2026-10-15): правило одно — в движке;
  // `dirty` → поле показывает очищенный вариант на выбор «Принять / Перепишу сам».
  // `path` — сегмент сущности, как у `…/lock/`: `purchases/12`, `receipts/7`.
  fixation: (path: string, lock: boolean) =>
    get<FixationPreview>(`/api/${path}/fixation/?action=${lock ? 'lock' : 'unlock'}`),
  hygiene: (value: string, code: boolean) =>
    send<{ cleaned: string; dirty: boolean }>('POST', '/api/hygiene/', { value, code }),
  project: (id: number) => get<ProjectDetail>(`/api/projects/${id}/`),
  updateProject: (id: number, b: Partial<{ code: string; description: string; budget: number | null; started: string | null }>) =>
    send<ProjectDetail>('PATCH', `/api/projects/${id}/`, b),
  deleteProject: (id: number) => send<void>('DELETE', `/api/projects/${id}/`),
  deficit: (id: number) => get<Deficit>(`/api/projects/${id}/deficit/`),
  addDemand: (projectId: number, b: { target_item_id: number; qty: number }) =>
    send<Deficit>('POST', `/api/projects/${projectId}/demands/`, b),
  updateDemand: (demandId: number, qty: number) =>
    send<Deficit>('PATCH', `/api/project-demands/${demandId}/`, { qty }),
  deleteDemand: (demandId: number) =>
    send<Deficit>('DELETE', `/api/project-demands/${demandId}/`),
  budget: (id: number) => get<Budget>(`/api/projects/${id}/budget/`),
  // План закупок проекта в xlsx (2026-09-15): вкладка «Потребность» в деньгах.
  // Не запрос, а ссылка — скачивание ведёт браузер (как выгрузка изделия).
  projectPlanXlsxUrl: (id: number) => `/api/projects/${id}/plan-xlsx/`,
  item: (id: number) => get<ItemDetail>(`/api/items/${id}/`),
  updateItem: (id: number, b: Partial<{ code: string; description: string;
    category_id: number; uom: string; temperature: string; native: boolean;
    estimated_cost: number | null }>) =>
    send<ItemDetail>('PATCH', `/api/items/${id}/`, b),
  deleteItem: (id: number) => send<void>('DELETE', `/api/items/${id}/`),
  // Фиксация изделия (волна 17). Волна 19 Ф1c: единый глагол `lock`/`unlock`
  // на всех сущностях — approve/unapprove и close/reopen из API ушли.
  lockItem: (id: number) => send<ItemDetail>('POST', `/api/items/${id}/lock/`),
  unlockItem: (id: number) => send<ItemDetail>('POST', `/api/items/${id}/unlock/`),
  addBomLine: (itemId: number, b: { component_id: number; qty: number }) =>
    send<ItemDetail>('POST', `/api/items/${itemId}/bom/`, b),
  updateBomLine: (lineId: number, b: Partial<{ qty: number }>) =>
    send<ItemDetail>('PATCH', `/api/bom-lines/${lineId}/`, b),
  deleteBomLine: (lineId: number) =>
    send<ItemDetail>('DELETE', `/api/bom-lines/${lineId}/`),
  // Пересчёт оценочной стоимости роллапом по BOM (кнопка у производимого изделия).
  recalcCost: (id: number) =>
    send<ItemDetailWithRollup>('POST', `/api/items/${id}/recalc-cost/`),
  // «Взять в оценку» (волна 26): оценка покупного ← последняя цена по счёту.
  adoptPrice: (id: number) => send<ItemDetail>('POST', `/api/items/${id}/adopt-price/`),
  // Выгрузка изделия в xlsx (2026-07-30): 'bom' — один лист «Состав», 'all' — все
  // вкладки, кроме «Файлов». Не запрос, а ссылка: скачивание ведёт браузер.
  itemXlsxUrl: (id: number, scope: 'bom' | 'all') =>
    `/api/items/${id}/xlsx/?scope=${scope}`,

  // ── Синхронизация с библиотекой Altium (волна 15) ──
  // diff — загрузить CSV, получить диф без записи; apply — те же файлы + список
  // подтверждённых `code` (сервер пересчитывает диф заново).
  libraryDiff: (files: File[]) =>
    uploadMulti<LibraryDiff>('/api/library/diff/', files),
  libraryApply: (files: File[], confirmed: string[]) =>
    uploadMulti<LibraryApplySummary>('/api/library/apply/', files,
      { confirmed: JSON.stringify(confirmed) }),

  kittings: () => get<KittingRow[]>('/api/kittings/'),
  kitting: (id: number) => get<KittingForm>(`/api/kittings/${id}/`),
  updateKitting: (id: number, b: Partial<{ qty: number; date: string; user_id: number
      project_id: number; target_id: number; code: string | null; description: string
      location_id: number | null }>) =>
    send<KittingForm>('PATCH', `/api/kittings/${id}/`, b),
  pierce: (id: number, b: { component_id: number; lot_id: number; qty: number
      location_id?: number }) =>
    send<KittingForm>('POST', `/api/kittings/${id}/lines/`, b),
  updateLine: (id: number, qty: number) =>
    send<KittingForm>('PATCH', `/api/kitting-lines/${id}/`, { qty }),
  deleteLine: (id: number) => send<KittingForm>('DELETE', `/api/kitting-lines/${id}/`),
  setKittingReservation: (id: number, release: boolean, componentId?: number) =>
    send<KittingForm>(release ? 'DELETE' : 'POST',
      `/api/kittings/${id}/reservations/${componentId === undefined ? '' : `${componentId}/`}`),
  lockKitting: (id: number) => send<KittingForm>('POST', `/api/kittings/${id}/lock/`),
  unlockKitting: (id: number) => send<KittingForm>('POST', `/api/kittings/${id}/unlock/`),
  deleteKitting: (id: number) => send<void>('DELETE', `/api/kittings/${id}/`),

  // Ф3: список ВЕСЬ, без сужения по роли — прятать записи справочника нельзя.
  counterparties: () => get<CounterpartyRow[]>('/api/counterparties/'),
  createCounterparty: (b: { description: string; code?: string; inn?: string }) =>
    send<CounterpartyRow>('POST', '/api/counterparties/', b),
  // Волна 20 — режим «Контрагенты»: форма стороны документооборота.
  counterparty: (id: number) => get<CounterpartyForm>(`/api/counterparties/${id}/`),
  updateCounterparty: (id: number, b: Partial<{
    code: string | null; description: string; inn: string; website: string; contact_person: string
  }>) => send<CounterpartyForm>('PATCH', `/api/counterparties/${id}/`, b),
  deleteCounterparty: (id: number) => send<void>('DELETE', `/api/counterparties/${id}/`),
  receipts: () => get<ReceiptRow[]>('/api/receipts/'),
  receipt: (id: number) => get<ReceiptForm>(`/api/receipts/${id}/`),
  updateReceipt: (id: number, b: Partial<{ number: string; date: string; contractor_id: number | null; user_id: number; project_id: number; code: string | null; description: string; location_id: number | null; vat: VatPatch }>) =>
    send<ReceiptForm>('PATCH', `/api/receipts/${id}/`, b),
  addReceiptLot: (id: number, b: {
    item_id: number; qty: number; cost?: number; vat?: VatPatch
    lot_description?: string; lot_code?: string
  }) => send<ReceiptForm>('POST', `/api/receipts/${id}/lots/`, b),
  updateReceiptLot: (id: number, b: Partial<{
    qty: number; cost: number; lot_description: string; lot_code: string; vat: VatPatch
  }>) => send<ReceiptForm>('PATCH', `/api/lots/${id}/`, b),
  deleteReceiptLot: (id: number) => send<ReceiptForm>('DELETE', `/api/lots/${id}/`),
  lockReceipt: (id: number) => send<ReceiptForm>('POST', `/api/receipts/${id}/lock/`),
  unlockReceipt: (id: number) => send<ReceiptForm>('POST', `/api/receipts/${id}/unlock/`),
  linkReceiptPurchase: (id: number, purchase_id: number | null) =>
    send<ReceiptForm>('POST', `/api/receipts/${id}/link/`, { purchase_id }),
  deleteReceipt: (id: number) => send<void>('DELETE', `/api/receipts/${id}/`),

  purchases: () => get<PurchaseRow[]>('/api/purchases/'),
  purchase: (id: number) => get<PurchaseForm>(`/api/purchases/${id}/`),
  updatePurchase: (id: number, b: Partial<{ date: string; code: string | null; description: string; user_id: number
      contractor_id: number | null; procurement_id: number; vat: VatPatch }>) =>
    send<PurchaseForm>('PATCH', `/api/purchases/${id}/`, b),
  deletePurchase: (id: number) => send<void>('DELETE', `/api/purchases/${id}/`),
  addPurchaseLine: (id: number, b: { item_id: number; qty: number }) =>
    send<PurchaseForm>('POST', `/api/purchases/${id}/lines/`, b),
  // Автосейв строки заказа: количество и/или цена по счёту (`null` стирает цену).
  updatePurchaseLine: (id: number, b: { qty?: number; price?: number | null; vat?: VatPatch }) =>
    send<PurchaseForm>('PATCH', `/api/purchase-lines/${id}/`, b),
  deletePurchaseLine: (id: number) =>
    send<PurchaseForm>('DELETE', `/api/purchase-lines/${id}/`),
  // Позиции закупки, которые заказ ещё может взять (волна 24) — выпадашка строки-призрака.
  purchaseCandidates: (id: number) =>
    get<PurchaseCandidate[]>(`/api/purchases/${id}/candidates/`),
  lockPurchase: (id: number) => send<PurchaseForm>('POST', `/api/purchases/${id}/lock/`),
  unlockPurchase: (id: number) => send<PurchaseForm>('POST', `/api/purchases/${id}/unlock/`),
  // Ф6: заказ → УПД. Отдаёт форму РОЖДЁННОЙ поставки — в неё и переходим.
  receiptFromPurchase: (id: number, itemIds: number[]) =>
    send<ReceiptForm>('POST', `/api/purchases/${id}/receipt/`, { item_ids: itemIds }),
  projectPurchases: (id: number) => get<ProjectPurchaseRow[]>(`/api/projects/${id}/purchases/`),
  projectSupply: (id: number) => get<ProjectSupply>(`/api/projects/${id}/supply/`),

  transfers: () => get<TransferRow[]>('/api/transfers/'),
  transfer: (id: number) => get<TransferForm>(`/api/transfers/${id}/`),
  updateTransfer: (id: number, b: Partial<{ number: string; date: string; contractor_id: number | null; user_id: number; project_id: number; code: string | null; description: string }>) =>
    send<TransferForm>('PATCH', `/api/transfers/${id}/`, b),
  addTransferLine: (id: number, b: { lot_id: number; qty: number; display_name?: string
      location_id?: number }) =>
    send<TransferForm>('POST', `/api/transfers/${id}/lines/`, b),
  updateTransferLine: (id: number, b: Partial<{ qty: number; display_name: string }>) =>
    send<TransferForm>('PATCH', `/api/transfer-lines/${id}/`, b),
  deleteTransferLine: (id: number) =>
    send<TransferForm>('DELETE', `/api/transfer-lines/${id}/`),
  lockTransfer: (id: number) => send<TransferForm>('POST', `/api/transfers/${id}/lock/`),
  unlockTransfer: (id: number) => send<TransferForm>('POST', `/api/transfers/${id}/unlock/`),
  deleteTransfer: (id: number) => send<void>('DELETE', `/api/transfers/${id}/`),
  projectAvailableLots: (id: number) =>
    get<AvailableLot[]>(`/api/projects/${id}/available-lots/`),

  writeoffs: () => get<WriteoffRow[]>('/api/writeoffs/'),
  writeoff: (id: number) => get<WriteoffForm>(`/api/writeoffs/${id}/`),
  updateWriteoff: (id: number, b: Partial<{ number: string; date: string; reason: string; user_id: number; project_id: number; code: string | null; description: string }>) =>
    send<WriteoffForm>('PATCH', `/api/writeoffs/${id}/`, b),
  addWriteoffLine: (id: number, b: { lot_id: number; qty: number; location_id?: number }) =>
    send<WriteoffForm>('POST', `/api/writeoffs/${id}/lines/`, b),
  updateWriteoffLine: (id: number, qty: number) =>
    send<WriteoffForm>('PATCH', `/api/writeoff-lines/${id}/`, { qty }),
  deleteWriteoffLine: (id: number) =>
    send<WriteoffForm>('DELETE', `/api/writeoff-lines/${id}/`),
  lockWriteoff: (id: number) => send<WriteoffForm>('POST', `/api/writeoffs/${id}/lock/`),
  unlockWriteoff: (id: number) => send<WriteoffForm>('POST', `/api/writeoffs/${id}/unlock/`),
  deleteWriteoff: (id: number) => send<void>('DELETE', `/api/writeoffs/${id}/`),

  reassignments: () => get<ReassignmentRow[]>('/api/reassignments/'),
  reassignment: (id: number) => get<ReassignmentForm>(`/api/reassignments/${id}/`),
  updateReassignment: (id: number, b: Partial<{ number: string; date: string; user_id: number; project_id: number; code: string | null; description: string }>) =>
    send<ReassignmentForm>('PATCH', `/api/reassignments/${id}/`, b),
  addReassignmentLine: (id: number, b: { source_lot_id: number; qty: number
      location_id?: number }) =>
    send<ReassignmentForm>('POST', `/api/reassignments/${id}/lines/`, b),
  updateReassignmentLine: (id: number, qty: number) =>
    send<ReassignmentForm>('PATCH', `/api/reassignment-lines/${id}/`, { qty }),
  deleteReassignmentLine: (id: number) =>
    send<ReassignmentForm>('DELETE', `/api/reassignment-lines/${id}/`),
  lockReassignment: (id: number) => send<ReassignmentForm>('POST', `/api/reassignments/${id}/lock/`),
  unlockReassignment: (id: number) => send<ReassignmentForm>('POST', `/api/reassignments/${id}/unlock/`),
  deleteReassignment: (id: number) => send<void>('DELETE', `/api/reassignments/${id}/`),
  allAvailableLots: () => get<AllAvailableLot[]>('/api/available-lots/'),

  inventories: () => get<InventoryRow[]>('/api/inventories/'),
  inventory: (id: number) => get<InventoryForm>(`/api/inventories/${id}/`),
  updateInventory: (id: number, b: Partial<{ number: string; date: string; code: string | null; description: string; user_id: number; project_id: number; location_id: number | null }>) =>
    send<InventoryForm>('PATCH', `/api/inventories/${id}/`, b),
  addInventoryLot: (id: number, b: {
    item_id?: number; predecessor_id?: number; qty: number
    cost?: number; lot_description?: string; lot_code?: string
  }) => send<InventoryForm>('POST', `/api/inventories/${id}/lots/`, b),
  updateInventoryLot: (id: number, b: Partial<{
    qty: number; cost: number; lot_description: string; lot_code: string; vat: VatPatch
  }>) => send<InventoryForm>('PATCH', `/api/inventory-lots/${id}/`, b),
  deleteInventoryLot: (id: number) =>
    send<InventoryForm>('DELETE', `/api/inventory-lots/${id}/`),
  lockInventory: (id: number) => send<InventoryForm>('POST', `/api/inventories/${id}/lock/`),
  unlockInventory: (id: number) => send<InventoryForm>('POST', `/api/inventories/${id}/unlock/`),
  deleteInventory: (id: number) => send<void>('DELETE', `/api/inventories/${id}/`),
  writtenOffLots: () => get<WrittenOffLot[]>('/api/written-off-lots/'),

  // ── Места хранения / Location (волна 13 Ф3 пикер, Ф4 сущность «Склады») ──
  locations: () => get<LocationRow[]>('/api/locations/'),
  location: (id: number) => get<LocationForm>(`/api/locations/${id}/`),
  updateLocation: (id: number, b: Partial<{ code: string; description: string }>) =>
    send<LocationForm>('PATCH', `/api/locations/${id}/`, b),
  deleteLocation: (id: number) => send<void>('DELETE', `/api/locations/${id}/`),

  // ── Перемещение / Relocation (волна 13 Ф3) ──
  relocations: () => get<RelocationRow[]>('/api/relocations/'),
  relocation: (id: number) => get<RelocationForm>(`/api/relocations/${id}/`),
  updateRelocation: (id: number, b: Partial<{ number: string; date: string; user_id: number; project_id: number; code: string | null; description: string }>) =>
    send<RelocationForm>('PATCH', `/api/relocations/${id}/`, b),
  addRelocationLine: (id: number, b: {
    lot_id: number; qty: number; from_location_id: number; to_location_id: number
  }) => send<RelocationForm>('POST', `/api/relocations/${id}/lines/`, b),
  updateRelocationLine: (id: number, lotId: number, b: Partial<{
    qty: number; from_location_id: number; to_location_id: number
  }>) => send<RelocationForm>('PATCH', `/api/relocations/${id}/lines/${lotId}/`, b),
  deleteRelocationLine: (id: number, lotId: number) =>
    send<RelocationForm>('DELETE', `/api/relocations/${id}/lines/${lotId}/`),
  lockRelocation: (id: number) => send<RelocationForm>('POST', `/api/relocations/${id}/lock/`),
  unlockRelocation: (id: number) => send<RelocationForm>('POST', `/api/relocations/${id}/unlock/`),
  deleteRelocation: (id: number) => send<void>('DELETE', `/api/relocations/${id}/`),
  relocationSourceLots: (id: number) =>
    get<RelocationSourceLot[]>(`/api/relocations/${id}/source-lots/`),

  // ── Склад и форма лота (волна 27) ──
  stock: () => get<StockRow[]>('/api/stock/'),
  lot: (id: number) => get<LotForm>(`/api/stock/${id}/`),

  // ── Требование / Requisition (волна 27) ──
  requisitions: () => get<RequisitionRow[]>('/api/requisitions/'),
  requisition: (id: number) => get<RequisitionForm>(`/api/requisitions/${id}/`),
  updateRequisition: (id: number, b: Partial<{ number: string; date: string; user_id: number
      project_id: number; code: string | null; description: string; location_id: number | null }>) =>
    send<RequisitionForm>('PATCH', `/api/requisitions/${id}/`, b),
  addRequisitionLine: (id: number, b: { lot_id: number; qty: number }) =>
    send<RequisitionForm>('POST', `/api/requisitions/${id}/lines/`, b),
  updateRequisitionLine: (id: number, lotId: number, qty: number) =>
    send<RequisitionForm>('PATCH', `/api/requisitions/${id}/lines/${lotId}/`, { qty }),
  deleteRequisitionLine: (id: number, lotId: number) =>
    send<RequisitionForm>('DELETE', `/api/requisitions/${id}/lines/${lotId}/`),
  lockRequisition: (id: number) => send<RequisitionForm>('POST', `/api/requisitions/${id}/lock/`),
  unlockRequisition: (id: number) => send<RequisitionForm>('POST', `/api/requisitions/${id}/unlock/`),
  deleteRequisition: (id: number) => send<void>('DELETE', `/api/requisitions/${id}/`),
  requisitionSourceLots: (id: number) =>
    get<AvailableLot[]>(`/api/requisitions/${id}/source-lots/`),

  // ── Закупка (волна 7; с волны 24 — однопроектная, источник правды) ──
  // Витрина — «Потребность» закупки, по её проекту. Позицию кладёт обычное добавление
  // строки нулём, количество набирают в «Строках».
  procurementDemand: (id: number) => get<Demand>(`/api/procurements/${id}/demand/`),
  procurements: () => get<ProcurementRow[]>('/api/procurements/'),
  procurement: (id: number) => get<ProcurementForm>(`/api/procurements/${id}/`),
  deleteProcurement: (id: number) => send<void>('DELETE', `/api/procurements/${id}/`),
  updateProcurement: (id: number, b: Partial<{ date: string; code: string | null; description: string; user_id: number; project_id: number; project_order_ids: number[] }>) =>
    send<ProcurementForm>('PATCH', `/api/procurements/${id}/`, b),
  addProcurementLine: (id: number, b: { item_id: number; qty: number }) =>
    send<ProcurementForm>('POST', `/api/procurements/${id}/lines/`, b),
  updateProcurementLine: (id: number, qty: number) =>
    send<ProcurementForm>('PATCH', `/api/procurement-lines/${id}/`, { qty }),
  deleteProcurementLine: (id: number) =>
    send<ProcurementForm>('DELETE', `/api/procurement-lines/${id}/`),
  lockProcurement: (id: number) => send<ProcurementForm>('POST', `/api/procurements/${id}/lock/`),
  unlockProcurement: (id: number) => send<ProcurementForm>('POST', `/api/procurements/${id}/unlock/`),
  xlsxUrl: (id: number) => `/api/procurements/${id}/xlsx/`,
  // Бланк ЗАКАЗА (2026-08-10) — тот же документ, что у закупки; имя файла и гейт
  // «только у зафиксированного» держит бэкенд.
  purchaseXlsxUrl: (id: number) => `/api/purchases/${id}/xlsx/`,
  // Распределение плана по заказам (только чтение, волна 24)
  allocation: (id: number) => get<Allocation>(`/api/procurements/${id}/allocation/`),
  // «Новый заказ» из закупки (волна 24): выбранные позиции плана, количество — остаток.
  newPurchase: (id: number, item_ids: number[]) =>
    send<PurchaseForm>('POST', `/api/procurements/${id}/purchases/`, { item_ids }),

  // ── Вложения (волна 11) ──
  attachments: (ownerType: string, ownerId: number) =>
    get<AttachmentRow[]>(`/api/attachments/${ownerType}/${ownerId}/`),
  uploadAttachment: (ownerType: string, ownerId: number, file: File, description?: string) =>
    upload<AttachmentRow>(`/api/attachments/${ownerType}/${ownerId}/`, file, description),
  updateAttachment: (id: number, description: string) =>
    send<AttachmentRow>('PATCH', `/api/attachments/${id}/`, { description }),
  deleteAttachment: (id: number) => send<void>('DELETE', `/api/attachments/${id}/`),

  closure: (id: number) => get<ProjectClosure>(`/api/projects/${id}/closure/`),
  writeoffLot: (id: number, b: { lot_id: number; qty: number }) =>
    send<ProjectClosure>('POST', `/api/projects/${id}/writeoff-lot/`, b),
  stockLot: (id: number, b: { lot_id: number; qty: number }) =>
    send<ProjectClosure>('POST', `/api/projects/${id}/stock-lot/`, b),
  lockProject: (id: number) => send<ProjectClosure>('POST', `/api/projects/${id}/lock/`),
  unlockProject: (id: number) => send<ProjectClosure>('POST', `/api/projects/${id}/unlock/`),
}
