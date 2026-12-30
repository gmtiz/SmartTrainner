// Pruebas del entrenamiento que cruza la medianoche: hasta las 4:00 se puede terminar lo que
// se empezó el día anterior, aunque a las 00:00 haya cambiado la semana.
// Uso:  node pruebas-medianoche.js
// NO usa el servidor de las otras pruebas: levanta uno propio (puerto 3219, base temporal) con
// el reloj cambiado. Este mismo archivo se precarga en ese servidor para mover la hora.

const fs = require('fs'), os = require('os'), path = require('path');

if (process.env.ST_RELOJ) {
  // Dentro del servidor de prueba: Date arranca en la hora escrita en el archivo ST_RELOJ.
  const Real = Date;
  const ahoraFalso = () => Real.parse(fs.readFileSync(process.env.ST_RELOJ, 'utf8'));
  global.Date = class extends Real {
    constructor(...a) { if (a.length) super(...a); else super(ahoraFalso()); }
    static now() { return ahoraFalso(); }
  };
} else (async () => {
const { spawn } = require('child_process');
const { createClient } = require('@libsql/client');
const PUERTO = 3219, B = 'http://localhost:' + PUERTO + '/api';
const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'st-medianoche-'));
const reloj = path.join(carpeta, 'reloj.txt');
const url = 'file:' + path.join(carpeta, 'test.db').replace(/\\/g, '/');
// Hora de Buenos Aires (UTC-3).
const son = (fecha, hora) => fs.writeFileSync(reloj, fecha + 'T' + hora + ':00-03:00');
const LUN = '2027-01-04', SAB = '2027-01-09', DOM = '2027-01-10', LUN2 = '2027-01-11', MAR2 = '2027-01-12', MIE2 = '2027-01-13';

let ok = 0, fail = 0;
const check = (n, c, x = '') => {
  if (c) { ok++; console.log('  OK  ' + n); }
  else { fail++; console.log('FALLA ' + n + (x !== '' ? ' -> ' + JSON.stringify(x) : '')); }
};
son(LUN, '10:00');
const servidor = spawn(process.execPath, ['-r', __filename, 'server.js'], { cwd: __dirname,
  env: { ...process.env, ST_RELOJ: reloj, TURSO_URL: url, PORT: String(PUERTO), ZONA_HORARIA: '',
         JWT_SECRET: 'clave-de-prueba-solo-para-medianoche-123', NODE_ENV: 'test' }, stdio: ['ignore', 'ignore', 'inherit'] });
