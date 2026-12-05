// Pruebas de vulnerabilidad: intenta romper la app como lo haría un atacante.
//  - Aislamiento entre cuentas (IDOR): un PT recorre TODAS las rutas de la API con ids de otra
//    cuenta (en la ruta y en el cuerpo) y un alumno usa su link con ids de otro alumno.
//    Se comprueba que la víctima no cambió en nada y que ningún dato suyo se filtró ni quedó
//    enganchado en la cuenta del atacante.
//  - Sesión: JWT falsos, alg "none", vencidos, de cuentas borradas; CSRF; cuentas pausadas.
//  - Inyección SQL, recorrido de carpetas, archivos privados, prototype pollution, asignación masiva.
//  - Fuerza bruta: login, rociado de claves, links de alumno, recuperación de contraseña.
//  - Recuperación de contraseña: un solo uso, vencimiento, cierra sesiones, no delata mails.
//  - Cabeceras, CORS, errores sin detalles internos, archivos subidos.
// Uso (servidor levantado como indica CLAUDE.md, base de prueba recién borrada o no):
//   TURSO_URL="file:test.db" JWT_SECRET="test123456" node pruebas-vulnerabilidad.js

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const { createClient } = require('@libsql/client');

const RAIZ = process.env.BASE_RAIZ || 'http://localhost:3210';
const B = RAIZ + '/api';
const SECRET = process.env.JWT_SECRET || 'test123456';
const db = createClient({ url: process.env.TURSO_URL || 'file:test.db' });
let ok = 0, fail = 0;
const check = (n, c, x = '') => {
  if (c) { ok++; console.log('  OK  ' + n); }
  else { fail++; console.log('FALLA ' + n + (x ? ' -> ' + x : '')); }
};
const s = Date.now();
const MARCA = 'VICTIMA' + s;          // va en todos los textos de la víctima: no puede aparecer nunca del lado del atacante
const ipAzar = () => '10.9.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250);

