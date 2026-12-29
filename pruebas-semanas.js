// Pruebas del plan por semanas (duración, series/reps/objetivo por semana, indicaciones de la
// semana y del día), la intensidad por serie (RIR), las sensaciones del día, sacar indicaciones
// y el cobro que ve el alumno (link de pago y alias).
// Uso (con el servidor levantado como indica pruebas.js):
//   TURSO_URL="file:test.db" node pruebas-semanas.js
// Toca la base directo para pasar la cuenta al plan completo y para simular el paso del tiempo.

const { createClient } = require('@libsql/client');

const B = process.env.BASE || 'http://localhost:3210/api';
const db = createClient({ url: process.env.TURSO_URL || 'file:test.db' });
let ok = 0, fail = 0;
const check = (n, c, x = '') => {
  if (c) { ok++; console.log('  OK  ' + n); }
  else { fail++; console.log('FALLA ' + n + (x ? ' -> ' + x : '')); }
};
async function call(p, { method = 'GET', body, token, ip } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (ip) h['X-Forwarded-For'] = ip;
  const r = await fetch(B + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
// Las fechas como las cuenta el servidor (hora de Buenos Aires).
const hoyBA = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
const dias = (f, n) => new Date(Date.parse(f + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

(async () => {
const s = Date.now().toString(36);
const reg = async n => (await call('/registro', { method: 'POST', ip: '10.9.' + n + '.1',
  body: { email: `sem${n}${s}@x.com`, password: 'clave12345', nombre: 'Profe Semanas ' + n } })).data.token;
const pt = await reg(1), otro = await reg(2);
check('se crean las cuentas de prueba', !!pt && !!otro);
await db.execute({ sql: "UPDATE cuentas SET plan = 'activo' WHERE email IN (?, ?)", args: [`sem1${s}@x.com`, `sem2${s}@x.com`] });
await call('/ejemplos', { method: 'DELETE', token: pt });

const sent = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Sentadilla ' + s, grupo: 'Piernas' } })).data;
const movi = (await call('/ejercicios', { method: 'POST', token: pt,
  body: { nombre: 'Movilidad de cadera ' + s, grupo: 'Movilidad', video_url: 'https://youtu.be/abc' } })).data;
const al = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Lola Semanas', cuestionario: false } })).data;
const rut = (await call('/clientes/' + al.id + '/rutinas', { method: 'POST', token: pt,
  body: { nombre: 'Fuerza', dias: [{ nombre: 'Día A' }, { nombre: 'Día B' }] } })).data;
const [diaA, diaB] = rut.dias;
const iS = (await call('/dias/' + diaA.id + '/items', { method: 'POST', token: pt,
  body: { ejercicio_id: sent.id, series: '3', reps: '8' } })).data;
const iM = (await call('/dias/' + diaA.id + '/items', { method: 'POST', token: pt,
  body: { ejercicio_id: movi.id, series: '1', reps: '10' } })).data;
check('se arma la rutina', !!iS.id && !!iM.id && !!al.token);
const alumno = (q = '') => call('/alumno/' + al.token + q);
const itemDe = (r, id) => r.rutina.dias.flatMap(d => d.items).find(x => x.id === id);

console.log('\n== DURACION DE LA RUTINA ==');
let a = (await alumno()).data;
check('sin duración, la rutina no es un programa', a.programa === null);
check('sin duración, sigue las semanas del plan', a.semanas_totales >= 4 && a.semana_en_curso === 1);
check('más de 24 semanas se rechaza', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: 30 } })).status === 400);
check('semanas con decimales se rechazan', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: 4.5 } })).status === 400);
check('semanas que no son número se rechazan', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: 'doce' } })).status === 400);
check('otra cuenta no puede cambiarle la duración', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: otro, body: { semanas: 6 } })).status === 404);
check('se le pone 12 semanas', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: 12 } })).status === 200);
let r = (await call('/rutinas/' + rut.id, { token: pt })).data;
check('guarda la duración', r.semanas === 12);
check('la semana 1 arranca con el plan del alumno', r.arranque === al.inicio, r.arranque + ' vs ' + al.inicio);
check('cambiar solo la duración conserva el nombre', r.nombre === 'Fuerza');
a = (await alumno()).data;
check('el alumno ve un programa de 12 semanas', a.programa && a.programa.semanas === 12 && a.semanas_totales === 12);
let pts = (await call('/clientes/' + al.id + '/semana', { token: pt })).data;
check('el entrenador ve las 12 semanas', pts.semanas_totales === 12 && pts.programa.semanas === 12);
check('arranque inválido se rechaza', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { arranque: '2026-02-31' } })).status === 400);
const arranque = dias(hoyBA(), -21);
await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { arranque } });
a = (await alumno()).data;
check('con el arranque hace 3 semanas, va por la semana 4', a.semana_en_curso === 4 && a.semana === 4, a.semana_en_curso);
// Se renueva el plan mensual: el ciclo del plan arranca hoy, pero el programa sigue.
await db.execute({ sql: 'UPDATE clientes SET inicio = ? WHERE id = ?', args: [hoyBA(), al.id] });
a = (await alumno()).data;
check('renovar el plan no corta el programa', a.semana_en_curso === 4);
check('nombre vacío se sigue rechazando', (await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { nombre: ' ' } })).status === 400);

