// Línea base y carga de fondo para E1 (caídas) y E2 (red):
// 20 usuarios virtuales constantes (rampa de 30 s), 3 lecturas por cada escritura.
//   docker compose run --rm k6 run /scripts/base.js
//   VUS=20 DURACION=4m30s ...
import { sleep } from 'k6';
import { crearReporte, listar, resumen } from './comun.js';

const VUS = Number(__ENV.VUS || 20);

export const options = {
  scenarios: {
    base: {
      executor: 'ramping-vus',
      stages: [
        { duration: '30s', target: VUS },
        { duration: __ENV.DURACION || '4m30s', target: VUS },
      ],
    },
  },
  summaryTrendStats: ['avg', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  crearReporte();
  for (let i = 0; i < 3; i++) listar();
  sleep(0.5);
}

export const handleSummary = resumen(__ENV.NOMBRE || 'base');