async function call(p, { method = 'GET', body, token, cookie, xst, ip, headers = {}, raw, base = B } = {}) {
  const h = Object.assign({ 'X-Forwarded-For': ip || ipAzar() }, headers);
  if (!raw) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  if (cookie) h.Cookie = 'st_sesion=' + cookie;
  if (xst) h['X-ST'] = '1';
  const r = await fetch(base + p, { method, headers: h, body: raw || (body !== undefined ? JSON.stringify(body) : undefined), redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer());
  const texto = buf.toString('latin1');
  let data = {}; try { data = JSON.parse(buf.toString('utf8')); } catch { data = { _texto: texto }; }
  return { status: r.status, headers: r.headers, data, texto };
}
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const idDe = async mail => (await q('SELECT id FROM cuentas WHERE email = ?', [mail]))[0].id;
const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const pdf = t => Buffer.from('%PDF-1.4\n% ' + t + '\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

async function nuevaCuenta(prefijo, plan = 'activo') {
  const email = `${prefijo}${s}@x.com`;
  const r = await call('/registro', { method: 'POST', body: { email, password: 'clave12345', nombre: prefijo } });
  if (plan) await q('UPDATE cuentas SET plan = ? WHERE email = ?', [plan, email]);
  return { token: r.data.token, id: await idDe(email), email };
}

// Arma una cuenta con un poco de todo. Si marca, cada texto lleva la marca.
async function poblar(T, m) {
  const x = {};
  const P = (p, body) => call(p, { method: 'POST', token: T, body });
  x.grupo = (await P('/grupos', { nombre: 'Grupo ' + m })).data.id;
  x.ej = (await P('/ejercicios', { nombre: 'Ejercicio ' + m, grupo: 'Grupo ' + m, video_url: 'https://youtu.be/' + m })).data.id;
  const cl = (await P('/clientes', { nombre: 'Alumno ' + m, contacto: '11' + String(s).slice(-8) })).data;
  x.cliente = cl.id; x.tokenAlumno = cl.token;
  x.rutina = (await P('/clientes/' + x.cliente + '/rutinas', { nombre: 'Rutina ' + m })).data.id;
  const rut = (await call('/rutinas/' + x.rutina, { token: T })).data;
  x.dia = rut.dias && rut.dias[0] ? rut.dias[0].id : (await P('/rutinas/' + x.rutina + '/dias', { nombre: 'Dia ' + m })).data.id;
  x.dia2 = (await P('/rutinas/' + x.rutina + '/dias', { nombre: 'Dia2 ' + m })).data.id;
  x.item = (await P('/dias/' + x.dia + '/items', { ejercicio_id: x.ej, series: '3', reps: '10', nota: 'Nota ' + m })).data.id;
  x.item2 = (await P('/dias/' + x.dia + '/items', { ejercicio_id: x.ej, series: '3', reps: '10', nota: 'Nota2 ' + m })).data.id;
  await P('/dias/' + x.dia + '/bloques', { tipo: 'biserie', ids: [x.item, x.item2] });
  await call('/items/' + x.item + '/nota-semana', { method: 'PUT', token: T, body: { semana: 1, texto: 'Objetivo ' + m } });
  await call('/items/' + x.item + '/semana/1', { method: 'PUT', token: T, body: { series: '4', reps: '8' } });
  await call('/rutinas/' + x.rutina + '/indicacion/1', { method: 'PUT', token: T, body: { texto: 'Indicacion semana ' + m } });
  x.plantilla = (await P('/plantillas', { nombre: 'Plantilla ' + m })).data.id;
  const pl = (await call('/plantillas/' + x.plantilla, { token: T })).data;
  x.pdia = pl.dias && pl.dias[0] ? pl.dias[0].id : (await P('/plantillas/' + x.plantilla + '/dias', { nombre: 'PDia ' + m })).data.id;
  x.pitem = (await P('/plantilla-dias/' + x.pdia + '/items', { ejercicio_id: x.ej, series: '3', reps: '10', nota: 'PNota ' + m })).data.id;
  x.pago = (await P('/clientes/' + x.cliente + '/pagos', { monto: 1000, medio: 'efectivo', nota: 'Pago ' + m })).data.id;
  x.turno = (await P('/turnos', { cliente_id: x.cliente, dia_semana: 1, hora: '09:00', duracion: 60, nota: 'Turno ' + m })).data.id;
  x.indicacion = (await P('/clientes/' + x.cliente + '/indicaciones', { texto: 'Indicacion ' + m })).data.id;
  await P('/asistencias', { cliente_id: x.cliente, fecha: hoy, estado: 'presente' });
  await P('/mensajes', { tipo: 'idea', texto: 'Mensaje ' + m });
  await call('/cobro', { method: 'PUT', token: T, body: { link: 'https://mpago.la/' + m, alias: 'alias.' + String(s).slice(-6) } });
  const doc = await call('/clientes/' + x.cliente + '/documentos/nutricion', { method: 'POST', token: T, raw: pdf(m), headers: { 'X-Nombre': encodeURIComponent('Plan ' + m + '.pdf') } });
  x.doc = doc.data.id;
  await call('/documentos/' + x.doc, { method: 'PATCH', token: T, body: { nota: 'Doc ' + m } });
  const foto = await call('/clientes/' + x.cliente + '/fotos', { method: 'POST', token: T, raw: PNG, headers: { 'X-Miniatura': '0', 'X-Pose': 'frente' } });
  x.foto = foto.data.fotos && foto.data.fotos[0] && foto.data.fotos[0].id;
  // del lado del alumno
  const A = (p, body, method = 'POST') => call('/alumno/' + x.tokenAlumno + p, { method, body });
  const serie = await A('/series', { item_id: x.item, numero: 1, kg: 50, reps: 10 });
  x.serie = serie.data.id || (serie.data.serie || {}).id ||
    ((await q('SELECT id FROM series_log WHERE cliente_id = ? LIMIT 1', [x.cliente]))[0] || {}).id;
  await A('/observacion', { item_id: x.item, texto: 'Obs ' + m });
  await A('/sesion', { dia_id: x.dia, esfuerzo: 7, nota: 'Sesion ' + m });
  await A('/seguimiento', { peso: 80, nota: 'Seg ' + m });
  await A('/registro/' + hoy, { peso: 80, cintura: 90 }, 'PUT');
  await A('/indicacion-leida', {});
  const fa = await call('/alumno/' + x.tokenAlumno + '/fotos', { method: 'POST', raw: PNG, headers: { 'X-Miniatura': '0', 'X-Pose': 'perfil' } });
  x.fotoAlumno = fa.data.fotos && fa.data.fotos.find(f => f.id !== x.foto) && fa.data.fotos.find(f => f.id !== x.foto).id;
  const cq = (await call('/clientes/' + x.cliente + '/cuestionario', { token: T })).data;
  x.envio = cq && cq.envios && cq.envios[0] && cq.envios[0].id;
  return x;
}

// Todas las filas de una cuenta, tabla por tabla (lo que hay en la base, no lo que dice la API).
async function tablas() {
  return (await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map(r => r.name);
}
async function fotoDe(cuentaId) {
  const r = {};
  for (const t of await tablas()) {
    const cols = (await q(`PRAGMA table_info(${t})`)).map(c => c.name);
    if (!cols.includes('cuenta_id') && t !== 'cuentas') continue;
    const filas = await q(`SELECT * FROM ${t} WHERE ${t === 'cuentas' ? 'id' : 'cuenta_id'} = ? ORDER BY 1`, [cuentaId]);
    r[t] = filas.map(f => {
      const o = {};
      for (const k of Object.keys(f)) {
        const v = f[k];
        o[k] = v instanceof ArrayBuffer || ArrayBuffer.isView(v)
          ? 'bin:' + crypto.createHash('sha1').update(Buffer.from(v)).digest('hex') : v;
      }
      return o;
    });
  }
  return r;
}
const hash = o => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
const difiere = (a, b) => Object.keys(a).filter(t => hash(a[t]) !== hash(b[t] || []));

(async () => {
const salud = await fetch(B + '/salud').catch(() => null);
if (!salud) { console.error('No hay servidor en ' + RAIZ + '. Levantalo primero (ver CLAUDE.md).'); process.exit(1); }

console.log('\n== PREPARACIÓN: víctima y atacante ==');
const V = await nuevaCuenta('victima');
const A = await nuevaCuenta('atacante');
const vx = await poblar(V.token, MARCA);
const ax = await poblar(A.token, 'atk' + s);
check('la víctima tiene datos de todo tipo', vx.ej && vx.cliente && vx.rutina && vx.dia && vx.item && vx.plantilla &&
  vx.pdia && vx.pitem && vx.pago && vx.turno && vx.indicacion && vx.doc && vx.foto && vx.serie, JSON.stringify(vx));
check('el atacante también', ax.ej && ax.cliente && ax.item && ax.tokenAlumno, JSON.stringify(ax));
const antesV = await fotoDe(V.id);
// Todo valor de la víctima que parezca un id o un token: no puede terminar en filas del atacante.
const idsVictima = new Set();
for (const filas of Object.values(antesV)) for (const f of filas)
  for (const [k, v] of Object.entries(f))
    if (typeof v === 'string' && /^[a-f0-9]{10,32}$/.test(v) && (k === 'id' || k.endsWith('_id') || k === 'token')) idsVictima.add(v);
idsVictima.delete(V.id);   // el id de la cuenta se chequea aparte

console.log('\n== IDOR: el atacante recorre TODAS las rutas con ids de la víctima ==');
const srv = fs.readFileSync(__dirname + '/server.js', 'utf8');
const rutas = [];
const reRuta = /app\.(get|post|put|patch|delete)\(\s*'(\/api\/[^']+)'/g;
let mm;
while ((mm = reRuta.exec(srv))) rutas.push({ metodo: mm[1].toUpperCase(), ruta: mm[2] });
check('se encontraron las rutas de la API (' + rutas.length + ')', rutas.length > 100);

// Qué id va en cada parámetro según dónde está.
function rellenar(ruta, x, tokenAlumno) {
  return ruta.replace(/:(\w+)/g, (_, p, pos) => {
    const antes = ruta.slice(0, pos);
    if (p === 'token') return tokenAlumno;
    if (p === 'foto') return x.foto;
    if (p === 'envio') return x.envio || 'x';
    if (p === 'ejercicio') return x.ej;
    if (p === 'tipo') return 'nutricion';
    if (p === 'semana' || p === 'n') return '1';
    if (p === 'letra') return 'A';
    if (p === 'fecha') return hoy;
    if (p === 'huella') return 'x';
    // :id según el recurso anterior en la ruta
    const rec = antes.split('/').filter(Boolean).pop();
    return ({
      clientes: x.cliente, rutinas: x.rutina, dias: x.dia, items: x.item, plantillas: x.plantilla,
      'plantilla-dias': x.pdia, 'plantilla-items': x.pitem, pagos: x.pago, turnos: x.turno,
      indicaciones: x.indicacion, documentos: x.doc, grupos: x.grupo, ejercicios: x.ej, cuentas: x.cuentaId,
      mensajes: x.mensaje || 'x', series: x.serie, fotos: x.foto
    })[rec] || x.cliente;
  });
}
// Un cuerpo que mete ids de la víctima en todos los campos que la API conoce.
const cuerpoCon = x => ({
  nombre: 'ATAQUE', texto: 'ATAQUE', nota: 'ATAQUE', cliente_id: x.cliente, ejercicio_id: x.ej, item_id: x.item,
  dia_id: x.dia, rutina_id: x.rutina, plantilla_id: x.plantilla, ids: [x.item2, x.item], tipo: 'biserie',
  monto: 1, fecha: hoy, semana: 1, estado: 'presente', dia_semana: 2, hora: '10:00', duracion: 60, kg: 10, reps: 10,
  numero: 2, peso: 70, series: '9', grupo: 'ATAQUE', clientes: [x.cliente], destino: x.cliente, desde: x.rutina,
  hasta: 2, plan: 'activo', rol: 'admin', cuenta_id: x.cuentaId, esfuerzo: 5, link: 'https://evil.example', capacidad: 3,
  id: x.indicacion, foto: x.foto, documento_id: x.doc, pago_id: x.pago, turno_id: x.turno
});
// Tipos cambiados: objetos, listas y números donde van textos. Nada de esto puede tirar un 500.
const cuerposRaros = [
  { id: { $ne: null }, cliente_id: { a: 1 }, item_id: ['x'], ejercicio_id: 123, dia_id: true, nombre: { toString: 1 }, texto: ['a'], ids: 'x', fecha: 12, semana: 'x', monto: 'mucho', series: {}, reps: [] },
  { nombre: null, cliente_id: null, ids: [null, {}, 1], tipo: {}, semanas: 'x', arranque: {}, nota: 7 },
  [], 'texto suelto', 12345, null
];
const NO_TOCAR = new Set(['POST /api/salir', 'POST /api/registro', 'POST /api/login', 'POST /api/recuperar',
  'POST /api/recuperar/confirmar', 'POST /api/cambiar-clave', 'POST /api/sesion']);
vx.cuentaId = V.id; ax.cuentaId = A.id;
const filtraciones = [], errores500 = [];
const mirar = (etiqueta, r) => {
  const t = r.texto + JSON.stringify(r.data);
  if (t.includes(MARCA) || t.includes(vx.tokenAlumno) || t.includes(V.email)) filtraciones.push(etiqueta + ' -> ' + r.status);
  if (r.status >= 500) errores500.push(etiqueta + ' -> ' + r.status);
};
for (const { metodo, ruta } of rutas) {
  const clave = metodo + ' ' + ruta;
  if (NO_TOCAR.has(clave)) continue;
  // 1) ids de la víctima en la ruta, con la sesión del atacante (o el link de alumno del atacante)
  const p1 = rellenar(ruta, vx, ax.tokenAlumno).replace(/^\/api/, '');
  const esSubida = /documentos|fotos|marca\/logo/.test(ruta) && metodo !== 'GET' && metodo !== 'DELETE';
  const opc = { method: metodo, token: ruta.startsWith('/api/alumno/') ? undefined : A.token };
  if (esSubida) Object.assign(opc, { raw: /fotos/.test(ruta) ? PNG : pdf('ATAQUE'), headers: { 'X-Miniatura': '0' } });
  else if (metodo !== 'GET' && metodo !== 'DELETE') opc.body = cuerpoCon(vx);
  mirar('[ruta] ' + metodo + ' ' + p1, await call(p1, opc));
  // 2) ids propios en la ruta pero de la víctima en el cuerpo (enganchar datos ajenos a lo propio)
  if (metodo === 'DELETE' || metodo === 'GET' || esSubida) continue;
  const p2 = rellenar(ruta, ax, ax.tokenAlumno).replace(/^\/api/, '');
  const tokenPT = ruta.startsWith('/api/alumno/') ? undefined : A.token;
  mirar('[cuerpo] ' + metodo + ' ' + p2, await call(p2, { method: metodo, token: tokenPT, body: cuerpoCon(vx) }));
  // 3) cuerpos con tipos cambiados
  for (const raro of cuerposRaros) mirar('[tipos] ' + metodo + ' ' + p2 + ' ' + JSON.stringify(raro).slice(0, 40), await call(p2, { method: metodo, token: tokenPT, body: raro }));
  // Si alguna ruta le cambió el link al alumno del atacante, se sigue con el nuevo.
  ax.tokenAlumno = (await q('SELECT token FROM clientes WHERE id = ?', [ax.cliente]))[0].token;
}
// 3) GETs con ids de la víctima en la consulta
for (const p of ['/clientes?cliente=' + vx.cliente, '/asistencias?fecha=' + hoy + '&cliente_id=' + vx.cliente,
  '/turnos?cliente_id=' + vx.cliente, '/negocio?mes=' + hoy.slice(0, 7) + '&cuenta=' + V.id, '/exportar?cuenta_id=' + V.id])
  mirar('[query] GET ' + p, await call(p, { token: A.token }));

check('ninguna respuesta al atacante trae datos de la víctima', !filtraciones.length, filtraciones.slice(0, 10).join(' | '));
check('ningún intento tira un error 500', !errores500.length, errores500.slice(0, 10).join(' | '));
const despuesV = await fotoDe(V.id);
const cambiadas = difiere(antesV, despuesV);
check('la víctima quedó exactamente igual (fila por fila, en todas las tablas)', !cambiadas.length,
  cambiadas.map(t => t + ': ' + JSON.stringify(despuesV[t]).slice(0, 200)).join(' | '));
const delAtacante = await fotoDe(A.id);
const enganchados = [];
for (const [t, filas] of Object.entries(delAtacante)) for (const f of filas) for (const [k, v] of Object.entries(f)) {
  if (typeof v !== 'string') continue;
  if (v.includes(MARCA) || idsVictima.has(v) || (v === V.id && k !== 'id')) enganchados.push(`${t}.${k}=${v.slice(0, 40)}`);
}
check('ninguna fila del atacante quedó apuntando a datos de la víctima', !enganchados.length, enganchados.slice(0, 10).join(' | '));
// El barrido regeneró el link del alumno del atacante (POST /clientes/:id/link): se toma el nuevo.
ax.tokenAlumno = (await q('SELECT token FROM clientes WHERE id = ?', [ax.cliente]))[0].token;
const expA = await call('/exportar', { token: A.token });
check('la exportación del atacante no trae nada de la víctima', expA.status === 200 && !expA.texto.includes(MARCA));
// Lo que ve el alumno del atacante tampoco.
const vistaAl = await call('/alumno/' + ax.tokenAlumno);
check('la vista del alumno del atacante no trae nada de la víctima', vistaAl.status === 200 && !vistaAl.texto.includes(MARCA),
  vistaAl.status + ' ' + (vistaAl.texto.includes(MARCA)
    ? vistaAl.texto.slice(Math.max(0, vistaAl.texto.indexOf(MARCA) - 300), vistaAl.texto.indexOf(MARCA) + 50) : vistaAl.texto.slice(0, 200)));
check('la vista del alumno no expone el mail ni datos internos del profe',
  !vistaAl.texto.includes(A.email) && !/password|sesion_version|cuenta_id/.test(vistaAl.texto), vistaAl.texto.slice(0, 200));

console.log('\n== SESIÓN Y JWT ==');
const header = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const sinFirma = header({ alg: 'none', typ: 'JWT' }) + '.' + header({ cuentaId: V.id, v: 0, iat: Math.floor(Date.now() / 1000) }) + '.';
check('un JWT con alg "none" no entra', (await call('/clientes', { token: sinFirma })).status === 401);
check('ni por cookie', (await call('/clientes', { cookie: sinFirma })).status === 401);
const otraClave = jwt.sign({ cuentaId: V.id, v: 0 }, 'clave-adivinada-por-el-atacante-1234567890');
check('un JWT firmado con otra clave no entra', (await call('/clientes', { token: otraClave })).status === 401);
const [h0, , f0] = A.token.split('.');
const cambiado = h0 + '.' + header(Object.assign(jwt.decode(A.token), { cuentaId: V.id })) + '.' + f0;
check('cambiar la cuenta dentro de un JWT válido rompe la firma', (await call('/clientes', { token: cambiado })).status === 401);
const hs512 = jwt.sign({ cuentaId: A.id, v: 0 }, SECRET, { algorithm: 'HS512' });
check('solo se acepta HS256 (otro algoritmo con la misma clave no entra)', (await call('/clientes', { token: hs512 })).status === 401);
const sinV = jwt.sign({ cuentaId: V.id, v: 1 }, SECRET);
check('un JWT con una versión de sesión que no corresponde no entra', (await call('/clientes', { token: sinV })).status === 401);
const fantasma = jwt.sign({ cuentaId: 'noexiste123', v: 0 }, SECRET);
check('un JWT de una cuenta que no existe no entra', (await call('/clientes', { token: fantasma })).status === 401);
check('un token basura no rompe el servidor', (await call('/clientes', { token: 'a.b.c' })).status === 401 &&
  (await call('/clientes', { cookie: '%E0%A4%A' })).status === 401);

console.log('\n== CSRF ==');
const logA = await call('/login', { method: 'POST', body: { email: A.email, password: 'clave12345' } });
const ckA = (logA.headers.get('set-cookie') || '').match(/st_sesion=([^;]*)/)[1];
let sinXst = 0, probadas = 0;
for (const { metodo, ruta } of rutas) {
  if (metodo === 'GET' || ruta.startsWith('/api/alumno/') || NO_TOCAR.has(metodo + ' ' + ruta)) continue;
  probadas++;
  const r = await call(rellenar(ruta, ax, ax.tokenAlumno).replace(/^\/api/, ''), { method: metodo, cookie: ckA, body: {} });
  if (r.status !== 403 && r.status !== 401) sinXst++;
}
check(`todas las escrituras con cookie y sin X-ST se rechazan (${probadas} rutas)`, sinXst === 0, sinXst + ' pasaron');
const evil = await call('/clientes', { method: 'POST', cookie: ckA, xst: true, body: { nombre: 'x' }, headers: { Origin: 'https://evil.example' } });
check('un pedido desde otro origen no recibe permiso CORS', !evil.headers.get('access-control-allow-origin'));
const pre = await call('/clientes', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-st' } });
check('el preflight CORS no habilita a otros sitios a mandar X-ST', !pre.headers.get('access-control-allow-origin') && !/x-st/i.test(pre.headers.get('access-control-allow-headers') || ''));

console.log('\n== PERMISOS: admin, plan pausado, asignación masiva ==');
const rutasAdmin = rutas.filter(r => r.ruta.startsWith('/api/admin'));
let adminAbiertas = [];
for (const { metodo, ruta } of rutasAdmin) {
  const r = await call(rellenar(ruta, vx, '').replace(/^\/api/, ''), { method: metodo, token: A.token, body: metodo === 'GET' ? undefined : { plan: 'activo', rol: 'admin' } });
  if (r.status !== 403) adminAbiertas.push(metodo + ' ' + ruta + ' -> ' + r.status);
}
check(`un PT común no entra a ninguna ruta de admin (${rutasAdmin.length})`, !adminAbiertas.length, adminAbiertas.join(' | '));
const masivo = await call('/registro', { method: 'POST', body: { email: `masivo${s}@x.com`, password: 'clave12345', nombre: 'M', rol: 'admin', plan: 'activo', id: V.id } });
const filaM = (await q('SELECT id, rol, plan FROM cuentas WHERE email = ?', [`masivo${s}@x.com`]))[0];
check('registrarse mandando rol/plan/id no los toma', masivo.data.rol === 'pt' && filaM.rol === 'pt' && filaM.plan === 'prueba' && filaM.id !== V.id, JSON.stringify(filaM));
const proto = await call('/registro', { method: 'POST', raw: `{"email":"proto${s}@x.com","password":"clave12345","nombre":"P","__proto__":{"rol":"admin","esAdmin":true},"constructor":{"prototype":{"rol":"admin"}}}`, headers: { 'Content-Type': 'application/json' } });
check('prototype pollution en el registro no da admin', proto.data.rol === 'pt' && ({}).rol === undefined);
const perf = await call('/perfil', { method: 'PATCH', token: A.token, body: { capacidad: 3, rol: 'admin', plan: 'activo', email: V.email, password: 'x' } });
const filaA = (await q('SELECT rol, email FROM cuentas WHERE id = ?', [A.id]))[0];
check('editar el perfil solo cambia la capacidad', perf.status === 200 && filaA.rol === 'pt' && filaA.email === A.email);
await call('/clientes/' + ax.cliente, { method: 'PATCH', token: A.token, body: { nombre: 'Movido', cuenta_id: V.id, token: vx.tokenAlumno, id: vx.cliente } });
const cm = (await q('SELECT cuenta_id, token FROM clientes WHERE id = ?', [ax.cliente]))[0];
check('editar un alumno no permite moverlo de cuenta ni cambiarle el link', cm && cm.cuenta_id === A.id && cm.token !== vx.tokenAlumno);
const perfilA = await call('/perfil', { token: A.token });
check('el perfil nunca devuelve el hash de la contraseña', !/\$2[aby]\$/.test(perfilA.texto) && !('password' in perfilA.data));
const P = await nuevaCuenta('pausada', 'pausado');
check('una cuenta pausada no lee datos', (await call('/clientes', { token: P.token })).status === 403);
check('ni escribe', (await call('/clientes', { method: 'POST', token: P.token, body: { nombre: 'x' } })).status === 403);
check('pero puede ver su perfil y escribirnos', (await call('/perfil', { token: P.token })).status === 200);

console.log('\n== INYECCIÓN SQL ==');
const inyecciones = ["' OR '1'='1", "' OR 1=1 --", "\"; DROP TABLE cuentas; --", "1 UNION SELECT password FROM cuentas --", "%' --", "') OR ('1'='1"];
let sqlMal = [];
for (const iny of inyecciones) {
  const l = await call('/login', { method: 'POST', body: { email: iny, password: iny } });
  if (l.status === 200 || l.status >= 500) sqlMal.push('login ' + l.status);
  const l2 = await call('/login', { method: 'POST', body: { email: V.email + "' --", password: 'x' } });
  if (l2.status === 200) sqlMal.push('login con comentario');
  for (const p of ['/clientes/' + encodeURIComponent(iny), '/rutinas/' + encodeURIComponent(iny), '/negocio?mes=' + encodeURIComponent(iny),
                   '/asistencias?fecha=' + encodeURIComponent(iny), '/clientes/' + ax.cliente + '/evolucion/' + encodeURIComponent(iny)]) {
    const r = await call(p, { token: A.token });
    if (r.status >= 500 || r.texto.includes(MARCA) || /\$2[aby]\$/.test(r.texto)) sqlMal.push(p + ' ' + r.status);
  }
  const al = await call('/alumno/' + encodeURIComponent(iny), {});
  if (al.status === 200 || al.status >= 500) sqlMal.push('alumno ' + al.status);
  const cr = await call('/clientes', { method: 'POST', token: A.token, body: { nombre: iny } });
  if (cr.status >= 500) sqlMal.push('crear ' + cr.status);
}
check('ningún intento de inyección SQL entra, filtra ni rompe', !sqlMal.length, sqlMal.slice(0, 8).join(' | '));
check('la tabla de cuentas sigue ahí', (await q('SELECT COUNT(*) AS n FROM cuentas'))[0].n > 0);
// Cualquier texto con SQL que meta datos del pedido pegados (en vez de con "?") es sospechoso.
const sqlPegado = srv.split('\n').filter(l => /\b(SELECT|INSERT|UPDATE|DELETE|WHERE|ORDER BY)\b/.test(l) &&
  (/\$\{[^}]*req\.(body|query|params)/.test(l) || /['"`]\s*\+\s*req\.(body|query|params)/.test(l)));
check('en el código no hay SQL armado con datos del pedido', !sqlPegado.length, sqlPegado.slice(0, 3).join(' | '));

console.log('\n== ARCHIVOS: recorrido de carpetas y archivos privados ==');
const privados = ['/server.js', '/package.json', '/.env', '/.git/config', '/test.db', '/CLAUDE.md', '/node_modules/express/package.json',
  '/../server.js', '/%2e%2e/server.js', '/vendor/..%2f..%2fserver.js', '/icons/..%2f..%2fserver.js', '/public/index.html',
  '/%2e%2e%2f%2e%2e%2fserver.js', '/..%5cserver.js', '/sw.js/../server.js', '/cuestionario-base.json', '/schema.sql'];
let expuestos = [];
for (const p of privados) {
  const r = await fetch(RAIZ + p, { redirect: 'manual' }).catch(() => null);
  if (!r) continue;
  const t = await r.text();
  if (r.status === 200 && (/require\(|"dependencies"|JWT_SECRET|\[core\]|SQLite format|CREATE TABLE|"preguntas"/.test(t))) expuestos.push(p);
}
check('no se puede bajar código, configuración ni la base', !expuestos.length, expuestos.join(' | '));
const idx = await fetch(RAIZ + '/');
const html = await idx.text();
check('la página no lleva el JSX sin compilar ni secretos', !/text\/babel/.test(html) && !/JWT_SECRET|TURSO/.test(html));

console.log('\n== FUERZA BRUTA ==');
const ipBF = '10.200.1.1';
let bloqueado = false;
for (let i = 0; i < 12 && !bloqueado; i++)
  bloqueado = (await call('/login', { method: 'POST', ip: ipBF, body: { email: V.email, password: 'mala' + i } })).status === 429;
check('probar contraseñas de una cuenta se frena', bloqueado);
// Rociado: muchas cuentas desde la misma IP, una clave cada una.
const ipSpray = '10.200.2.2';
let sprayFrenado = false;
for (let i = 0; i < 60 && !sprayFrenado; i++)
  sprayFrenado = (await call('/login', { method: 'POST', ip: ipSpray, body: { email: `spray${i}${s}@x.com`, password: 'Password123' } })).status === 429;
check('probar una clave contra muchas cuentas desde la misma IP se frena', sprayFrenado);
// Distribuido: la misma cuenta desde muchas IPs.
let distFrenado = false;
for (let i = 0; i < 60 && !distFrenado; i++)
  distFrenado = (await call('/login', { method: 'POST', ip: '10.201.' + i + '.9', body: { email: A.email, password: 'mala' + i } })).status === 429;
check('probar claves de una cuenta desde muchas IPs también se frena', distFrenado);
const ipLink = '10.200.3.3';
let linkFrenado = false;
for (let i = 0; i < 40 && !linkFrenado; i++)
  linkFrenado = (await call('/alumno/' + crypto.randomBytes(8).toString('hex'), { ip: ipLink })).status === 429;
check('adivinar links de alumnos se frena', linkFrenado);
check('y el bloqueo no deja entrar ni con un link válido desde esa IP', (await call('/alumno/' + ax.tokenAlumno, { ip: ipLink })).status === 429);

console.log('\n== RECUPERACIÓN DE CONTRASEÑA ==');
const R = await nuevaCuenta('recup');
const existe = await call('/recuperar', { method: 'POST', body: { email: R.email } });
const noExiste = await call('/recuperar', { method: 'POST', body: { email: `nadie${s}@x.com` } });
check('la respuesta es igual exista o no la cuenta', existe.status === noExiste.status && JSON.stringify(existe.data) === JSON.stringify(noExiste.data));
const tiempo = async email => { const t = Date.now(); await call('/recuperar', { method: 'POST', body: { email } }); return Date.now() - t; };
const ts = [];
for (let i = 0; i < 2; i++) ts.push(await tiempo(R.email) - await tiempo(`nadie${i}${s}@x.com`));
check('y tarda lo mismo (no delata por la demora)', ts.every(d => Math.abs(d) < 400), ts.join(','));
const pedidos = await q('SELECT * FROM recuperaciones WHERE cuenta_id = ?', [R.id]);
check('en la base se guarda el hash del token, no el token', pedidos.length > 0 && pedidos.every(p => /^[a-f0-9]{64}$/.test(p.token_hash)));
// Inundar el mail de la víctima desde muchas IPs.
for (let i = 0; i < 10; i++) await call('/recuperar', { method: 'POST', ip: '10.202.' + i + '.1', body: { email: R.email } });
const nPedidos = Number((await q('SELECT COUNT(*) AS n FROM recuperaciones WHERE cuenta_id = ?', [R.id]))[0].n);
check('no se puede inundar de mails de recuperación a una cuenta (aunque cambien de IP)', nPedidos <= 5, nPedidos + ' pedidos');
// Token conocido para probar el flujo (se inserta el hash como lo haría el servidor).
const tok = crypto.randomBytes(32).toString('hex');
const hashTok = crypto.createHash('sha256').update(tok).digest('hex');
await q('UPDATE recuperaciones SET usado = ? WHERE cuenta_id = ? AND usado IS NULL', [new Date().toISOString(), R.id]);
await q('INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira) VALUES (?,?,?,?,?)',
  ['rp' + s, R.id, hashTok, new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString()]);
const sesVieja = (await call('/login', { method: 'POST', body: { email: R.email, password: 'clave12345' } })).data.token;
check('un token inventado no sirve', (await call('/recuperar/confirmar', { method: 'POST', body: { token: crypto.randomBytes(32).toString('hex'), nueva: 'nuevaClave99' } })).status === 400);
check('un token vacío o raro no rompe', (await call('/recuperar/confirmar', { method: 'POST', body: { token: { $ne: null }, nueva: 'nuevaClave99' } })).status === 400);
check('una clave nueva corta se rechaza', (await call('/recuperar/confirmar', { method: 'POST', body: { token: tok, nueva: 'corta' } })).status === 400);
const conf = await call('/recuperar/confirmar', { method: 'POST', body: { token: tok, nueva: 'nuevaClave99' } });
check('con el token correcto se cambia la contraseña', conf.status === 200);
check('el token no se puede usar dos veces', (await call('/recuperar/confirmar', { method: 'POST', body: { token: tok, nueva: 'otraClave99' } })).status === 400);
check('las sesiones abiertas antes del cambio se cierran', (await call('/clientes', { token: sesVieja })).status === 401);
check('la clave vieja ya no entra', (await call('/login', { method: 'POST', body: { email: R.email, password: 'clave12345' } })).status === 401);
check('la nueva sí', (await call('/login', { method: 'POST', body: { email: R.email, password: 'nuevaClave99' } })).status === 200);
const tokV = crypto.randomBytes(32).toString('hex');
await q('INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira) VALUES (?,?,?,?,?)',
  ['rv' + s, R.id, crypto.createHash('sha256').update(tokV).digest('hex'), new Date().toISOString(), new Date(Date.now() - 1000).toISOString()]);
check('un token vencido no sirve', (await call('/recuperar/confirmar', { method: 'POST', body: { token: tokV, nueva: 'nuevaClave77' } })).status === 400);
const cambioOk = await call('/cambiar-clave', { method: 'POST', token: (await call('/login', { method: 'POST', body: { email: R.email, password: 'nuevaClave99' } })).data.token,
  body: { actual: 'nuevaClave99', nueva: 'terceraClave99' } });
check('cambiar la clave estando adentro funciona', cambioOk.status === 200);
const tokP = crypto.randomBytes(32).toString('hex');
await q('INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira, usado) VALUES (?,?,?,?,?,NULL)',
  ['rq' + s, R.id, crypto.createHash('sha256').update(tokP).digest('hex'), new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString()]);
await call('/cambiar-clave', { method: 'POST', token: cambioOk.data.token, body: { actual: 'terceraClave99', nueva: 'cuartaClave99' } });
check('cambiar la clave anula los links de recuperación pendientes',
  (await call('/recuperar/confirmar', { method: 'POST', body: { token: tokP, nueva: 'robada12345' } })).status === 400);
// Dos pedidos a la vez con el mismo link: solo uno puede pasar.
const tokC = crypto.randomBytes(32).toString('hex');
await q('INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira) VALUES (?,?,?,?,?)',
  ['rc' + s, R.id, crypto.createHash('sha256').update(tokC).digest('hex'), new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString()]);
const carrera = await Promise.all([1, 2, 3].map(i => call('/recuperar/confirmar', { method: 'POST', body: { token: tokC, nueva: 'carrera' + i + 'xxxx' } })));
check('un link usado en paralelo solo cambia la clave una vez', carrera.filter(r => r.status === 200).length === 1, carrera.map(r => r.status).join(','));
check('el link del mail no se arma con el Host del pedido', !/req\.get\('host'\)[^\n]*recuperar=/.test(srv.slice(srv.indexOf("app.post('/api/recuperar'"), srv.indexOf("app.post('/api/recuperar/confirmar'"))));

console.log('\n== MAILS (panel de admin) ==');
const AD = await nuevaCuenta('admmail');
await q("UPDATE cuentas SET rol = 'admin' WHERE id = ?", [AD.id]);
const est = await call('/admin/mail', { token: AD.token });
check('el admin ve el estado del envío de mails', est.status === 200 && 'proveedor' in est.data && Array.isArray(est.data.avisos), JSON.stringify(est.data));
check('el estado no muestra las claves del proveedor', !/re_[A-Za-z0-9]{8,}|xkeysib-/.test(est.texto));
check('un PT común no ve el estado de los mails', (await call('/admin/mail', { token: A.token })).status === 403);
check('ni puede mandar mails de prueba', (await call('/admin/mail/prueba', { method: 'POST', token: A.token, body: {} })).status === 403);
const prueba = await call('/admin/mail/prueba', { method: 'POST', token: AD.token, body: { para: 'tercero@evil.example' } });
check('el mail de prueba solo va al propio admin (o avisa qué falta)',
  (prueba.status === 200 && prueba.data.para === AD.email) || (prueba.status >= 400 && typeof prueba.data.error === 'string'), JSON.stringify(prueba.data));
const linkAd = await call('/admin/cuentas/' + R.id + '/recuperacion', { method: 'POST', token: AD.token, body: { enviar: true } });
check('el admin genera el link de contraseña de una cuenta (y lo intenta mandar)', linkAd.status === 200 && /\?recuperar=[a-f0-9]{64}$/.test(linkAd.data.link), JSON.stringify(linkAd.data));
check('ese link funciona', (await call('/recuperar/confirmar', { method: 'POST', body: { token: linkAd.data.link.split('=')[1], nueva: 'desdeAdmin99' } })).status === 200);

console.log('\n== CABECERAS, ERRORES Y ARCHIVOS SUBIDOS ==');
const hh = idx.headers;
check('CSP sin unsafe-eval ni scripts inline', /script-src 'self' https:\/\/unpkg\.com(;|$)/.test(hh.get('content-security-policy') || '') && !/unsafe-eval/.test(hh.get('content-security-policy')));
check('CSP con object-src none y frame-ancestors', /object-src 'none'/.test(hh.get('content-security-policy')) && /frame-ancestors/.test(hh.get('content-security-policy')));
check('nosniff, HSTS, X-Frame-Options y Referrer-Policy', hh.get('x-content-type-options') === 'nosniff' && /max-age=\d{7,}/.test(hh.get('strict-transport-security') || '') &&
  !!hh.get('x-frame-options') && !!hh.get('referrer-policy'));
check('no anuncia que es Express', !hh.get('x-powered-by'));
const api = await call('/clientes', { token: A.token });
check('los datos privados de la API no se guardan en cachés (no-store)', /no-store/.test(api.headers.get('cache-control') || ''), api.headers.get('cache-control'));
check('la API no se puede incrustar desde otros sitios (CORP)', api.headers.get('cross-origin-resource-policy') === 'same-origin');
const mal = await call('/clientes', { method: 'POST', token: A.token, raw: '{"nombre": ', headers: { 'Content-Type': 'application/json' } });
check('un JSON roto da 400 sin detalles internos', mal.status === 400 && !/at |node_modules|SyntaxError/.test(mal.texto));
const grande = await call('/clientes', { method: 'POST', token: A.token, raw: JSON.stringify({ nombre: 'x'.repeat(3 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json' } });
check('un pedido gigante se corta (413)', grande.status === 413);
const nada = await call('/no-existe-esta-ruta', { token: A.token });
check('una ruta de API inexistente responde 404 en JSON (no la página)', nada.status === 404 && typeof nada.data.error === 'string');
const refl = await call('/<script>alert(1)</script>', {});
check('una ruta inexistente no refleja HTML', !refl.texto.includes('<script>alert(1)</script>'));
const docA = await fetch(B + '/documentos/' + ax.doc + '/archivo', { headers: { Authorization: 'Bearer ' + A.token } });
check('los PDF se sirven aislados (CSP sandbox) y sin caché', /sandbox/.test(docA.headers.get('content-security-policy') || '') && /no-store/.test(docA.headers.get('cache-control') || ''));
const htmlPdf = await call('/clientes/' + ax.cliente + '/documentos/nutricion', { method: 'POST', token: A.token, raw: Buffer.from('<html><script>alert(1)</script></html>') });
check('un HTML disfrazado de PDF se rechaza', htmlPdf.status === 400);
const svgFoto = await call('/alumno/' + ax.tokenAlumno + '/fotos', { method: 'POST', raw: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), headers: { 'X-Miniatura': '0' } });
check('un SVG con código no pasa como foto', svgFoto.status === 400);
const fotoV = await fetch(B + '/alumno/' + ax.tokenAlumno + '/fotos/' + ax.fotoAlumno);
check('las fotos se sirven con nosniff, sandbox y sin caché', fotoV.headers.get('x-content-type-options') === 'nosniff' &&
  /sandbox/.test(fotoV.headers.get('content-security-policy') || '') && /no-store/.test(fotoV.headers.get('cache-control') || ''));
const xss = await call('/ejercicios', { method: 'POST', token: A.token, body: { nombre: 'X', video_url: 'javascript:alert(document.cookie)' } });
check('un link de video javascript: se rechaza', xss.status === 400);
const xss2 = await call('/cobro', { method: 'PUT', token: A.token, body: { link: 'javascript:alert(1)//https://mpago.la' } });
check('un link de cobro javascript: se rechaza', xss2.status === 400);
const xss3 = await call('/cobro', { method: 'PUT', token: A.token, body: { link: 'data:text/html,<script>alert(1)</script>' } });
check('un link de cobro data: se rechaza', xss3.status === 400 || !/^data:/.test(xss3.data.link || ''));
const front = fs.readFileSync(__dirname + '/public/index.html', 'utf8');
check('el frontend no usa dangerouslySetInnerHTML, eval ni new Function', !/dangerouslySetInnerHTML|\beval\(|new Function\(/.test(front));
check('el frontend saca el token de recuperación de la barra de direcciones', /recuperar[\s\S]{0,400}replaceState/.test(front.slice(front.indexOf('function App()'))));

console.log(`\n===== ${ok} pruebas OK, ${fail} fallas =====`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
