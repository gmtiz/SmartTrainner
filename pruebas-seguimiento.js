// Pruebas de lo nuevo del seguimiento a distancia:
//   orden de los registros, notas por semana, "la última vez", registro corporal,
//   cuestionario de individualización y documentos (plan nutricional y guía).
// Uso (con el servidor levantado como indica pruebas.js):
//   TURSO_URL="file:test.db" node pruebas-seguimiento.js
// Toca la base directo para pasar la cuenta al plan completo y para cargar series viejas.

const { createClient } = require('@libsql/client');

const B = process.env.BASE || 'http://localhost:3210/api';
const db = createClient({ url: process.env.TURSO_URL || 'file:test.db' });
let ok = 0, fail = 0;
const check = (n, c, x = '') => {
  if (c) { ok++; console.log('  OK  ' + n); }
  else { fail++; console.log('FALLA ' + n + (x ? ' -> ' + x : '')); }
};
async function call(p, { method = 'GET', body, token, ip, raw, headers = {} } = {}) {
  const h = Object.assign({ 'Content-Type': raw ? 'application/pdf' : 'application/json' }, headers);
  if (token) h.Authorization = 'Bearer ' + token;
  if (ip) h['X-Forwarded-For'] = ip;
  const r = await fetch(B + p, { method, headers: h, body: raw || (body ? JSON.stringify(body) : undefined) });
  const tipo = r.headers.get('content-type') || '';
  if (tipo.includes('application/pdf')) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), headers: r.headers };
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dia = n => { const [a, m, d] = hoy.split('-').map(Number); return new Date(Date.UTC(a, m - 1, d) + n * 864e5).toISOString().slice(0, 10); };

