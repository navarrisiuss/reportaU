import { useState } from 'react'

export type Verificacion = { reporte_id: string; integro: boolean; problemas: string[] }

type Resumen = {
  verificado_en: string
  reportes: number
  eventos: number
  integros: number
  alterados: Verificacion[]
}

export function IntegridadBadge({ v }: { v: Verificacion | undefined }) {
  if (!v) return null
  return v.integro ? (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ring-1 bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300 dark:ring-emerald-800">
      ✓ ÍNTEGRO
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ring-1 bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-900/30 dark:text-rose-300 dark:ring-rose-800">
      ✗ ALTERADO
    </span>
  )
}

export function ProblemasIntegridad({ v }: { v: Verificacion | undefined }) {
  if (!v || v.integro) return null
  return (
    <ul className="mt-2 space-y-1 rounded-lg bg-rose-50 dark:bg-rose-900/20 ring-1 ring-rose-200 dark:ring-rose-800 p-2.5 text-[11px] text-rose-700 dark:text-rose-300">
      {v.problemas.map(p => <li key={p}>• {p}</li>)}
    </ul>
  )
}

// Panel de verificación global: cruza todos los reportes de PostgreSQL con su traza en MongoDB.
export function PanelIntegridad() {
  const [resumen, setResumen] = useState<Resumen | null>(null)
  const [cargando, setCargando] = useState(false)
  const [error, setError] = useState('')

  async function verificar() {
    setCargando(true)
    setError('')
    try {
      const res = await fetch('/api/integridad')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setResumen(await res.json())
    } catch (e) {
      setError(`No se pudo verificar: ${(e as Error).message}`)
    } finally {
      setCargando(false)
    }
  }

  const ok = resumen && resumen.alterados.length === 0
  return (
    <div className="bg-white dark:bg-gray-800/80 rounded-2xl shadow-sm ring-1 ring-gray-200 dark:ring-gray-700/60 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-gray-900 dark:text-white">Verificación de integridad</h2>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
            Recalcula el SHA-256 de cada evento y compara PostgreSQL con la traza de auditoría en MongoDB.
          </p>
        </div>
        <button
          type="button"
          onClick={verificar}
          disabled={cargando}
          className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-sm font-semibold transition"
        >
          {cargando ? 'Verificando…' : 'Verificar integridad'}
        </button>
      </div>

      {error && <p className="mt-3 text-sm text-rose-600 dark:text-rose-400">{error}</p>}

      {resumen && (
        <div className="mt-4 space-y-3">
          <div className={`rounded-xl p-3 text-sm font-semibold ring-1 ${ok
            ? 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-300 dark:ring-emerald-800'
            : 'bg-rose-50 text-rose-800 ring-rose-200 dark:bg-rose-900/20 dark:text-rose-300 dark:ring-rose-800'}`}>
            {ok ? '✓ Sin alteraciones' : `✗ ${resumen.alterados.length} registro(s) alterado(s)`}
            <span className="font-normal opacity-80">
              {' '}· {resumen.reportes} reportes y {resumen.eventos} eventos revisados · {new Date(resumen.verificado_en).toLocaleTimeString('es-CL')}
            </span>
          </div>
          {resumen.alterados.map(v => (
            <div key={v.reporte_id} className="rounded-xl ring-1 ring-gray-200 dark:ring-gray-700 p-3">
              <div className="flex items-center gap-2">
                <IntegridadBadge v={v} />
                <span className="font-mono text-xs text-gray-600 dark:text-gray-300">{v.reporte_id}</span>
              </div>
              <ProblemasIntegridad v={v} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
