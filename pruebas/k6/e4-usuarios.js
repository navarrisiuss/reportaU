// E4 · Estrés por demanda de usuarios: escalones de 10, 25, 50, 100 y 200 usuarios,
// 3 min cada uno, con la mezcla de un usuario real (listados, historial de auditoría,
// creación y cambio de estado) y 1 s de pausa entre acciones.
// El punto de quiebre es el primer escalón con p95 > 1 s, más de 5 % de errores o TPS
// que deja de crecer (se lee en Grafana, panel por panel, a lo largo del tiempo).
import { sleep } from 'k6';
import { cambiarEstado, crearReporte, historial, listar, resumen } from './comun.js';

const escalones = [10, 25, 50, 100, 200];

export const options = {
  scenarios: {
    usuarios: {
      executor: 'ramping-vus',
      stages: escalones.flatMap((n) => [
        { duration: '15s', target: n },
        { duration: __ENV.ESCALON || '3m', target: n },
      ]),
    },
  },
  summaryTrendStats: ['avg', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  listar();
  sleep(1);
  const id = crearReporte();
  sleep(1);
  if (id) {
    historial(id);
    sleep(1);
    cambiarEstado(id);
  }
  sleep(1);
}

export const handleSummary = resumen('e4-usuarios');