console.log('\n== SERIES, REPS Y OBJETIVO POR SEMANA ==');
const plan = (sem, body, token = pt, item = iS.id) => call('/items/' + item + '/semana/' + sem, { method: 'PUT', token, body });
check('semana 0 se rechaza', (await plan(0, { series: '4' })).status === 400);
check('semana 99 se rechaza', (await plan(99, { series: '4' })).status === 400);
check('series muy largas se rechazan', (await plan(5, { series: 'x'.repeat(11) })).status === 400);
check('reps muy largas se rechazan', (await plan(5, { reps: 'x'.repeat(16) })).status === 400);
check('objetivo muy largo se rechaza', (await plan(5, { objetivo: 'x'.repeat(501) })).status === 400);
check('otra cuenta no puede planificar', (await plan(5, { series: '4' }, otro)).status === 404);
let x = await plan(5, { series: '4', reps: '6-8', objetivo: '  probar hacer con 80kg 3x8!  ' });
check('se guarda la semana 5', x.status === 200 && x.data.series === '4' && x.data.reps === '6-8' && x.data.objetivo === 'probar hacer con 80kg 3x8!');
a = (await alumno('?semana=5')).data;
let it = itemDe(a, iS.id);
check('el alumno ve las series y reps de la semana 5', it.series === '4' && it.reps === '6-8' && it.cambia_semana === true);
check('y lo de la rutina queda como base', it.series_base === '3' && it.reps_base === '8');
check('y el objetivo del profe', a.notas.some(n => n.item_id === iS.id && n.texto === 'probar hacer con 80kg 3x8!'));
a = (await alumno('?semana=4')).data;
it = itemDe(a, iS.id);
check('otra semana sigue con lo de la rutina', it.series === '3' && it.reps === '8' && !it.cambia_semana);
check('el objetivo es solo de su semana', !a.notas.some(n => n.item_id === iS.id));
await plan(5, { reps: '5' });
a = (await alumno('?semana=5')).data;
it = itemDe(a, iS.id);
check('cambiar solo las reps conserva las series', it.series === '4' && it.reps === '5');
check('y conserva el objetivo', a.notas.some(n => n.item_id === iS.id));
pts = (await call('/clientes/' + al.id + '/semana?semana=5', { token: pt })).data;
check('el entrenador ve la semana 5 cambiada', itemDe(pts, iS.id).series === '4' && pts.notas.length === 1);
check('copiar una semana a sí misma se rechaza',
  (await call('/rutinas/' + rut.id + '/plan/copiar', { method: 'POST', token: pt, body: { de: 5, a: 5 } })).status === 400);
