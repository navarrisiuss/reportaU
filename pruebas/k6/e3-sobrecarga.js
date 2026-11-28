// E3 · Sobrecarga de transacciones: solo escrituras concurrentes, sin pausa entre
// iteraciones, para saturar pools de conexiones y la replicación.
// Rampa de 1 min hasta 50 VUs, luego 100 y 150, 2 min por etapa.
import { crearReporte, resumen } from './comun.js';

export const options = {
  scenarios: {
    sobrecarga: {
      executor: 'ramping-vus',
      stages: [
        { duration: '1m', target: 50 },
        { duration: '2m', target: 50 },
        { duration: '20s', target: 100 },
        { duration: '2m', target: 100 },
        { duration: '20s', target: 150 },
        { duration: '2m', target: 150 },
      ],
    },
  },
  summaryTrendStats: ['avg', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  crearReporte();
}

export const handleSummary = resumen('e3-sobrecarga');
