// Канон формы (UI_GUIDE §13; волна 19, Ф12): ОДИН лэйаут на все формы.
//
//        код-титул            ← `code`, по центру панелей; пустой = пустой
//   ┌──────────────────────┐
//   │ поля       │ команды │  ← панель ШАПКА (две зоны в одной горизонтали)
//   └──────────────────────┘
//   ┌──────────────────────┐
//   │ дополнения (панели)  │  ← `extra`: интеграл проекта/контрагента (§13.1)
//   └──────────────────────┘
//        мета (по центру)     ← только то, чего в полях нет
//   [⊞ Таб] [🗎 Таб]           ← табы, рисуем всегда (даже один; пустой набор = панели нет)
//   ┌──────────────────────┐
//   │ список активного табa│  ← панель СПИСОК
//   └──────────────────────┘
//
// **Мета стоит НАД ПОЛОСОЙ ТАБОВ, а не под шапкой** (решение Ивана 2026-07-30). Она
// давно перестала быть подписью к шапке: с 2026-07-26 её содержимое — счёт по табам
// в их порядке, то есть спойлер того, что ждёт внутри. Прижатая к табам, она читается
// как их оглавление («что меня ждёт во вкладках»); оторванная от них панелями
// `extra` — как продолжение шапки, и связь пропадала. Один слот на все формы: правится
// здесь, переезжает у всех сразу.
//
// Живёт в ТЕМЕ (не в `core/`): это знак, а не смысл — вторая тема волны 19 Ф7
// получит свой лэйаут и унаследует всё остальное. Пока слой темы лежит плоско в
// `src/`; в Ф7 он переедет в `themes/ide/` целиком, одним движением.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FormCommands, FormCornerCommand, type FormCommandProps } from './FormHeader'
import { tell } from './dialog'
import { useFit } from './useFit'

// Таб = один список формы. Счётчиков в табах НЕТ (решение 2026-07-26): числа рядом с
// подписью шумели — счёт переехал в мету, которая без него была скудной (§13.6).
export interface FormTab {
  key: string
  label: string
  icon: string              // codicon-класс без префикса `ci-`
  glyphAlert?: { tone: 'warning' | 'error'; message: string }
  content: ReactNode
}

const TAB_GLYPH_TONE = { warning: 'sg-wip', error: 'sg-order' }

export function FormShell({ id, code, noCode, entity, fields, meta, extra, tabs, error, locked,
  ...cmd }:
  FormCommandProps & {
    id: number              // смена = другая сущность: сброс таба (канон Ф9)
    code: string            // титул; пустой — так и остаётся пустым (§13.5)
    // Сущность, чей код не правится в этой форме и законно бывает пустым (партия: PN
    // вписывают в поставке): пустой титул = приглушённая заглушка, без предупреждения на
    // уходе (удалять сущность из-за пустого кода нечего).
    noCode?: string
    entity: string          // винительный падеж для предупреждения: «удалите изделие»
    fields: ReactNode       // содержимое `.props` (пары dt/dd) — зона полей шапки
    meta?: ReactNode
    extra?: ReactNode       // органичное дополнение стека (§13.1): панель бюджета проекта
    tabs: FormTab[]
    error?: string | null
    locked: boolean         // форма read-only (фиксация ИЛИ закрытый замок формы)
  }) {
  const [tab, setTab] = useState(0)
  useEffect(() => { setTab(0) }, [id])
  // Набор табов у формы подвижен (у покупного изделия нет состава) — держим индекс
  // в границах, чтобы после сужения набора панель не осталась пустой.
  const active = tabs[Math.min(tab, tabs.length - 1)]

  // Мягкое предупреждение при уходе с формы с пустым/пробельным кодом (§13.5):
  // схему не ужесточаем (`code` остаётся nullable), обязательность держится
  // подталкиванием. Ругаемся ровно на уходе — пока форма открыта, пустой титул
  // и так давит. Удалённую сущность не поминаем: `gone` ставится кликом по корзине
  // (после него форма либо исчезнет, либо пользователь останется — и тогда одно
  // предупреждение будет пропущено; менее навязчиво, чем ложная ругань).
  const codeRef = useRef(code); codeRef.current = noCode ? code || noCode : code
  const entityRef = useRef(entity); entityRef.current = entity
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => {
      if (!gone.current && !codeRef.current.trim())
        void tell({ title: 'Код оставлять пустым нельзя',
          lines: [`Задайте поле «Код» или удалите ${entityRef.current}.`] })
    }
  }, [id])

  const onDelete = cmd.onDelete && (() => { gone.current = true; cmd.onDelete!() })

  // Теснота списка (волна 25, Ф3): ступень лестницы ролей — по замеру, на смену таба,
  // сущности и замка (в правке у строк появляются поля и команды).
  const list = useRef<HTMLDivElement>(null)
  useFit(list, `${active?.key}:${id}:${locked}`)

  return (
    <div className={locked ? 'form-locked' : ''}>
      <div className="fs-title">{code || (noCode && <span className="no-code">{noCode}</span>)}</div>

      {/* Высоту шапки задают ПОЛЯ. Колонка команд — один флекс-столбец во всю высоту:
          верхние команды идут построчно с полями, нижняя (корзина/«Скачать») прижата
          к низу и встаёт вровень с последним полем (§13.3). */}
      <div className="panel fs-head">
        <dl className="props">{fields}</dl>
        <FormCommands {...cmd}>
          <FormCornerCommand {...cmd} onDelete={onDelete} />
        </FormCommands>
      </div>
      {error && <div className="fh-error">ошибка: {error}</div>}

      {/* Дополнение стека той же карточной раскладкой (§13.1) — панель бюджета проекта
          или интеграл контрагента: не список (табом быть не может) и не поле шапки. */}
      {extra}

      {/* Мета — оглавление табов, поэтому прижата к ним, а не к шапке (см. шапку файла). */}
      {meta && <div className="fs-meta">{meta}</div>}

      {/* Табы и тело — одна карточка: полоса табов вверху панели (§13.7). Пустой набор
          табов = панели НЕТ вовсе (волна 22): «рисуем всегда, даже один» относится к
          форме, у которой список есть, а форма синхронизации до загрузки файлов не
          показывает ничего — сверять нечего. Пустая полоса с пустым телом была бы
          обещанием содержимого, которого нет. */}
      {tabs.length > 0 &&
        <div className="panel fs-body">
          <div className="fs-tabs">
            {tabs.map((t, i) => (
              <button key={t.key} className={'fh-ctl fs-tab' + (t === active ? ' on' : '')}
                title={t.glyphAlert ? `${t.label} · ${t.glyphAlert.message}` : t.label}
                onClick={() => setTab(i)}>
                <span className={`ci ci-${t.icon}${t.glyphAlert
                  ? ' ' + TAB_GLYPH_TONE[t.glyphAlert.tone] : ''}`} aria-hidden="true" />
                <span className="lbl">{t.label}</span>
              </button>
            ))}
          </div>
          <div className="fs-list" ref={list}>{active?.content}</div>
        </div>}
    </div>
  )
}