check('otra cuenta no puede copiar semanas',
  (await call('/rutinas/' + rut.id + '/plan/copiar', { method: 'POST', token: otro, body: { de: 5, a: 6 } })).status === 404);
x = await call('/rutinas/' + rut.id + '/plan/copiar', { method: 'POST', token: pt, body: { de: 5, a: 6 } });
check('se copia la semana 5 a la 6', x.status === 200 && x.data.copiados === 1);
a = (await alumno('?semana=6')).data;
check('la 6 tiene las series y reps de la 5', itemDe(a, iS.id).series === '4' && itemDe(a, iS.id).reps === '5');
check('pero no el objetivo', !a.notas.length);
await plan(6, { series: '', reps: '' });
a = (await alumno('?semana=6')).data;
check('vaciar series y reps vuelve a lo de la rutina', itemDe(a, iS.id).series === '3' && !itemDe(a, iS.id).cambia_semana);
await plan(2, { series: '3', reps: '10', objetivo: 'técnica' });
await plan(3, { objetivo: 'mirá el video', series: '9' }, pt, iM.id);

console.log('\n== VISTA GENERAL ==');
check('otra cuenta no ve el plan', (await call('/rutinas/' + rut.id + '/plan', { token: otro })).status === 404);
let g = (await call('/rutinas/' + rut.id + '/plan', { token: pt })).data;
check('la vista general tiene las 12 semanas', g.semanas_totales === 12 && g.programa === true && g.semana_en_curso === 4);
check('con las series y reps de cada semana', g.plan.some(p => p.item_id === iS.id && p.semana === 5 && p.series === '4')
  && g.plan.some(p => p.item_id === iS.id && p.semana === 2 && p.reps === '10'));
check('y los objetivos', g.objetivos.some(o => o.semana === 5) && g.objetivos.some(o => o.semana === 2 && o.texto === 'técnica'));

console.log('\n== INDICACIONES DE LA SEMANA Y DEL DIA ==');
const ind = (sem, body, token = pt) => call('/rutinas/' + rut.id + '/indicacion/' + sem, { method: 'PUT', token, body });
check('indicación muy larga se rechaza', (await ind(4, { texto: 'x'.repeat(1001) })).status === 400);
check('otra cuenta no puede dejar indicaciones', (await ind(4, { texto: 'hola' }, otro)).status === 404);
check('un día de otra rutina se rechaza', (await ind(4, { dia_id: 'noexiste', texto: 'hola' })).status === 404);
check('se guarda la indicación de la semana', (await ind(4, { texto: 'Semana de descarga' })).status === 200);
check('se guarda la del día', (await ind(4, { dia_id: diaA.id, texto: 'Hoy priorizá la técnica' })).status === 200);
await ind(4, { dia_id: diaB.id, texto: 'Día B tranqui' });
a = (await alumno()).data;
check('el alumno ve la de la semana', a.indicaciones_semana.some(i => i.dia_id === '' && i.texto === 'Semana de descarga'));
check('y la de cada día', a.indicaciones_semana.some(i => i.dia_id === diaA.id) && a.indicaciones_semana.some(i => i.dia_id === diaB.id));
check('otra semana no las tiene', !(await alumno('?semana=5')).data.indicaciones_semana.length);
await ind(4, { dia_id: diaB.id, texto: '  ' });
a = (await alumno()).data;
check('vaciarla la borra', !a.indicaciones_semana.some(i => i.dia_id === diaB.id) && a.indicaciones_semana.length === 2);
pts = (await call('/clientes/' + al.id + '/semana', { token: pt })).data;
check('el entrenador las ve en la semana 4', pts.semana === 4 && pts.indicaciones.length === 2);
g = (await call('/rutinas/' + rut.id + '/plan', { token: pt })).data;
check('y en la vista general', g.indicaciones.length === 2);

