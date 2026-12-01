// Pruebas de: el tope de series del alumno (no puede sumar más de las que pidió el profe),
// reordenar los días enteros de una rutina o plantilla, y las fotos de progreso del registro corporal.
// Uso (con el servidor levantado como indica pruebas.js):
//   TURSO_URL="file:test.db" node pruebas-progreso.js
// Toca la base directo para pasar la cuenta al plan completo.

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
// Subir una foto: miniatura + foto en el cuerpo, como lo hace la app.
async function subir(p, { foto, mini, pose, fecha, token, largoMini } = {}) {
  const h = { 'Content-Type': 'application/octet-stream' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (pose) h['X-Pose'] = pose;
  if (fecha) h['X-Fecha'] = fecha;
  h['X-Miniatura'] = String(largoMini != null ? largoMini : mini ? mini.length : 0);
  const r = await fetch(B + p, { method: 'POST', headers: h, body: Buffer.concat([mini || Buffer.alloc(0), foto]) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function bajar(p, token) {
  const r = await fetch(B + p, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  return { status: r.status, tipo: r.headers.get('content-type'), cache: r.headers.get('cache-control'),
           bytes: Buffer.from(await r.arrayBuffer()) };
}
const jpeg = n => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(n, 7)]);
const png = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(n, 3)]);
const hoyBA = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
const dias = (f, n) => new Date(Date.parse(f + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

(async () => {
const s = Date.now().toString(36);
const reg = async n => (await call('/registro', { method: 'POST', ip: '10.8.' + n + '.1',
  body: { email: `prog${n}${s}@x.com`, password: 'clave12345', nombre: 'Profe Progreso ' + n } })).data.token;
const pt = await reg(1), otro = await reg(2);
check('se crean las cuentas de prueba', !!pt && !!otro);
await db.execute({ sql: "UPDATE cuentas SET plan = 'activo' WHERE email IN (?, ?)", args: [`prog1${s}@x.com`, `prog2${s}@x.com`] });
await call('/ejemplos', { method: 'DELETE', token: pt });

const sent = (await call('/ejercicios', { method: 'POST', token: pt, body: { nombre: 'Sentadilla ' + s, grupo: 'Piernas' } })).data;
const al = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Tomi Progreso', cuestionario: false } })).data;
const rut = (await call('/clientes/' + al.id + '/rutinas', { method: 'POST', token: pt,
  body: { nombre: 'Fuerza', dias: [{ nombre: 'Día 1 Torso', dia_sugerido: 'Lunes' }, { nombre: 'Día 2 Piernas', dia_sugerido: 'Miércoles' },
                                   { nombre: 'Brazos', dia_sugerido: 'Viernes' }] } })).data;
const [d1, d2, d3] = rut.dias;
const it = (await call('/dias/' + d1.id + '/items', { method: 'POST', token: pt, body: { ejercicio_id: sent.id, series: '3', reps: '8' } })).data;
check('se arma la rutina', !!it.id && rut.dias.length === 3);
const serie = (n, extra = {}) => call('/alumno/' + al.token + '/series', { method: 'POST',
  body: Object.assign({ item_id: it.id, numero: n, kg: 60, reps: 8 }, extra) });

console.log('\n== TOPE DE SERIES ==');
check('serie 1 se anota', (await serie(1)).status === 200);
check('serie 2 se anota', (await serie(2)).status === 200);
check('serie 3 se anota', (await serie(3)).status === 200);
let x = await serie(4);
check('una 4ª serie (pidió 3) se rechaza', x.status === 400, x.status);
check('el mensaje dice cuántas pidió el profe', /3 series/.test(x.data.error || ''), x.data.error);
x = await call('/alumno/' + al.token + '/series', { method: 'POST', body: { item_id: it.id, kg: 60, reps: 8 } });
check('sin número tampoco se puede sumar una de más', x.status === 400, x.status);
x = await serie(2, { kg: 65 });
check('corregir una serie que ya estaba se puede', x.status === 200 && x.data.series.find(y => y.numero === 2).kg === 65);
let a = (await call('/alumno/' + al.token)).data;
check('quedan 3 series anotadas', a.series.filter(y => y.item_id === it.id).length === 3);
// El profe pide 4 series esta semana: ahora sí entra la 4ª.
await call('/items/' + it.id + '/semana/' + a.semana_en_curso, { method: 'PUT', token: pt, body: { series: '4' } });
check('si el profe sube a 4 series esta semana, la 4ª entra', (await serie(4)).status === 200);
check('la 5ª no', (await serie(5)).status === 400);
// Baja a 2 en la rutina y sin plan de la semana: lo ya anotado se puede corregir, no sumar.
await call('/items/' + it.id + '/semana/' + a.semana_en_curso, { method: 'PUT', token: pt, body: { series: '', reps: '' } });
await call('/items/' + it.id, { method: 'PATCH', token: pt, body: { series: '2', reps: '8' } });
check('si baja a 2, la 3ª que ya estaba se puede corregir', (await serie(3, { kg: 70 })).status === 200);
check('y se puede borrar', (await call('/alumno/' + al.token + '/series/' +
  (await call('/alumno/' + al.token)).data.series.find(y => y.numero === 4).id, { method: 'DELETE' })).status === 200);
check('pero no volver a anotarla', (await serie(4)).status === 400);
await call('/items/' + it.id, { method: 'PATCH', token: pt, body: { series: '3-4', reps: '8' } });
check('con un rango (3-4) el tope es el número más alto', (await serie(4)).status === 200);
check('series sin ítem (ejercicio suelto) no tienen tope', (await call('/alumno/' + al.token + '/series', { method: 'POST',
  body: { ejercicio_id: sent.id, numero: 9, kg: 40, reps: 10 } })).status === 200);

console.log('\n== ORDENAR LOS DÍAS ==');
const ordenR = ids => call('/rutinas/' + rut.id + '/dias/orden', { method: 'PATCH', token: pt, body: { ids } });
check('sin todos los días se rechaza', (await ordenR([d2.id, d1.id])).status === 400);
check('con un día repetido se rechaza', (await ordenR([d2.id, d1.id, d1.id])).status === 400);
check('con un día de otra rutina se rechaza', (await ordenR([d2.id, d1.id, 'inventado'])).status === 400);
check('sin lista se rechaza', (await call('/rutinas/' + rut.id + '/dias/orden', { method: 'PATCH', token: pt, body: {} })).status === 400);
check('otra cuenta no puede reordenar', (await call('/rutinas/' + rut.id + '/dias/orden', { method: 'PATCH', token: otro,
  body: { ids: [d2.id, d1.id, d3.id] } })).status === 404);
check('se pasa el día 2 arriba', (await ordenR([d2.id, d1.id, d3.id])).status === 200);
let r = (await call('/rutinas/' + rut.id, { token: pt })).data;
check('queda el nuevo orden', r.dias.map(d => d.id).join() === [d2.id, d1.id, d3.id].join());
check('"Día 2 Piernas" pasa a "Día 1 Piernas"', r.dias[0].nombre === 'Día 1 Piernas', r.dias[0].nombre);
check('"Día 1 Torso" pasa a "Día 2 Torso"', r.dias[1].nombre === 'Día 2 Torso', r.dias[1].nombre);
check('un nombre sin número no se toca', r.dias[2].nombre === 'Brazos');
check('el día de la semana queda en su lugar (el 1° sigue siendo lunes)',
  r.dias[0].dia_sugerido === 'Lunes' && r.dias[1].dia_sugerido === 'Miércoles' && r.dias[2].dia_sugerido === 'Viernes');
check('los ejercicios viajan con su día', r.dias[1].items.length === 1 && r.dias[1].items[0].id === it.id);
a = (await call('/alumno/' + al.token)).data;
check('el alumno ve los días en el orden nuevo', a.rutina.dias.map(d => d.id).join() === [d2.id, d1.id, d3.id].join());
check('las series anotadas siguen en su ejercicio', a.series.filter(y => y.item_id === it.id).length >= 3);
// Borrar un día y agregar otro: el nuevo va al final aunque el orden tenga huecos.
await call('/dias/' + d2.id, { method: 'DELETE', token: pt });
const d4 = (await call('/rutinas/' + rut.id + '/dias', { method: 'POST', token: pt, body: { nombre: 'Core' } })).data;
r = (await call('/rutinas/' + rut.id, { token: pt })).data;
check('un día nuevo va al final después de borrar otro', r.dias[r.dias.length - 1].id === d4.id, r.dias.map(d => d.nombre).join());

const pla = (await call('/plantillas', { method: 'POST', token: pt,
  body: { nombre: 'Base ' + s, dias: [{ nombre: 'Día 1 A' }, { nombre: 'Día 2 B' }] } })).data;
const ordenP = ids => call('/plantillas/' + pla.id + '/dias/orden', { method: 'PATCH', token: pt, body: { ids } });
check('la plantilla se crea', !!pla.id && pla.dias.length === 2);
check('la plantilla se reordena', (await ordenP([pla.dias[1].id, pla.dias[0].id])).status === 200);
const p2 = (await call('/plantillas/' + pla.id, { token: pt })).data;
check('la plantilla queda en el orden nuevo y renumerada', p2.dias[0].nombre === 'Día 1 B' && p2.dias[1].nombre === 'Día 2 A',
  p2.dias.map(d => d.nombre).join());
check('otra cuenta no puede reordenar la plantilla', (await call('/plantillas/' + pla.id + '/dias/orden', { method: 'PATCH', token: otro,
  body: { ids: [pla.dias[0].id, pla.dias[1].id] } })).status === 404);
check('una plantilla que no existe da 404', (await call('/plantillas/nada/dias/orden', { method: 'PATCH', token: pt, body: { ids: [] } })).status === 404);

console.log('\n== FOTOS DE PROGRESO ==');
const baseA = '/alumno/' + al.token + '/fotos';
let f = (await call(baseA)).data;
check('arranca sin fotos', Array.isArray(f.fotos) && f.fotos.length === 0);
x = await subir(baseA, { foto: jpeg(3000), mini: jpeg(300), pose: 'frente' });
check('el alumno sube una foto de frente', x.status === 200 && x.data.fotos.length === 1, JSON.stringify(x.data));
const f1 = x.data.fotos[0];
check('queda con la fecha de hoy, la pose y quién la subió', f1.fecha === hoyBA() && f1.pose === 'frente' && f1.origen === 'alumno');
check('la lista no trae los bytes', f1.datos === undefined && f1.miniatura === undefined && f1.tamano === 3004);
let b = await bajar(baseA + '/' + f1.id);
check('se ve la foto', b.status === 200 && b.tipo === 'image/jpeg' && b.bytes.length === 3004);
check('nunca se guarda en caché', /no-store/.test(b.cache || ''));
b = await bajar(baseA + '/' + f1.id + '?mini=1');
check('se ve la miniatura', b.status === 200 && b.bytes.length === 304);
x = await subir(baseA, { foto: png(2000), pose: 'perfil', fecha: dias(hoyBA(), -30) });
check('sube un PNG de perfil de otro día, sin miniatura', x.status === 200 && x.data.fotos.length === 2);
check('las fotos vienen de la más nueva a la más vieja', x.data.fotos[0].fecha >= x.data.fotos[1].fecha);
b = await bajar(baseA + '/' + x.data.fotos[1].id + '?mini=1');
check('sin miniatura devuelve la foto entera', b.status === 200 && b.tipo === 'image/png');
x = await subir(baseA, { foto: jpeg(100), pose: 'cualquiera' });
check('una pose desconocida queda como "otra"', x.status === 200 && x.data.fotos.some(y => y.pose === 'otra'));
x = await subir(baseA, { foto: Buffer.from('%PDF-1.4 no soy una foto') });
check('un archivo que no es imagen se rechaza', x.status === 400 && /foto/.test(x.data.error), x.status);
x = await subir(baseA, { foto: jpeg(100), mini: Buffer.from('nada de imagen') });
check('una miniatura que no es imagen se rechaza', x.status === 400);
x = await subir(baseA, { foto: jpeg(100), largoMini: 999999 });
check('un largo de miniatura que no cierra se rechaza', x.status === 400);
x = await subir(baseA, { foto: jpeg(100), fecha: dias(hoyBA(), 2) });
check('una fecha futura se rechaza', x.status === 400);
x = await subir(baseA, { foto: jpeg(100), fecha: '2026-02-31' });
check('una fecha inválida se rechaza', x.status === 400);
x = await subir(baseA, { foto: jpeg(2.2 * 1024 * 1024) });
check('una foto de más de 2 MB se rechaza', x.status === 413, x.status);
x = await fetch(B + baseA, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } });
check('un pedido sin foto se rechaza', x.status === 400);
// Tope por día.
const otroDia = dias(hoyBA(), -10);
for (let i = 0; i < 8; i++) await subir(baseA, { foto: jpeg(50), pose: 'espalda', fecha: otroDia });
x = await subir(baseA, { foto: jpeg(50), pose: 'espalda', fecha: otroDia });
check('más de 8 fotos en un día se rechaza', x.status === 400 && /8 fotos/.test(x.data.error), x.data.error);

console.log('\n== FOTOS: EL ENTRENADOR Y EL AISLAMIENTO ==');
const baseP = '/clientes/' + al.id + '/fotos';
f = (await call(baseP, { token: pt })).data;
check('el entrenador ve las fotos del alumno', f.fotos.length === 11, f.fotos && f.fotos.length);
b = await bajar(baseP + '/' + f1.id, pt);
check('el entrenador ve la foto', b.status === 200 && b.bytes.length === 3004);
check('otra cuenta no ve la lista', (await call(baseP, { token: otro })).status === 404);
check('otra cuenta no ve la foto', (await bajar(baseP + '/' + f1.id, otro)).status === 404);
check('sin sesión no se ve', (await bajar(baseP + '/' + f1.id)).status === 401);
const al2 = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Otro Alumno', cuestionario: false } })).data;
check('otro alumno no ve la foto con su link', (await bajar('/alumno/' + al2.token + '/fotos/' + f1.id)).status === 404);
check('ni desde su ficha', (await bajar('/clientes/' + al2.id + '/fotos/' + f1.id, pt)).status === 404);
check('otro alumno no puede borrarla', (await call('/alumno/' + al2.token + '/fotos/' + f1.id, { method: 'DELETE' })).data.fotos.length === 0);
check('y sigue estando', (await bajar(baseA + '/' + f1.id)).status === 200);
check('un link inválido no ve nada', (await call('/alumno/ffffffffffffffff/fotos')).status === 404);
x = await subir(baseP, { foto: jpeg(500), mini: jpeg(50), pose: 'frente', token: pt });
check('el entrenador sube una foto en la clase', x.status === 200 && x.data.fotos.some(y => y.origen === 'entrenador'));
check('el alumno la ve', (await call(baseA)).data.fotos.some(y => y.origen === 'entrenador'));
x = await subir(baseP, { foto: jpeg(500), token: otro });
check('otra cuenta no le puede subir fotos', x.status === 404);
x = await call(baseP + '/' + f1.id, { method: 'DELETE', token: otro });
check('otra cuenta no puede borrarla', x.status === 404);
x = await call(baseA + '/' + f1.id, { method: 'DELETE' });
check('el alumno borra una foto', x.status === 200 && !x.data.fotos.some(y => y.id === f1.id));
check('ya no se ve', (await bajar(baseA + '/' + f1.id)).status === 404);
const deEl = (await call(baseP, { token: pt })).data.fotos.find(y => y.origen === 'entrenador');
x = await call(baseP + '/' + deEl.id, { method: 'DELETE', token: pt });
check('el entrenador borra una foto', x.status === 200 && !x.data.fotos.some(y => y.id === deEl.id));
// Un alumno dado de baja: el entrenador ya no ve sus fotos.
await call('/clientes/' + al2.id, { method: 'DELETE', token: pt });
check('un alumno dado de baja no tiene fotos visibles', (await call('/clientes/' + al2.id + '/fotos', { token: pt })).status === 404);

console.log('\n== COBROS: PRIMER PAGO Y BORRAR UN PAGO ==');
const sumarMes = f => { const [y, m, d] = f.split('-').map(Number); const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  const dd = Math.min(d, new Date(Date.UTC(ny, nm, 0)).getUTCDate()); return `${ny}-${String(nm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; };
const ficha = async id => (await call('/clientes/' + id, { token: pt })).data;
const pagar = (id, body = {}) => call('/clientes/' + id + '/pagos', { method: 'POST', token: pt, body: Object.assign({ monto: 90 }, body) });
// Como Paco: dado de alta hace 18 días (cuestionario, esperando el pago), todavía sin pagos.
const hoyP = hoyBA(), inicioP = dias(hoyP, -18);
const paco = (await call('/clientes', { method: 'POST', token: pt, body: { nombre: 'Paco Cobros', inicio: inicioP, cuestionario: false } })).data;
const vistaP = async () => (await call('/alumno/' + paco.token)).data;
let fp = await ficha(paco.id);
check('arranca venciendo a un mes del alta', fp.vence === sumarMes(inicioP), fp.vence);
let vp = await vistaP();
check('sin pagos registrados ve el cartel de primer pago, aunque falte mucho', vp.primer_pago === true && vp.aviso_pago === true && vp.dias_para_vencer > 3);
// El profe le arma la rutina (un programa de 8 semanas) antes de registrarle el pago.
const rutP = (await call('/clientes/' + paco.id + '/rutinas', { method: 'POST', token: pt, body: { nombre: 'Programa', dias: [{ nombre: 'Día 1' }] } })).data;
await call('/rutinas/' + rutP.id, { method: 'PATCH', token: pt, body: { semanas: 8 } });
check('el programa arranca con el alta', (await call('/rutinas/' + rutP.id, { token: pt })).data.arranque === inicioP);
let pg1 = await pagar(paco.id);
check('el primer pago arranca el plan', pg1.status === 200 && pg1.data.plan && pg1.data.plan.primero === true, JSON.stringify(pg1.data.plan));
fp = await ficha(paco.id);
check('el mes se cuenta desde el día del pago', fp.inicio === hoyP && fp.vence === sumarMes(hoyP), fp.inicio + ' ' + fp.vence);
check('el pago queda "al día hasta" un mes después', pg1.data.vence === sumarMes(hoyP));
check('la semana 1 del programa pasa a ser la del pago', (await call('/rutinas/' + rutP.id, { token: pt })).data.arranque === hoyP);
vp = await vistaP();
check('con el pago registrado, el cartel se va', vp.primer_pago === false && vp.aviso_pago === false);
check('y está en la semana 1', vp.semana_en_curso === 1);
const pg2 = await pagar(paco.id);
check('con el mes ya pagado, otro pago es adelantado', pg2.data.plan && pg2.data.plan.adelantado === true);
fp = await ficha(paco.id);
check('y suma un mes', fp.vence === sumarMes(sumarMes(hoyP)), fp.vence);
let bp = await call('/pagos/' + pg2.data.id, { method: 'DELETE', token: pt });
check('borrar el pago adelantado avisa que restauró el plan', bp.status === 200 && bp.data.restaurado === true);
fp = await ficha(paco.id);
check('y el vencimiento vuelve a como estaba', fp.vence === sumarMes(hoyP) && fp.inicio === hoyP, fp.vence);
bp = await call('/pagos/' + pg1.data.id, { method: 'DELETE', token: pt });
fp = await ficha(paco.id);
check('borrar el primer pago vuelve el plan al alta', bp.data.restaurado === true && fp.inicio === inicioP && fp.vence === sumarMes(inicioP), fp.inicio + ' ' + fp.vence);
check('y el cartel vuelve', (await vistaP()).aviso_pago === true);
// Si el pago se anota con una fecha anterior, el mes se cuenta desde esa fecha.
const ayer = dias(hoyP, -2);
const pgF = await pagar(paco.id, { fecha: ayer });
fp = await ficha(paco.id);
check('con fecha del pago, el mes arranca ese día', fp.inicio === ayer && fp.vence === sumarMes(ayer), fp.inicio);
await call('/pagos/' + pgF.data.id, { method: 'DELETE', token: pt });
// "Solo anotar" el primer pago: se va el cartel pero el plan no se toca.
const pgS = await pagar(paco.id, { renovar: false });
fp = await ficha(paco.id);
check('solo anotar el primer pago no mueve el plan', pgS.data.plan === null && fp.inicio === inicioP && fp.vence === sumarMes(inicioP));
check('pero el cartel se va', (await vistaP()).aviso_pago === false);
// Con pagos de antes que no cubren el mes en curso, un pago cubre ese mes y no lo mueve.
const v20 = dias(hoyP, 20);
await db.execute({ sql: 'UPDATE clientes SET vence = ?, dia_cobro = ? WHERE id = ?', args: [v20, Number(v20.slice(8)), paco.id] });
const pgC = await pagar(paco.id);
check('un mes sin pago que lo cubra se paga sin moverlo', pgC.data.plan && pgC.data.plan.cubre === true && (await ficha(paco.id)).vence === v20);
await call('/pagos/' + pgC.data.id, { method: 'DELETE', token: pt });
// Renovación en la semana del vencimiento: renueva y se puede deshacer.
const venceR = dias(hoyBA(), 3);
await db.execute({ sql: 'UPDATE clientes SET vence = ?, dia_cobro = ? WHERE id = ?', args: [venceR, Number(venceR.slice(8)), paco.id] });
const pg3 = await pagar(paco.id);
fp = await ficha(paco.id);
check('en la semana del vencimiento el pago renueva', pg3.data.plan && pg3.data.plan.renovado && fp.vence === sumarMes(venceR), fp.vence);
const pg4 = await pagar(paco.id);
check('otro pago después lo adelanta', (await ficha(paco.id)).vence === sumarMes(sumarMes(venceR)));
bp = await call('/pagos/' + pg3.data.id, { method: 'DELETE', token: pt });
check('borrar un pago viejo cuando otro movió el plan después no restaura', bp.data.restaurado === false &&
  (await ficha(paco.id)).vence === sumarMes(sumarMes(venceR)));
bp = await call('/pagos/' + pg4.data.id, { method: 'DELETE', token: pt });
fp = await ficha(paco.id);
check('borrar el último sí lo vuelve atrás', bp.data.restaurado === true && fp.vence === sumarMes(venceR), fp.vence);
// Si el plan se cambió a mano después del pago, borrar el pago no lo pisa.
const pg5 = await pagar(paco.id);
await call('/clientes/' + paco.id, { method: 'PATCH', token: pt, body: { nombre: 'Paco Cobros', inicio: dias(hoyBA(), -1) } });
const manual = (await ficha(paco.id)).vence;
bp = await call('/pagos/' + pg5.data.id, { method: 'DELETE', token: pt });
check('si se editó el plan después del pago, borrarlo no lo pisa', bp.data.restaurado === false && (await ficha(paco.id)).vence === manual,
  manual + ' / ' + (await ficha(paco.id)).vence);
check('borrar un pago de otra cuenta da 404', (await call('/pagos/' + pg5.data.id, { method: 'DELETE', token: otro })).status === 404);

console.log(`\n${ok} OK, ${fail} fallas`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
