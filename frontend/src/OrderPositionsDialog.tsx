import { useState } from 'react'
import { DialogBox } from './DialogHost'
import { num } from './status'

interface Position {
  item_id: number
  item_code: string
  item_description: string
  remaining: number
  uom: string
}

export function OrderPositionsDialog({
  rows, title, description, remainingTitle, verb, icon, requireSelection = false, onConfirm, onClose,
}: {
  rows: Position[]
  title: string
  description: string
  remainingTitle: string
  verb: string
  icon: string
  requireSelection?: boolean
  onConfirm: (itemIds: number[]) => void
  onClose: () => void
}) {
  const [picked, setPicked] = useState(
    () => new Set(rows.filter(r => r.remaining > 0).map(r => r.item_id)))
  const selectedIds = rows.filter(r => picked.has(r.item_id)).map(r => r.item_id)
  const allOn = selectedIds.length === rows.length
  const toggle = (id: number) => setPicked(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  return (
    <DialogBox wide title={title} lines={[{ text: description }]}
      verb={verb} icon={icon} closeLabel="Отмена"
      confirmDisabled={requireSelection && selectedIds.length === 0}
      onConfirm={() => onConfirm(selectedIds)}
      onClose={onClose}>
      <div className="kit-actions">
        <button className="btn sm"
          onClick={() => setPicked(allOn ? new Set() : new Set(rows.map(r => r.item_id)))}>
          {allOn ? 'снять все' : 'выбрать все'}
        </button>
        <span className="lbl">отмечено {selectedIds.length} из {rows.length}</span>
      </div>
      <div className="dialog-body">
        <table className="grid">
          <thead><tr>
            <th className="pick" /><th className="rn">№</th><th className="c-key">Компонент</th>
            <th className="c-desc">Описание</th>
            <th className="num" title={remainingTitle}>
              Остаток</th>
            <th className="uom">Ед.</th>
          </tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={r.item_id} className="row">
              <td className="pick">
                <input type="checkbox" aria-label={r.item_code} checked={picked.has(r.item_id)}
                  onChange={() => toggle(r.item_id)} /></td>
              <td className="rn">{i + 1}</td>
              <td className="c-key"><span className="code">{r.item_code}</span></td>
              <td className="c-desc">
                <span className="cell-ellip" title={r.item_description}>
                  {r.item_description}</span></td>
              <td className="num">
                <span className={r.remaining > 0 ? undefined : 'dim'}>
                  {num(Math.max(0, r.remaining))}</span></td>
              <td className="uom">{r.uom}</td>
            </tr>))}</tbody>
        </table>
      </div>
    </DialogBox>
  )
}