(async () => {
const s = Date.now().toString(36);
const reg = async n => (await call('/registro', { method: 'POST', ip: '10.9.' + n + '.1',
  body: { email: `seg${n}${s}@x.com`, password: 'clave12345', nombre: 'Profe Seguimiento ' + n } })).data.token;
const pt = await reg(1), otro = await reg(2);
check('se crean las cuentas de prueba', !!pt && !!otro);
await db.execute({ sql: "UPDATE cuentas SET plan = 'activo' WHERE email IN (?, ?)", args: [`seg1${s}@x.com`, `seg2${s}@x.com`] });
await call('/ejemplos', { method: 'DELETE', token: pt });

const sent = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Sentadilla ' + s } })).data;
const remo = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Remo ' + s } })).data;
// Arrancó hace 8 días: está en la semana 2.
const al = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Juan Pérez', inicio: dia(-8) } })).data;
const rut = (await call('/clientes/' + al.id + '/rutinas', { method: 'POST', token: pt,
  body: { nombre: 'Mes 1', dias: [{ nombre: 'Torso' }] } })).data;
const d1 = rut.dias[0].id;
const iSent = (await call('/dias/' + d1 + '/items', { method: 'POST', token: pt, body: { ejercicio_id: sent.id, series: '3', reps: '10' } })).data;
const iRemo = (await call('/dias/' + d1 + '/items', { method: 'POST', token: pt, body: { ejercicio_id: remo.id, series: '3', reps: '12' } })).data;
const tok = al.token;
const A = (p, o = {}) => call('/alumno/' + tok + p, o);

console.log('\n== ORDEN DE LOS REGISTROS ==');
// Se anota al revés: primero el segundo ejercicio y la serie 2 antes que la 1.
const serie = (item, numero, kg, reps) => A('/series', { method: 'POST', body: { item_id: item, numero, kg, reps } });
await serie(iRemo.id, 2, 32.5, 10); await serie(iRemo.id, 1, 30, 12);
await serie(iSent.id, 3, 60, 8); await serie(iSent.id, 1, 50, 10); await serie(iSent.id, 2, 55, 10);
let ficha = (await call('/clientes/' + al.id, { token: pt })).data;
const diaHoy = ficha.registros[0].dias.find(d => d.fecha === hoy);
check('los ejercicios salen en el orden de la rutina', diaHoy && diaHoy.ejercicios.map(e => e.nombre).join() === `Sentadilla ${s},Remo ${s}`);
check('y las series de la 1 en adelante', diaHoy && diaHoy.ejercicios[0].series.map(x => x.kg).join() === '50,55,60');
const prog = (await call('/clientes/' + al.id + '/progreso', { token: pt })).data;
const pdia = prog[0].dias.find(d => d.fecha === hoy);
check('en el progreso detallado también', pdia && pdia.ejercicios[0].series.map(x => x.numero).join() === '1,2,3' &&
  pdia.ejercicios[1].nombre === 'Remo ' + s);

console.log('\n== LA ÚLTIMA VEZ ==');
// Lo que hizo la semana pasada (se carga directo en la base con fecha vieja).
for (const [n, kg, reps] of [[2, 47.5, 9], [1, 45, 10], [3, 50, 8]])
  await db.execute({ sql: `INSERT INTO series_log (id, cuenta_id, cliente_id, ejercicio_id, fecha, kg, reps, rutina_id, dia_id,
                               item_id, semana, numero, creado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: ['v' + n + s, ficha.cuenta_id, al.id, sent.id, dia(-6), kg, reps, rut.id, d1, iSent.id, 1, n, new Date().toISOString()] });
let va = (await A('')).data;
check('el alumno está en la semana 2', va.semana === 2 && va.semana_en_curso === 2);
const uv = va.ultima_vez[iSent.id];
check('ve lo que hizo la semana pasada en ese ejercicio', uv && uv.fecha === dia(-6) && uv.series.length === 3);
check('ordenado por serie', uv && uv.series.map(x => x.kg).join() === '45,47.5,50');
check('lo de hoy no cuenta como "la última vez"', !va.ultima_vez[iRemo.id]);
// Rutina nueva al renovar: cambian los ítems, pero se encuentra por el ejercicio.
const ren = (await call('/rutinas/' + rut.id + '/duplicar', { method: 'POST', token: pt, body: { cliente_id: al.id } })).data;
va = (await A('')).data;
const nuevoSent = ren.dias[0].items.find(x => x.ejercicio_id === sent.id);
check('en una rutina nueva se busca por el ejercicio', va.rutina.id === ren.id && va.ultima_vez[nuevoSent.id] &&
  va.ultima_vez[nuevoSent.id].fecha === dia(-6));
check('mirando otra semana no se calcula', Object.keys((await A('?semana=1')).data.ultima_vez).length === 0);

console.log('\n== NOTAS POR SEMANA ==');
const it = nuevoSent.id;
const nota = (body, t = pt) => call('/items/' + it + '/nota-semana', { method: 'PUT', token: t, body });
check('semana inválida se rechaza', (await nota({ semana: 0, texto: 'x' })).status === 400);
check('semana con decimales se rechaza', (await nota({ semana: 2.5, texto: 'x' })).status === 400);
check('nota muy larga se rechaza', (await nota({ semana: 3, texto: 'x'.repeat(501) })).status === 400);
check('otra cuenta no puede escribirla', (await nota({ semana: 3, texto: 'hola' }, otro)).status === 404);
check('se guarda una nota para una semana que no llegó', (await nota({ semana: 4, texto: 'Subí a 52,5 kg' })).status === 200);
await nota({ semana: 4, texto: 'Subí a 55 kg si la técnica va bien' });
await nota({ semana: 2, texto: 'Esta semana bajá el descanso' });
va = (await A('?semana=4')).data;
check('el alumno la ve en esa semana, debajo del ejercicio', va.notas.length === 1 && va.notas[0].item_id === it &&
  va.notas[0].texto === 'Subí a 55 kg si la técnica va bien');
check('en su semana ve la de su semana', (await A('')).data.notas.map(n => n.texto).join() === 'Esta semana bajá el descanso');
let sem = (await call('/clientes/' + al.id + '/semana?semana=4', { token: pt })).data;
check('el entrenador ve la semana 4 con su nota', sem.semana === 4 && sem.notas.some(n => n.texto.startsWith('Subí a 55')));
check('y sabe cuál es la semana en curso', sem.semana_en_curso === 2 && sem.semanas_totales >= 4);
sem = (await call('/clientes/' + al.id + '/semana', { token: pt })).data;
check('sin pedir semana abre la que está haciendo', sem.semana === 2 && sem.rutina.id === ren.id && sem.rutinas.length === 2);
check('con lo que hizo la última vez', !!sem.ultima_vez[it]);
const vieja = (await call('/clientes/' + al.id + '/semana?rutina=' + rut.id + '&semana=2', { token: pt })).data;
check('puede mirar una rutina anterior con sus series', vieja.rutina.id === rut.id && vieja.series.length === 5);
await nota({ semana: 4, texto: '' });
check('vaciar la nota la borra', (await A('?semana=4')).data.notas.length === 0);
check('otra cuenta no ve la semana', (await call('/clientes/' + al.id + '/semana', { token: otro })).status === 404);

console.log('\n== REGISTRO CORPORAL ==');
const R = (fecha, body) => A('/registro/' + fecha, { method: 'PUT', body });
check('sin ningún valor se rechaza', (await R(hoy, { nota: 'nada' })).status === 400);
check('peso fuera de rango se rechaza', (await R(hoy, { peso: 1000 })).status === 400);
check('cintura fuera de rango se rechaza', (await R(hoy, { cintura: 20 })).status === 400);
check('cuello fuera de rango se rechaza', (await R(hoy, { cuello: 90 })).status === 400);
check('una fecha futura se rechaza', (await R(dia(1), { peso: 80 })).status === 400);
check('una fecha inválida se rechaza', (await R('2026-02-31', { peso: 80 })).status === 400);
check('nota de más de 140 caracteres se rechaza', (await R(hoy, { peso: 80, nota: 'x'.repeat(141) })).status === 400);
let rr = await R(hoy, { peso: '82,4', cintura: '88,5', cuello: 39 });
check('acepta coma decimal', rr.status === 200 && rr.data.registros.some(x => x.fecha === hoy && x.peso === 82.4 && x.cintura === 88.5));
rr = await R(hoy, { peso: '82.1' });
const deHoy = rr.data.registros.filter(x => x.fecha === hoy);
check('cargar de nuevo el mismo día corrige, no duplica', deHoy.length === 1 && deHoy[0].peso === 82.1);
check('y lo que no se manda queda vacío', deHoy[0].cintura === null);
check('se puede cargar un día anterior', (await R(dia(-3), { peso: 82.9 })).status === 200);
check('aparece como peso de hoy en su pantalla', (await A('')).data.peso_hoy === 82.1);
check('el alumno puede borrar uno', (await A('/registro/' + dia(-3), { method: 'DELETE' })).data.registros.every(x => x.fecha !== dia(-3)));
check('solo cintura también vale', (await R(dia(-2), { cintura: 89 })).status === 200);
check('un día sin peso no rompe el gráfico de peso', (await A('')).data.seguimiento.every(x => x.peso != null));
check('el entrenador lo ve', (await call('/clientes/' + al.id + '/registro', { token: pt })).data.registros.some(x => x.fecha === hoy));
check('otra cuenta no lo ve', (await call('/clientes/' + al.id + '/registro', { token: otro })).status === 404);
check('el endpoint viejo del peso sigue andando', (await A('/seguimiento', { method: 'POST', body: { peso: 81.9 } })).status === 200 &&
  (await A('/registro')).data.registros.filter(x => x.fecha === hoy).length === 1);

// 14 días de datos conocidos para otro alumno: promedio y tendencia se pueden calcular a mano.
const al2 = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Martín López', cuestionario: false } })).data;
const pesos = [84, 83.8, 83.9, 83.6, 83.5, 83.7, 83.4, 83.2, 83.1, 83.3, 82.9, 82.8, 82.7, 82.6];   // de hace 13 días a hoy
for (let i = 0; i < 14; i++) await call('/alumno/' + al2.token + '/registro/' + dia(i - 13), { method: 'PUT', body: { peso: pesos[i] } });
const prom = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const esperado7 = Math.round(prom(pesos.slice(7)) * 10) / 10;
const esperadaTend = Math.round((prom(pesos.slice(7)) - prom(pesos.slice(0, 7))) * 10) / 10;
let lista = (await call('/clientes', { token: pt })).data;
let l2 = lista.find(c => c.id === al2.id);
check('promedio de 7 días correcto', l2.corporal.promedio_7 === esperado7, l2.corporal.promedio_7 + ' vs ' + esperado7);
check('tendencia semanal correcta', l2.corporal.tendencia === esperadaTend, l2.corporal.tendencia + ' vs ' + esperadaTend);
check('último peso de hoy', l2.corporal.ultimo_peso === 82.6 && l2.corporal.dias_sin_registrar === 0);
const al3 = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Diego Ruiz', cuestionario: false } })).data;
await call('/alumno/' + al3.token + '/registro/' + dia(-4), { method: 'PUT', body: { peso: 91 } });
lista = (await call('/clientes', { token: pt })).data;
check('alumno sin registrar hace 4 días', lista.find(c => c.id === al3.id).corporal.dias_sin_registrar === 4);

console.log('\n== CUESTIONARIO: ALUMNO NUEVO ==');
check('el alumno nuevo lo tiene pendiente y obligatorio', (await A('')).data.cuestionario.estado === 'pendiente' &&
  (await A('')).data.cuestionario.obligatorio === true);
check('el que se cargó sin cuestionario queda "No enviado"', (await call('/alumno/' + al2.token)).data.cuestionario.estado === 'no_enviado');
let cq = (await A('/cuestionario')).data;
check('trae las 27 preguntas precargadas en 5 secciones', cq.preguntas.length === 27 && cq.secciones.length === 5);
check('guardar borrador', (await A('/cuestionario/borrador', { method: 'PUT', body: { respuestas: { edad: '34', altura: '178' }, paso: 2 } })).data.estado === 'en_progreso');
cq = (await A('/cuestionario')).data;
check('al volver encuentra lo que dejó', cq.estado === 'en_progreso' && cq.borrador.edad === '34' && cq.paso === 2);
const env = respuestas => A('/cuestionario/enviar', { method: 'POST', body: { respuestas } });
let e = await env({ edad: 'abc', peso: '1000' });
check('no se envía con errores', e.status === 400);
check('marca edad, altura y peso', e.data.errores && e.data.errores.edad && e.data.errores.altura && /entre 30 y 300/.test(e.data.errores.peso));
const completas = {
  edad: '34', altura: '178', peso: '84,2',
  nivel_actividad: cq.preguntas.find(p => p.key === 'nivel_actividad').opciones[2], objetivo: 'Aumentar masa muscular',
  hora_levantarse: '06:30', horario_entrenamiento: 'De 19 a 20 h', hora_acostarse: '23:30',
  alergia: 'No', alergia_detalle: 'lactosa', restriccion: 'No', frutas_vegetales: 'Banana', comer_afuera_frecuencia: 'Casi nunca',
  comer_afuera_tipo: 'Pizza', no_gustan: 'Pescado', comidas_diarias: '4', dia_alimentacion: 'Desayuno café',
  cintura: '90,5', cuello: '39', suplementos: 'Sí', suplementos_detalle: 'Creatina', dias_por_semana: '4',
  pesas: 'Sí', pesas_antiguedad: 'Entre 1 y 3 años', pesas_descripcion: 'Rutina de 4 días', lesiones: 'Hombro derecho'
};
check('una opción que no existe se rechaza', (await env(Object.assign({}, completas, { objetivo: 'Ser astronauta' }))).data.errores.objetivo);
check('una hora mal escrita se rechaza', (await env(Object.assign({}, completas, { hora_levantarse: '25:00' }))).data.errores.hora_levantarse);
check('falta una condicional que se ve: se rechaza', (await env(Object.assign({}, completas, { suplementos_detalle: '' }))).data.errores.suplementos_detalle);
e = await env(completas);
check('se envía completo', e.status === 200 && e.data.version === 1);
check('no se puede volver a enviar', (await env(completas)).status === 409);
lista = (await call('/clientes', { token: pt })).data;
check('en la lista figura Completado y Nuevo', lista.find(c => c.id === al.id).cuestionario.estado === 'completado' &&
  lista.find(c => c.id === al.id).cuestionario.nuevo === true);
const vistaPT = (await call('/clientes/' + al.id + '/cuestionario', { token: pt })).data;
const r1 = Object.fromEntries(vistaPT.ultimo.respuestas.map(x => [x.key, x.valor]));
check('el entrenador ve las respuestas', vistaPT.estado === 'completado' && r1.objetivo === 'Aumentar masa muscular' && r1.peso === 84.2);
check('la condicional oculta no se guardó', r1.alergia_detalle === null && r1.comer_afuera_tipo === null);
check('cada respuesta guarda el texto de la pregunta', vistaPT.ultimo.respuestas.find(x => x.key === 'edad').texto === 'Edad');
const corp = (await call('/clientes/' + al.id + '/registro', { token: pt })).data.registros.find(x => x.fecha === hoy);
check('peso, cintura y cuello crean el registro corporal', corp && corp.peso === 84.2 && corp.cintura === 90.5 && corp.cuello === 39);
lista = (await call('/clientes', { token: pt })).data;
// La lista se pidió después de abrirlo, así que ya no está "Nuevo".
check('al abrirlo el entrenador se va la marca Nuevo', lista.find(c => c.id === al.id).cuestionario.nuevo === false);

console.log('\n== CUESTIONARIO: EDICIÓN Y ACTUALIZACIONES ==');
const alB = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Pablo Sosa' } })).data;
const pregNueva = { key: 'alcohol', seccion: 'alimentacion', texto: '¿Tomás alcohol?', tipo: 'opcion_unica', obligatoria: true,
                    opciones: ['Nunca', 'Solo fines de semana', 'Varias veces por semana'] };
const preguntasA = [...vistaPT.preguntas.filter(p => p.key !== 'frutas_vegetales'), pregNueva];
let ed = await call('/clientes/' + al.id + '/cuestionario', { method: 'PUT', token: pt, body: { secciones: vistaPT.secciones, preguntas: preguntasA } });
check('editar las preguntas de un alumno', ed.status === 200 && ed.data.cambiadas === 1);
check('no cambia el de otro alumno', (await call('/alumno/' + alB.token + '/cuestionario')).data.preguntas.length === 27);
check('ni la plantilla base', (await call('/cuestionario-base', { token: pt })).data.preguntas.length === 27);
const bad = (p) => call('/clientes/' + al.id + '/cuestionario', { method: 'PUT', token: pt, body: { secciones: vistaPT.secciones, preguntas: p } });
check('tipo inválido se rechaza', (await bad([...preguntasA, { key: 'x1', seccion: 'datos', texto: 'X', tipo: 'foto' }])).status === 400);
check('opción única con una sola opción se rechaza', (await bad([...preguntasA, { key: 'x1', seccion: 'datos', texto: 'X', tipo: 'opcion_unica', opciones: ['a'] }])).status === 400);
check('claves repetidas se rechazan', (await bad([...preguntasA, Object.assign({}, pregNueva)])).status === 400);
check('condiciones en círculo se rechazan', (await bad([...preguntasA,
  { key: 'c1', seccion: 'datos', texto: 'C1', tipo: 'si_no', condicion: { pregunta: 'c2', operador: 'igual', valor: 'Sí' } },
  { key: 'c2', seccion: 'datos', texto: 'C2', tipo: 'si_no', condicion: { pregunta: 'c1', operador: 'igual', valor: 'Sí' } }])).status === 400);
check('otra cuenta no puede editarlo', (await call('/clientes/' + al.id + '/cuestionario', { method: 'PUT', token: otro,
  body: { secciones: vistaPT.secciones, preguntas: preguntasA } })).status === 404);
const pedir = body => call('/clientes/' + al.id + '/cuestionario/actualizacion', { method: 'POST', token: pt, body });
check('pedir actualización de lo nuevo', (await pedir({ alcance: 'nuevas' })).data.preguntas === 1);
cq = (await A('/cuestionario')).data;
check('el alumno tiene que responder solo esa pregunta', cq.estado === 'actualizacion' && cq.pendientes.join() === 'alcohol');
check('con lo anterior ya cargado', cq.borrador.objetivo === 'Aumentar masa muscular' && cq.borrador.edad === '34');
check('no bloquea si no es obligatoria', (await A('')).data.cuestionario.obligatorio === false);
e = await env(Object.assign({}, cq.borrador, { alcohol: 'Nunca' }));
check('responde y queda la versión 2', e.status === 200 && e.data.version === 2);
const v2 = (await call('/clientes/' + al.id + '/cuestionario', { token: pt })).data;
check('el historial tiene los dos envíos', v2.envios.length === 2 && v2.envios[0].version === 2);
const v1 = (await call('/clientes/' + al.id + '/cuestionario/envios/' + v2.envios[1].id, { token: pt })).data;
check('la pregunta que se quitó sigue en el historial', v1.respuestas.some(x => x.key === 'frutas_vegetales' && x.valor === 'Banana'));
check('y en la versión nueva está la respuesta nueva', v2.ultimo.respuestas.some(x => x.key === 'alcohol' && x.valor === 'Nunca'));
check('sin cambios no se puede pedir "lo nuevo"', (await pedir({ alcance: 'nuevas' })).status === 400);
check('pero sí que lo revise completo', (await pedir({ alcance: 'todo', obligatorio: true })).status === 200);
check('y ahí sí bloquea', (await A('')).data.cuestionario.obligatorio === true && (await A('')).data.cuestionario.estado === 'actualizacion');
check('cancelar el pedido', (await call('/clientes/' + al.id + '/cuestionario/actualizacion', { method: 'DELETE', token: pt })).status === 200 &&
  (await A('')).data.cuestionario.estado === 'completado');
check('un cuestionario respondido no se puede sacar', (await call('/clientes/' + al.id + '/cuestionario', { method: 'DELETE', token: pt })).status === 409);

console.log('\n== CUESTIONARIO: BASE Y ALUMNOS QUE YA EXISTÍAN ==');
check('mandárselo a uno que no lo tenía', (await call('/clientes/' + al2.id + '/cuestionario/enviar', { method: 'POST', token: pt, body: { obligatorio: false } })).status === 200 &&
  (await call('/alumno/' + al2.token)).data.cuestionario.obligatorio === false);
check('mandarlo a varios', (await call('/cuestionarios/enviar', { method: 'POST', token: pt, body: { ids: [al3.id, al2.id, 'nada'], obligatorio: true } })).data.enviados === 1);
check('el que ya lo tenía queda como obligatorio ahora', (await call('/alumno/' + al2.token)).data.cuestionario.obligatorio === true);
check('a uno que ya respondió no se le reenvía', (await call('/clientes/' + al.id + '/cuestionario/enviar', { method: 'POST', token: pt, body: {} })).status === 409);
check('sacárselo a uno que no empezó', (await call('/clientes/' + al3.id + '/cuestionario', { method: 'DELETE', token: pt })).status === 200 &&
  (await call('/alumno/' + al3.token)).data.cuestionario.estado === 'no_enviado');
const base = (await call('/cuestionario-base', { token: pt })).data;
const base2 = { secciones: base.secciones, preguntas: [...base.preguntas, { key: 'sueno', seccion: 'actividad', texto: '¿Cuántas horas dormís?', tipo: 'numero', min: 0, max: 14 }] };
check('editar la plantilla base', (await call('/cuestionario-base', { method: 'PUT', token: pt, body: base2 })).data.preguntas.length === 28);
check('no cambia los que ya se mandaron', (await call('/alumno/' + alB.token + '/cuestionario')).data.preguntas.length === 27);
check('aplicarla a los que no empezaron', (await call('/cuestionario-base/aplicar', { method: 'POST', token: pt })).data.alumnos >= 1 &&
  (await call('/alumno/' + alB.token + '/cuestionario')).data.preguntas.length === 28);
check('el alumno nuevo recibe la base editada', (await call('/alumno/' + (await call('/clientes', { method: 'POST', token: pt,
  body: { nombre: 'Nuevo Base' } })).data.token + '/cuestionario')).data.preguntas.length === 28);
check('la otra cuenta sigue con la precargada', (await call('/cuestionario-base', { token: otro })).data.preguntas.length === 27);
check('restaurar la base', (await call('/cuestionario-base', { method: 'DELETE', token: pt })).data.preguntas.length === 27);
check('un link inválido no ve cuestionarios', (await call('/alumno/ffffffffffffffff/cuestionario')).status === 404);

console.log('\n== DOCUMENTOS ==');
const pdf = (tam, txt = 'Plan') => { const b = Buffer.alloc(tam, 32); Buffer.from('%PDF-1.4\n% ' + txt + '\n').copy(b); return b; };
const subir = (p, buf, t = pt, nombre = 'plan_nutricional_juan_nov.pdf') =>
  call(p, { method: 'POST', token: t, raw: buf, headers: { 'X-Nombre': encodeURIComponent(nombre) } });
const docx = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(2000, 1)]);
let sd = await subir('/clientes/' + al.id + '/documentos/nutricion', docx, pt, 'renombrado.pdf');
check('un .docx renombrado a .pdf se rechaza', sd.status === 400 && /PDF/.test(sd.data.error));
sd = await subir('/clientes/' + al.id + '/documentos/nutricion', pdf(20 * 1024 * 1024));
check('un PDF de 20 MB se rechaza con mensaje claro', sd.status === 413 && /15 MB/.test(sd.data.error));
check('un tipo inventado se rechaza', (await subir('/clientes/' + al.id + '/documentos/otro', pdf(1000))).status === 404);
check('otra cuenta no puede subirle', (await subir('/clientes/' + al.id + '/documentos/nutricion', pdf(1000), otro)).status === 404);
const plan1 = pdf(1300 * 1024, 'Plan 1');   // más de dos partes de 512 KB
sd = await subir('/clientes/' + al.id + '/documentos/nutricion', plan1);
check('sube el plan nutricional', sd.status === 200 && sd.data.tamano === plan1.length && sd.data.nombre === 'plan_nutricional_juan_nov.pdf');
const doc1 = sd.data.id;
va = (await A('')).data;
check('el alumno lo ve como nuevo', va.documentos.nutricion && va.documentos.nutricion.id === doc1 && va.documentos.nutricion.nuevo === true);
let arch = await A('/documentos/' + doc1 + '/archivo');
check('el archivo llega entero', arch.status === 200 && arch.buf.equals(plan1));
check('no queda guardado en el navegador', /no-store/.test(arch.headers.get('cache-control')));
check('otro alumno no lo puede abrir ni con el link', (await call('/alumno/' + alB.token + '/documentos/' + doc1 + '/archivo')).status === 403);
check('otra cuenta tampoco', (await call('/documentos/' + doc1 + '/archivo', { token: otro })).status === 404);
await call('/documentos/' + doc1, { method: 'PATCH', token: pt, body: { nota: 'Arrancá el lunes.' } });
check('nota para el alumno', (await A('')).data.documentos.nutricion.nota === 'Arrancá el lunes.');
check('nota muy larga se rechaza', (await call('/documentos/' + doc1, { method: 'PATCH', token: pt, body: { nota: 'x'.repeat(501) } })).status === 400);
let fd = (await call('/clientes/' + al.id + '/documentos', { token: pt })).data;
check('el entrenador ve que todavía no lo abrió', fd.nutricion.vigente.id === doc1 && fd.nutricion.vigente.visto === null);
await A('/documentos/' + doc1 + '/visto', { method: 'POST' });
fd = (await call('/clientes/' + al.id + '/documentos', { token: pt })).data;
check('y cuándo lo vio', !!fd.nutricion.vigente.visto && !!fd.nutricion.vigente.visto.primera);
check('al abrirlo deja de ser nuevo', (await A('')).data.documentos.nutricion.nuevo === false);
sd = await subir('/clientes/' + al.id + '/documentos/nutricion', pdf(5000, 'Plan 2'), pt, 'plan_dic.pdf');
va = (await A('')).data;
check('al reemplazarlo el alumno ve el nuevo con la marca', va.documentos.nutricion.id === sd.data.id && va.documentos.nutricion.nuevo);
fd = (await call('/clientes/' + al.id + '/documentos', { token: pt })).data;
check('el anterior queda en el historial', fd.nutricion.historial.length === 1 && fd.nutricion.historial[0].id === doc1);
check('el alumno ya no puede abrir el viejo', (await A('/documentos/' + doc1 + '/archivo')).status === 403);
check('el entrenador sí puede descargarlo', (await call('/documentos/' + doc1 + '/archivo?descargar=1', { token: pt })).buf.equals(plan1));
await call('/documentos/' + doc1 + '/restaurar', { method: 'POST', token: pt });
check('restaurar uno del historial', (await A('')).data.documentos.nutricion.id === doc1);
await call('/documentos/' + doc1, { method: 'DELETE', token: pt });
check('eliminar: el alumno vuelve al estado vacío', (await A('')).data.documentos.nutricion === null);

const guia = await subir('/documentos/guia', pdf(3000, 'Guia'), pt, 'guia_como_empezar.pdf');
check('sube la guía general', guia.status === 200 && guia.data.general === true);
check('todos los alumnos la ven sin hacer nada', (await A('')).data.documentos.guia.id === guia.data.id &&
  (await call('/alumno/' + alB.token)).data.documentos.guia.id === guia.data.id);
const propia = await subir('/clientes/' + al.id + '/documentos/guia', pdf(3000, 'Novatos'), pt, 'guia_novatos.pdf');
check('el que tiene guía propia ve la suya', (await A('')).data.documentos.guia.id === propia.data.id);
check('el resto ve la general', (await call('/alumno/' + alB.token)).data.documentos.guia.id === guia.data.id);
check('el alumno con guía propia no abre la general', (await A('/documentos/' + guia.data.id + '/archivo')).status === 403);
check('otro alumno no abre la guía propia de Juan', (await call('/alumno/' + alB.token + '/documentos/' + propia.data.id + '/archivo')).status === 403);
await call('/alumno/' + alB.token + '/documentos/' + guia.data.id + '/visto', { method: 'POST' });
check('la guía general cuenta quién la abrió', (await call('/documentos/guia', { token: pt })).data.vigente.vistas === 1);
await call('/documentos/' + propia.data.id, { method: 'DELETE', token: pt });
check('"volver a la guía general"', (await A('')).data.documentos.guia.id === guia.data.id);
check('otra cuenta no ve la guía', (await call('/documentos/guia', { token: otro })).data.vigente === null);

console.log(`\n===== ${ok} pruebas OK, ${fail} fallas =====`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
