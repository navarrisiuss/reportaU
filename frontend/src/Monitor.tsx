import { useEffect, useState } from 'react'

type Servidor = { backend: string; servidor: string; estado: string; peticiones: number; activas: number }
type Contenedor = { nombre: string; servicio: string; estado: string; salud: string | null }
type Estado = {
  generado_en: string
  contenedores: Contenedor[]
  balanceadores: Record<string, Servidor[] | null>
  postgres: { nodo: string; rol: string; estado: string; lag: number | null }[]
  mongo: Record<string, { nodo: string; rol: string }[]>
  shards: Record<string, number>
  gateway: { nodo: string; circuitos: Record<string, string> }
}
type EventoContenedor = {
  evento_id: string
  hash: string
  registrado_en: string
  integro?: boolean
  payload: { contenedor: string; servicio: string; evento: string; detalle: string }
}

type Salud = 'UP' | 'DOWN' | 'DEGRADED'

// HAProxy: "UP", "DOWN", "UP 1/3" (fallando checks, aún en el pool), "DOWN 1/2" (recuperándose), "MAINT"...
function saludServidor(estado: string): Salud {
  if (estado === 'UP') return 'UP'
  if (estado.startsWith('UP ')) return 'DEGRADED'
  return 'DOWN'
}

const SALUD_CLS: Record<Salud, string> = {
  UP: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300 dark:ring-emerald-800',
  DEGRADED: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:ring-amber-800',
  DOWN: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-900/30 dark:text-rose-300 dark:ring-rose-800',
}

const EVENTO_CLS: Record<string, string> = {
  die: SALUD_CLS.DOWN,
  kill: SALUD_CLS.DOWN,
  oom: SALUD_CLS.DOWN,
  stop: SALUD_CLS.DOWN,
  unhealthy: SALUD_CLS.DEGRADED,
  healthy: SALUD_CLS.UP,
  start: SALUD_CLS.UP,
  restart: SALUD_CLS.UP,
  failover: 'bg-blue-50 text-blue-700 ring-blue-200 dark:bg-blue-900/30 dark:text-blue-300 dark:ring-blue-800',
}

const GRUPOS = [
  { titulo: 'Gateway', lb: 'lb-edge', backend: 'gateways', algoritmo: 'Round Robin', barra: 'bg-blue-500' },
  { titulo: 'Reportes', lb: 'lb-interno', backend: 'reportes', algoritmo: 'Least Connections', barra: 'bg-emerald-500' },
  { titulo: 'Auditoría', lb: 'lb-interno', backend: 'auditoria', algoritmo: 'Round Robin', barra: 'bg-violet-500' },
]

const tarjeta = 'bg-white dark:bg-gray-800/80 rounded-2xl shadow-sm ring-1 ring-gray-200 dark:ring-gray-700/60'