console.log('\n== INTENSIDAD (RIR) POR SERIE ==');
const serie = body => call('/alumno/' + al.token + '/series', { method: 'POST', body: Object.assign({ item_id: iS.id }, body) });
check('un RIR que no está en la lista se rechaza', (await serie({ numero: 1, kg: 80, reps: 6, rir: '5' })).status === 400);
x = await serie({ numero: 1, kg: 80, reps: 6, rir: '2-1' });
check('se anota la serie con RIR', x.status === 200 && x.data.series.some(z => z.numero === 1 && z.rir === '2-1'));
check('queda en la semana del programa', x.data.series.every(z => z.semana === 4));
x = await serie({ numero: 1, kg: 80, reps: 7, rir: '0-F' });
check('corregirla cambia el RIR', x.data.series.filter(z => z.item_id === iS.id).length === 1 && x.data.series[0].rir === '0-F' && x.data.series[0].reps === 7);
x = await serie({ numero: 2, kg: '82,5', reps: 6 });
check('el RIR es opcional', x.status === 200 && x.data.series.find(z => z.numero === 2).rir === null);
const ficha = (await call('/clientes/' + al.id, { token: pt })).data;
check('el entrenador ve el RIR en los registros',
  ficha.registros[0].dias[0].ejercicios[0].series.some(z => z.rir === '0-F'));
