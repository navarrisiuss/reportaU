// Operaciones compartidas por los escenarios de k6.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

export const BASE = __ENV.BASE_URL || 'http://lb-edge:8080';
const CATEGORIAS = ['INFRAESTRUCTURA', 'DOCENTE', 'ADMINISTRATIVO', 'SERVICIOS', 'OTRO'];
const JSON_H = { 'Content-Type': 'application/json' };

// Reportes confirmados al cliente con 201: se comparan después contra PostgreSQL
// para verificar que no se perdió ninguno (RPO).
export const confirmados = new Counter('reportes_confirmados');

const azar = (lista) => lista[Math.floor(Math.random() * lista.length)];

export function crearReporte() {
  const r = http.post(
    `${BASE}/api/reportes`,
    JSON.stringify({
      categoria: azar(CATEGORIAS),
      titulo: `k6 VU${__VU} it${__ITER}`,
      descripcion: 'Reporte generado por k6 para las pruebas de carga y caos.',
      anonimo: true,
    }),
    { headers: JSON_H, tags: { op: 'crear' } },
  );
  if (check(r, { 'crear: 201': (x) => x.status === 201 })) {
    confirmados.add(1);
    return r.json('id');
  }
  return null;
}

export function listar() {
  const r = http.get(`${BASE}/api/reportes?categoria=${azar(CATEGORIAS)}`, { tags: { op: 'listar' } });
  check(r, { 'listar: 200': (x) => x.status === 200 });
}

export function historial(id) {
  const r = http.get(`${BASE}/api/reportes/${id}/auditoria`, { tags: { op: 'historial' } });
  check(r, { 'historial: 200': (x) => x.status === 200 });
}

export function cambiarEstado(id) {
  const r = http.patch(`${BASE}/api/reportes/${id}/estado`, JSON.stringify({ estado: 'EN_REVISION' }), {
    headers: JSON_H,
    tags: { op: 'cambiar_estado' },
  });
  check(r, { 'cambiar estado: 200': (x) => x.status === 200 });
}

// Resumen en consola + JSON completo en pruebas/resultados/<nombre>-<fecha>.json
export function resumen(nombre) {
  return (data) => {
    const m = data.metrics;
    const v = (metrica, campo) => (m[metrica] ? m[metrica].values[campo] : 0);
    const segundos = data.state.testRunDurationMs / 1000;
    const linea = [
      `Escenario ${nombre} (${segundos.toFixed(0)} s)`,
      `  TPS promedio:          ${v('http_reqs', 'rate').toFixed(1)}`,
      `  Latencia p95 / p99:    ${v('http_req_duration', 'p(95)').toFixed(0)} ms / ${v('http_req_duration', 'p(99)').toFixed(0)} ms`,
      `  Tasa de error:         ${(v('http_req_failed', 'rate') * 100).toFixed(2)} %`,
      `  Reportes confirmados:  ${v('reportes_confirmados', 'count')}`,
      '',
    ].join('\n');
    const fecha = new Date().toISOString().replace(/[:.]/g, '-');
    return {
      stdout: linea,
      [`/resultados/${nombre}-${fecha}.json`]: JSON.stringify(data, null, 2),
    };
  };
}