const db = createClient({ url });
try {
  let arriba = false;
  for (let i = 0; i < 120 && !arriba; i++) {
    arriba = await fetch(B + '/salud').then(r => r.ok).catch(() => false);
    if (!arriba) await new Promise(r => setTimeout(r, 500));
  }
  if (!arriba) throw new Error('El servidor de prueba no arrancó.');

  async function call(p, { method = 'GET', body, token, sigue } = {}) {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    if (sigue) h['X-Sigue'] = String(sigue);
    const r = await fetch(B + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  }
  const pt = (await call('/registro', { method: 'POST',
    body: { email: 'medianoche@x.com', password: 'clave12345', nombre: 'Profe Noche' } })).data.token;
  await db.execute("UPDATE cuentas SET plan = 'activo'");
  const ej = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Prensa nocturna', grupo: 'Piernas' } })).data;

  // Un alumno con dos días y un ejercicio de 3 series en cada uno. Las semanas arrancan el lunes 4.
  async function alumno(nombre, semanas = 4) {
    const a = (await call('/clientes', { method: 'POST', token: pt, body: { nombre, inicio: LUN, cuestionario: false } })).data;
    const r = (await call('/clientes/' + a.id + '/rutinas', { method: 'POST', token: pt,
      body: { nombre: 'Noche', dias: [{ nombre: 'Día 1' }, { nombre: 'Día 2' }] } })).data;
    const items = [];
    for (const d of r.dias) items.push((await call('/dias/' + d.id + '/items', { method: 'POST', token: pt,
      body: { ejercicio_id: ej.id, series: '3', reps: '10' } })).data.id);
    if (semanas) await call('/rutinas/' + r.id, { method: 'PATCH', token: pt, body: { semanas, arranque: LUN } });
    const base = '/alumno/' + a.token;
    return { id: a.id, dias: r.dias.map(d => d.id), items,
      ver: (q = '', sigue) => call(base + q, { sigue }).then(x => x.data),
      serie: (i, numero, extra = {}) => call(base + '/series', { method: 'POST', body: { item_id: items[i], numero, kg: 50, reps: 10, ...extra } }),
      borrar: (id, semana) => call(base + '/series/' + id + '?semana=' + semana, { method: 'DELETE' }),
      obs: (i, texto, semana) => call(base + '/observacion', { method: 'POST', body: { item_id: items[i], texto, semana } }),
      cerrar: (i, extra = {}) => call(base + '/sesion', { method: 'POST', body: { dia_id: r.dias[i].id, esfuerzo: 7, ...extra } }),
      filas: async t => (await db.execute({ sql: `SELECT * FROM ${t} WHERE cliente_id = ? ORDER BY fecha, creado`, args: [a.id] })).rows };
  }
  const todas = (f, semana, fecha) => f.length > 0 && f.every(x => Number(x.semana) === semana && x.fecha === fecha);

  for (const [titulo, semanas] of [['PROGRAMA POR SEMANAS', 4], ['PLAN MENSUAL SIN DURACION', null]]) {
    console.log('\n== CAMBIA LA SEMANA A LAS 00:00: ' + titulo + ' ==');
    son(LUN, '10:00');
    const a = await alumno('Cruza ' + titulo, semanas);
    son(DOM, '23:30');
    let v = await a.ver();
    check('el domingo 23:30 va por la semana 1, sin margen', v.semana === 1 && v.semana_activa === 1 && v.margen === null, v.margen);
    await a.serie(0, 1, { semana: 1 });
    await a.obs(0, 'vengo bien', 1);
    son(LUN2, '00:10');
    v = await a.ver();
    check('00:10: sigue en la semana 1', v.semana === 1 && v.semana_activa === 1 && v.semana_en_curso === 2, v.semana);
    check('avisa hasta cuándo', v.margen && v.margen.anterior === 1 && v.margen.nueva === 2 && v.margen.hasta === '4:00', v.margen);
    check('no pierde lo que ya anotó', v.series.length === 1 && v.fechas_dia[a.dias[0]] === DOM);
    let r = await a.serie(0, 2, { semana: 1 });
    check('anota la serie 2 y ve las dos', r.status === 200 && r.data.series.length === 2, r);
    r = await a.serie(0, 3);
    check('un celular con la versión vieja (sin semana) también sigue en la 1', r.status === 200 && r.data.series.length === 3, r);
    r = await a.serie(0, 1, { semana: 1, kg: 55 });
    check('corregir la serie 1 no la duplica', r.data.series.length === 3 && r.data.series.some(x => Number(x.kg) === 55), r);
    check('el tope de series sigue valiendo', (await a.serie(0, 4, { semana: 1 })).status === 400);
    await a.obs(0, 'terminé fundido', 1);
    r = await a.cerrar(0, { semana: 1 });
    check('cierra el día y lo ve cerrado', r.status === 200 && r.data.sesiones.length === 1, r);
    check('las series quedan en la semana 1 con fecha del domingo', todas(await a.filas('series_log'), 1, DOM));
    check('el cierre también', todas(await a.filas('sesiones'), 1, DOM));
    const obs = await a.filas('observaciones');
    check('la observación se corrige, no se duplica', obs.length === 1 && obs[0].texto === 'terminé fundido' && todas(obs, 1, DOM), obs);
    v = await a.ver();
    check('con el día cerrado, pasa a la semana 2 limpia', v.semana === 2 && !v.series.length && !v.sesiones.length, v.semana);
    check('puede volver a la 1 y anotar (hasta las 4)', (await a.ver('?semana=1')).semana_activa === 1);
    r = await a.serie(0, 1, { semana: 2 });
    check('puede arrancar la semana 2 en la madrugada', r.status === 200 && r.data.series.length === 1 &&
      r.data.series[0].fecha === LUN2 && Number(r.data.series[0].semana) === 2, r);
    check('en la semana 3 no se anota', (await a.serie(0, 1, { semana: 3 })).status === 409);
    son(LUN2, '03:59');
    check('3:59 todavía puede', (await a.serie(1, 1, { semana: 1 })).status === 200);
    son(LUN2, '04:00');
    r = await a.serie(1, 2, { semana: 1 });
    check('4:00 la semana 1 se cierra', r.status === 409 && r.data.semana_cerrada === true, r);
    check('ni cerrar el día, ni observar', (await a.cerrar(1, { semana: 1 })).status === 409 && (await a.obs(1, 'x', 1)).status === 409);
    const deLa1 = (await a.filas('series_log')).find(x => Number(x.semana) === 1);
    check('ni borrar una serie', (await a.borrar(deLa1.id, 1)).status === 409);
    v = await a.ver('?semana=1');
    check('se puede mirar, pero la activa es la 2', v.semana === 1 && v.semana_activa === 2 && v.margen === null);
    check('y a las 4:00 no quedó nada de más', (await a.filas('series_log')).length === 5);
  }

  console.log('\n== EMPEZO ANTES DE LAS 00:00 SIN ANOTAR NADA ==');
  son(LUN, '10:00');
  const b = await alumno('Sin anotar');
  son(LUN2, '00:05');
  check('sin nada anotado, abre en la semana 2', (await b.ver()).semana === 2);
  check('si el celular tiene el entrenamiento abierto, sigue en la 1', (await b.ver('', 1)).semana === 1);
  check('una semana inventada en X-Sigue no cuenta', (await b.ver('', 7)).semana === 2);
  await b.serie(0, 1, { semana: 1 });
  check('la primera serie, ya de madrugada, va a la semana 1 del domingo', todas(await b.filas('series_log'), 1, DOM));
  check('semana inválida: 400', (await b.serie(0, 2, { semana: 'uno' })).status === 400);
  son(LUN2, '10:00');
  check('X-Sigue no abre la semana vieja de día', (await b.ver('', 1)).semana === 2);

  console.log('\n== CRUZA LA MEDIANOCHE EN LA MISMA SEMANA ==');
  son(LUN, '10:00');
  const c = await alumno('Misma semana');
  son(MAR2, '23:50');
  await c.serie(0, 1, { semana: 2 });
  son(MIE2, '00:20');
  let v = await c.ver();
  check('no hay cartel: la semana no cambió', v.margen === null && v.semana === 2);
  check('el día que empezó sigue con fecha de ayer', v.fechas_dia[c.dias[0]] === MAR2 && !v.fechas_dia[c.dias[1]], v.fechas_dia);
  await c.serie(0, 2, { semana: 2 });
  await c.serie(0, 1, { semana: 2, kg: 60 });
  await c.cerrar(0, { semana: 2 });
  let f = await c.filas('series_log');
  check('todo queda en un solo día y sin duplicar', f.length === 2 && todas(f, 2, MAR2) && todas(await c.filas('sesiones'), 2, MAR2), f);
  await c.serie(1, 1, { semana: 2 });
  f = await c.filas('series_log');
  check('otro día de la rutina, empezado después de las 00:00, va con fecha de hoy', f.some(x => x.item_id === c.items[1] && x.fecha === MIE2));

  console.log('\n== LO QUE NO CAMBIA ==');
  son(LUN, '10:00');
  const d = await alumno('Arranca hoy');
  await db.execute({ sql: 'UPDATE rutinas SET arranque = ? WHERE cliente_id = ?', args: [LUN2, d.id] });
  son(LUN2, '00:30');
  v = await d.ver();
  check('si el programa arranca hoy no hay semana anterior', v.margen === null && v.semana === 1);
  await d.serie(0, 1, { semana: 1 });
  check('y anota con fecha de hoy', todas(await d.filas('series_log'), 1, LUN2));
  check('el resto de la app sigue con el día real', v.hoy === LUN2);
  son(SAB, '15:00');
  const e = await alumno('De dia');
  await e.serie(0, 1);
  check('de día, todo como siempre', todas(await e.filas('series_log'), 1, SAB));
} catch (e) { console.error(e); fail++; }
finally {
  db.close();
  servidor.kill();
  await new Promise(r => servidor.exitCode !== null || servidor.signalCode ? r() : servidor.once('exit', r));
  try { fs.rmSync(carpeta, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* queda en la carpeta temporal */ }
}
console.log(`\n===== ${ok} pruebas OK, ${fail} fallas =====`);
process.exit(fail ? 1 : 0);
})();
