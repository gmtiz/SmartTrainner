// Pruebas de lo pasado: semanas y días terminados cerrados, el permiso del profe para
// completarlos, y que corregir una serie de otro día no la duplique.
// Uso:  node pruebas-pasado.js
// Levanta su propio servidor (puerto 3218, base temporal) con el reloj cambiado, igual que
// pruebas-medianoche.js, que es el archivo que se precarga para mover la hora.

const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const { createClient } = require('@libsql/client');
const PUERTO = 3218, B = 'http://localhost:' + PUERTO + '/api';
const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pasado-'));
const reloj = path.join(carpeta, 'reloj.txt');
const url = 'file:' + path.join(carpeta, 'test.db').replace(/\\/g, '/');
const son = (fecha, hora = '18:00') => fs.writeFileSync(reloj, fecha + 'T' + hora + ':00-03:00');
// Semana 1: del lunes 4 al domingo 10. Semana 2: del 11 al 17. Semana 3: desde el 18.
const dia = n => '2027-01-' + String(n).padStart(2, '0');

let ok = 0, fail = 0;
const check = (n, c, x = '') => {
  if (c) { ok++; console.log('  OK  ' + n); }
  else { fail++; console.log('FALLA ' + n + (x !== '' ? ' -> ' + JSON.stringify(x) : '')); }
};
(async () => {
son(dia(4));
const servidor = spawn(process.execPath, ['-r', path.join(__dirname, 'pruebas-medianoche.js'), 'server.js'], { cwd: __dirname,
  env: { ...process.env, ST_RELOJ: reloj, TURSO_URL: url, PORT: String(PUERTO), ZONA_HORARIA: '',
         JWT_SECRET: 'clave-de-prueba-solo-para-lo-pasado-12345', NODE_ENV: 'test' }, stdio: ['ignore', 'ignore', 'inherit'] });
const db = createClient({ url });
try {
  let arriba = false;
  for (let i = 0; i < 120 && !arriba; i++) {
    arriba = await fetch(B + '/salud').then(r => r.ok).catch(() => false);
    if (!arriba) await new Promise(r => setTimeout(r, 500));
  }
  if (!arriba) throw new Error('El servidor de prueba no arrancó.');
  async function call(p, { method = 'GET', body, token } = {}) {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const r = await fetch(B + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  }
  const reg = async n => (await call('/registro', { method: 'POST', body: { email: n + '@x.com', password: 'clave12345', nombre: n } })).data.token;
  let pt = await reg('pasado1'), otro = await reg('pasado2');
  // Al saltar de fecha la sesión vence: vuelven a entrar.
  const entrar = async n => (await call('/login', { method: 'POST', body: { email: n + '@x.com', password: 'clave12345' } })).data.token;
  const entrarTodos = async () => { pt = await entrar('pasado1'); otro = await entrar('pasado2'); };
  await db.execute("UPDATE cuentas SET plan = 'activo'");
  const ej = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Prensa pasada', grupo: 'Piernas' } })).data;
  async function alumno(nombre, semanas) {
    const a = (await call('/clientes', { method: 'POST', token: pt, body: { nombre, inicio: dia(4), cuestionario: false } })).data;
    const r = (await call('/clientes/' + a.id + '/rutinas', { method: 'POST', token: pt,
      body: { nombre: 'R', dias: [{ nombre: 'Día 1' }, { nombre: 'Día 2' }] } })).data;
    const items = [];
    for (const d of r.dias) items.push((await call('/dias/' + d.id + '/items', { method: 'POST', token: pt,
      body: { ejercicio_id: ej.id, series: '3', reps: '10' } })).data.id);
    if (semanas) await call('/rutinas/' + r.id, { method: 'PATCH', token: pt, body: { semanas, arranque: dia(4) } });
    const base = '/alumno/' + a.token, P = (p, body) => call(base + p, { method: 'POST', body });
    return { id: a.id, dias: r.dias.map(d => d.id),
      ver: (q = '') => call(base + q).then(x => x.data),
      serie: (i, numero, extra = {}) => P('/series', { item_id: items[i], numero, kg: 50, reps: 10, ...extra }),
      obs: (i, texto, extra = {}) => P('/observacion', { item_id: items[i], texto, ...extra }),
      cerrar: (i, extra = {}) => P('/sesion', { dia_id: r.dias[i].id, ...extra }),
      borrar: (id, q = '') => call(base + '/series/' + id + q, { method: 'DELETE' }),
      permiso: (activa, token = pt) => call('/clientes/' + a.id + '/edicion-pasada', { method: 'PUT', token, body: { activa } }),
      filas: async t => (await db.execute({ sql: `SELECT * FROM ${t} WHERE cliente_id = ? ORDER BY fecha, creado`, args: [a.id] })).rows };
  }

  for (const [titulo, semanas] of [['PROGRAMA POR SEMANAS', 6], ['PLAN MENSUAL SIN DURACION', null]]) {
    console.log('\n== ' + titulo + ': LA SEMANA EN CURSO ==');
    son(dia(4)); await entrarTodos();
    const a = await alumno('Lucas ' + titulo, semanas);
    await a.serie(0, 1); await a.serie(0, 2);
    son(dia(6));
    let r = await a.serie(0, 1, { kg: 60, semana: 1 });
    let f = await a.filas('series_log');
    check('corregir el miércoles una serie del lunes no la duplica', r.status === 200 && f.length === 2 && r.data.series.length === 2, f);
    check('y conserva la fecha del lunes', f.every(x => x.fecha === dia(4)) && f.some(x => Number(x.kg) === 60 && !x.tardia), f);
    check('un día sin terminar se puede seguir otro día', (await a.serie(0, 3)).status === 200);
    check('sin número, va a la que sigue (y el tope vale)', (await a.serie(0, null)).status === 400);
    await a.obs(0, 'bien');
    check('termina el día', (await a.cerrar(0, { esfuerzo: 7 })).status === 200);
    check('el mismo día lo puede corregir', (await a.serie(0, 1, { kg: 61 })).status === 200 && (await a.cerrar(0, { nota: 'ok' })).status === 200);
    son(dia(7));
    let v = await a.ver();
    check('al otro día queda cerrado, y el otro abierto', v.dias_cerrados.length === 1 && v.dias_cerrados[0] === a.dias[0], v.dias_cerrados);
    r = await a.serie(0, 1, { kg: 99, semana: 1 });
    check('no se corrige una serie de un día terminado', r.status === 409 && r.data.dia_cerrado === true, r);
    check('ni se observa, ni se vuelve a cerrar', (await a.obs(0, 'x')).status === 409 && (await a.cerrar(0, { esfuerzo: 1 })).status === 409);
    f = await a.filas('series_log');
    check('ni se borra', (await a.borrar(f[0].id)).status === 409 && (await a.filas('series_log')).length === 3);
    check('el día que falta se puede hacer', (await a.serie(1, 1)).status === 200);

    console.log('\n== ' + titulo + ': SEMANAS PASADAS SIN PERMISO ==');
    son(dia(20)); await entrarTodos();   // semana 3
    v = await a.ver('?semana=1');
    check('la mira, pero sin permiso', v.semana === 1 && v.edicion_pasada === false && v.series.length === 4);
    check('no anota', (await a.serie(1, 2, { semana: 1, fecha: dia(8) })).status === 409);
    const deUna = (await a.filas('series_log')).find(x => x.dia_id === a.dias[1]);
    check('no borra, ni sin decir la semana', (await a.borrar(deUna.id, '?semana=1')).status === 409 && (await a.borrar(deUna.id)).status === 409);

    console.log('\n== ' + titulo + ': CON PERMISO ==');
    check('otra cuenta no puede darlo', (await a.permiso(true, otro)).status === 404 && !(await a.ver()).edicion_pasada);
    check('sin sesión tampoco', (await a.permiso(true, null)).status === 401);
    check('un valor raro se rechaza', (await a.permiso('si')).status === 400);
    r = await a.permiso(true);
    check('el profe lo activa', r.status === 200 && r.data.editar_pasado === dia(20), r);
    check('lo ve en la ficha', (await call('/clientes/' + a.id, { token: pt })).data.editar_pasado === dia(20));
    check('el alumno lo recibe', (await a.ver('?semana=1')).edicion_pasada === true);
    check('la semana activa sigue siendo la 3', (await a.ver('?semana=1')).semana_activa === 3);
    r = await a.serie(1, 2, { semana: 1 });
    check('completa un día que ya tenía algo: toma esa fecha', r.status === 200 && r.data.series.length === 5 &&
      (await a.filas('series_log')).filter(x => x.dia_id === a.dias[1]).every(x => x.fecha === dia(7) && Number(x.semana) === 1), r);
    r = await a.serie(0, 1, { semana: 1, kg: 62 });
    f = (await a.filas('series_log')).filter(x => x.dia_id === a.dias[0]);
    check('corrige un día terminado sin duplicar ni mover la fecha', r.status === 200 && f.length === 3 &&
      f.some(x => Number(x.kg) === 62 && x.tardia && x.fecha === dia(4)), f);
    await a.obs(0, 'bien, corregido', { semana: 1 });
    f = await a.filas('observaciones');
    check('la observación se corrige', f.length === 1 && f[0].texto === 'bien, corregido', f);
    r = await a.serie(0, 1, { semana: 2 });
    check('en un día vacío pide qué día lo hizo', r.status === 400 && /qué día/.test(r.data.error), r);
    check('no acepta una fecha de otra semana', (await a.serie(0, 1, { semana: 2, fecha: dia(10) })).status === 400 &&
      (await a.serie(0, 1, { semana: 2, fecha: dia(18) })).status === 400);
    check('ni una fecha inventada', (await a.serie(0, 1, { semana: 2, fecha: { a: 1 } })).status === 400);
    r = await a.serie(0, 1, { semana: 2, fecha: dia(12) });
    check('con la fecha, anota', r.status === 200 && r.data.series.length === 1 && r.data.series[0].fecha === dia(12), r);
    await a.serie(0, 2, { semana: 2, fecha: dia(15) });
    r = await a.cerrar(0, { semana: 2, sensacion: 'bien' });
    f = (await a.filas('series_log')).filter(x => Number(x.semana) === 2);
    check('todo el día queda con la misma fecha', f.length === 2 && f.every(x => x.fecha === dia(12) && x.tardia) &&
      r.data.sesiones.length === 1 && r.data.sesiones[0].fecha === dia(12), f);
    check('el tope de series vale', (await a.serie(0, 4, { semana: 2 })).status === 400);
    check('borra una de una semana pasada', (await a.borrar(f[1].id, '?semana=2')).status === 200);
    check('una semana futura sigue cerrada', (await a.serie(0, 1, { semana: 4, fecha: dia(26) })).status === 409);
    const pts = (await call('/clientes/' + a.id + '/semana?semana=2', { token: pt })).data;
    check('el profe lo ve marcado como cargado después', pts.series.every(x => x.tardia) && pts.sesiones[0].tardia === 1 && pts.edicion_pasada === dia(20));
    v = await a.ver();
    check('la semana en curso no se ensucia', v.semana === 3 && !v.series.length && v.semanas[1].hechos === 1);
    check('"la última vez" usa la fecha real', Object.values(v.ultima_vez).some(x => x.fecha === dia(12)), v.ultima_vez);
    r = await a.serie(0, 1);
    check('lo de hoy no se marca', !r.data.series[0].tardia && r.data.series[0].fecha === dia(20));

    check('el profe lo apaga', (await a.permiso(false)).data.editar_pasado === null);
    check('y lo pasado vuelve a quedar cerrado', (await a.serie(0, 2, { semana: 2 })).status === 409 && (await a.serie(0, 1, { semana: 1 })).status === 409);
  }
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