// Lo de la semana pasada, para "la última vez".
const pasada = dias(hoyBA(), -7);
for (const [n, kg, reps, rir] of [[1, 75, 6, '2-1'], [2, 75, 6, '2-1'], [3, 75, 6, '2-1']])
  await db.execute({ sql: `INSERT INTO series_log (id, cuenta_id, cliente_id, ejercicio_id, fecha, kg, reps, rutina_id, dia_id,
                             item_id, semana, numero, creado, rir) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: ['ult' + n + s, ficha.cuenta_id, al.id, sent.id, pasada, kg, reps, rut.id, diaA.id, iS.id, 3, n, pasada + 'T10:00:00Z', rir] });
a = (await alumno()).data;
let u = a.ultima_vez[iS.id];
check('el alumno ve la última vez con el RIR', u && u.fecha === pasada && u.series.length === 3 && u.series.every(z => z.rir === '2-1'));
check('también mirando una semana que viene', (await alumno('?semana=5')).data.ultima_vez[iS.id] !== undefined);
pts = (await call('/clientes/' + al.id + '/semana?semana=5', { token: pt })).data;
check('el entrenador ve la última vez al planificar la semana 5',
  pts.ultima_vez[iS.id] && pts.ultima_vez[iS.id].fecha === hoyBA() && pts.ultima_vez[iS.id].series.some(z => z.rir === '0-F'));

console.log('\n== SENSACIONES DEL DIA ==');
const ses = body => call('/alumno/' + al.token + '/sesion', { method: 'POST', body: Object.assign({ dia_id: diaA.id }, body) });
check('una sensación que no está en la lista se rechaza', (await ses({ sensacion: 'genial' })).status === 400);
x = await ses({ sensacion: 'costo' });
check('se guarda la sensación del día', x.status === 200 && x.data.sesiones.some(z => z.dia_id === diaA.id && z.sensacion === 'costo'));
x = await ses({ esfuerzo: 8, nota: 'pesado' });
let sd = x.data.sesiones.find(z => z.dia_id === diaA.id);
check('cerrar con el esfuerzo no borra la sensación', sd.sensacion === 'costo' && sd.esfuerzo === 8 && sd.nota === 'pesado');
x = await ses({ sensacion: 'vida' });
sd = x.data.sesiones.find(z => z.dia_id === diaA.id);
check('cambiar la sensación no borra el esfuerzo', sd.sensacion === 'vida' && sd.esfuerzo === 8);
check('sigue habiendo una sola sesión por día', x.data.sesiones.filter(z => z.dia_id === diaA.id).length === 1);
check('queda en la semana del programa', sd.semana === 4);
const hoyPt = (await call('/hoy', { token: pt })).data;
check('el entrenador la ve en Hoy', hoyPt.sesiones.some(z => z.sensacion === 'vida'));
check('y en la ficha', (await call('/clientes/' + al.id, { token: pt })).data.sesiones.some(z => z.sensacion === 'vida'));

console.log('\n== MOVILIDAD ==');
a = (await alumno()).data;
check('el ejercicio de movilidad llega con su grupo y su video',
  itemDe(a, iM.id).grupo === 'Movilidad' && itemDe(a, iM.id).video_url === 'https://youtu.be/abc');

console.log('\n== SACAR Y BORRAR INDICACIONES ==');
const i1 = (await call('/clientes/' + al.id + '/indicaciones', { method: 'POST', token: pt, body: { texto: 'Tomá agua' } })).data;
const i2 = (await call('/clientes/' + al.id + '/indicaciones', { method: 'POST', token: pt, body: { texto: 'Dormí 8 horas' } })).data;
check('el alumno ve la última', (await alumno()).data.indicacion.id === i2.id);
check('otra cuenta no puede sacarla', (await call('/indicaciones/' + i2.id + '/quitar', { method: 'POST', token: otro })).status === 404);
check('se saca', (await call('/indicaciones/' + i2.id + '/quitar', { method: 'POST', token: pt })).status === 200);
check('el alumno ya no ve ninguna (no vuelve la anterior)', (await alumno()).data.indicacion === null);
check('la ficha tampoco la muestra', (await call('/clientes/' + al.id, { token: pt })).data.indicacion === null);
let hist = (await call('/clientes/' + al.id + '/indicaciones', { token: pt })).data;
check('queda en el historial como sacada', hist.some(h => h.id === i2.id && h.quitada) && hist.some(h => h.id === i1.id));
const i3 = (await call('/clientes/' + al.id + '/indicaciones', { method: 'POST', token: pt, body: { texto: 'Nueva' } })).data;
check('una nueva se vuelve a ver', (await alumno()).data.indicacion.id === i3.id);
await call('/indicaciones/' + i1.id, { method: 'DELETE', token: otro });
check('otra cuenta no puede borrarla', (await call('/clientes/' + al.id + '/indicaciones', { token: pt })).data.some(h => h.id === i1.id));
await call('/indicaciones/' + i1.id, { method: 'DELETE', token: pt });
check('borrarla la saca del historial', !(await call('/clientes/' + al.id + '/indicaciones', { token: pt })).data.some(h => h.id === i1.id));

console.log('\n== COPIAS ==');
const al2 = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Copia Semanas', cuestionario: false } })).data;
const dup = (await call('/rutinas/' + rut.id + '/duplicar', { method: 'POST', token: pt, body: { cliente_id: al2.id } })).data;
check('duplicar copia la duración y arranca hoy', dup.semanas === 12 && dup.arranque === hoyBA());
const dupS = dup.dias[0].items.find(z => z.ejercicio_id === sent.id);
const cuantas = async id => Number((await db.execute({ sql: 'SELECT COUNT(*) AS n FROM plan_semanas WHERE item_id = ?', args: [id] })).rows[0].n);
check('y el plan semana por semana', await cuantas(dupS.id) === 2);
const pl = (await call('/rutinas/' + rut.id + '/plantilla', { method: 'POST', token: pt, body: { nombre: 'Prog 12' } })).data;
check('la plantilla guarda la duración', pl.semanas === 12);
const deP = (await call('/plantillas/' + pl.id + '/usar', { method: 'POST', token: pt, body: { cliente_id: al2.id } })).data;
check('usarla crea un programa de 12 semanas con su plan', deP.semanas === 12 &&
  await cuantas(deP.dias[0].items.find(z => z.ejercicio_id === sent.id).id) === 2);
await call('/items/' + dupS.id, { method: 'DELETE', token: pt });
check('borrar el ejercicio borra su plan', await cuantas(dupS.id) === 0);
await call('/rutinas/' + deP.id, { method: 'DELETE', token: pt });
check('borrar la rutina borra su plan', await cuantas(deP.dias[0].items.find(z => z.ejercicio_id === sent.id).id) === 0);

console.log('\n== VOLVER AL PLAN MENSUAL ==');
await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: null } });
r = (await call('/rutinas/' + rut.id, { token: pt })).data;
check('sin duración se borra el arranque', r.semanas === null && r.arranque === null);
a = (await alumno()).data;
check('vuelve a contar las semanas del plan', a.programa === null && a.semana_en_curso === 1);
await call('/rutinas/' + rut.id, { method: 'PATCH', token: pt, body: { semanas: 6 } });
check('volver a ponerle duración arranca con el plan', (await call('/rutinas/' + rut.id, { token: pt })).data.arranque === hoyBA());

console.log('\n== COBRO ==');
let c = (await call('/cobro', { token: pt })).data;
check('sin configurar, no hay link ni alias', c.link === null && c.alias === null);
check('sin configurar, el alumno no ve formas de pago', (await alumno()).data.cobro === null);
check('un link que no es link se rechaza', (await call('/cobro', { method: 'PUT', token: pt, body: { link: 'javascript:alert(1)' } })).status === 400);
check('un alias muy corto se rechaza', (await call('/cobro', { method: 'PUT', token: pt, body: { alias: 'ab' } })).status === 400);
check('un alias con espacios se rechaza', (await call('/cobro', { method: 'PUT', token: pt, body: { alias: 'mi alias mp' } })).status === 400);
c = (await call('/cobro', { method: 'PUT', token: pt, body: { link: 'https://mpago.li/28Jn4iz', alias: 'mtizon.mp' } })).data;
check('se guardan el link y el alias', c.link === 'https://mpago.li/28Jn4iz' && c.alias === 'mtizon.mp');
const al3 = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Nuevo Sin Pagar' } })).data;
let a3 = (await call('/alumno/' + al3.token)).data;
check('el alumno nuevo ve las formas de pago', a3.cobro && a3.cobro.link === 'https://mpago.li/28Jn4iz' && a3.cobro.alias === 'mtizon.mp');
// Hasta que el profe le registra el primer pago, el cartel sale siempre; después, solo a 3 días o vencido.
check('un alumno nuevo sin pagos ve el cartel de primer pago', a3.primer_pago === true && a3.aviso_pago === true && a3.dias_para_vencer > 3);
check('aunque tenga el cuestionario pendiente', a3.cuestionario.estado === 'pendiente');
await call('/clientes/' + al3.id + '/pagos', { method: 'POST', token: pt, body: { monto: 20000, medio: 'mercadopago' } });
a3 = (await call('/alumno/' + al3.token)).data;
check('cuando el profe registra el pago, el cartel se va', a3.primer_pago === false && a3.aviso_pago === false && a3.dias_para_vencer > 3, a3.dias_para_vencer);
await db.execute({ sql: 'UPDATE clientes SET vence = ? WHERE id = ?', args: [dias(hoyBA(), 2), al3.id] });
a3 = (await call('/alumno/' + al3.token)).data;
check('a 2 días de vencer vuelve, con las formas de pago', a3.aviso_pago === true && a3.primer_pago === false && !!a3.cobro.alias);
const v5 = dias(hoyBA(), -5);
await db.execute({ sql: 'UPDATE clientes SET vence = ?, dia_cobro = ? WHERE id = ?', args: [v5, Number(v5.slice(8)), al3.id] });
check('vencido también lo ve', (await call('/alumno/' + al3.token)).data.aviso_pago === true);
await call('/clientes/' + al3.id + '/pagos', { method: 'POST', token: pt, body: { monto: 20000, medio: 'mercadopago' } });
a3 = (await call('/alumno/' + al3.token)).data;
check('cuando paga y se renueva, el cartel se va', a3.aviso_pago === false && a3.dias_para_vencer > 3, a3.dias_para_vencer);
const alOtro = (await call('/clientes', { method: 'POST', token: otro, body: { nombre: 'De Otro', cuestionario: false } })).data;
check('los alumnos de otro profe no ven este cobro', (await call('/alumno/' + alOtro.token)).data.cobro === null);
c = (await call('/cobro', { method: 'PUT', token: pt, body: { link: '', alias: '' } })).data;
check('se puede borrar', c.link === null && c.alias === null && (await alumno()).data.cobro === null);

console.log('\n== FILA DE SEMANAS DEL ALUMNO ==');
const alF = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Navega Semanas', cuestionario: false } })).data;
const rF = (await call('/clientes/' + alF.id + '/rutinas', { method: 'POST', token: pt,
  body: { nombre: 'Seis', dias: [{ nombre: 'Día 1' }, { nombre: 'Día 2' }, { nombre: 'Vacío' }] } })).data;
const itF = [];
for (const dd of rF.dias.slice(0, 2)) itF.push((await call('/dias/' + dd.id + '/items', { method: 'POST', token: pt,
  body: { ejercicio_id: sent.id, series: '3', reps: '8' } })).data);
await call('/rutinas/' + rF.id, { method: 'PATCH', token: pt, body: { semanas: 6, arranque: hoyBA() } });
const vF = async (q = '') => (await call('/alumno/' + alF.token + q)).data;
let nF = await vF();
check('ve las 6 semanas, sin nada hecho', nF.semanas.length === 6 && nF.semanas.every(x => x.hechos === 0 && !x.algo));
check('un día sin ejercicios no cuenta para completarla', nF.semanas[0].dias === 2);
for (const dd of rF.dias.slice(0, 2)) await call('/alumno/' + alF.token + '/sesion', { method: 'POST', body: { dia_id: dd.id } });
nF = await vF();
check('con los dos días hechos, la semana 1 está completa', nF.semanas[0].hechos === 2 && nF.semanas[1].hechos === 0);
await call('/rutinas/' + rF.id, { method: 'PATCH', token: pt, body: { arranque: dias(hoyBA(), -7) } });
await db.execute({ sql: 'UPDATE sesiones SET fecha = ?, semana = 1 WHERE cliente_id = ?', args: [dias(hoyBA(), -7), alF.id] });
await call('/alumno/' + alF.token + '/series', { method: 'POST', body: { item_id: itF[0].id, numero: 1, kg: 50, reps: 8 } });
nF = await vF();
check('la semana pasada sigue completa y en la 2 ya anotó algo', nF.semana_en_curso === 2 &&
  nF.semanas[0].hechos === 2 && nF.semanas[1].hechos === 0 && nF.semanas[1].algo);
nF = await vF('?semana=1');
check('puede volver a la completada', nF.semana === 1 && nF.sesiones.length === 2);
nF = await vF('?semana=6');
check('puede adelantarse a la última, con sus ejercicios', nF.semana === 6 && nF.rutina.dias[0].items.length === 1 && !nF.series.length);
for (const falta of [1, 0]) {
  await db.execute({ sql: 'UPDATE clientes SET vence = ? WHERE id = ?', args: [dias(hoyBA(), falta), alF.id] });
  nF = await vF();
  check('a ' + falta + ' días de vencer recibe lo que usa la ventana de cuota', nF.dias_para_vencer === falta && nF.vence === dias(hoyBA(), falta));
}

console.log(`\n===== ${ok} pruebas OK, ${fail} fallas =====`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