function Chip({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wide ring-1 ${cls}`}>{children}</span>
}

function hora(iso: string) {
  return new Date(iso).toLocaleTimeString('es-CL')
}

export function Monitor() {
  const [estado, setEstado] = useState<Estado | null>(null)
  const [eventos, setEventos] = useState<EventoContenedor[]>([])
  const [error, setError] = useState('')
  const [actualizado, setActualizado] = useState<Date | null>(null)

  useEffect(() => {
    let vivo = true
    async function cargar() {
      try {
        const [e, ev] = await Promise.all([fetch('/api/estado'), fetch('/api/auditoria/contenedores?limite=100')])
        if (!vivo) return
        if (e.ok) { setEstado(await e.json()); setError('') } else setError(`Monitor no disponible (HTTP ${e.status})`)
        if (ev.ok) setEventos(await ev.json())
        setActualizado(new Date())
      } catch {
        if (vivo) setError('No se pudo contactar al gateway')
      }
    }
    cargar()
    const t = setInterval(cargar, 3000) // ponytail: polling cada 3 s; SSE/WebSocket si hiciera falta menos latencia
    return () => { vivo = false; clearInterval(t) }
  }, [])

  if (!estado) {
    return <div className={`${tarjeta} p-10 text-center text-sm text-gray-500`}>{error || 'Cargando estado del sistema…'}</div>
  }

  const contenedor = (n: string) => estado.contenedores.find(c => c.nombre === n)
  const grupos = GRUPOS.map(g => {
    const servidores = (estado.balanceadores[g.lb] ?? []).filter(s => s.backend === g.backend)
    const total = servidores.reduce((a, s) => a + s.peticiones, 0) || 1
    return { ...g, servidores, total, sanos: servidores.filter(s => saludServidor(s.estado) === 'UP').length }
  })
  const replicas = grupos.reduce((a, g) => a + g.servidores.length, 0)
  const activas = grupos.reduce((a, g) => a + g.sanos, 0)
  const lider = estado.postgres.find(m => m.rol === 'leader')
  const sinPrimario = Object.entries(estado.mongo).filter(([, ms]) => !ms.some(m => m.rol === 'PRIMARIO')).map(([rs]) => rs)
  const caido = grupos.some(g => g.sanos === 0) || !lider || sinPrimario.length > 0 || Object.values(estado.balanceadores).some(v => v === null)
  const global = caido ? 'CAÍDO' : activas < replicas ? 'DEGRADADO' : 'OPERATIVO'
  const colorGlobal = { OPERATIVO: 'text-emerald-600 dark:text-emerald-400', DEGRADADO: 'text-amber-500', 'CAÍDO': 'text-rose-600 dark:text-rose-400' }[global]
  const ultimoFailover = eventos.find(e => e.payload.evento === 'failover')
  const haceUnaHora = (actualizado?.getTime() ?? 0) - 3600_000
  const recientes = eventos.filter(e => new Date(e.registrado_en).getTime() > haceUnaHora)
  const etcdSanos = ['etcd-1', 'etcd-2', 'etcd-3'].filter(n => contenedor(n)?.salud === 'healthy').length
  const totalShards = Object.values(estado.shards).reduce((a, b) => a + b, 0) || 1

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span className={`w-2 h-2 rounded-full ${error ? 'bg-rose-500' : 'bg-emerald-500 animate-pulse'}`} />
        {error || `En vivo · actualización cada 3 s · ${actualizado?.toLocaleTimeString('es-CL')} · atendido por ${estado.gateway.nodo}`}
      </div>

      {/* Resumen */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Resumen titulo="Estado global" valor={<span className={colorGlobal}>{global}</span>}
          detalle={caido ? [sinPrimario.length && `sin primario: ${sinPrimario.join(', ')}`, !lider && 'PostgreSQL sin líder'].filter(Boolean).join(' · ') || 'un servicio sin réplicas sanas' : `${replicas - activas} réplica(s) fuera del pool`} />
        <Resumen titulo="Réplicas de aplicación" valor={<>{activas} <span className="text-sm font-medium text-gray-400">/ {replicas} activas</span></>}
          detalle={grupos.map(g => `${g.backend} ${g.sanos}/${g.servidores.length}`).join(' · ')} />
        <Resumen titulo="Último failover" valor={<span className="text-blue-600 dark:text-blue-400 text-lg">{ultimoFailover ? `${ultimoFailover.payload.contenedor} → primario` : '—'}</span>}
          detalle={ultimoFailover ? `${ultimoFailover.payload.servicio} · ${hora(ultimoFailover.registrado_en)}` : 'sin failovers registrados'} />
        <Resumen titulo="Eventos de contenedor" valor={<>{recientes.length} <span className="text-sm font-medium text-gray-400">última hora</span></>}
          detalle={`${recientes.filter(e => e.payload.evento === 'die').length} caídas · ${recientes.filter(e => e.payload.evento === 'start').length} inicios · ${recientes.filter(e => e.payload.evento === 'failover').length} failovers`} />
      </div>

      {/* Réplicas */}
      <section className={tarjeta}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 border-b border-gray-100 dark:border-gray-700/60">
          <h2 className="font-bold text-gray-900 dark:text-white">Réplicas de aplicación</h2>
          <span className="text-xs text-gray-500 dark:text-gray-400">
            Health check /health por los balanceadores · % = peticiones atendidas · circuitos ({estado.gateway.nodo}):{' '}
            {Object.entries(estado.gateway.circuitos).map(([c, e]) => (
              <span key={c} className={e === 'CERRADO' ? '' : 'font-bold text-rose-600'}>{c} {e} </span>
            ))}
          </span>
        </div>
        <div className="grid md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-gray-100 dark:divide-gray-700/60">
          {grupos.map(g => (
            <div key={g.backend} className="p-5 space-y-3">
              <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">{g.titulo} <span className="font-normal text-gray-400">· {g.algoritmo}</span></p>
              {estado.balanceadores[g.lb] === null && <p className="text-xs text-rose-600">{g.lb} no responde</p>}
              {g.servidores.map(s => {
                const salud = saludServidor(s.estado)
                const pct = (s.peticiones / g.total) * 100
                return (
                  <div key={s.servidor} className={`rounded-xl ring-1 p-3 ${salud === 'DOWN' ? 'ring-rose-200 bg-rose-50/60 dark:ring-rose-800 dark:bg-rose-900/10' : 'ring-gray-200 dark:ring-gray-700'}`}>
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-sm font-semibold text-gray-800 dark:text-gray-100">{s.servidor}</span>
                      <Chip cls={SALUD_CLS[salud]}>● {salud}</Chip>
                    </div>
                    {salud === 'DOWN' ? (
                      <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1.5">Fuera del pool · {s.estado} · contenedor {contenedor(s.servidor)?.estado ?? '?'}</p>
                    ) : (
                      <div className="flex items-center gap-2 mt-2">
                        <div className="flex-1 h-1.5 rounded-full bg-gray-100 dark:bg-gray-700 overflow-hidden">
                          <div className={`h-full ${g.barra}`} style={{ width: `${pct}%` }} />
                        </div>
                        <span className="text-[11px] text-gray-500 tabular-nums">{pct.toFixed(0)}% · {s.activas} act.</span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </section>

      {/* Clústeres */}
      <div className="grid lg:grid-cols-2 gap-6">
        <section className={`${tarjeta} p-5 space-y-3`}>
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-gray-900 dark:text-white">Clúster PostgreSQL <span className="font-normal text-sm text-gray-400">· Patroni</span></h2>
            {ultimoFailover?.payload.servicio === 'postgres' && <Chip cls={SALUD_CLS.DEGRADED}>FAILOVER {hora(ultimoFailover.registrado_en)}</Chip>}
          </div>
          {['pg-1', 'pg-2'].map(n => {
            const m = estado.postgres.find(x => x.nodo === n)
            const rol = m?.rol === 'leader' ? 'PRIMARIO' : m ? 'RÉPLICA' : 'CAÍDO'
            const cls = rol === 'PRIMARIO' ? 'ring-blue-300 bg-blue-50/60 dark:ring-blue-700 dark:bg-blue-900/20' : rol === 'CAÍDO' ? 'ring-rose-200 bg-rose-50/60 dark:ring-rose-800 dark:bg-rose-900/10' : 'ring-gray-200 dark:ring-gray-700'
            return (
              <div key={n} className={`rounded-xl ring-1 p-3 flex items-center justify-between ${cls}`}>
                <div>
                  <p className="font-mono text-sm font-semibold text-gray-800 dark:text-gray-100">{n}</p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">{m ? `${m.estado}${m.lag != null ? ` · lag ${m.lag} B` : ''}` : `contenedor ${contenedor(n)?.estado ?? '?'}`}</p>
                </div>
                <Chip cls={rol === 'PRIMARIO' ? EVENTO_CLS.failover : rol === 'CAÍDO' ? SALUD_CLS.DOWN : SALUD_CLS.UP}>{rol}</Chip>
              </div>
            )
          })}
          <p className="text-xs text-gray-500 dark:text-gray-400 flex justify-between">
            <span>etcd: <b className={etcdSanos >= 2 ? 'text-emerald-600' : 'text-rose-600'}>{etcdSanos}/3 sanos</b> · {etcdSanos >= 2 ? 'quórum OK' : 'SIN QUÓRUM'}</span>
            <span>Particiones LIST(categoria): 5</span>
          </p>
        </section>

        <section className={`${tarjeta} p-5 space-y-3`}>
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-gray-900 dark:text-white">Clúster MongoDB <span className="font-normal text-sm text-gray-400">· sharding</span></h2>
            <span className="text-xs space-x-2">
              {['mongos-1', 'mongos-2'].map(n => {
                const ok = contenedor(n)?.salud === 'healthy'
                return <span key={n} className={ok ? 'text-emerald-600' : 'text-rose-600'}>{n} <b>{ok ? 'UP' : 'DOWN'}</b></span>
              })}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {Object.entries(estado.mongo).map(([rs, miembros]) => (
              <div key={rs} className="rounded-xl ring-1 ring-gray-200 dark:ring-gray-700 p-2.5">
                <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300 mb-1.5">
                  {rs === 'cfgrs' ? 'config RS' : rs}
                  {estado.shards[rs] != null && <span className="font-normal text-gray-400"> · {((estado.shards[rs] / totalShards) * 100).toFixed(0)}% docs</span>}
                </p>
                {miembros.map(m => (
                  <div key={m.nodo} className="flex justify-between text-[11px] font-mono">
                    <span className="text-gray-700 dark:text-gray-200">{m.nodo}</span>
                    <span className={m.rol === 'PRIMARIO' ? 'text-blue-600 font-bold' : m.rol === 'CAÍDO' ? 'text-rose-600 font-bold' : 'text-gray-400'}>{m.rol.toLowerCase()}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">Shard key {'{ _id: "hashed" }'} · elección automática de primario en cada replica set</p>
        </section>
      </div>

      {/* Todos los contenedores */}
      <section className={`${tarjeta} p-5`}>
        <h2 className="font-bold text-gray-900 dark:text-white mb-3">Contenedores <span className="font-normal text-sm text-gray-400">· {estado.contenedores.filter(c => c.estado === 'running').length}/{estado.contenedores.length} en ejecución</span></h2>
        <div className="flex flex-wrap gap-1.5">
          {estado.contenedores.map(c => {
            const color = c.estado !== 'running' ? (c.nombre === 'mongo-init' ? 'bg-gray-400' : 'bg-rose-500') : c.salud === 'unhealthy' ? 'bg-amber-400' : c.salud === 'starting' ? 'bg-sky-400' : 'bg-emerald-500'
            return (
              <span key={c.nombre} title={`${c.estado}${c.salud ? ` · ${c.salud}` : ''}`} className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-gray-50 dark:bg-gray-700/50 ring-1 ring-gray-200 dark:ring-gray-700 text-[11px] font-mono text-gray-700 dark:text-gray-200">
                <span className={`w-2 h-2 rounded-full ${color}`} />{c.nombre}
              </span>
            )
          })}
        </div>
      </section>

      {/* Eventos */}
      <section className={tarjeta}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 border-b border-gray-100 dark:border-gray-700/60">
          <h2 className="font-bold text-gray-900 dark:text-white">Eventos de contenedores <span className="font-normal text-sm text-gray-400">· auditoría EVENTO_CONTENEDOR en vivo</span></h2>
          <span className="text-xs font-mono text-gray-400">GET /api/auditoria/contenedores</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-[10px] uppercase tracking-wider text-gray-400 text-left">
              <tr>{['Hora', 'Contenedor', 'Evento', 'Detalle', 'Hash SHA-256'].map(h => <th key={h} className="px-6 py-2 font-semibold">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700/60">
              {eventos.slice(0, 30).map(e => (
                <tr key={e.evento_id}>
                  <td className="px-6 py-2 font-mono text-gray-500 tabular-nums">{hora(e.registrado_en)}</td>
                  <td className="px-6 py-2 font-mono font-semibold text-gray-800 dark:text-gray-100">{e.payload.contenedor}</td>
                  <td className="px-6 py-2"><Chip cls={EVENTO_CLS[e.payload.evento] ?? SALUD_CLS.DEGRADED}>{e.payload.evento.toUpperCase()}</Chip></td>
                  <td className="px-6 py-2 text-gray-600 dark:text-gray-300">{e.payload.detalle}</td>
                  <td className={`px-6 py-2 font-mono ${e.integro === false ? 'text-rose-600' : 'text-gray-400'}`}>
                    {e.hash.slice(0, 14)}…{e.hash.slice(-4)}{e.integro === false && ' ✗'}
                  </td>
                </tr>
              ))}
              {eventos.length === 0 && <tr><td colSpan={5} className="px-6 py-6 text-center text-gray-400">Sin eventos registrados</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

function Resumen({ titulo, valor, detalle }: { titulo: string; valor: React.ReactNode; detalle: string }) {
  return (
    <div className={`${tarjeta} p-4`}>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">{titulo}</p>
      <p className="text-2xl font-black mt-1 text-gray-900 dark:text-white">{valor}</p>
      <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">{detalle}</p>
    </div>
  )
}
