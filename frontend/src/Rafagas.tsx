import { useRef, useState } from 'react'

const CATEGORIAS = ['INFRAESTRUCTURA', 'DOCENTE', 'ADMINISTRATIVO', 'SERVICIOS', 'OTRO']

type Resultado = {
  hechos: number
  ok: number
  err5xx: number
  otros: number
  latencias: number[]
  porNodo: Record<string, number>
  inicio: number
  ultimo: number // instante de la última respuesta (para no leer el reloj durante el render)
}

const vacio = (): Resultado => ({ hechos: 0, ok: 0, err5xx: 0, otros: 0, latencias: [], porNodo: {}, inicio: 0, ultimo: 0 })

function percentil(valores: number[], p: number) {
  if (!valores.length) return 0
  const orden = [...valores].sort((a, b) => a - b)
  return orden[Math.min(orden.length - 1, Math.floor((p / 100) * orden.length))]
}

const selectCls = 'rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 px-2.5 py-1.5 text-sm text-gray-700 dark:text-gray-200 outline-none focus:ring-2 focus:ring-blue-500'

// Generador de ráfagas controladas: N envíos con C peticiones concurrentes.
export function Rafagas({ onTerminar }: { onTerminar?: () => void }) {
  const [total, setTotal] = useState(50)
  const [concurrencia, setConcurrencia] = useState(10)
  const [r, setR] = useState<Resultado | null>(null)
  const [corriendo, setCorriendo] = useState(false)
  const acc = useRef<Resultado>(vacio())

  async function lanzar() {
    acc.current = { ...vacio(), inicio: performance.now() }
    setR({ ...acc.current })
    setCorriendo(true)
    let siguiente = 0
    const trabajador = async () => {
      while (siguiente < total) {
        const i = siguiente++
        const t0 = performance.now()
        try {
          const res = await fetch('/api/reportes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              categoria: CATEGORIAS[i % CATEGORIAS.length],
              titulo: `Ráfaga #${i + 1}`,
              descripcion: 'Reporte generado por el panel de ráfagas controladas.',
              anonimo: true,
            }),
          })
          const cuerpo = await res.json().catch(() => null)
          const a = acc.current
          a.latencias.push(performance.now() - t0)
          if (res.status === 201) {
            a.ok++
            for (const nodo of Object.values(cuerpo?.nodos ?? {}) as (string | null)[]) {
              if (nodo) a.porNodo[nodo] = (a.porNodo[nodo] ?? 0) + 1
            }
          } else if (res.status >= 500) a.err5xx++
          else a.otros++
        } catch {
          acc.current.err5xx++
        }
        acc.current.hechos++
        acc.current.ultimo = performance.now()
        setR({ ...acc.current })
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrencia, total) }, trabajador))
    setCorriendo(false)
    onTerminar?.()
  }

  const segundos = r && r.ultimo ? (r.ultimo - r.inicio) / 1000 : 0
  const nodos = r ? Object.entries(r.porNodo).sort(([a], [b]) => a.localeCompare(b)) : []
  const grupos = ['gateway', 'reportes', 'auditoria']

  return (
    <div className="bg-white dark:bg-gray-800/80 rounded-2xl shadow-sm ring-1 ring-gray-200 dark:ring-gray-700/60 overflow-hidden">
      <div className="px-6 py-4 border-b border-gray-100 dark:border-gray-700/60">
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Generador de ráfagas</h2>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Envíos concurrentes de reportes para observar el balanceo y la tolerancia a fallos.</p>
      </div>
      <div className="p-6 space-y-5">
        <div className="flex flex-wrap items-end gap-4">
          <label className="text-xs font-semibold text-gray-600 dark:text-gray-300 space-y-1">
            <span className="block">Envíos</span>
            <select value={total} onChange={e => setTotal(Number(e.target.value))} disabled={corriendo} className={selectCls}>
              {[10, 50, 100, 200, 500].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="text-xs font-semibold text-gray-600 dark:text-gray-300 space-y-1">
            <span className="block">Concurrentes</span>
            <select value={concurrencia} onChange={e => setConcurrencia(Number(e.target.value))} disabled={corriendo} className={selectCls}>
              {[1, 5, 10, 20, 50].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <button
            type="button"
            onClick={lanzar}
            disabled={corriendo}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-sm font-semibold transition"
          >
            {corriendo ? 'Enviando…' : 'Lanzar ráfaga'}
          </button>
        </div>

        {r && (
          <>
            <div>
              <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mb-1 tabular-nums">
                <span>{r.hechos} / {total}</span>
                <span>{segundos.toFixed(1)} s</span>
              </div>
              <div className="h-2 rounded-full bg-gray-100 dark:bg-gray-700 overflow-hidden">
                <div className="h-full bg-indigo-500 transition-all" style={{ width: `${(r.hechos / total) * 100}%` }} />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-center">
              <Dato etiqueta="201 creados" valor={r.ok} color="text-emerald-600 dark:text-emerald-400" />
              <Dato etiqueta="Errores 5xx" valor={r.err5xx} color="text-rose-600 dark:text-rose-400" />
              <Dato etiqueta="Otros" valor={r.otros} color="text-gray-600 dark:text-gray-300" />
              <Dato etiqueta="TPS" valor={segundos ? (r.ok / segundos).toFixed(1) : '—'} />
              <Dato etiqueta="Latencia media" valor={`${(r.latencias.reduce((a, b) => a + b, 0) / (r.latencias.length || 1)).toFixed(0)} ms`} />
              <Dato etiqueta="Latencia p95" valor={`${percentil(r.latencias, 95).toFixed(0)} ms`} />
            </div>

            {nodos.length > 0 && (
              <div className="space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">Réplica que atendió cada petición</p>
                {grupos.map(g => (
                  <div key={g} className="flex flex-wrap items-center gap-1.5">
                    {nodos.filter(([n]) => n.startsWith(g)).map(([n, c]) => (
                      <span key={n} className="px-2 py-1 rounded-lg bg-gray-100 dark:bg-gray-700 text-[11px] font-mono text-gray-700 dark:text-gray-200">
                        {n} <b>{c}</b> <span className="opacity-60">({((c / r.ok) * 100).toFixed(0)}%)</span>
                      </span>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function Dato({ etiqueta, valor, color = 'text-gray-800 dark:text-gray-100' }: { etiqueta: string; valor: string | number; color?: string }) {
  return (
    <div className="rounded-xl bg-gray-50 dark:bg-gray-700/40 ring-1 ring-gray-200 dark:ring-gray-700 p-3">
      <div className={`text-xl font-black tabular-nums ${color}`}>{valor}</div>
      <div className="text-[10px] font-medium text-gray-500 dark:text-gray-400">{etiqueta}</div>
    </div>
  )
}
