// Пикеры строк расхода — пары «лот @ локация» (волна 27, решение Ивана «выбор лота =
// выбор места»). Строка пикера — партия В КОНКРЕТНОМ МЕСТЕ: выбрав её, человек выбрал и
// откуда списать. Ключ и подпись пары — одни на все пикеры (комплектация, передача,
// списание, перевод), поэтому живут модулем, а не копиями в формах.
import { num } from './status'

interface Pair {
  lot_id: number; location_id: number; location_code: string; location_central: boolean
  live_qty: number; lot_code: string; lot_description: string; item_code: string
}

export const pairKey = (p: Pair) => `${p.lot_id}@${p.location_id}`

export function lotPickerLabel(p: Pick<Pair, 'lot_code' | 'lot_description' | 'item_code'>): string {
  return [...new Set([p.lot_code, p.lot_description, p.item_code].filter(Boolean))].join(' · ')
}

// «RC0603 · Резистор · LAB · 30» — данные партии, место и остаток там.
// Центральный помечен: брать прямо оттуда можно, но это значит «без Требования».
export function pairLabel(p: Pair): string {
  return `${lotPickerLabel(p)} · `
    + `${p.location_code}${p.location_central ? ' (центр.)' : ''} · ${num(p.live_qty)}`
}
