// server.js — SmartTrainner
// Node.js + Express + Turso (@libsql/client) + JWT
//
// Variables de entorno:
//   TURSO_URL, TURSO_TOKEN, JWT_SECRET, ADMIN_EMAIL (opcional), PORT (opcional)

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { createClient } = require('@libsql/client');

const app = express();
app.disable('x-powered-by');
// Detrás del proxy del hosting, req.ip tiene que ser la IP real del usuario:
// si no, todos comparten el mismo contador de intentos (y se bloquean entre sí).
// TRUST_PROXY=0 si el servidor está expuesto directo, sin proxy adelante.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));
app.use(express.json({ limit: '2mb' }));

// Cabeceras de seguridad básicas (sin dependencias extra).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Solo se ejecutan scripts propios y las versiones fijas de unpkg: nada escrito
  // dentro de la página ni armado con eval. Los datos solo viajan a nuestro servidor.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'"
  ].join('; '));
  next();
});
/* ------------------------------------------------------------------
   FRONTEND COMPILADO
   El código de la app (JSX) se compila una sola vez al arrancar el servidor,
   en vez de en cada celular. Carga más rápido y permite la política de
   seguridad estricta (sin 'unsafe-eval' ni scripts sueltos en la página).
   Si existe public/vendor/xlsx.full.min.js, se usa esa versión de la
   librería de Excel en lugar de la de unpkg.
------------------------------------------------------------------- */
const fs = require('fs');
const path = require('path');
const PUBLICO = path.join(__dirname, 'public');
const XLSX_LOCAL = path.join(PUBLICO, 'vendor', 'xlsx.full.min.js');

function armarFrontend() {
  let html = fs.readFileSync(path.join(PUBLICO, 'index.html'), 'utf8');
  const marca = '<script type="text/babel">';
  const ini = html.indexOf(marca), fin = html.indexOf('</script>', ini);
  if (ini < 0 || fin < 0) throw new Error('No encontré el código de la app en public/index.html');
  const { code } = require('@babel/core').transformSync(html.slice(ini + marca.length, fin), {
    babelrc: false, configFile: false, sourceType: 'script', comments: false,
    presets: [[require.resolve('@babel/preset-react'), { runtime: 'classic' }]]
  });
  const huella = crypto.createHash('sha256').update(code).digest('hex').slice(0, 12);
  html = html.slice(0, ini) + `<script src="/app.${huella}.js"></script>` + html.slice(fin + '</script>'.length);
  // La página del alumno reemplaza este link por el de su propio manifiesto.
  if (!html.includes('href="/manifest.webmanifest"')) throw new Error('Falta el link al manifiesto en public/index.html');
  if (fs.existsSync(XLSX_LOCAL)) {
    const antes = html;
    html = html.replace(/<script src="https:\/\/unpkg\.com\/xlsx@[^>]*><\/script>/, '<script src="/vendor/xlsx.full.min.js"></script>');
    if (html === antes) throw new Error('No encontré la etiqueta de xlsx para reemplazarla por la local');
  }
  return { html, js: code, huella };
}
const FRONT = armarFrontend();
console.log('Frontend compilado (' + FRONT.huella + ')' + (fs.existsSync(XLSX_LOCAL) ? ' con xlsx local.' : '.'));

const enviarApp = (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('html').send(FRONT.html); };
app.get(['/', '/index.html'], enviarApp);
app.get('/app.:huella.js', (req, res) => {
  if (req.params.huella !== FRONT.huella) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('application/javascript').send(FRONT.js);
});
// El service worker (app instalable) se pide siempre de nuevo para que las
// actualizaciones lleguen. Lleva su propia CSP: guarda React y las fuentes para
// usarlas sin conexión, y eso necesita poder pedirlas a unpkg y a Google Fonts.
app.get('/sw.js', (req, res) => {
  res.set({ 'Cache-Control': 'no-cache',
            'Content-Security-Policy': "default-src 'self'; connect-src 'self' https://unpkg.com " +
              'https://fonts.googleapis.com https://fonts.gstatic.com' });
  res.type('application/javascript').sendFile(path.join(PUBLICO, 'sw.js'));
});
app.use(express.static('public', { index: false }));

const db = createClient({
  url: process.env.TURSO_URL,
  authToken: process.env.TURSO_URL && process.env.TURSO_URL.startsWith('file:')
    ? undefined : process.env.TURSO_TOKEN
});

const uid = () => crypto.randomBytes(9).toString('hex');
// Link del alumno: 16 caracteres (64 bits). Los links viejos de 10 siguen andando.
const codigo = () => crypto.randomBytes(8).toString('hex');
// "Hoy" es el día de Argentina, no el de Greenwich: si no, después de las 21 h
// la app ya vivía en el día siguiente.
const ZONA = process.env.ZONA_HORARIA || 'America/Argentina/Buenos_Aires';
const formatoDia = new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit' });
const hoy = () => formatoDia.format(new Date());

/* Duración del plan: vence el mismo día del mes siguiente.
   dia_cobro guarda el día original, para que un alta del 31 no se corra:
   31/01 -> 28/02 -> 31/03 -> 30/04 ... */
const diasDelMes = (a, m) => new Date(Date.UTC(a, m, 0)).getUTCDate();   // m: 1 a 12
function sumarMes(fecha, ancla) {
  const [a, m, d] = String(fecha).split('-').map(Number);
  const na = m === 12 ? a + 1 : a, nm = m === 12 ? 1 : m + 1;
  const dia = Math.min(ancla || d, diasDelMes(na, nm));
  return `${na}-${String(nm).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}
const aUTC = f => { const [a, m, d] = String(f).split('-').map(Number); return Date.UTC(a, m - 1, d); };
const diasEntre = (desde, hasta) => Math.round((aUTC(hasta) - aUTC(desde)) / 864e5);
const diaDe = f => Number(String(f).slice(8, 10));
const dos = n => String(n).padStart(2, '0');
// Día de la semana (0 = domingo) y sumas de días, sin depender del huso del servidor.
const diaSemana = f => new Date(aUTC(f)).getUTCDay();
const sumarDias = (f, n) => new Date(aUTC(f) + n * 864e5).toISOString().slice(0, 10);
const mesAnterior = m => { const [a, n] = m.split('-').map(Number); return n === 1 ? `${a - 1}-12` : `${a}-${dos(n - 1)}`; };
// Próximo cumpleaños a partir de hoy (el 29/02 se festeja el 28 en los años comunes).
function proximoCumple(nacimiento, h) {
  const [an, m, d] = String(nacimiento).split('-').map(Number);
  const en = a => `${a}-${dos(m)}-${dos(Math.min(d, diasDelMes(a, m)))}`;
  let f = en(Number(h.slice(0, 4)));
  if (f < h) f = en(Number(h.slice(0, 4)) + 1);
  return { fecha: f, dias: diasEntre(h, f), cumple: Number(f.slice(0, 4)) - an };
}
const VENTANA_RENOVAR = 7;   // días antes del vencimiento en que ya se puede renovar
const DIAS_INACTIVO = 7;     // sin anotar ni venir en estos días, el alumno aparece en "Hoy"
const ahora = () => new Date().toISOString();
const ruta = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------------
   ARRANQUE: crea las tablas y agrega columnas nuevas si faltan.
   Sirve tanto para una base vacía como para una que ya está en uso.
------------------------------------------------------------------- */
const TABLAS = [
  `CREATE TABLE IF NOT EXISTS cuentas (
     id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL,
     nombre TEXT NOT NULL, rol TEXT NOT NULL DEFAULT 'pt',
     plan TEXT NOT NULL DEFAULT 'prueba', creada TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS clientes (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, nombre TEXT NOT NULL,
     contacto TEXT, inicio TEXT, token TEXT NOT NULL UNIQUE, activo INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS ejercicios (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, nombre TEXT NOT NULL,
     grupo TEXT, video_url TEXT, video_file TEXT)`,
  `CREATE TABLE IF NOT EXISTS rutinas (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     nombre TEXT NOT NULL, inicio TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rutina_dias (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, rutina_id TEXT NOT NULL,
     orden INTEGER NOT NULL, nombre TEXT, dia_sugerido TEXT)`,
  `CREATE TABLE IF NOT EXISTS rutina_items (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, dia_id TEXT NOT NULL,
     ejercicio_id TEXT NOT NULL, orden INTEGER NOT NULL DEFAULT 0,
     series TEXT, reps TEXT, nota TEXT)`,
  `CREATE TABLE IF NOT EXISTS series_log (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     ejercicio_id TEXT NOT NULL, fecha TEXT NOT NULL, kg REAL, reps INTEGER)`,
  `CREATE TABLE IF NOT EXISTS seguimiento (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     fecha TEXT NOT NULL, peso REAL, nota TEXT, foto_url TEXT)`,
  // Agenda: horario semanal fijo de cada alumno.
  `CREATE TABLE IF NOT EXISTS turnos (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     dia_semana INTEGER NOT NULL, hora TEXT NOT NULL, duracion INTEGER NOT NULL DEFAULT 60,
     nota TEXT)`,
  // Grupos musculares configurables por el entrenador.
  `CREATE TABLE IF NOT EXISTS grupos (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, nombre TEXT NOT NULL)`,
  // Plantillas propias del entrenador.
  `CREATE TABLE IF NOT EXISTS plantillas (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, nombre TEXT NOT NULL, creada TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS plantilla_dias (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, plantilla_id TEXT NOT NULL,
     orden INTEGER NOT NULL, nombre TEXT, dia_sugerido TEXT)`,
  `CREATE TABLE IF NOT EXISTS plantilla_items (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, dia_id TEXT NOT NULL,
     ejercicio_id TEXT NOT NULL, orden INTEGER NOT NULL DEFAULT 0,
     series TEXT, reps TEXT, nota TEXT)`,
  // Pedidos de recuperación de contraseña. Se guarda el hash del token, no el token.
  `CREATE TABLE IF NOT EXISTS recuperaciones (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, token_hash TEXT NOT NULL,
     creado TEXT NOT NULL, expira TEXT NOT NULL, usado TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_recup_hash ON recuperaciones(token_hash)`,
  // Observación del alumno sobre un ejercicio, una por día.
  `CREATE TABLE IF NOT EXISTS observaciones (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     item_id TEXT, ejercicio_id TEXT NOT NULL, fecha TEXT NOT NULL, semana INTEGER,
     texto TEXT NOT NULL, creado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_obs_cliente ON observaciones(cliente_id, fecha)`,
  // Indicaciones que el entrenador le deja al alumno. Vale la última; las
  // anteriores quedan como historial.
  `CREATE TABLE IF NOT EXISTS indicaciones (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     texto TEXT NOT NULL, creado TEXT NOT NULL, leida TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_indic_cliente ON indicaciones(cliente_id, creado)`,
  // Asistencia: quién vino y quién faltó, por fecha.
  `CREATE TABLE IF NOT EXISTS asistencias (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     fecha TEXT NOT NULL, estado TEXT NOT NULL, creado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_asistencias ON asistencias(cuenta_id, fecha)`,
  // Consultas y sugerencias que los entrenadores mandan desde la app.
  `CREATE TABLE IF NOT EXISTS mensajes (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, tipo TEXT NOT NULL, texto TEXT NOT NULL,
     estado TEXT NOT NULL DEFAULT 'abierto', respuesta TEXT, creado TEXT NOT NULL, respondido TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_mensajes_cuenta ON mensajes(cuenta_id)`,
  // Cobros: cada pago que el alumno le hace al entrenador. "vence" guarda hasta
  // cuándo quedó el plan con ese pago, para el recibo y el historial.
  `CREATE TABLE IF NOT EXISTS pagos (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     fecha TEXT NOT NULL, monto REAL NOT NULL, medio TEXT, nota TEXT, vence TEXT, creado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_pagos_cuenta ON pagos(cuenta_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS ix_pagos_cliente ON pagos(cliente_id, fecha)`,
  // Entrenamiento terminado: el alumno cierra el día y cuenta cómo le fue. Uno por día de rutina y fecha.
  `CREATE TABLE IF NOT EXISTS sesiones (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     rutina_id TEXT, dia_id TEXT NOT NULL, fecha TEXT NOT NULL, semana INTEGER,
     esfuerzo INTEGER, nota TEXT, duracion INTEGER, creado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_sesiones_cliente ON sesiones(cliente_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS ix_sesiones_cuenta ON sesiones(cuenta_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS ix_clientes_cuenta ON clientes(cuenta_id)`,
  `CREATE INDEX IF NOT EXISTS ix_clientes_token ON clientes(token)`,
  `CREATE INDEX IF NOT EXISTS ix_ejercicios_cuenta ON ejercicios(cuenta_id)`,
  `CREATE INDEX IF NOT EXISTS ix_rutinas_cliente ON rutinas(cliente_id)`,
  `CREATE INDEX IF NOT EXISTS ix_dias_rutina ON rutina_dias(rutina_id)`,
  `CREATE INDEX IF NOT EXISTS ix_items_dia ON rutina_items(dia_id)`,
  `CREATE INDEX IF NOT EXISTS ix_series_cliente ON series_log(cliente_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS ix_seguimiento_cliente ON seguimiento(cliente_id, fecha)`,
  `CREATE INDEX IF NOT EXISTS ix_turnos_cuenta ON turnos(cuenta_id)`,
  `CREATE INDEX IF NOT EXISTS ix_grupos_cuenta ON grupos(cuenta_id)`
];

// Columnas agregadas después del primer deploy.
const COLUMNAS = [
  ['series_log', 'rutina_id', 'TEXT'],
  ['series_log', 'dia_id', 'TEXT'],
  ['series_log', 'item_id', 'TEXT'],
  ['series_log', 'semana', 'INTEGER'],
  ['series_log', 'creado', 'TEXT'],
  ['seguimiento', 'semana', 'INTEGER'],
  ['seguimiento', 'creado', 'TEXT'],
  ['clientes', 'peso_inicial', 'REAL'],
  ['clientes', 'altura', 'REAL'],
  ['clientes', 'notas', 'TEXT'],
  ['cuentas', 'sesiones_desde', 'TEXT'],
  ['cuentas', 'sesion_version', 'INTEGER'],
  ['cuentas', 'capacidad', 'INTEGER'],
  ['series_log', 'numero', 'INTEGER'],
  // Peso de referencia que arrastra la rutina al renovarla.
  ['rutina_items', 'peso_sugerido', 'TEXT'],
  ['plantilla_items', 'peso_sugerido', 'TEXT'],
  // Marca los ejercicios que vienen de ejemplo, para poder borrarlos de una.
  ['ejercicios', 'ejemplo', 'INTEGER'],
  ['grupos', 'ejemplo', 'INTEGER'],
  // Plan mensual: cuándo vence y qué día del mes se cobra.
  ['clientes', 'vence', 'TEXT'],
  ['clientes', 'dia_cobro', 'INTEGER'],
  // Marca propia del entrenador (plan completo): lo que ve su alumno.
  ['cuentas', 'marca_nombre', 'TEXT'],
  ['cuentas', 'marca_color', 'TEXT'],
  ['cuentas', 'marca_logo', 'TEXT'],        // imagen en base64
  ['cuentas', 'marca_logo_tipo', 'TEXT'],   // image/png, image/jpeg o image/webp
  ['cuentas', 'marca_version', 'INTEGER'],
  // Cobros y reportes: cuota mensual, cumpleaños, alta y baja del alumno.
  ['clientes', 'precio', 'REAL'],
  ['clientes', 'nacimiento', 'TEXT'],
  ['clientes', 'creado', 'TEXT'],
  ['clientes', 'baja', 'TEXT'],
  // Prescripción de cada ejercicio: pausa en segundos, intensidad ("RPE 8", "RIR 2",
  // "70%"), tempo ("3-1-1-0") y bloque de superserie (los de la misma letra van seguidos).
  ['rutina_items', 'descanso', 'INTEGER'],
  ['rutina_items', 'intensidad', 'TEXT'],
  ['rutina_items', 'tempo', 'TEXT'],
  ['rutina_items', 'bloque', 'TEXT'],
  ['plantilla_items', 'descanso', 'INTEGER'],
  ['plantilla_items', 'intensidad', 'TEXT'],
  ['plantilla_items', 'tempo', 'TEXT'],
  ['plantilla_items', 'bloque', 'TEXT']
];

async function prepararBase() {
  for (const sql of TABLAS) await db.execute(sql);
  for (const [tabla, col, tipo] of COLUMNAS) {
    const info = await db.execute(`PRAGMA table_info(${tabla})`);
    if (!info.rows.some(r => r.name === col))
      await db.execute(`ALTER TABLE ${tabla} ADD COLUMN ${col} ${tipo}`);
  }
  // Una sola fila por serie (alumno, día, ejercicio de la rutina, número). Con dos toques
  // seguidos en "Guardar" se colaban duplicadas: se deja la última y el índice lo impide.
  await db.execute(
    `DELETE FROM series_log WHERE item_id IS NOT NULL AND numero IS NOT NULL AND rowid NOT IN (
       SELECT MAX(rowid) FROM series_log WHERE item_id IS NOT NULL AND numero IS NOT NULL
        GROUP BY cliente_id, fecha, item_id, numero)`);
  await db.execute(
    'CREATE UNIQUE INDEX IF NOT EXISTS ux_series_numero ON series_log(cliente_id, fecha, item_id, numero)');
  // Los grupos que ya estaban escritos en los ejercicios pasan a la tabla de grupos.
  const sueltos = await db.execute(
    `SELECT DISTINCT cuenta_id, grupo FROM ejercicios WHERE grupo IS NOT NULL AND trim(grupo) <> ''`);
  for (const g of sueltos.rows) {
    const ya = await db.execute({
      sql: 'SELECT id FROM grupos WHERE cuenta_id = ? AND lower(trim(nombre)) = lower(trim(?))',
      args: [g.cuenta_id, g.grupo] });
    if (!ya.rows.length)
      await db.execute({ sql: 'INSERT INTO grupos (id, cuenta_id, nombre) VALUES (?,?,?)',
        args: [crypto.randomBytes(9).toString('hex'), g.cuenta_id, String(g.grupo).trim()] });
  }
  // Alumnos cargados antes del plan mensual: se les calcula el vencimiento una vez.
  // Como "Renovar" no movía la fecha, muchos tienen un arranque viejo: se los ubica
  // en su ciclo actual (mismo día de cobro) para que no aparezcan todos vencidos.
  const sinVence = await db.execute(
    `SELECT id, inicio FROM clientes WHERE vence IS NULL AND inicio IS NOT NULL AND inicio <> ''`);
  for (const c of sinVence.rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(c.inicio))) continue;
    const ancla = diaDe(c.inicio), h = hoy();
    let desde = String(c.inicio), vence = sumarMes(desde, ancla), vueltas = 0;
    while (vence < h && vueltas++ < 600) { desde = vence; vence = sumarMes(vence, ancla); }
    await db.execute({ sql: 'UPDATE clientes SET inicio = ?, vence = ?, dia_cobro = ? WHERE id = ?',
      args: [desde, vence, ancla, c.id] });
  }
  // Alumnos cargados antes de guardar la fecha de alta: se toma la primera rutina
  // o el arranque del plan, lo que haya sido antes. Sirve para los reportes.
  const primeraRutina = '(SELECT MIN(r.inicio) FROM rutinas r WHERE r.cliente_id = clientes.id)';
  await db.execute(
    `UPDATE clientes SET creado = MIN(COALESCE(${primeraRutina}, inicio), COALESCE(inicio, ${primeraRutina}))
      WHERE creado IS NULL`);
  console.log('Base lista.');
}

/* ------------------------------------------------------------------
   PLANES
   'prueba'  = plan gratis, alcanza para trabajar de verdad con pocos alumnos
   'activo'  = plan pago
   'pausado' = sin acceso (dejó de pagar o lo pausamos nosotros)
------------------------------------------------------------------- */
const PLANES = {
  prueba: {
    nombre: 'Gratis',
    alumnos: 3, ejercicios: 25, plantillas: 1,
    importar: false, exportar: false, progreso: false, marca: false, reportes: false
  },
  activo: {
    nombre: 'Completo',
    alumnos: 150, ejercicios: 600, plantillas: 25,
    importar: true, exportar: true, progreso: true, marca: true, reportes: true
  },
  pausado: {
    nombre: 'Pausado',
    alumnos: 0, ejercicios: 0, plantillas: 0,
    importar: false, exportar: false, progreso: false, marca: false, reportes: false
  }
};
const limites = plan => PLANES[plan] || PLANES.prueba;

// Cuántas cosas tiene cargadas la cuenta, para mostrar el uso y frenar a tiempo.
async function usoDe(cuentaId) {
  const uno = async sql => Number((await data.q(sql, [cuentaId]))[0].n);
  return {
    alumnos: await uno('SELECT COUNT(*) AS n FROM clientes WHERE cuenta_id = ? AND activo = 1'),
    // Los de ejemplo no ocupan lugar: si no, el plan gratis arrancaría casi lleno.
    ejercicios: await uno(
      'SELECT COUNT(*) AS n FROM ejercicios WHERE cuenta_id = ? AND (ejemplo IS NULL OR ejemplo = 0)'),
    plantillas: await uno('SELECT COUNT(*) AS n FROM plantillas WHERE cuenta_id = ?')
  };
}

// Devuelve un mensaje si la cuenta ya llegó al tope de ese recurso.
async function topeAlcanzado(cuenta, recurso, sumar = 1) {
  const lim = limites(cuenta.plan);
  const uso = await usoDe(cuenta.id);
  if (uso[recurso] + sumar <= lim[recurso]) return null;
  const nombres = { alumnos: 'alumnos', ejercicios: 'ejercicios', plantillas: 'plantillas' };
  return cuenta.plan === 'prueba'
    ? `El plan gratis llega hasta ${lim[recurso]} ${nombres[recurso]}. Pasá al plan completo para seguir sumando.`
    : `Llegaste al tope de ${lim[recurso]} ${nombres[recurso]} de tu plan. Escribinos y lo ampliamos.`;
}

/* ------------------------------------------------------------------
   VALIDACIONES DE ENTRADA
   Todo lo que llega del navegador se revisa acá antes de tocar la base.
   Una fecha inválida no solo guarda basura: rompe el cálculo de semanas
   y hace fallar el registro del alumno más adelante.
------------------------------------------------------------------- */
const esFecha = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(new Date(v + 'T00:00:00'));
const esHora = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));

// Devuelve el número si está en rango, o null si no sirve.
function numeroEn(v, min, max) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!isFinite(n) || n < min || n > max) return null;
  return n;
}
// Pesos escritos a la argentina: "72,5" vale lo mismo que "72.5".
const decimal = v => typeof v === 'string' ? v.trim().replace(',', '.') : v;
const RANGOS = {
  peso: [20, 400],       // kg de una persona
  altura: [80, 260],      // cm
  kg: [0, 1000],          // peso levantado
  reps: [1, 500],
  duracion: [5, 300],     // minutos de un turno
  plata: [0, 100000000]   // cuota o pago, en pesos
};
const MEDIOS_PAGO = ['efectivo', 'transferencia', 'mercadopago', 'tarjeta', 'otro'];

/* Prescripción de un ejercicio: descanso, intensidad, tempo y superserie.
   Devuelve { error } o { valores }. Lo que no viene en el pedido queda afuera,
   así al editar se respeta lo que ya estaba. */
const BLOQUES = ['A', 'B', 'C', 'D', 'E', 'F'];
const EXTRAS = ['descanso', 'intensidad', 'tempo', 'bloque'];
function revisarPrescripcion(b) {
  b = b || {};
  const valores = {};
  if (b.descanso !== undefined) {
    if (b.descanso === '' || b.descanso === null) valores.descanso = null;
    else {
      const n = numeroEn(b.descanso, 0, 900);
      if (n === null || !Number.isInteger(n)) return { error: 'El descanso tiene que ser de 0 a 15 minutos.' };
      valores.descanso = n;
    }
  }
  for (const [k, max, nombre] of [['intensidad', 20, 'La intensidad'], ['tempo', 15, 'El tempo']]) {
    if (b[k] === undefined) continue;
    const t = String(b[k] == null ? '' : b[k]).replace(/[\u0000-\u001F\u007F]/g, '').trim();
    if (t.length > max) return { error: `${nombre} puede tener hasta ${max} caracteres.` };
    valores[k] = t || null;
  }
  if (b.bloque !== undefined) {
    const t = String(b.bloque == null ? '' : b.bloque).trim().toUpperCase();
    if (t && !BLOQUES.includes(t)) return { error: 'La superserie tiene que ser una letra de la A a la F.' };
    valores.bloque = t || null;
  }
  return { valores };
}
// Los cuatro valores para un INSERT (lo que no vino, vacío).
const extrasDe = x => EXTRAS.map(k => (x && x[k] !== undefined ? x[k] : null));

/* Un link de video tiene que ser un link, no código.
   Sin esto, alguien podría guardar "javascript:..." y ejecutarlo al tocarlo. */
function linkSeguro(url) {
  const t = String(url || '').trim();
  if (!t) return null;
  const conEsquema = /^https?:\/\//i.test(t) ? t : 'https://' + t;
  let u;
  try { u = new URL(conEsquema); } catch { return { invalido: true }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { invalido: true };
  if (conEsquema.length > 2000) return { invalido: true };
  return { url: u.href };
}

/* ------------------------------------------------------------------
   ENVÍO DE MAILS
   Funciona con Resend o con Brevo: se usa el que esté configurado.
   Si no hay ninguno, el link queda en el log del servidor y se puede
   generar a mano desde el panel de administración.
------------------------------------------------------------------- */
const MAIL_DESDE = process.env.MAIL_DESDE || 'SmartTrainner <onboarding@resend.dev>';

async function enviarMail({ para, asunto, texto, html }) {
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
                 Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      body: JSON.stringify({ from: MAIL_DESDE, to: [para], subject: asunto, text: texto, html })
    });
    if (!r.ok) throw new Error('Resend respondió ' + r.status);
    return { proveedor: 'resend' };
  }
  if (process.env.BREVO_API_KEY) {
    const m = MAIL_DESDE.match(/^(.*?)\s*<(.+)>$/);
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': process.env.BREVO_API_KEY },
      body: JSON.stringify({
        sender: { name: m ? m[1] : 'SmartTrainner', email: m ? m[2] : MAIL_DESDE },
        to: [{ email: para }], subject: asunto, textContent: texto, htmlContent: html })
    });
    if (!r.ok) throw new Error('Brevo respondió ' + r.status);
    return { proveedor: 'brevo' };
  }
  console.log('[SIN PROVEEDOR DE MAIL] Para:', para, '|', asunto, '\n', texto);
  return { proveedor: null };
}

const SECRET = process.env.JWT_SECRET;
if (!SECRET) { console.error('Falta JWT_SECRET'); process.exit(1); }
if (SECRET.length < 32)
  console.warn('AVISO: JWT_SECRET es corto. Usá uno de 32 caracteres o más (ej: openssl rand -hex 32).');
// Sesión de 7 días que se renueva sola mientras el entrenador usa la app.
const DIAS_SESION = 7;
const JWT_OPC = { algorithm: 'HS256', expiresIn: DIAS_SESION + 'd' };
const firmar = datos => jwt.sign(datos, SECRET, JWT_OPC);

/* La sesión viaja en una cookie que el código de la página NO puede leer (httpOnly):
   aunque se colara un script malicioso, no podría robarse la sesión.
   SameSite=Strict + la cabecera X-ST en cada escritura frenan pedidos armados
   desde otros sitios (CSRF). */
const COOKIE_SESION = 'st_sesion';
const opcionesCookie = () => ({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api',
  maxAge: DIAS_SESION * 864e5 });
const ponerSesion = (res, datos) => { const t = firmar(datos); res.cookie(COOKIE_SESION, t, opcionesCookie()); return t; };
const quitarSesion = res => res.clearCookie(COOKIE_SESION, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api' });
function leerCookie(req, nombre) {
  for (const parte of String(req.headers.cookie || '').split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === nombre) {
      try { return decodeURIComponent(parte.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

// Link de la app para los mails. Nunca se arma con el Host que manda el navegador:
// alguien podría pedir la recuperación de otro con un Host falso y quedarse con el link.
const URL_APP = (process.env.URL_APP || '').replace(/\/+$/, '');
if (!(process.env.ADMIN_EMAIL || '').trim())
  console.warn('AVISO: falta ADMIN_EMAIL. Sin eso, la primera cuenta que se registre en una base vacía queda como admin.');
if (!URL_APP) console.warn('AVISO: falta URL_APP (ej: https://smarttrainner.com). Sin eso no se mandan mails con links.');
const escaparHtml = t => String(t == null ? '' : t)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const CLAVE_MAX = 128;   // bcrypt solo mira los primeros 72 bytes; más largo es gasto sin sentido
// Hash de relleno: si el mail no existe se compara igual, así la demora no delata qué mails están registrados.
const HASH_RELLENO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

/* ------------------------------------------------------------------
   CAPA DE DATOS
   Ninguna ruta escribe SQL suelto: todo pasa por acá y siempre
   filtra por cuenta_id. Es lo que mantiene separados a los entrenadores.
------------------------------------------------------------------- */
// "pecho", "Pecho" y " PECHO " son el mismo grupo: se guarda una sola forma.
function normalizarGrupo(g) {
  const t = String(g || '').trim().replace(/\s+/g, ' ');
  if (!t) return null;
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}
const semanaDe = (inicio, fecha) => {
  if (!inicio || !/^\d{4}-\d{2}-\d{2}$/.test(inicio)) return 1;
  const dias = Math.floor((new Date((fecha || hoy()) + 'T00:00:00') - new Date(inicio + 'T00:00:00')) / 864e5);
  if (!isFinite(dias)) return 1;
  return Math.max(1, Math.min(999, Math.floor(dias / 7) + 1));
};

// Arranque del ciclo para filtrar lo anotado. Si la fecha es futura o no hay, no filtra.
const desdeCiclo = inicio => (inicio && esFecha(inicio) && inicio <= hoy()) ? inicio : '0000-01-01';

// Transacción en curso (si la hay). Todo lo que pasa por data.q / data.run dentro de
// data.enTransaccion() va a la misma transacción: o se guarda todo, o nada.
const txActual = new AsyncLocalStorage();
const conexion = () => txActual.getStore() || db;

// Clave para comparar nombres igual que la base: lower(trim()) de SQLite
// (solo quita espacios y solo pasa a minúscula letras sin tilde).
const claveNombre = t => String(t == null ? '' : t).replace(/^ +| +$/g, '').replace(/[A-Z]/g, c => c.toLowerCase());
// Nombre de rutina de una fila importada (el mismo agrupa rutinas y plantillas).
const nombreDeRutina = f => String(f.rutina || 'Rutina importada').trim().slice(0, 200) || 'Rutina importada';

const data = {
  async q(sql, args = []) { return (await conexion().execute({ sql, args })).rows; },
  async run(sql, args = []) { await conexion().execute({ sql, args }); },

  async enTransaccion(fn) {
    if (txActual.getStore()) return fn();          // ya estamos dentro de una
    const tx = await db.transaction('write');
    try {
      const r = await txActual.run(tx, fn);
      await tx.commit();
      return r;
    } catch (e) {
      try { await tx.rollback(); } catch { /* la transacción ya estaba cerrada */ }
      throw e;
    } finally { tx.close(); }
  },

  cuenta: async id =>
    (await data.q(
      `SELECT id, email, nombre, rol, plan, creada, sesiones_desde, capacidad, sesion_version,
              marca_nombre, marca_color, marca_logo_tipo, marca_version
         FROM cuentas WHERE id = ?`, [id]))[0],

  /* --- grupos musculares --- */
  grupos: cuentaId =>
    data.q('SELECT * FROM grupos WHERE cuenta_id = ? ORDER BY nombre', [cuentaId]),

  grupoPorNombre: async (cuentaId, nombre) =>
    (await data.q('SELECT * FROM grupos WHERE cuenta_id = ? AND lower(trim(nombre)) = lower(trim(?))',
      [cuentaId, String(nombre || '')]))[0],

  // Devuelve el grupo existente si ya está escrito de cualquier forma; si no, lo crea.
  async asegurarGrupo(cuentaId, nombre) {
    let limpio = String(nombre || '').trim().replace(/\s+/g, ' ');
    if (!limpio) return null;
    if (limpio.length > 2 && limpio === limpio.toUpperCase() && limpio !== limpio.toLowerCase())
      limpio = limpio.charAt(0) + limpio.slice(1).toLowerCase();
    const ya = await data.grupoPorNombre(cuentaId, limpio);
    if (ya) return ya;
    const id = uid();
    await data.run('INSERT INTO grupos (id, cuenta_id, nombre) VALUES (?,?,?)', [id, cuentaId, limpio]);
    return { id, cuenta_id: cuentaId, nombre: limpio };
  },

  async renombrarGrupo(cuentaId, id, nombre) {
    const g = (await data.q('SELECT * FROM grupos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!g) return null;
    const limpio = String(nombre || '').trim().replace(/\s+/g, ' ');
    if (!limpio) return null;
    const choca = await data.grupoPorNombre(cuentaId, limpio);
    if (choca && choca.id !== id) return { duplicado: true };
    await data.run('UPDATE grupos SET nombre = ? WHERE id = ? AND cuenta_id = ?', [limpio, id, cuentaId]);
    // Los ejercicios guardan el nombre del grupo: se actualizan junto con él.
    await data.run('UPDATE ejercicios SET grupo = ? WHERE cuenta_id = ? AND grupo = ?', [limpio, cuentaId, g.nombre]);
    return { ok: true };
  },

  async borrarGrupo(cuentaId, id) {
    const g = (await data.q('SELECT * FROM grupos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!g) return null;
    const usos = Number((await data.q(
      'SELECT COUNT(*) AS n FROM ejercicios WHERE cuenta_id = ? AND grupo = ?', [cuentaId, g.nombre]))[0].n);
    await data.run('UPDATE ejercicios SET grupo = NULL WHERE cuenta_id = ? AND grupo = ?', [cuentaId, g.nombre]);
    await data.run('DELETE FROM grupos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return { ok: true, ejercicios: usos };
  },

  // Fusionar dos grupos escritos distinto ("Brazo" y "Brazos").
  async fusionarGrupos(cuentaId, idOrigen, idDestino) {
    const o = (await data.q('SELECT * FROM grupos WHERE id = ? AND cuenta_id = ?', [idOrigen, cuentaId]))[0];
    const d = (await data.q('SELECT * FROM grupos WHERE id = ? AND cuenta_id = ?', [idDestino, cuentaId]))[0];
    if (!o || !d || o.id === d.id) return null;
    await data.run('UPDATE ejercicios SET grupo = ? WHERE cuenta_id = ? AND grupo = ?', [d.nombre, cuentaId, o.nombre]);
    await data.run('DELETE FROM grupos WHERE id = ? AND cuenta_id = ?', [idOrigen, cuentaId]);
    return { ok: true };
  },

  /* --- ejercicios --- */
  ejercicios: cuentaId =>
    data.q('SELECT * FROM ejercicios WHERE cuenta_id = ? ORDER BY grupo, nombre', [cuentaId]),

  ejercicioPorNombre: async (cuentaId, nombre) =>
    (await data.q('SELECT * FROM ejercicios WHERE cuenta_id = ? AND lower(trim(nombre)) = lower(trim(?))',
      [cuentaId, String(nombre)]))[0],

  // El grupo siempre sale de la lista configurada; si no está, se crea una sola vez.
  async grupoExistente(cuentaId, grupo) {
    const g = await data.asegurarGrupo(cuentaId, grupo);
    return g ? g.nombre : null;
  },

  async crearEjercicio(cuentaId, { nombre, grupo, video_url }) {
    const limpio = String(nombre || '').trim();
    const existente = await data.ejercicioPorNombre(cuentaId, limpio);
    if (existente) return Object.assign({}, existente, { ya_existia: true });
    const link = linkSeguro(video_url);
    if (link && link.invalido) return { linkInvalido: true };
    const id = uid();
    const g = await data.grupoExistente(cuentaId, grupo);
    const v = link ? link.url : null;
    await data.run('INSERT INTO ejercicios (id, cuenta_id, nombre, grupo, video_url) VALUES (?,?,?,?,?)',
      [id, cuentaId, limpio, g, v]);
    return { id, cuenta_id: cuentaId, nombre: limpio, grupo: g, video_url: v };
  },

  async editarEjercicio(cuentaId, id, { nombre, grupo, video_url }) {
    const link = linkSeguro(video_url);
    if (link && link.invalido) return { linkInvalido: true };
    const g = await data.grupoExistente(cuentaId, grupo);
    await data.run('UPDATE ejercicios SET nombre = ?, grupo = ?, video_url = ? WHERE id = ? AND cuenta_id = ?',
      [String(nombre).trim(), g, link ? link.url : null, id, cuentaId]);
    return { ok: true };
  },

  usosDeEjercicio: async (cuentaId, id) => Number((await data.q(
    'SELECT COUNT(*) AS n FROM rutina_items WHERE ejercicio_id = ? AND cuenta_id = ?', [id, cuentaId]))[0].n),

  async borrarEjercicio(cuentaId, id, forzar) {
    const usos = await data.usosDeEjercicio(cuentaId, id);
    if (usos && !forzar) return { bloqueado: true, usos };
    if (usos) {
      await data.run('DELETE FROM rutina_items WHERE ejercicio_id = ? AND cuenta_id = ?', [id, cuentaId]);
      await data.run('DELETE FROM series_log WHERE ejercicio_id = ? AND cuenta_id = ?', [id, cuentaId]);
      await data.run('DELETE FROM plantilla_items WHERE ejercicio_id = ? AND cuenta_id = ?', [id, cuentaId]);
    }
    await data.run('DELETE FROM ejercicios WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return { ok: true, usos };
  },

  // Borra todo el banco y los grupos que quedan vacíos. Los ejercicios usados en
  // rutinas o plantillas solo se van con forzar (y se van también de ahí).
  async vaciarBanco(cuentaId, forzar) {
    const usados = new Set((await data.q(
      `SELECT e.id FROM ejercicios e
        WHERE e.cuenta_id = ?
          AND (EXISTS (SELECT 1 FROM rutina_items i WHERE i.ejercicio_id = e.id AND i.cuenta_id = e.cuenta_id)
            OR EXISTS (SELECT 1 FROM plantilla_items p WHERE p.ejercicio_id = e.id AND p.cuenta_id = e.cuenta_id))`,
      [cuentaId])).map(r => r.id));
    const todos = await data.q('SELECT id FROM ejercicios WHERE cuenta_id = ?', [cuentaId]);
    let borrados = 0;
    for (const e of todos) {
      if (usados.has(e.id) && !forzar) continue;
      await data.run('DELETE FROM rutina_items WHERE ejercicio_id = ? AND cuenta_id = ?', [e.id, cuentaId]);
      await data.run('DELETE FROM plantilla_items WHERE ejercicio_id = ? AND cuenta_id = ?', [e.id, cuentaId]);
      await data.run('DELETE FROM series_log WHERE ejercicio_id = ? AND cuenta_id = ?', [e.id, cuentaId]);
      await data.run('DELETE FROM ejercicios WHERE id = ? AND cuenta_id = ?', [e.id, cuentaId]);
      borrados++;
    }
    let grupos = 0;
    for (const g of await data.q('SELECT id, nombre FROM grupos WHERE cuenta_id = ?', [cuentaId])) {
      const quedan = Number((await data.q(
        'SELECT COUNT(*) AS n FROM ejercicios WHERE cuenta_id = ? AND grupo = ?', [cuentaId, g.nombre]))[0].n);
      if (quedan) continue;
      await data.run('DELETE FROM grupos WHERE id = ? AND cuenta_id = ?', [g.id, cuentaId]);
      grupos++;
    }
    return { ok: true, ejercicios: borrados, grupos, conservados: forzar ? 0 : usados.size };
  },

  /* --- clientes --- */
  clientes: cuentaId =>
    data.q('SELECT * FROM clientes WHERE cuenta_id = ? AND activo = 1 ORDER BY nombre', [cuentaId]),

  cliente: async (cuentaId, id) =>
    (await data.q('SELECT * FROM clientes WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0],

  async crearCliente(cuentaId, { nombre, contacto, inicio, peso_inicial, altura, notas, turnos, precio, nacimiento }) {
    const id = uid();
    let token = codigo();
    while ((await data.q('SELECT id FROM clientes WHERE token = ?', [token])).length) token = codigo();
    await data.run(
      `INSERT INTO clientes (id, cuenta_id, nombre, contacto, inicio, token, peso_inicial, altura, notas,
                             vence, dia_cobro, precio, nacimiento, creado)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, String(nombre).trim(), contacto || null, inicio || hoy(), token,
       peso_inicial ? Number(peso_inicial) : null, altura ? Number(altura) : null, notas || null,
       sumarMes(inicio || hoy()), diaDe(inicio || hoy()),
       numeroEn(precio, ...RANGOS.plata), esFecha(nacimiento) ? nacimiento : null, hoy()]);

    // El peso inicial queda también como primer punto del seguimiento.
    if (peso_inicial)
      await data.run(
        'INSERT INTO seguimiento (id, cuenta_id, cliente_id, fecha, peso, nota, semana, creado) VALUES (?,?,?,?,?,?,?,?)',
        [uid(), cuentaId, id, inicio || hoy(), Number(peso_inicial), 'Peso inicial', 1, ahora()]);

    // Los días y horarios que el PT carga junto con el alumno van directo a la agenda.
    for (const t of (turnos || [])) {
      if (!esHora(t.hora) || numeroEn(t.dia_semana, 0, 6) === null) continue;
      await data.run(
        'INSERT INTO turnos (id, cuenta_id, cliente_id, dia_semana, hora, duracion, nota) VALUES (?,?,?,?,?,?,?)',
        [uid(), cuentaId, id, Number(t.dia_semana), t.hora, Number(t.duracion) || 60, t.nota || null]);
    }
    return { id, nombre, contacto, inicio: inicio || hoy(), token,
             vence: sumarMes(inicio || hoy()), dia_cobro: diaDe(inicio || hoy()) };
  },

  // Si el PT cambia la fecha de arranque, el vencimiento se recalcula desde ahí.
  // Si la deja igual, se respeta el vencimiento que ya tenía (por ejemplo, tras renovar).
  // Cuota y nacimiento son opcionales en el pedido: si no vienen, quedan como estaban.
  async editarCliente(cuentaId, id, { nombre, contacto, inicio, peso_inicial, altura, notas, precio, nacimiento }) {
    const antes = await data.cliente(cuentaId, id);
    let vence = antes ? antes.vence : null, dia = antes ? antes.dia_cobro : null;
    if (!inicio) { vence = null; dia = null; }
    else if (!antes || inicio !== antes.inicio || !vence) { vence = sumarMes(inicio); dia = diaDe(inicio); }
    const cuota = precio === undefined ? (antes ? antes.precio : null) : numeroEn(precio, ...RANGOS.plata);
    const nace = nacimiento === undefined ? (antes ? antes.nacimiento : null) : (esFecha(nacimiento) ? nacimiento : null);
    return data.run(
      `UPDATE clientes SET nombre = ?, contacto = ?, inicio = ?, peso_inicial = ?, altura = ?, notas = ?,
                           vence = ?, dia_cobro = ?, precio = ?, nacimiento = ?
        WHERE id = ? AND cuenta_id = ?`,
      [String(nombre).trim(), contacto || null, inicio || null,
       peso_inicial ? Number(peso_inicial) : null, altura ? Number(altura) : null, notas || null,
       vence, dia, cuota, nace, id, cuentaId]);
  },

  /* Renovar el plan (el alumno pagó otro mes).
     - Desde 7 días antes del vencimiento y hasta 7 días después: el mes nuevo se suma
       al vencimiento anterior, así el día de cobro no se corre.
     - Más de 7 días vencido: arranca de cero desde hoy.
     - Antes de la ventana no se toca nada (sirve para cambiar la rutina a mitad de mes).
     El ciclo nuevo cuenta sus semanas desde hoy. */
  async renovarPlan(cuentaId, clienteId) {
    const c = await data.cliente(cuentaId, clienteId);
    if (!c) return null;
    const h = hoy();
    let vence, dia;
    if (c.vence && esFecha(c.vence)) {
      const faltan = diasEntre(h, c.vence);
      if (faltan > VENTANA_RENOVAR) return { renovado: false, inicio: c.inicio, vence: c.vence, faltan };
      if (faltan >= -VENTANA_RENOVAR) { dia = c.dia_cobro || diaDe(c.vence); vence = sumarMes(c.vence, dia); }
    }
    if (!vence) { dia = diaDe(h); vence = sumarMes(h, dia); }
    await data.run('UPDATE clientes SET inicio = ?, vence = ?, dia_cobro = ? WHERE id = ? AND cuenta_id = ?',
      [h, vence, dia, clienteId, cuentaId]);
    return { renovado: true, inicio: h, vence, faltan: diasEntre(h, vence) };
  },

  /* El alumno pagó un mes. Igual que renovar, pero si paga por adelantado
     (más de 7 días antes del vencimiento) también cuenta: el vencimiento se
     corre un mes sin cortar el ciclo que está haciendo. */
  async pagarPlan(cuentaId, clienteId) {
    const r = await data.renovarPlan(cuentaId, clienteId);
    if (!r || r.renovado) return r;
    const c = await data.cliente(cuentaId, clienteId);
    const dia = c.dia_cobro || diaDe(c.vence);
    const vence = sumarMes(c.vence, dia);
    await data.run('UPDATE clientes SET vence = ?, dia_cobro = ? WHERE id = ? AND cuenta_id = ?',
      [vence, dia, clienteId, cuentaId]);
    return { renovado: true, adelantado: true, inicio: c.inicio, vence, faltan: diasEntre(hoy(), vence) };
  },

  /* --- cobros --- */
  // renovar = false solo anota la plata (por ejemplo, si el plan ya se renovó con la rutina).
  async registrarPago(cuentaId, clienteId, { monto, medio, fecha, nota, renovar }) {
    const c = await data.cliente(cuentaId, clienteId);
    if (!c || !c.activo) return null;
    const plan = renovar ? await data.pagarPlan(cuentaId, clienteId) : null;
    const id = uid();
    const vence = plan ? plan.vence : c.vence;
    await data.run(
      `INSERT INTO pagos (id, cuenta_id, cliente_id, fecha, monto, medio, nota, vence, creado)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, clienteId, fecha || hoy(), monto, medio || null, nota || null, vence || null, ahora()]);
    return { id, fecha: fecha || hoy(), monto, medio: medio || null, vence: vence || null, plan };
  },

  pagosDe: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM pagos WHERE cuenta_id = ? AND cliente_id = ?
             ORDER BY fecha DESC, creado DESC LIMIT 60`, [cuentaId, clienteId]),

  // Borrar un pago cargado por error. El vencimiento del plan no se toca.
  async borrarPago(cuentaId, id) {
    const p = (await data.q('SELECT id FROM pagos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!p) return false;
    await data.run('DELETE FROM pagos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return true;
  },

  borrarCliente: (cuentaId, id) =>
    data.run('UPDATE clientes SET activo = 0, baja = ? WHERE id = ? AND cuenta_id = ? AND activo = 1',
      [hoy(), id, cuentaId]),

  /* --- rutinas --- */
  rutinasDe: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM rutinas WHERE cuenta_id = ? AND cliente_id = ?
             ORDER BY inicio DESC, rowid DESC`, [cuentaId, clienteId]),

  async rutinaCompleta(cuentaId, rutinaId) {
    const r = (await data.q('SELECT * FROM rutinas WHERE id = ? AND cuenta_id = ?', [rutinaId, cuentaId]))[0];
    if (!r) return null;
    r.dias = await data.q(
      'SELECT * FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ? ORDER BY orden', [rutinaId, cuentaId]);
    for (const d of r.dias)
      d.items = await data.q(
        `SELECT i.*, e.nombre AS ejercicio, e.video_url, e.grupo
           FROM rutina_items i JOIN ejercicios e ON e.id = i.ejercicio_id
          WHERE i.dia_id = ? AND i.cuenta_id = ? ORDER BY i.orden`, [d.id, cuentaId]);
    return r;
  },

  async crearRutina(cuentaId, clienteId, { nombre, dias = [] }) {
    const id = uid();
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio) VALUES (?,?,?,?,?)',
      [id, cuentaId, clienteId, String(nombre || 'Rutina').trim(), hoy()]);
    let orden = 0;
    for (const d of dias) {
      await data.run(
        'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [uid(), cuentaId, id, orden, d.nombre || `Día ${orden + 1}`, d.dia_sugerido || null]);
      orden++;
    }
    return data.rutinaCompleta(cuentaId, id);
  },

  async editarRutina(cuentaId, id, { nombre }) {
    const r = (await data.q('SELECT id FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!r) return false;
    await data.run('UPDATE rutinas SET nombre = ? WHERE id = ? AND cuenta_id = ?',
      [String(nombre).trim(), id, cuentaId]);
    return true;
  },

  async borrarRutina(cuentaId, id) {
    const r = (await data.q('SELECT id FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!r) return false;
    const dias = await data.q('SELECT id FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [id, cuentaId]);
    for (const d of dias)
      await data.run('DELETE FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?', [d.id, cuentaId]);
    await data.run('DELETE FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return true;
  },

  dia: async (cuentaId, id) =>
    (await data.q('SELECT * FROM rutina_dias WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0],

  async agregarDia(cuentaId, rutinaId, { nombre, dia_sugerido }) {
    const r = (await data.q('SELECT id FROM rutinas WHERE id = ? AND cuenta_id = ?', [rutinaId, cuentaId]))[0];
    if (!r) return null;
    const n = Number((await data.q(
      'SELECT COUNT(*) AS n FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [rutinaId, cuentaId]))[0].n);
    const id = uid();
    await data.run(
      'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
      [id, cuentaId, rutinaId, n, nombre || `Día ${n + 1}`, dia_sugerido || null]);
    return { id };
  },

  async editarDia(cuentaId, id, { nombre, dia_sugerido }) {
    const d = await data.dia(cuentaId, id);
    if (!d) return false;
    await data.run('UPDATE rutina_dias SET nombre = ?, dia_sugerido = ? WHERE id = ? AND cuenta_id = ?',
      [nombre || d.nombre, dia_sugerido != null ? dia_sugerido : d.dia_sugerido, id, cuentaId]);
    return true;
  },

  async borrarDia(cuentaId, id) {
    const d = await data.dia(cuentaId, id);
    if (!d) return false;
    await data.run('DELETE FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM rutina_dias WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return true;
  },

  async agregarItem(cuentaId, diaId, b) {
    const { ejercicio_id, series, reps, nota, peso_sugerido } = b;
    if (!await data.dia(cuentaId, diaId)) return null;
    const ej = (await data.q('SELECT id FROM ejercicios WHERE id = ? AND cuenta_id = ?',
      [ejercicio_id, cuentaId]))[0];
    if (!ej) return null;
    const n = Number((await data.q(
      'SELECT COUNT(*) AS n FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?', [diaId, cuentaId]))[0].n);
    const id = uid();
    await data.run(
      `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                 descanso, intensidad, tempo, bloque)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, diaId, ejercicio_id, n, series || null, reps || null, nota || null,
       peso_sugerido || null, ...extrasDe(b)]);
    return { id };
  },

  // La prescripción (descanso, intensidad, tempo, bloque) que no viene en el pedido queda como estaba.
  async editarItem(cuentaId, id, b) {
    const { series, reps, nota, peso_sugerido } = b;
    const it = (await data.q('SELECT * FROM rutina_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!it) return false;
    await data.run(
      `UPDATE rutina_items SET series = ?, reps = ?, nota = ?, peso_sugerido = ?,
                               descanso = ?, intensidad = ?, tempo = ?, bloque = ?
        WHERE id = ? AND cuenta_id = ?`,
      [series || null, reps || null, nota || null,
       peso_sugerido === '' ? null : (peso_sugerido || null),
       ...EXTRAS.map(k => (b[k] !== undefined ? b[k] : it[k])), id, cuentaId]);
    return true;
  },

  borrarItem: (cuentaId, id) =>
    data.run('DELETE FROM rutina_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]),

  // Reordenar los ejercicios de un día (el orden viene del arrastre en pantalla).
  async ordenarItems(cuentaId, diaId, ids) {
    if (!await data.dia(cuentaId, diaId)) return false;
    let orden = 0;
    for (const id of ids) {
      await data.run('UPDATE rutina_items SET orden = ? WHERE id = ? AND dia_id = ? AND cuenta_id = ?',
        [orden++, id, diaId, cuentaId]);
    }
    return true;
  },

  // Al copiar una rutina se puede arrastrar el peso que el alumno realmente
  // alcanzó en cada ejercicio: es lo que convierte armar la progresión en un trámite.
  async duplicarRutina(cuentaId, rutinaId, destinoClienteId, { nombre, conPesos } = {}) {
    const src = await data.rutinaCompleta(cuentaId, rutinaId);
    if (!src) return null;
    if (!await data.cliente(cuentaId, destinoClienteId)) return null;

    // Los pesos se toman del alumno de la rutina original, que es quien los levantó.
    const pesos = conPesos ? await data.ultimosPesos(cuentaId, src.cliente_id) : {};

    const nuevaId = uid();
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio) VALUES (?,?,?,?,?)',
      [nuevaId, cuentaId, destinoClienteId, String(nombre || src.nombre).trim(), hoy()]);
    let copiados = 0;
    for (const d of src.dias) {
      const diaId = uid();
      await data.run(
        'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [diaId, cuentaId, nuevaId, d.orden, d.nombre, d.dia_sugerido]);
      for (const it of d.items) {
        const logrado = pesos[it.ejercicio_id];
        const peso = logrado ? String(logrado.kg) : (it.peso_sugerido || null);
        if (logrado) copiados++;
        await data.run(
          `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                     descanso, intensidad, tempo, bloque)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [uid(), cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, peso, ...extrasDe(it)]);
      }
    }
    const rutina = await data.rutinaCompleta(cuentaId, nuevaId);
    rutina.pesos_copiados = copiados;
    return rutina;
  },

  // El ejercicio de una fila importada: el del banco si ya está, o uno nuevo con su grupo y video.
  async ejercicioDeFila(cuentaId, f, avisos) {
    const nombreEj = String(f.ejercicio || '').trim();
    const ya = await data.ejercicioPorNombre(cuentaId, nombreEj);
    if (ya) return { ej: ya, creado: false };
    let ej = await data.crearEjercicio(cuentaId, { nombre: nombreEj, grupo: f.grupo, video_url: f.video });
    // Un link de video roto no puede tirar abajo la importación: se crea sin video.
    if (ej.linkInvalido) {
      ej = await data.crearEjercicio(cuentaId, { nombre: nombreEj, grupo: f.grupo });
      avisos.push(`El link de "${nombreEj}" no es válido y quedó sin cargar.`);
    }
    return { ej, creado: true };
  },

  async importarRutina(cuentaId, clienteId, { nombre, filas }) {
    if (!await data.cliente(cuentaId, clienteId)) return null;
    const rutinaId = uid();
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio) VALUES (?,?,?,?,?)',
      [rutinaId, cuentaId, clienteId, nombre || 'Rutina importada', hoy()]);

    const dias = new Map();
    const avisos = [];
    let creados = 0, reusados = 0, items = 0;
    for (const f of filas) {
      const nombreDia = String(f.dia || 'Día 1').trim();
      if (!dias.has(nombreDia)) {
        const diaId = uid();
        await data.run(
          'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
          [diaId, cuentaId, rutinaId, dias.size, nombreDia, f.dia_sugerido || null]);
        dias.set(nombreDia, diaId);
      }
      if (!String(f.ejercicio || '').trim()) continue;
      const { ej, creado } = await data.ejercicioDeFila(cuentaId, f, avisos);
      if (creado) creados++; else reusados++;
      await data.run(
        `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota)
         VALUES (?,?,?,?,?,?,?,?)`,
        [uid(), cuentaId, dias.get(nombreDia), ej.id, items++,
         f.series != null && f.series !== '' ? String(f.series) : null,
         f.reps != null && f.reps !== '' ? String(f.reps) : null, f.nota || null]);
    }
    return { rutina: await data.rutinaCompleta(cuentaId, rutinaId),
             resumen: { dias: dias.size, ejercicios: items, creados, reusados }, avisos };
  },

  // Una rutina del Excel sin alumno se guarda como plantilla, para asignarla después.
  async importarPlantilla(cuentaId, { nombre, filas }) {
    const plantillaId = uid();
    await data.run('INSERT INTO plantillas (id, cuenta_id, nombre, creada) VALUES (?,?,?,?)',
      [plantillaId, cuentaId, nombre, hoy()]);
    const dias = new Map();
    const avisos = [];
    let items = 0;
    for (const f of filas) {
      const nombreDia = String(f.dia || 'Día 1').trim();
      if (!dias.has(nombreDia)) {
        const diaId = uid();
        await data.run(
          'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
          [diaId, cuentaId, plantillaId, dias.size, nombreDia, f.dia_sugerido || null]);
        dias.set(nombreDia, diaId);
      }
      if (!String(f.ejercicio || '').trim()) continue;
      const { ej } = await data.ejercicioDeFila(cuentaId, f, avisos);
      await data.run(
        `INSERT INTO plantilla_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota)
         VALUES (?,?,?,?,?,?,?,?)`,
        [uid(), cuentaId, dias.get(nombreDia), ej.id, items++,
         f.series != null && f.series !== '' ? String(f.series) : null,
         f.reps != null && f.reps !== '' ? String(f.reps) : null, f.nota || null]);
    }
    return { items, avisos };
  },

  plantillaPorNombre: async (cuentaId, nombre) =>
    (await data.q('SELECT id FROM plantillas WHERE cuenta_id = ? AND lower(trim(nombre)) = lower(trim(?))',
      [cuentaId, String(nombre || '')]))[0],

  clientePorNombre: async (cuentaId, nombre) =>
    (await data.q(
      'SELECT * FROM clientes WHERE cuenta_id = ? AND lower(trim(nombre)) = lower(trim(?)) AND activo = 1',
      [cuentaId, String(nombre || '')]))[0],

  /* Qué agregaría realmente una importación, sin escribir nada.
     Sigue las mismas reglas que importarTodo: lo que ya existe (o se repite en el
     archivo) no cuenta como nuevo, y los ejercicios que solo aparecen en la hoja
     Rutinas también se crean, así que también cuentan. Las rutinas sin alumno son
     plantillas: cuentan las de nombre nuevo (una con nombre repetido se saltea). */
  async previaImportacion(cuentaId, { alumnos = [], ejercicios = [], rutinas = [], filasRutina = null }) {
    const ejExist = new Set((await data.q('SELECT nombre FROM ejercicios WHERE cuenta_id = ?', [cuentaId]))
      .map(r => claveNombre(r.nombre)));
    const alExist = new Set((await data.q('SELECT nombre FROM clientes WHERE cuenta_id = ? AND activo = 1', [cuentaId]))
      .map(r => claveNombre(r.nombre)));
    const plExist = new Set((await data.q('SELECT nombre FROM plantillas WHERE cuenta_id = ?', [cuentaId]))
      .map(r => claveNombre(r.nombre)));
    const nuevosAl = new Set(), nuevosEj = new Set(), nuevasPl = new Set();
    for (const a of alumnos) {
      const k = claveNombre(String(a.alumno || a.nombre || '').trim());
      if (k && !alExist.has(k)) nuevosAl.add(k);
    }
    const sumarEj = nombre => { const k = claveNombre(String(nombre || '').trim()); if (k && !ejExist.has(k)) nuevosEj.add(k); };
    for (const e of ejercicios) sumarEj(e.ejercicio || e.nombre);
    for (const f of rutinas) {
      if (!String(f.ejercicio || '').trim()) continue;
      const al = claveNombre(String(f.alumno || '').trim());
      if (!al) {
        const pl = claveNombre(nombreDeRutina(f));
        if (!plExist.has(pl)) { nuevasPl.add(pl); sumarEj(f.ejercicio); }
        continue;
      }
      // la rutina solo se arma si el alumno existe o viene en el archivo
      if (alExist.has(al) || nuevosAl.has(al)) sumarEj(f.ejercicio);
    }
    for (const f of (filasRutina || [])) sumarEj(f.ejercicio);
    return { alumnos: nuevosAl.size, ejercicios: nuevosEj.size, plantillas: nuevasPl.size };
  },

  // Carga inicial completa desde un Excel: alumnos, ejercicios, rutinas y agenda.
  // Todo se hace "sin pisar": lo que ya existe se reutiliza, no se duplica.
  async importarTodo(cuentaId, { alumnos = [], ejercicios = [], rutinas = [], turnos = [] }) {
    const res = { alumnos: 0, alumnosExistentes: 0, ejercicios: 0, ejerciciosExistentes: 0,
                  grupos: 0, rutinas: 0, plantillas: 0, items: 0, turnos: 0, avisos: [] };

    // 1) ejercicios y sus grupos
    for (const e of ejercicios) {
      const nombre = String(e.ejercicio || e.nombre || '').trim();
      if (!nombre) continue;
      const ya = await data.ejercicioPorNombre(cuentaId, nombre);
      if (e.grupo && !(await data.grupoPorNombre(cuentaId, e.grupo))) res.grupos++;
      if (ya) {
        res.ejerciciosExistentes++;
        // completamos lo que falte sin borrar lo que ya había
        if ((!ya.video_url && e.video) || (!ya.grupo && e.grupo)) {
          const r = await data.editarEjercicio(cuentaId, ya.id, {
            nombre: ya.nombre, grupo: ya.grupo || e.grupo, video_url: ya.video_url || e.video });
          if (r && r.linkInvalido) res.avisos.push(`El link de "${nombre}" no es válido y quedó sin cargar.`);
        }
      } else {
        const r = await data.crearEjercicio(cuentaId, { nombre, grupo: e.grupo, video_url: e.video });
        if (r.linkInvalido) {
          await data.crearEjercicio(cuentaId, { nombre, grupo: e.grupo });
          res.avisos.push(`El link de "${nombre}" no es válido y quedó sin cargar.`);
        }
        res.ejercicios++;
      }
    }

    // 2) alumnos
    for (const a of alumnos) {
      const nombre = String(a.alumno || a.nombre || '').trim();
      if (!nombre) continue;
      const ya = await data.clientePorNombre(cuentaId, nombre);
      if (ya) { res.alumnosExistentes++; continue; }
      // Un dato raro (peso "ochenta", fecha "ayer") se descarta con aviso, no rompe todo.
      const peso = a.peso === '' || a.peso == null ? null : numeroEn(a.peso, ...RANGOS.peso);
      const altura = a.altura === '' || a.altura == null ? null : numeroEn(a.altura, ...RANGOS.altura);
      if (a.peso !== '' && a.peso != null && peso === null) res.avisos.push(`El peso de "${nombre}" no es válido y quedó vacío.`);
      if (a.altura !== '' && a.altura != null && altura === null) res.avisos.push(`La altura de "${nombre}" no es válida y quedó vacía.`);
      const inicio = a.inicio && esFecha(a.inicio) ? a.inicio : hoy();
      if (a.inicio && !esFecha(a.inicio)) res.avisos.push(`La fecha de "${nombre}" no es válida: arranca hoy.`);
      await data.crearCliente(cuentaId, {
        nombre, contacto: a.contacto ? String(a.contacto).slice(0, 200) : null, inicio,
        peso_inicial: peso, altura, notas: a.notas ? String(a.notas).slice(0, 2000) : null });
      res.alumnos++;
    }

    // 3) rutinas: se agrupan por alumno + nombre de rutina + día.
    //    Sin alumno, la rutina queda como plantilla para asignarla después.
    const porRutina = new Map(), porPlantilla = new Map();
    for (const f of rutinas) {
      const alumno = String(f.alumno || '').trim();
      const ejercicio = String(f.ejercicio || '').trim();
      if (!ejercicio) continue;
      if (!alumno) {
        const nombre = nombreDeRutina(f);
        if (!porPlantilla.has(nombre)) porPlantilla.set(nombre, []);
        porPlantilla.get(nombre).push(f);
        continue;
      }
      const clave = alumno + '||' + nombreDeRutina(f);
      if (!porRutina.has(clave)) porRutina.set(clave, []);
      porRutina.get(clave).push(f);
    }
    for (const [nombre, filas] of porPlantilla) {
      if (await data.plantillaPorNombre(cuentaId, nombre)) {
        res.avisos.push(`Ya tenías una plantilla "${nombre}": no la duplicamos.`);
        continue;
      }
      const r = await data.importarPlantilla(cuentaId, { nombre, filas });
      res.plantillas++; res.items += r.items; res.avisos.push(...r.avisos);
    }
    for (const [clave, filas] of porRutina) {
      const [alumno, nombreRutina] = clave.split('||');
      const cli = await data.clientePorNombre(cuentaId, alumno);
      if (!cli) { res.avisos.push(`No encontramos al alumno "${alumno}" para su rutina.`); continue; }
      const r = await data.importarRutina(cuentaId, cli.id, { nombre: nombreRutina, filas });
      res.rutinas++; res.items += r.resumen.ejercicios; res.avisos.push(...r.avisos);
    }

    // 4) agenda
    for (const t of turnos) {
      const alumno = String(t.alumno || '').trim();
      if (!alumno || numeroEn(t.dia_semana, 0, 6) === null || !esHora(t.hora)) continue;
      const cli = await data.clientePorNombre(cuentaId, alumno);
      if (!cli) { res.avisos.push(`No encontramos al alumno "${alumno}" para su horario.`); continue; }
      const repetido = (await data.q(
        'SELECT id FROM turnos WHERE cuenta_id = ? AND cliente_id = ? AND dia_semana = ? AND hora = ?',
        [cuentaId, cli.id, Number(t.dia_semana), t.hora])).length;
      if (repetido) continue;
      await data.crearTurno(cuentaId, { cliente_id: cli.id, dia_semana: t.dia_semana,
        hora: t.hora, duracion: t.duracion, nota: t.nota });
      res.turnos++;
    }
    return res;
  },

  /* --- plantillas propias --- */
  plantillas: cuentaId =>
    data.q(`SELECT p.*, (SELECT COUNT(*) FROM plantilla_dias d WHERE d.plantilla_id = p.id) AS dias
              FROM plantillas p WHERE p.cuenta_id = ? ORDER BY p.creada DESC`, [cuentaId]),

  async plantillaCompleta(cuentaId, id) {
    const p = (await data.q('SELECT * FROM plantillas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!p) return null;
    p.dias = await data.q('SELECT * FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ? ORDER BY orden',
      [id, cuentaId]);
    for (const d of p.dias)
      d.items = await data.q(
        `SELECT i.*, e.nombre AS ejercicio, e.video_url FROM plantilla_items i
           JOIN ejercicios e ON e.id = i.ejercicio_id
          WHERE i.dia_id = ? AND i.cuenta_id = ? ORDER BY i.orden`, [d.id, cuentaId]);
    return p;
  },

  async crearPlantilla(cuentaId, { nombre, dias = [] }) {
    const id = uid();
    await data.run('INSERT INTO plantillas (id, cuenta_id, nombre, creada) VALUES (?,?,?,?)',
      [id, cuentaId, String(nombre || 'Plantilla').trim(), hoy()]);
    let orden = 0;
    for (const d of dias) {
      await data.run(
        'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [uid(), cuentaId, id, orden, d.nombre || `Día ${orden + 1}`, d.dia_sugerido || null]);
      orden++;
    }
    return data.plantillaCompleta(cuentaId, id);
  },

  async editarPlantilla(cuentaId, id, { nombre }) {
    const p = (await data.q('SELECT id FROM plantillas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!p) return false;
    await data.run('UPDATE plantillas SET nombre = ? WHERE id = ? AND cuenta_id = ?',
      [String(nombre).trim(), id, cuentaId]);
    return true;
  },

  plantillaDia: async (cuentaId, id) =>
    (await data.q('SELECT * FROM plantilla_dias WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0],

  async agregarDiaPlantilla(cuentaId, plantillaId, { nombre, dia_sugerido }) {
    const p = (await data.q('SELECT id FROM plantillas WHERE id = ? AND cuenta_id = ?', [plantillaId, cuentaId]))[0];
    if (!p) return null;
    const n = Number((await data.q(
      'SELECT COUNT(*) AS n FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ?',
      [plantillaId, cuentaId]))[0].n);
    const id = uid();
    await data.run(
      'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
      [id, cuentaId, plantillaId, n, nombre || `Día ${n + 1}`, dia_sugerido || null]);
    return { id };
  },

  async editarDiaPlantilla(cuentaId, id, { nombre, dia_sugerido }) {
    const d = await data.plantillaDia(cuentaId, id);
    if (!d) return false;
    await data.run('UPDATE plantilla_dias SET nombre = ?, dia_sugerido = ? WHERE id = ? AND cuenta_id = ?',
      [nombre || d.nombre, dia_sugerido != null ? dia_sugerido : d.dia_sugerido, id, cuentaId]);
    return true;
  },

  async borrarDiaPlantilla(cuentaId, id) {
    if (!await data.plantillaDia(cuentaId, id)) return false;
    await data.run('DELETE FROM plantilla_items WHERE dia_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM plantilla_dias WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return true;
  },

  async agregarItemPlantilla(cuentaId, diaId, b) {
    const { ejercicio_id, series, reps, nota } = b;
    if (!await data.plantillaDia(cuentaId, diaId)) return null;
    const ej = (await data.q('SELECT id FROM ejercicios WHERE id = ? AND cuenta_id = ?', [ejercicio_id, cuentaId]))[0];
    if (!ej) return null;
    const n = Number((await data.q(
      'SELECT COUNT(*) AS n FROM plantilla_items WHERE dia_id = ? AND cuenta_id = ?', [diaId, cuentaId]))[0].n);
    const id = uid();
    await data.run(
      `INSERT INTO plantilla_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota,
                                    descanso, intensidad, tempo, bloque)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, diaId, ejercicio_id, n, series || null, reps || null, nota || null, ...extrasDe(b)]);
    return { id };
  },

  async editarItemPlantilla(cuentaId, id, b) {
    const { series, reps, nota } = b;
    const it = (await data.q('SELECT * FROM plantilla_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!it) return false;
    await data.run(
      `UPDATE plantilla_items SET series = ?, reps = ?, nota = ?, descanso = ?, intensidad = ?, tempo = ?, bloque = ?
        WHERE id = ? AND cuenta_id = ?`,
      [series || null, reps || null, nota || null,
       ...EXTRAS.map(k => (b[k] !== undefined ? b[k] : it[k])), id, cuentaId]);
    return true;
  },

  borrarItemPlantilla: (cuentaId, id) =>
    data.run('DELETE FROM plantilla_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]),

  async ordenarItemsPlantilla(cuentaId, diaId, ids) {
    if (!await data.plantillaDia(cuentaId, diaId)) return false;
    let orden = 0;
    for (const id of ids)
      await data.run('UPDATE plantilla_items SET orden = ? WHERE id = ? AND dia_id = ? AND cuenta_id = ?',
        [orden++, id, diaId, cuentaId]);
    return true;
  },

  // Guardar una rutina existente como plantilla reutilizable.
  async guardarComoPlantilla(cuentaId, rutinaId, nombre) {
    const src = await data.rutinaCompleta(cuentaId, rutinaId);
    if (!src) return null;
    const id = uid();
    await data.run('INSERT INTO plantillas (id, cuenta_id, nombre, creada) VALUES (?,?,?,?)',
      [id, cuentaId, String(nombre || src.nombre).trim(), hoy()]);
    for (const d of src.dias) {
      const diaId = uid();
      await data.run(
        'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [diaId, cuentaId, id, d.orden, d.nombre, d.dia_sugerido]);
      for (const it of d.items)
        await data.run(
          `INSERT INTO plantilla_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                        descanso, intensidad, tempo, bloque)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [uid(), cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, it.peso_sugerido,
           ...extrasDe(it)]);
    }
    return data.plantillaCompleta(cuentaId, id);
  },

  // Crear una rutina para un alumno a partir de una plantilla.
  async usarPlantilla(cuentaId, plantillaId, clienteId, nombre) {
    const p = await data.plantillaCompleta(cuentaId, plantillaId);
    if (!p) return null;
    if (!await data.cliente(cuentaId, clienteId)) return null;
    const rutinaId = uid();
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio) VALUES (?,?,?,?,?)',
      [rutinaId, cuentaId, clienteId, String(nombre || p.nombre).trim(), hoy()]);
    for (const d of p.dias) {
      const diaId = uid();
      await data.run(
        'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [diaId, cuentaId, rutinaId, d.orden, d.nombre, d.dia_sugerido]);
      for (const it of d.items)
        await data.run(
          `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                     descanso, intensidad, tempo, bloque)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [uid(), cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, it.peso_sugerido,
           ...extrasDe(it)]);
    }
    return data.rutinaCompleta(cuentaId, rutinaId);
  },

  async borrarPlantilla(cuentaId, id) {
    const dias = await data.q('SELECT id FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ?', [id, cuentaId]);
    for (const d of dias)
      await data.run('DELETE FROM plantilla_items WHERE dia_id = ? AND cuenta_id = ?', [d.id, cuentaId]);
    await data.run('DELETE FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM plantillas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
  },

  /* --- agenda --- */
  turnos: cuentaId =>
    data.q(`SELECT t.*, c.nombre AS alumno FROM turnos t JOIN clientes c ON c.id = t.cliente_id
             WHERE t.cuenta_id = ? AND c.activo = 1 ORDER BY t.dia_semana, t.hora`, [cuentaId]),

  async crearTurno(cuentaId, { cliente_id, dia_semana, hora, duracion, nota }) {
    if (!await data.cliente(cuentaId, cliente_id)) return null;
    const id = uid();
    await data.run(
      'INSERT INTO turnos (id, cuenta_id, cliente_id, dia_semana, hora, duracion, nota) VALUES (?,?,?,?,?,?,?)',
      [id, cuentaId, cliente_id, Number(dia_semana), hora, Number(duracion) || 60, nota || null]);
    return { id };
  },

  async editarTurno(cuentaId, id, { dia_semana, hora, duracion, nota }) {
    const t = (await data.q('SELECT id FROM turnos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!t) return false;
    await data.run('UPDATE turnos SET dia_semana = ?, hora = ?, duracion = ?, nota = ? WHERE id = ? AND cuenta_id = ?',
      [Number(dia_semana), hora, Number(duracion) || 60, nota || null, id, cuentaId]);
    return true;
  },

  borrarTurno: (cuentaId, id) => data.run('DELETE FROM turnos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]),

  /* --- registros del alumno --- */
  // Cada fila es una serie numerada. Si el alumno vuelve a anotar la misma serie
  // del mismo ejercicio en el mismo día, se corrige en vez de duplicarse.
  async registrarSerie(cliente, { item_id, ejercicio_id, numero, kg, reps }) {
    let rutina_id = null, dia_id = null, ejId = ejercicio_id;
    if (item_id) {
      const it = (await data.q(
        `SELECT i.id, i.ejercicio_id, d.id AS dia_id, d.rutina_id
           FROM rutina_items i JOIN rutina_dias d ON d.id = i.dia_id
          WHERE i.id = ? AND i.cuenta_id = ?`, [item_id, cliente.cuenta_id]))[0];
      if (!it) return null;
      rutina_id = it.rutina_id; dia_id = it.dia_id; ejId = it.ejercicio_id;
    } else {
      const ej = (await data.q('SELECT id FROM ejercicios WHERE id = ? AND cuenta_id = ?',
        [ejercicio_id, cliente.cuenta_id]))[0];
      if (!ej) return null;
    }

    let n = numero;
    if (n == null) {                       // sin número: va al final de las de hoy
      const previas = await data.q(
        `SELECT COUNT(*) AS n FROM series_log
          WHERE cliente_id = ? AND fecha = ? AND ${item_id ? 'item_id = ?' : 'ejercicio_id = ?'}`,
        [cliente.id, hoy(), item_id || ejId]);
      n = Number(previas[0].n) + 1;
    }

    const ya = (await data.q(
      `SELECT id FROM series_log WHERE cliente_id = ? AND fecha = ? AND numero = ?
         AND ${item_id ? 'item_id = ?' : 'ejercicio_id = ?'}`,
      [cliente.id, hoy(), n, item_id || ejId]))[0];

    if (ya) {
      await data.run('UPDATE series_log SET kg = ?, reps = ?, creado = ? WHERE id = ?',
        [Number(kg), Number(reps), ahora(), ya.id]);
      return { id: ya.id, numero: n };
    }
    const id = uid();
    try {
      await data.run(
        `INSERT INTO series_log (id, cuenta_id, cliente_id, ejercicio_id, fecha, kg, reps,
                                 rutina_id, dia_id, item_id, semana, numero, creado)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, cliente.cuenta_id, cliente.id, ejId, hoy(), Number(kg), Number(reps),
         rutina_id, dia_id, item_id || null, semanaDe(cliente.inicio), n, ahora()]);
    } catch (e) {
      // Dos toques seguidos en "Guardar": el segundo llega antes de que exista la fila
      // y choca con el índice único. Esa serie ya está: se corrige en vez de duplicarse.
      if (!item_id || !/UNIQUE/i.test(String(e.message))) throw e;
      const otra = (await data.q(
        'SELECT id FROM series_log WHERE cliente_id = ? AND fecha = ? AND item_id = ? AND numero = ?',
        [cliente.id, hoy(), item_id, n]))[0];
      if (!otra) throw e;
      await data.run('UPDATE series_log SET kg = ?, reps = ?, creado = ? WHERE id = ?',
        [Number(kg), Number(reps), ahora(), otra.id]);
      return { id: otra.id, numero: n };
    }
    return { id, numero: n };
  },

  // Lo anotado en la semana en curso: es lo que el alumno ve al abrir su rutina.
  // "desde" es el arranque del ciclo: la semana 1 de este mes no se mezcla con la del anterior.
  seriesDeLaSemana: (cuentaId, clienteId, semana, desde) =>
    data.q(`SELECT * FROM series_log WHERE cuenta_id = ? AND cliente_id = ? AND semana = ? AND fecha >= ?
             ORDER BY fecha, item_id, numero`, [cuentaId, clienteId, semana, desdeCiclo(desde)]),

  /* --- observaciones del alumno, una por ejercicio y día --- */
  async guardarObservacion(cliente, { item_id, ejercicio_id, texto }) {
    let ejId = ejercicio_id;
    if (item_id) {
      const it = (await data.q(
        'SELECT ejercicio_id FROM rutina_items WHERE id = ? AND cuenta_id = ?',
        [item_id, cliente.cuenta_id]))[0];
      if (!it) return null;
      ejId = it.ejercicio_id;
    }
    const limpio = String(texto || '').trim().slice(0, 500);
    const ya = (await data.q(
      'SELECT id FROM observaciones WHERE cliente_id = ? AND fecha = ? AND item_id IS ?',
      [cliente.id, hoy(), item_id || null]))[0];
    if (!limpio) {
      if (ya) await data.run('DELETE FROM observaciones WHERE id = ?', [ya.id]);
      return { ok: true, texto: '' };
    }
    if (ya) await data.run('UPDATE observaciones SET texto = ?, creado = ? WHERE id = ?',
      [limpio, ahora(), ya.id]);
    else await data.run(
      `INSERT INTO observaciones (id, cuenta_id, cliente_id, item_id, ejercicio_id, fecha, semana, texto, creado)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [uid(), cliente.cuenta_id, cliente.id, item_id || null, ejId, hoy(),
       semanaDe(cliente.inicio), limpio, ahora()]);
    return { ok: true, texto: limpio };
  },

  observacionesDeLaSemana: (cuentaId, clienteId, semana, desde) =>
    data.q('SELECT * FROM observaciones WHERE cuenta_id = ? AND cliente_id = ? AND semana = ? AND fecha >= ?',
      [cuentaId, clienteId, semana, desdeCiclo(desde)]),

  /* --- entrenamiento terminado: el alumno cierra el día y cuenta cómo le fue --- */
  // Uno por día de rutina y fecha: si lo vuelve a cerrar, se corrige.
  async terminarSesion(cliente, { dia_id, esfuerzo, nota, duracion }) {
    const d = (await data.q(
      `SELECT d.id, d.rutina_id FROM rutina_dias d JOIN rutinas r ON r.id = d.rutina_id AND r.cuenta_id = d.cuenta_id
        WHERE d.id = ? AND d.cuenta_id = ? AND r.cliente_id = ?`, [dia_id, cliente.cuenta_id, cliente.id]))[0];
    if (!d) return null;
    const h = hoy();
    const ya = (await data.q('SELECT id FROM sesiones WHERE cliente_id = ? AND dia_id = ? AND fecha = ?',
      [cliente.id, d.id, h]))[0];
    if (ya) await data.run('UPDATE sesiones SET esfuerzo = ?, nota = ?, duracion = ?, creado = ? WHERE id = ?',
      [esfuerzo, nota, duracion, ahora(), ya.id]);
    else await data.run(
      `INSERT INTO sesiones (id, cuenta_id, cliente_id, rutina_id, dia_id, fecha, semana, esfuerzo, nota, duracion, creado)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [uid(), cliente.cuenta_id, cliente.id, d.rutina_id, d.id, h, semanaDe(cliente.inicio),
       esfuerzo, nota, duracion, ahora()]);
    return { ok: true };
  },

  sesionesDeLaSemana: (cuentaId, clienteId, semana, desde) =>
    data.q('SELECT * FROM sesiones WHERE cuenta_id = ? AND cliente_id = ? AND semana = ? AND fecha >= ?',
      [cuentaId, clienteId, semana, desdeCiclo(desde)]),

  // Para el entrenador: los últimos entrenamientos terminados, con el nombre del día.
  sesionesDe: (cuentaId, clienteId) =>
    data.q(`SELECT s.*, d.nombre AS dia FROM sesiones s
              LEFT JOIN rutina_dias d ON d.id = s.dia_id AND d.cuenta_id = s.cuenta_id
             WHERE s.cuenta_id = ? AND s.cliente_id = ? ORDER BY s.fecha DESC, s.creado DESC LIMIT 30`,
      [cuentaId, clienteId]),

  /* --- indicaciones del entrenador --- */
  indicacionActiva: async (cuentaId, clienteId) =>
    (await data.q('SELECT * FROM indicaciones WHERE cuenta_id = ? AND cliente_id = ? ORDER BY creado DESC LIMIT 1',
      [cuentaId, clienteId]))[0],

  indicacionesDe: (cuentaId, clienteId) =>
    data.q('SELECT * FROM indicaciones WHERE cuenta_id = ? AND cliente_id = ? ORDER BY creado DESC LIMIT 30',
      [cuentaId, clienteId]),

  async crearIndicacion(cuentaId, clienteId, texto) {
    if (!await data.cliente(cuentaId, clienteId)) return null;
    const id = uid();
    // Al escribir una nueva, el alumno la ve como no leída aunque haya leído la anterior.
    await data.run('INSERT INTO indicaciones (id, cuenta_id, cliente_id, texto, creado) VALUES (?,?,?,?,?)',
      [id, cuentaId, clienteId, String(texto).trim().slice(0, 1000), ahora()]);
    return { id };
  },

  borrarIndicacion: (cuentaId, id) =>
    data.run('DELETE FROM indicaciones WHERE id = ? AND cuenta_id = ?', [id, cuentaId]),

  marcarLeida: async (cliente, id) => {
    const i = (await data.q('SELECT id FROM indicaciones WHERE id = ? AND cliente_id = ?', [id, cliente.id]))[0];
    if (!i) return false;
    await data.run('UPDATE indicaciones SET leida = ? WHERE id = ?', [ahora(), id]);
    return true;
  },

  borrarSerie: (cuentaId, clienteId, id) =>
    data.run('DELETE FROM series_log WHERE id = ? AND cliente_id = ? AND cuenta_id = ?', [id, clienteId, cuentaId]),

  seriesDeHoy: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM series_log WHERE cuenta_id = ? AND cliente_id = ? AND fecha = ?
             ORDER BY creado`, [cuentaId, clienteId, hoy()]),

  // Registros agrupados: semana -> fecha -> día de rutina -> ejercicio.
  async registrosDe(cuentaId, clienteId) {
    const filas = await data.q(
      `SELECT s.*, e.nombre AS ejercicio, d.nombre AS dia_nombre, r.nombre AS rutina_nombre
         FROM series_log s
         JOIN ejercicios e ON e.id = s.ejercicio_id
         LEFT JOIN rutina_dias d ON d.id = s.dia_id
         LEFT JOIN rutinas r ON r.id = s.rutina_id
        WHERE s.cuenta_id = ? AND s.cliente_id = ?
        ORDER BY s.fecha DESC, s.creado DESC LIMIT 400`, [cuentaId, clienteId]);

    const semanas = new Map();
    for (const f of filas) {
      const sem = f.semana || 1;
      if (!semanas.has(sem)) semanas.set(sem, new Map());
      const dias = semanas.get(sem);
      const clave = f.fecha + '|' + (f.dia_nombre || 'Sin día') + '|' + (f.rutina_nombre || '');
      if (!dias.has(clave)) dias.set(clave, { fecha: f.fecha, dia: f.dia_nombre, rutina: f.rutina_nombre, ejercicios: new Map() });
      const ejs = dias.get(clave).ejercicios;
      if (!ejs.has(f.ejercicio)) ejs.set(f.ejercicio, []);
      ejs.get(f.ejercicio).push({ id: f.id, kg: f.kg, reps: f.reps, creado: f.creado });
    }
    return [...semanas.entries()].sort((a, b) => b[0] - a[0]).map(([semana, dias]) => ({
      semana,
      dias: [...dias.values()].map(d => ({
        fecha: d.fecha, dia: d.dia, rutina: d.rutina,
        ejercicios: [...d.ejercicios.entries()].map(([nombre, series]) => ({ nombre, series }))
      }))
    }));
  },

  // Vista detallada para el entrenador: semana -> fecha -> día -> ejercicio -> series.
  async progresoDe(cuentaId, clienteId) {
    const series = await data.q(
      `SELECT s.*, e.nombre AS ejercicio, d.nombre AS dia_nombre, r.nombre AS rutina_nombre
         FROM series_log s
         JOIN ejercicios e ON e.id = s.ejercicio_id
         LEFT JOIN rutina_dias d ON d.id = s.dia_id
         LEFT JOIN rutinas r ON r.id = s.rutina_id
        WHERE s.cuenta_id = ? AND s.cliente_id = ?
        ORDER BY s.fecha DESC, s.numero`, [cuentaId, clienteId]);
    const obs = await data.q(
      'SELECT * FROM observaciones WHERE cuenta_id = ? AND cliente_id = ?', [cuentaId, clienteId]);
    const pesos = await data.q(
      'SELECT fecha, peso FROM seguimiento WHERE cuenta_id = ? AND cliente_id = ?', [cuentaId, clienteId]);

    const notaDe = (fecha, itemId, ejId) => {
      const o = obs.find(x => x.fecha === fecha &&
        (itemId ? x.item_id === itemId : x.ejercicio_id === ejId));
      return o ? o.texto : null;
    };

    const semanas = new Map();
    for (const s of series) {
      const sem = s.semana || 1;
      if (!semanas.has(sem)) semanas.set(sem, new Map());
      const dias = semanas.get(sem);
      if (!dias.has(s.fecha)) dias.set(s.fecha, {
        fecha: s.fecha, dia: s.dia_nombre, rutina: s.rutina_nombre,
        peso_corporal: (pesos.find(p => p.fecha === s.fecha) || {}).peso || null,
        ejercicios: new Map()
      });
      const dia = dias.get(s.fecha);
      const clave = s.item_id || s.ejercicio_id;
      if (!dia.ejercicios.has(clave)) dia.ejercicios.set(clave, {
        nombre: s.ejercicio, observacion: notaDe(s.fecha, s.item_id, s.ejercicio_id), series: []
      });
      dia.ejercicios.get(clave).series.push(
        { id: s.id, numero: s.numero || null, kg: s.kg, reps: s.reps, hora: s.creado });
    }
    return [...semanas.entries()].sort((a, b) => b[0] - a[0]).map(([semana, dias]) => ({
      semana,
      dias: [...dias.values()].map(d => ({
        fecha: d.fecha, dia: d.dia, rutina: d.rutina, peso_corporal: d.peso_corporal,
        ejercicios: [...d.ejercicios.values()]
      }))
    }));
  },

  // Evolución de un ejercicio a lo largo de las semanas (la serie más pesada de cada una).
  async evolucionEjercicio(cuentaId, clienteId, ejercicioId) {
    const filas = await data.q(
      `SELECT semana, MAX(kg) AS kg FROM series_log
        WHERE cuenta_id = ? AND cliente_id = ? AND ejercicio_id = ?
        GROUP BY semana ORDER BY semana`, [cuentaId, clienteId, ejercicioId]);
    return filas.map(f => ({ semana: f.semana || 1, kg: f.kg }));
  },

  seguimientoDe: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM seguimiento WHERE cuenta_id = ? AND cliente_id = ?
             ORDER BY fecha DESC LIMIT 60`, [cuentaId, clienteId]),

  /* --- asistencia --- */
  asistenciasDe: (cuentaId, fecha) =>
    data.q('SELECT * FROM asistencias WHERE cuenta_id = ? AND fecha = ?', [cuentaId, fecha]),

  async marcarAsistencia(cuentaId, { cliente_id, fecha, estado }) {
    if (!await data.cliente(cuentaId, cliente_id)) return null;
    const ya = (await data.q(
      'SELECT id FROM asistencias WHERE cuenta_id = ? AND cliente_id = ? AND fecha = ?',
      [cuentaId, cliente_id, fecha]))[0];
    if (!estado) {                       // volver a "sin marcar"
      if (ya) await data.run('DELETE FROM asistencias WHERE id = ?', [ya.id]);
      return { ok: true, estado: null };
    }
    if (ya) await data.run('UPDATE asistencias SET estado = ?, creado = ? WHERE id = ?', [estado, ahora(), ya.id]);
    else await data.run(
      'INSERT INTO asistencias (id, cuenta_id, cliente_id, fecha, estado, creado) VALUES (?,?,?,?,?,?)',
      [uid(), cuentaId, cliente_id, fecha, estado, ahora()]);
    return { ok: true, estado };
  },

  // Cuántas veces vino y cuántas faltó en el plan actual.
  async resumenAsistencia(cuentaId, clienteId, desde) {
    const filas = await data.q(
      `SELECT estado, COUNT(*) AS n FROM asistencias
        WHERE cuenta_id = ? AND cliente_id = ? AND fecha >= ? GROUP BY estado`,
      [cuentaId, clienteId, desde || '0000-01-01']);
    const r = { presente: 0, ausente: 0 };
    filas.forEach(f => { r[f.estado] = Number(f.n); });
    return r;
  },

  /* --- último peso levantado por ejercicio --- */
  // Le sirve al entrenador para armar la progresión sin buscar en el historial.
  async ultimosPesos(cuentaId, clienteId) {
    const filas = await data.q(
      `SELECT s.ejercicio_id, s.kg, s.reps, s.fecha FROM series_log s
        WHERE s.cuenta_id = ? AND s.cliente_id = ?
        ORDER BY s.fecha DESC, s.creado DESC LIMIT 300`, [cuentaId, clienteId]);
    const mejor = {};
    for (const f of filas) {
      const a = mejor[f.ejercicio_id];
      // De la última fecha entrenada nos quedamos con la serie más pesada.
      if (!a) mejor[f.ejercicio_id] = { kg: f.kg, reps: f.reps, fecha: f.fecha };
      else if (f.fecha === a.fecha && f.kg > a.kg) mejor[f.ejercicio_id] = { kg: f.kg, reps: f.reps, fecha: f.fecha };
    }
    return mejor;
  },

  /* --- consultas y sugerencias --- */
  crearMensaje: async (cuentaId, { tipo, texto }) => {
    const id = uid();
    await data.run('INSERT INTO mensajes (id, cuenta_id, tipo, texto, creado) VALUES (?,?,?,?,?)',
      [id, cuentaId, tipo, String(texto).trim(), ahora()]);
    return { id };
  },

  misMensajes: cuentaId =>
    data.q('SELECT * FROM mensajes WHERE cuenta_id = ? ORDER BY creado DESC LIMIT 50', [cuentaId]),

  todosLosMensajes: () =>
    data.q(`SELECT m.*, c.nombre AS entrenador, c.email, c.plan
              FROM mensajes m JOIN cuentas c ON c.id = m.cuenta_id
             ORDER BY (m.estado = 'abierto') DESC, m.creado DESC LIMIT 200`),

  async responderMensaje(id, { respuesta, estado }) {
    const m = (await data.q('SELECT id FROM mensajes WHERE id = ?', [id]))[0];
    if (!m) return false;
    await data.run('UPDATE mensajes SET respuesta = ?, estado = ?, respondido = ? WHERE id = ?',
      [respuesta || null, estado || 'respondido', ahora(), id]);
    return true;
  },

  /* --- pantalla "Hoy": lo que el entrenador tiene que mirar al abrir la app --- */
  async tablero(cuenta) {
    const cuentaId = cuenta.id, h = hoy();
    const clientes = await data.clientes(cuentaId);
    const porId = new Map(clientes.map(c => [c.id, c]));
    const turnos = marcarChoques(await data.turnos(cuentaId), cuenta.capacidad);
    const estado = {};
    (await data.asistenciasDe(cuentaId, h)).forEach(a => { estado[a.cliente_id] = a.estado; });
    const delDia = f => turnos.filter(t => t.dia_semana === diaSemana(f))
      .sort((a, b) => a.hora.localeCompare(b.hora))
      .map(t => Object.assign({}, t, { contacto: (porId.get(t.cliente_id) || {}).contacto || null,
                                       asistencia: estado[t.cliente_id] || null }));

    // Planes que vencen esta semana o que vencieron hace menos de un mes.
    const vencen = clientes.filter(c => c.vence && esFecha(c.vence))
      .map(c => ({ id: c.id, nombre: c.nombre, contacto: c.contacto, precio: c.precio,
                   vence: c.vence, dias: diasEntre(h, c.vence) }))
      .filter(c => c.dias <= VENTANA_RENOVAR && c.dias >= -30)
      .sort((a, b) => a.dias - b.dias);

    // Alumnos que hace días no anotan series ni vienen. Sin nada anotado,
    // se cuenta desde que tienen su primera rutina.
    const actividad = await data.q(
      `SELECT c.id,
              (SELECT MAX(s.fecha) FROM series_log s WHERE s.cliente_id = c.id AND s.cuenta_id = c.cuenta_id) AS serie,
              (SELECT MAX(a.fecha) FROM asistencias a WHERE a.cliente_id = c.id AND a.cuenta_id = c.cuenta_id
                  AND a.estado = 'presente') AS vino,
              (SELECT MIN(r.inicio) FROM rutinas r WHERE r.cliente_id = c.id AND r.cuenta_id = c.cuenta_id) AS rutina
         FROM clientes c WHERE c.cuenta_id = ? AND c.activo = 1`, [cuentaId]);
    const inactivos = [];
    for (const a of actividad) {
      const ultima = [a.serie, a.vino].filter(f => f && f <= h).sort().pop() || null;
      const desde = ultima || a.rutina;
      if (!desde || desde > h) continue;
      const dias = diasEntre(desde, h);
      if (dias < DIAS_INACTIVO) continue;
      const c = porId.get(a.id);
      inactivos.push({ id: c.id, nombre: c.nombre, contacto: c.contacto, ultima, dias });
    }
    inactivos.sort((x, y) => x.dias - y.dias);   // primero los que recién se cortaron: son los que se recuperan

    const observaciones = await data.q(
      `SELECT o.id, o.cliente_id, o.fecha, o.texto, c.nombre AS alumno, e.nombre AS ejercicio
         FROM observaciones o
         JOIN clientes c ON c.id = o.cliente_id AND c.cuenta_id = o.cuenta_id
         LEFT JOIN ejercicios e ON e.id = o.ejercicio_id AND e.cuenta_id = o.cuenta_id
        WHERE o.cuenta_id = ? AND c.activo = 1 AND o.fecha >= ?
        ORDER BY o.creado DESC LIMIT 20`, [cuentaId, sumarDias(h, -3)]);

    // Entrenamientos que los alumnos cerraron en los últimos días, con el esfuerzo que contaron.
    const sesiones = await data.q(
      `SELECT s.id, s.cliente_id, s.fecha, s.esfuerzo, s.nota, s.duracion, c.nombre AS alumno, d.nombre AS dia
         FROM sesiones s
         JOIN clientes c ON c.id = s.cliente_id AND c.cuenta_id = s.cuenta_id
         LEFT JOIN rutina_dias d ON d.id = s.dia_id AND d.cuenta_id = s.cuenta_id
        WHERE s.cuenta_id = ? AND c.activo = 1 AND s.fecha >= ?
        ORDER BY s.creado DESC LIMIT 20`, [cuentaId, sumarDias(h, -2)]);

    const cumples = clientes.filter(c => esFecha(c.nacimiento))
      .map(c => Object.assign({ id: c.id, nombre: c.nombre, contacto: c.contacto }, proximoCumple(c.nacimiento, h)))
      .filter(c => c.dias <= 7)
      .sort((a, b) => a.dias - b.dias);

    const mes = h.slice(0, 7);
    const caja = (await data.q(
      `SELECT COALESCE(SUM(monto), 0) AS total, COUNT(*) AS n FROM pagos
        WHERE cuenta_id = ? AND fecha >= ? AND fecha < ?`, [cuentaId, mes + '-01', sumarMes(mes + '-01', 1)]))[0];

    return {
      fecha: h, alumnos: clientes.length,
      turnos_hoy: delDia(h), turnos_manana: delDia(sumarDias(h, 1)),
      vencen, inactivos: inactivos.slice(0, 15), observaciones, sesiones, cumples,
      caja: { mes, cobrado: Number(caja.total), pagos: Number(caja.n) }
    };
  },

  /* --- negocio: cobros del mes y, con el plan completo, reportes --- */
  async negocio(cuenta, mes, conReportes) {
    const cuentaId = cuenta.id, h = hoy();
    const desde = mes + '-01', hasta = sumarMes(desde, 1);   // hasta: primer día del mes siguiente
    const pagos = await data.q(
      `SELECT p.id, p.cliente_id, p.fecha, p.monto, p.medio, p.nota, p.vence, c.nombre AS alumno
         FROM pagos p JOIN clientes c ON c.id = p.cliente_id AND c.cuenta_id = p.cuenta_id
        WHERE p.cuenta_id = ? AND p.fecha >= ? AND p.fecha < ?
        ORDER BY p.fecha DESC, p.creado DESC`, [cuentaId, desde, hasta]);
    const cobrado = pagos.reduce((s, p) => s + Number(p.monto || 0), 0);
    const medios = {};
    for (const p of pagos) {
      const k = p.medio || '';   // sin medio: la app lo muestra como "Sin especificar"
      medios[k] = medios[k] || { medio: k, total: 0, n: 0 };
      medios[k].total += Number(p.monto || 0); medios[k].n++;
    }

    const clientes = await data.clientes(cuentaId);
    const fila = c => ({ id: c.id, nombre: c.nombre, contacto: c.contacto, precio: c.precio, vence: c.vence });
    const deudores = clientes.filter(c => c.vence && esFecha(c.vence) && c.vence < h)
      .map(c => Object.assign(fila(c), { dias: diasEntre(c.vence, h) }))
      .sort((a, b) => b.dias - a.dias);
    const proximos = clientes.filter(c => c.vence && esFecha(c.vence) && c.vence >= h && c.vence >= desde && c.vence < hasta)
      .map(c => Object.assign(fila(c), { dias: diasEntre(h, c.vence) }))
      .sort((a, b) => a.dias - b.dias);
    const porCobrar = [...deudores, ...proximos];

    const r = {
      mes, desde, hoy: h,
      caja: {
        cobrado, pagos: pagos.length, ticket: pagos.length ? cobrado / pagos.length : 0,
        por_medio: Object.values(medios).sort((a, b) => b.total - a.total),
        a_cobrar: porCobrar.reduce((s, c) => s + Number(c.precio || 0), 0),
        sin_precio: porCobrar.filter(c => c.precio == null).length
      },
      pagos, deudores, proximos,
      reportes: null
    };
    if (!conReportes) return r;

    // Ingresos de los últimos 12 meses, hasta el mes elegido.
    const meses = [mes];
    while (meses.length < 12) meses.unshift(mesAnterior(meses[0]));
    const porMes = await data.q(
      `SELECT substr(fecha, 1, 7) AS mes, SUM(monto) AS total, COUNT(*) AS n FROM pagos
        WHERE cuenta_id = ? AND fecha >= ? AND fecha < ? GROUP BY substr(fecha, 1, 7)`,
      [cuentaId, meses[0] + '-01', hasta]);
    const ingresos = meses.map(m => {
      const f = porMes.find(x => x.mes === m);
      return { mes: m, total: f ? Number(f.total) : 0, pagos: f ? Number(f.n) : 0 };
    });

    // Altas y bajas. Los alumnos borrados antes de guardar la fecha de baja no se cuentan.
    const todos = await data.q('SELECT activo, creado, baja FROM clientes WHERE cuenta_id = ?', [cuentaId]);
    const conocidos = todos.filter(c => c.creado && (c.activo || c.baja));
    const movimiento = meses.slice(-6).map(m => ({
      mes: m,
      altas: conocidos.filter(c => c.creado.slice(0, 7) === m).length,
      bajas: conocidos.filter(c => c.baja && c.baja.slice(0, 7) === m).length
    }));
    const alInicio = conocidos.filter(c => c.creado < desde && (!c.baja || c.baja >= desde));
    const seFueron = alInicio.filter(c => c.baja && c.baja < hasta).length;

    const asis = { presente: 0, ausente: 0 };
    (await data.q(
      `SELECT estado, COUNT(*) AS n FROM asistencias WHERE cuenta_id = ? AND fecha >= ? AND fecha < ? GROUP BY estado`,
      [cuentaId, desde, hasta])).forEach(f => { asis[f.estado] = Number(f.n); });
    const entreno = (await data.q(
      `SELECT COUNT(DISTINCT cliente_id) AS alumnos, COUNT(DISTINCT cliente_id || '|' || fecha) AS sesiones
         FROM series_log WHERE cuenta_id = ? AND fecha >= ? AND fecha < ?`, [cuentaId, desde, hasta]))[0];

    // Horarios más pedidos, según la agenda fija de los alumnos activos.
    const turnos = await data.turnos(cuentaId);
    const franjas = new Map();
    for (const t of turnos) {
      const k = t.dia_semana + '|' + t.hora;
      franjas.set(k, (franjas.get(k) || 0) + 1);
    }
    const horarios = [...franjas.entries()]
      .map(([k, n]) => ({ dia_semana: Number(k.split('|')[0]), hora: k.split('|')[1], alumnos: n }))
      .sort((a, b) => b.alumnos - a.alumnos || a.dia_semana - b.dia_semana || a.hora.localeCompare(b.hora))
      .slice(0, 6);
    const porDia = [0, 1, 2, 3, 4, 5, 6].map(d => turnos.filter(t => t.dia_semana === d).length);

    r.reportes = {
      ingresos, movimiento,
      alumnos: {
        activos: clientes.length,
        altas: conocidos.filter(c => c.creado >= desde && c.creado < hasta).length,
        bajas: conocidos.filter(c => c.baja && c.baja >= desde && c.baja < hasta).length,
        al_inicio: alInicio.length,
        retencion: alInicio.length ? Math.round((1 - seFueron / alInicio.length) * 100) : null
      },
      asistencia: Object.assign(asis, {
        porcentaje: asis.presente + asis.ausente ? Math.round(asis.presente / (asis.presente + asis.ausente) * 100) : null }),
      entrenamiento: { alumnos: Number(entreno.alumnos), sesiones: Number(entreno.sesiones) },
      horarios, por_dia: porDia, capacidad: cuenta.capacidad || 1
    };
    return r;
  },

  clientePorToken: async token =>
    (await data.q('SELECT * FROM clientes WHERE token = ? AND activo = 1', [token]))[0]
};

/* ------------------------------------------------------------------
   SEGURIDAD DE CUENTAS
------------------------------------------------------------------- */
const MAIL_OK = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
const intentos = new Map();   // ip -> { n, hasta }

// soloMirar = true: dice si todavía hay margen, sin sumar un intento.
function limitar(clave, max, minutos, soloMirar = false) {
  const ahoraMs = Date.now();
  const reg = intentos.get(clave);
  if (soloMirar) return !(reg && reg.hasta > ahoraMs && reg.n >= max);
  if (reg && reg.hasta > ahoraMs) {
    if (reg.n >= max) return false;
    reg.n++;
  } else intentos.set(clave, { n: 1, hasta: ahoraMs + minutos * 60000 });
  return true;
}
const limpiarLimite = clave => intentos.delete(clave);
setInterval(() => {
  const t = Date.now();
  for (const [k, v] of intentos) if (v.hasta < t) intentos.delete(k);
}, 10 * 60000).unref?.();

// Rutas que una cuenta pausada sigue pudiendo usar: ver su estado y escribirnos.
const PERMITIDO_PAUSADO = ['/api/perfil', '/api/mensajes', '/api/cambiar-clave', '/api/sesion'];

async function auth(req, res, next) {
  try { await autenticar(req, res, next); } catch (e) { next(e); }
}
async function autenticar(req, res, next) {
  // La app usa la cookie; el encabezado Bearer queda para integraciones y pruebas.
  const h = req.headers.authorization || '';
  const porCookie = !h.startsWith('Bearer ');
  const token = porCookie ? leerCookie(req, COOKIE_SESION) : h.slice(7);
  if (!token) return res.status(401).json({ error: 'Falta iniciar sesión.' });
  let datos;
  try { datos = jwt.verify(token, SECRET, { algorithms: ['HS256'] }); }
  catch { if (porCookie) quitarSesion(res); return res.status(401).json({ error: 'La sesión venció. Volvé a entrar.' }); }

  // Con cookie, toda escritura tiene que traer X-ST: otro sitio no puede agregarla.
  if (porCookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-ST') !== '1')
    return res.status(403).json({ error: 'Pedido rechazado por seguridad. Recargá la página.' });

  const cuenta = await data.cuenta(datos.cuentaId);
  if (!cuenta) return res.status(401).json({ error: 'Esta cuenta ya no existe.' });

  // Al cambiar la contraseña sube el contador de sesión y los tokens viejos dejan de valer.
  // Se compara por número y no por hora: con horas, un cambio hecho en el mismo
  // segundo que el login dejaba viva la sesión anterior.
  if ((datos.v || 0) !== (cuenta.sesion_version || 0))
    return res.status(401).json({ error: 'Cambiaste la contraseña. Volvé a entrar.' });

  // Una cuenta pausada no puede leer ni escribir nada del sistema.
  if (cuenta.plan === 'pausado' && !PERMITIDO_PAUSADO.includes(req.path))
    return res.status(403).json({
      error: 'Tu cuenta está pausada. Escribinos desde Ayuda y la reactivamos.', pausado: true });

  // Renovación: si la sesión tiene más de un día, se entrega una nueva de 7 días.
  if (porCookie && datos.iat && Date.now() / 1000 - datos.iat > 86400)
    ponerSesion(res, { cuentaId: cuenta.id, v: cuenta.sesion_version || 0 });

  req.cuentaId = cuenta.id;
  req.cuenta = cuenta;
  next();
}

// Pasa a cookie una sesión vieja guardada en el navegador (antes de este cambio).
app.post('/api/sesion', auth, (req, res) => {
  ponerSesion(res, { cuentaId: req.cuentaId, v: req.cuenta.sesion_version || 0 });
  res.json({ ok: true });
});

app.post('/api/salir', (req, res) => { quitarSesion(res); res.json({ ok: true }); });

app.post('/api/registro', ruta(async (req, res) => {
  const { email, password, nombre } = req.body || {};
  const mail = String(email || '').trim().toLowerCase();
  if (!mail || !password || !nombre)
    return res.status(400).json({ error: 'Completá nombre, mail y contraseña.' });
  if (!MAIL_OK.test(mail)) return res.status(400).json({ error: 'Ese mail no parece válido.' });
  if (String(password).length < 8)
    return res.status(400).json({ error: 'La contraseña tiene que tener al menos 8 caracteres.' });
  if (String(password).length > CLAVE_MAX)
    return res.status(400).json({ error: `La contraseña puede tener hasta ${CLAVE_MAX} caracteres.` });
  if (mail.length > 254 || String(nombre).trim().length > 80)
    return res.status(400).json({ error: 'El nombre o el mail son demasiado largos.' });
  // Freno general de intentos: evita que prueben mails en masa para ver cuáles existen.
  if (!limitar('regint:' + req.ip, 40, 60))
    return res.status(429).json({ error: 'Demasiados intentos desde esta conexión. Probá en un rato.' });
  if ((await data.q('SELECT id FROM cuentas WHERE email = ?', [mail])).length)
    return res.status(409).json({ error: 'Ya hay una cuenta con ese mail.' });
  // Se cuentan solo las cuentas creadas de verdad: varios entrenadores pueden compartir
  // la conexión del gimnasio y no queremos bloquearlos por eso.
  if (!limitar('reg:' + req.ip, 12, 60))
    return res.status(429).json({ error: 'Se crearon muchas cuentas desde esta conexión. Probá en un rato.' });

  // Con ADMIN_EMAIL configurado, solo ese mail es admin. Sin él (instalación nueva)
  // la primera cuenta lo es; si alguna vez se vacía la base, nadie más puede quedarse con el admin.
  const adminMail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const esAdmin = adminMail ? mail === adminMail
    : Number((await data.q('SELECT COUNT(*) AS n FROM cuentas'))[0].n) === 0;

  const id = uid();
  await data.run('INSERT INTO cuentas (id, email, password, nombre, rol, creada) VALUES (?,?,?,?,?,?)',
    [id, mail, bcrypt.hashSync(password, 12), String(nombre).trim(), esAdmin ? 'admin' : 'pt', hoy()]);
  await cargarEjemplos(id);
  res.json({ token: ponerSesion(res, { cuentaId: id, v: 0 }),
             nombre: String(nombre).trim(), rol: esAdmin ? 'admin' : 'pt' });
}));

app.post('/api/login', ruta(async (req, res) => {
  const mail = String((req.body || {}).email || '').trim().toLowerCase();
  const clave = 'log:' + req.ip + ':' + mail;
  if (!limitar(clave, 8, 15))
    return res.status(429).json({ error: 'Muchos intentos fallidos. Esperá unos minutos.' });
  const pass = String((req.body || {}).password || '').slice(0, CLAVE_MAX);
  const c = (await data.q('SELECT * FROM cuentas WHERE email = ?', [mail]))[0];
  const coincide = bcrypt.compareSync(pass, c ? c.password : HASH_RELLENO);
  if (!c || !coincide)
    return res.status(401).json({ error: 'Mail o contraseña incorrectos.' });
  limpiarLimite(clave);
  res.json({ token: ponerSesion(res, { cuentaId: c.id, v: c.sesion_version || 0 }),
             nombre: c.nombre, rol: c.rol });
}));

app.patch('/api/perfil', auth, ruta(async (req, res) => {
  const cap = numeroEn((req.body || {}).capacidad, 1, 20);
  if (cap === null)
    return res.status(400).json({ error: 'La capacidad tiene que ser un número de 1 a 20.' });
  await data.run('UPDATE cuentas SET capacidad = ? WHERE id = ?', [cap, req.cuentaId]);
  res.json({ ok: true });
}));

const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

// Pide el link. Siempre responde lo mismo, exista o no la cuenta:
// si no, cualquiera podría averiguar qué mails están registrados.
app.post('/api/recuperar', ruta(async (req, res) => {
  const mail = String((req.body || {}).email || '').trim().toLowerCase();
  const respuesta = { ok: true,
    mensaje: 'Si ese mail tiene una cuenta, te mandamos un link para cambiar la contraseña.' };
  if (!MAIL_OK.test(mail)) return res.json(respuesta);
  if (!limitar('rec:' + req.ip, 8, 60)) return res.json(respuesta);

  const c = (await data.q('SELECT id, email, nombre FROM cuentas WHERE email = ?', [mail]))[0];
  if (!c) return res.json(respuesta);

  const token = crypto.randomBytes(32).toString('hex');
  const expira = new Date(Date.now() + 60 * 60000).toISOString();   // una hora
  // Un pedido nuevo invalida los anteriores.
  await data.run('UPDATE recuperaciones SET usado = ? WHERE cuenta_id = ? AND usado IS NULL',
    [ahora(), c.id]);
  await data.run(
    'INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira) VALUES (?,?,?,?,?)',
    [uid(), c.id, hashToken(token), ahora(), expira]);

  if (!URL_APP) {
    console.error('No se mandó el mail de recuperación: falta URL_APP. Generá el link desde el panel de admin.');
    return res.json(respuesta);
  }
  const link = URL_APP + '/?recuperar=' + token;
  try {
    await enviarMail({
      para: c.email,
      asunto: 'Cambiar tu contraseña de SmartTrainner',
      texto: `Hola ${c.nombre}:\n\nEntrá acá para poner una contraseña nueva:\n${link}\n\n` +
             `El link vence en una hora y se puede usar una sola vez.\n` +
             `Si no pediste esto, ignorá el mail: tu contraseña sigue igual.`,
      html: `<p>Hola ${escaparHtml(c.nombre)}:</p><p><a href="${escaparHtml(link)}">Poné una contraseña nueva</a></p>` +
            `<p>El link vence en una hora y se usa una sola vez. Si no lo pediste, ignoralo.</p>`
    });
  } catch (e) { console.error('No pudimos mandar el mail de recuperación:', e.message); }
  res.json(respuesta);
}));

// Confirma el cambio con el token del mail.
app.post('/api/recuperar/confirmar', ruta(async (req, res) => {
  const { token, nueva } = req.body || {};
  if (String(nueva || '').length < 8)
    return res.status(400).json({ error: 'La contraseña nueva tiene que tener al menos 8 caracteres.' });
  if (String(nueva).length > CLAVE_MAX)
    return res.status(400).json({ error: `La contraseña puede tener hasta ${CLAVE_MAX} caracteres.` });
  if (!limitar('recconf:' + req.ip, 20, 60))
    return res.status(429).json({ error: 'Demasiados intentos. Esperá un rato.' });

  const r = (await data.q('SELECT * FROM recuperaciones WHERE token_hash = ?',
    [hashToken(String(token || ''))]))[0];
  if (!r || r.usado || new Date(r.expira) < new Date())
    return res.status(400).json({ error: 'Este link ya no sirve. Pedí uno nuevo.' });

  const cuentaVieja = await data.cuenta(r.cuenta_id);
  await data.run(
    'UPDATE cuentas SET password = ?, sesiones_desde = ?, sesion_version = ? WHERE id = ?',
    [bcrypt.hashSync(nueva, 12), ahora(), ((cuentaVieja || {}).sesion_version || 0) + 1, r.cuenta_id]);
  await data.run('UPDATE recuperaciones SET usado = ? WHERE id = ?', [ahora(), r.id]);
  res.json({ ok: true });
}));

// Mientras no haya proveedor de mail, el admin puede generar el link a mano.
app.post('/api/admin/cuentas/:id/recuperacion', auth, soloAdmin, ruta(async (req, res) => {
  const c = await data.cuenta(req.params.id);
  if (!c) return res.status(404).json({ error: 'No encontramos esa cuenta.' });
  const token = crypto.randomBytes(32).toString('hex');
  await data.run('UPDATE recuperaciones SET usado = ? WHERE cuenta_id = ? AND usado IS NULL', [ahora(), c.id]);
  await data.run(
    'INSERT INTO recuperaciones (id, cuenta_id, token_hash, creado, expira) VALUES (?,?,?,?,?)',
    [uid(), c.id, hashToken(token), ahora(), new Date(Date.now() + 60 * 60000).toISOString()]);
  // Acá lo pide el admin logueado, así que si falta URL_APP se usa el host de su propio pedido.
  const base = URL_APP || (req.protocol + '://' + req.get('host'));
  res.json({ link: base + '/?recuperar=' + token });
}));

app.post('/api/cambiar-clave', auth, ruta(async (req, res) => {
  const { actual, nueva } = req.body || {};
  if (String(nueva || '').length < 8)
    return res.status(400).json({ error: 'La contraseña nueva tiene que tener al menos 8 caracteres.' });
  if (String(nueva).length > CLAVE_MAX)
    return res.status(400).json({ error: `La contraseña puede tener hasta ${CLAVE_MAX} caracteres.` });
  if (!limitar('cambio:' + req.cuentaId, 10, 15))
    return res.status(429).json({ error: 'Muchos intentos. Esperá unos minutos.' });
  const c = (await data.q('SELECT * FROM cuentas WHERE id = ?', [req.cuentaId]))[0];
  if (!c || !bcrypt.compareSync(actual || '', c.password))
    return res.status(401).json({ error: 'La contraseña actual no coincide.' });
  const version = (req.cuenta.sesion_version || 0) + 1;
  await data.run('UPDATE cuentas SET password = ?, sesiones_desde = ?, sesion_version = ? WHERE id = ?',
    [bcrypt.hashSync(nueva, 12), ahora(), version, req.cuentaId]);
  res.json({ ok: true,
             token: ponerSesion(res, { cuentaId: req.cuentaId, v: version }) });
}));

/* ------------------------------------------------------------------
   ARRANQUE DE UNA CUENTA NUEVA
   Se cargan grupos y ejercicios de ejemplo para que el entrenador pueda
   armar una rutina el primer día. Quedan marcados y se borran de una vez.
------------------------------------------------------------------- */
const EJEMPLOS = [
  ['Sentadilla con barra', 'Piernas'], ['Prensa 45', 'Piernas'],
  ['Peso muerto rumano', 'Piernas'], ['Extensión de cuádriceps', 'Piernas'],
  ['Camilla femoral', 'Piernas'], ['Gemelos de pie', 'Piernas'],
  ['Press banca plano', 'Pecho'], ['Press inclinado con mancuernas', 'Pecho'],
  ['Aperturas en banco plano', 'Pecho'],
  ['Dorsalera clásica', 'Espalda'], ['Remo con barra', 'Espalda'],
  ['Remo en polea', 'Espalda'], ['Dominadas asistidas', 'Espalda'],
  ['Press militar', 'Hombros'], ['Vuelo lateral con mancuernas', 'Hombros'],
  ['Curl de bíceps con barra', 'Brazos'], ['Curl martillo', 'Brazos'],
  ['Extensión de tríceps en polea', 'Brazos'], ['Press francés', 'Brazos'],
  ['Plancha', 'Core'], ['Rueda abdominal', 'Core']
];

async function cargarEjemplos(cuentaId) {
  const grupos = [...new Set(EJEMPLOS.map(e => e[1]))];
  for (const g of grupos)
    await data.run('INSERT INTO grupos (id, cuenta_id, nombre, ejemplo) VALUES (?,?,?,1)',
      [uid(), cuentaId, g]);
  for (const [nombre, grupo] of EJEMPLOS)
    await data.run('INSERT INTO ejercicios (id, cuenta_id, nombre, grupo, ejemplo) VALUES (?,?,?,?,1)',
      [uid(), cuentaId, nombre, grupo]);
}

// Borra solo los de ejemplo que el entrenador no usó en ninguna rutina.
app.delete('/api/ejemplos', auth, ruta(async (req, res) => {
  const usados = await data.q(
    `SELECT DISTINCT e.id FROM ejercicios e
       WHERE e.cuenta_id = ? AND e.ejemplo = 1
         AND (EXISTS (SELECT 1 FROM rutina_items i WHERE i.ejercicio_id = e.id)
           OR EXISTS (SELECT 1 FROM plantilla_items p WHERE p.ejercicio_id = e.id))`,
    [req.cuentaId]);
  const proteger = new Set(usados.map(u => u.id));

  const todos = await data.q('SELECT id, grupo FROM ejercicios WHERE cuenta_id = ? AND ejemplo = 1',
    [req.cuentaId]);
  let borrados = 0;
  for (const e of todos) {
    if (proteger.has(e.id)) continue;
    await data.run('DELETE FROM series_log WHERE ejercicio_id = ? AND cuenta_id = ?', [e.id, req.cuentaId]);
    await data.run('DELETE FROM ejercicios WHERE id = ? AND cuenta_id = ?', [e.id, req.cuentaId]);
    borrados++;
  }
  // Los grupos de ejemplo que quedaron sin ejercicios también se van.
  const gruposEjemplo = await data.q('SELECT id, nombre FROM grupos WHERE cuenta_id = ? AND ejemplo = 1',
    [req.cuentaId]);
  let gruposBorrados = 0;
  for (const g of gruposEjemplo) {
    const quedan = Number((await data.q(
      'SELECT COUNT(*) AS n FROM ejercicios WHERE cuenta_id = ? AND grupo = ?',
      [req.cuentaId, g.nombre]))[0].n);
    if (!quedan) {
      await data.run('DELETE FROM grupos WHERE id = ? AND cuenta_id = ?', [g.id, req.cuentaId]);
      gruposBorrados++;
    }
  }
  res.json({ ok: true, ejercicios: borrados, grupos: gruposBorrados, conservados: proteger.size });
}));

/* ------------------------------------------------------------------
   EJERCICIOS
------------------------------------------------------------------- */
app.get('/api/grupos', auth, ruta(async (req, res) => res.json(await data.grupos(req.cuentaId))));

app.post('/api/grupos', auth, ruta(async (req, res) => {
  const nombre = String((req.body || {}).nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Poné un nombre al grupo.' });
  if (await data.grupoPorNombre(req.cuentaId, nombre))
    return res.status(409).json({ error: 'Ya tenés un grupo con ese nombre.' });
  res.json(await data.asegurarGrupo(req.cuentaId, nombre));
}));

app.patch('/api/grupos/:id', auth, ruta(async (req, res) => {
  const r = await data.renombrarGrupo(req.cuentaId, req.params.id, (req.body || {}).nombre);
  if (!r) return res.status(404).json({ error: 'No encontramos ese grupo.' });
  if (r.duplicado) return res.status(409).json({ error: 'Ya tenés otro grupo con ese nombre. Podés fusionarlos.' });
  res.json({ ok: true });
}));

app.post('/api/grupos/:id/fusionar', auth, ruta(async (req, res) => {
  const r = await data.fusionarGrupos(req.cuentaId, req.params.id, (req.body || {}).destino);
  if (!r) return res.status(404).json({ error: 'Revisá los dos grupos que querés fusionar.' });
  res.json({ ok: true });
}));

app.delete('/api/grupos/:id', auth, ruta(async (req, res) => {
  const r = await data.borrarGrupo(req.cuentaId, req.params.id);
  if (!r) return res.status(404).json({ error: 'No encontramos ese grupo.' });
  res.json(r);
}));

app.get('/api/ejercicios', auth, ruta(async (req, res) => {
  const ejercicios = await data.ejercicios(req.cuentaId);
  res.json({ ejercicios, grupos: await data.grupos(req.cuentaId),
             ejemplos: ejercicios.filter(e => e.ejemplo).length });
}));

app.post('/api/ejercicios', auth, ruta(async (req, res) => {
  if (!String((req.body || {}).nombre || '').trim())
    return res.status(400).json({ error: 'Poné un nombre al ejercicio.' });
  const tope = await topeAlcanzado(req.cuenta, 'ejercicios');
  if (tope) return res.status(402).json({ error: tope, tope: 'ejercicios' });
  const r = await data.crearEjercicio(req.cuentaId, req.body);
  if (r.linkInvalido)
    return res.status(400).json({ error: 'Ese link de video no es válido. Pegá el link completo de YouTube o Instagram.' });
  res.json(r);
}));

app.patch('/api/ejercicios/:id', auth, ruta(async (req, res) => {
  if (!String((req.body || {}).nombre || '').trim())
    return res.status(400).json({ error: 'Poné un nombre al ejercicio.' });
  const r = await data.editarEjercicio(req.cuentaId, req.params.id, req.body);
  if (r && r.linkInvalido)
    return res.status(400).json({ error: 'Ese link de video no es válido. Pegá el link completo de YouTube o Instagram.' });
  res.json({ ok: true });
}));

// Vaciar el banco entero, para arrancar limpio antes de importar uno nuevo.
// Sin forzar, se quedan los que están en rutinas o plantillas (y avisa cuántos).
app.delete('/api/ejercicios', auth, ruta(async (req, res) => {
  res.json(await data.enTransaccion(() => data.vaciarBanco(req.cuentaId, req.query.forzar === '1')));
}));

app.delete('/api/ejercicios/:id', auth, ruta(async (req, res) => {
  const r = await data.borrarEjercicio(req.cuentaId, req.params.id, req.query.forzar === '1');
  if (r.bloqueado) return res.status(409).json({
    error: `Lo estás usando en ${r.usos} rutina${r.usos === 1 ? '' : 's'} tuya${r.usos === 1 ? '' : 's'}.`, usos: r.usos });
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   ALUMNOS
------------------------------------------------------------------- */
app.get('/api/clientes', auth, ruta(async (req, res) => res.json(await data.clientes(req.cuentaId))));

// Revisa nombre, fecha, peso y altura. Devuelve un mensaje si algo no sirve.
function revisarAlumno(b) {
  if (!String((b || {}).nombre || '').trim()) return 'Poné el nombre del alumno.';
  if (b.inicio && !esFecha(b.inicio)) return 'La fecha de arranque no es válida.';
  if (b.peso_inicial !== '' && b.peso_inicial != null && numeroEn(b.peso_inicial, ...RANGOS.peso) === null)
    return 'El peso inicial tiene que estar entre 20 y 400 kg.';
  if (b.altura !== '' && b.altura != null && numeroEn(b.altura, ...RANGOS.altura) === null)
    return 'La altura tiene que estar entre 80 y 260 cm.';
  if (String(b.notas || '').length > 2000) return 'Las anotaciones son muy largas.';
  if (b.precio !== '' && b.precio != null && numeroEn(b.precio, ...RANGOS.plata) === null)
    return 'La cuota no es válida.';
  if (b.nacimiento && (!esFecha(b.nacimiento) || b.nacimiento < '1900-01-01' || b.nacimiento > hoy()))
    return 'La fecha de nacimiento no es válida.';
  return null;
}

app.post('/api/clientes', auth, ruta(async (req, res) => {
  const mal = revisarAlumno(req.body);
  if (mal) return res.status(400).json({ error: mal });
  const tope = await topeAlcanzado(req.cuenta, 'alumnos');
  if (tope) return res.status(402).json({ error: tope, tope: 'alumnos' });
  res.json(await data.crearCliente(req.cuentaId, req.body));
}));

app.get('/api/clientes/:id', auth, ruta(async (req, res) => {
  const c = await data.cliente(req.cuentaId, req.params.id);
  if (!c) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  c.rutinas = await data.rutinasDe(req.cuentaId, c.id);
  c.registros = await data.registrosDe(req.cuentaId, c.id);
  c.seguimiento = await data.seguimientoDe(req.cuentaId, c.id);
  c.asistencia = await data.resumenAsistencia(req.cuentaId, c.id, c.inicio);
  c.indicacion = await data.indicacionActiva(req.cuentaId, c.id) || null;
  c.sesiones = await data.sesionesDe(req.cuentaId, c.id);
  res.json(c);
}));

app.patch('/api/clientes/:id', auth, ruta(async (req, res) => {
  const mal = revisarAlumno(req.body);
  if (mal) return res.status(400).json({ error: mal });
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  await data.editarCliente(req.cuentaId, req.params.id, req.body);
  res.json({ ok: true });
}));

app.post('/api/clientes/:id/link', auth, ruta(async (req, res) => {
  const c = await data.cliente(req.cuentaId, req.params.id);
  if (!c) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  let token = codigo();
  while ((await data.q('SELECT id FROM clientes WHERE token = ?', [token])).length) token = codigo();
  await data.run('UPDATE clientes SET token = ? WHERE id = ? AND cuenta_id = ?',
    [token, req.params.id, req.cuentaId]);
  res.json({ token });
}));

app.delete('/api/clientes/:id', auth, ruta(async (req, res) => {
  await data.borrarCliente(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   RUTINAS
------------------------------------------------------------------- */
app.get('/api/rutinas/:id', auth, ruta(async (req, res) => {
  const r = await data.rutinaCompleta(req.cuentaId, req.params.id);
  if (!r) return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json(r);
}));

app.post('/api/clientes/:id/rutinas', auth, ruta(async (req, res) => {
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.crearRutina(req.cuentaId, req.params.id, req.body));
}));

app.patch('/api/rutinas/:id', auth, ruta(async (req, res) => {
  if (!String((req.body || {}).nombre || '').trim())
    return res.status(400).json({ error: 'Poné un nombre a la rutina.' });
  if (!await data.editarRutina(req.cuentaId, req.params.id, req.body))
    return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json({ ok: true });
}));

app.delete('/api/rutinas/:id', auth, ruta(async (req, res) => {
  if (!await data.borrarRutina(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json({ ok: true });
}));

app.post('/api/rutinas/:id/dias', auth, ruta(async (req, res) => {
  const r = await data.agregarDia(req.cuentaId, req.params.id, req.body);
  if (!r) return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json(r);
}));

app.patch('/api/dias/:id', auth, ruta(async (req, res) => {
  if (!await data.editarDia(req.cuentaId, req.params.id, req.body))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.delete('/api/dias/:id', auth, ruta(async (req, res) => {
  if (!await data.borrarDia(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.post('/api/dias/:id/items', auth, ruta(async (req, res) => {
  const p = (req.body || {}).peso_sugerido;
  if (p !== undefined && p !== '' && p !== null && numeroEn(p, ...RANGOS.kg) === null)
    return res.status(400).json({ error: 'Ese peso de referencia no es válido.' });
  const pres = revisarPrescripcion(req.body);
  if (pres.error) return res.status(400).json({ error: pres.error });
  const r = await data.agregarItem(req.cuentaId, req.params.id, Object.assign({}, req.body, pres.valores));
  if (!r) return res.status(404).json({ error: 'No encontramos ese día o ese ejercicio.' });
  res.json(r);
}));

app.patch('/api/dias/:id/orden', auth, ruta(async (req, res) => {
  const ids = (req.body || {}).ids;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'Falta el orden nuevo.' });
  if (!await data.ordenarItems(req.cuentaId, req.params.id, ids))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.patch('/api/items/:id', auth, ruta(async (req, res) => {
  const p = (req.body || {}).peso_sugerido;
  if (p !== undefined && p !== '' && p !== null && numeroEn(p, ...RANGOS.kg) === null)
    return res.status(400).json({ error: 'Ese peso de referencia no es válido.' });
  const pres = revisarPrescripcion(req.body);
  if (pres.error) return res.status(400).json({ error: pres.error });
  if (!await data.editarItem(req.cuentaId, req.params.id, Object.assign({}, req.body, pres.valores)))
    return res.status(404).json({ error: 'No encontramos ese ejercicio en la rutina.' });
  res.json({ ok: true });
}));

app.delete('/api/items/:id', auth, ruta(async (req, res) => {
  await data.borrarItem(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

// El alumno pagó otro mes: se renueva el plan sin tocar la rutina.
app.post('/api/clientes/:id/renovar-plan', auth, ruta(async (req, res) => {
  const r = await data.renovarPlan(req.cuentaId, req.params.id);
  if (!r) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(r);
}));

/* ------------------------------------------------------------------
   COBROS
   Registrar un pago anota la plata y, salvo que se pida lo contrario,
   renueva el plan un mes (también si paga por adelantado).
------------------------------------------------------------------- */
app.get('/api/clientes/:id/pagos', auth, ruta(async (req, res) => {
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.pagosDe(req.cuentaId, req.params.id));
}));

app.post('/api/clientes/:id/pagos', auth, ruta(async (req, res) => {
  const b = req.body || {};
  const monto = numeroEn(b.monto, ...RANGOS.plata);
  if (monto === null || monto <= 0) return res.status(400).json({ error: 'Poné cuánto pagó.' });
  if (b.medio && !MEDIOS_PAGO.includes(b.medio)) return res.status(400).json({ error: 'Ese medio de pago no existe.' });
  if (b.fecha && (!esFecha(b.fecha) || b.fecha > hoy() || b.fecha < '2000-01-01'))
    return res.status(400).json({ error: 'La fecha del pago no es válida.' });
  const nota = String(b.nota || '').trim();
  if (nota.length > 300) return res.status(400).json({ error: 'La nota es muy larga.' });
  const r = await data.enTransaccion(() => data.registrarPago(req.cuentaId, req.params.id,
    { monto, medio: b.medio || null, fecha: b.fecha || null, nota: nota || null, renovar: b.renovar !== false }));
  if (!r) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(r);
}));

app.delete('/api/pagos/:id', auth, ruta(async (req, res) => {
  if (!await data.borrarPago(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese pago.' });
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   HOY Y NEGOCIO
------------------------------------------------------------------- */
app.get('/api/hoy', auth, ruta(async (req, res) => res.json(await data.tablero(req.cuenta))));

app.get('/api/negocio', auth, ruta(async (req, res) => {
  const mes = req.query.mes ? String(req.query.mes) : hoy().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes) || mes < '2000-01')
    return res.status(400).json({ error: 'Ese mes no es válido.' });
  const conReportes = !!limites(req.cuenta.plan).reportes;
  const r = await data.negocio(req.cuenta, mes, conReportes);
  if (!conReportes) r.reportes_bloqueados = true;
  res.json(r);
}));

app.post('/api/rutinas/:id/duplicar', auth, ruta(async (req, res) => {
  const { cliente_id, nombre, con_pesos, renovar } = req.body || {};
  const r = await data.duplicarRutina(req.cuentaId, req.params.id, cliente_id,
    { nombre, conPesos: !!con_pesos });
  if (!r) return res.status(404).json({ error: 'No pudimos copiar: revisá la rutina y el alumno.' });
  // Renovar = rutina nueva + mes nuevo del plan (si ya está en la semana de vencimiento).
  if (renovar) r.plan = await data.renovarPlan(req.cuentaId, cliente_id);
  res.json(r);
}));

/* ------------------------------------------------------------------
   IMPORTAR DESDE EXCEL
   Antes de escribir se calcula cuánto agrega de verdad el archivo. Si no entra
   en el plan, no se carga nada (todo o nada: no quedan rutinas a medias).
------------------------------------------------------------------- */
const lista = v => Array.isArray(v) ? v : [];

async function controlImportacion(cuenta, nuevos) {
  const lim = limites(cuenta.plan), uso = await usoDe(cuenta.id);
  nuevos = Object.assign({ plantillas: 0 }, nuevos);
  const libres = { alumnos: Math.max(0, lim.alumnos - uso.alumnos),
                   ejercicios: Math.max(0, lim.ejercicios - uso.ejercicios),
                   plantillas: Math.max(0, lim.plantillas - uso.plantillas) };
  const lugares = n => n === 1 ? 'te queda 1 lugar' : `te quedan ${n} lugares`;
  const faltan = [];
  if (nuevos.alumnos > libres.alumnos)
    faltan.push(`${nuevos.alumnos} alumnos nuevos y ${lugares(libres.alumnos)}`);
  if (nuevos.ejercicios > libres.ejercicios)
    faltan.push(`${nuevos.ejercicios} ejercicios nuevos y ${lugares(libres.ejercicios)}`);
  if (nuevos.plantillas > libres.plantillas)
    faltan.push(`${nuevos.plantillas} plantillas nuevas y ${lugares(libres.plantillas)}`);
  const mensaje = faltan.length
    ? `No entra en tu plan: el archivo trae ${faltan.join(', y ')}. No se cargó nada. ` +
      (cuenta.plan === 'prueba' ? 'Pasá al plan completo para sumar más.'
        : 'Sacá filas del archivo o escribinos y ampliamos tu plan.')
    : null;
  return { nuevos, libres, entra: !faltan.length, mensaje };
}

app.post('/api/clientes/:id/importar', auth, ruta(async (req, res) => {
  const { nombre, filas } = req.body || {};
  if (!Array.isArray(filas) || !filas.length)
    return res.status(400).json({ error: 'El archivo no trae ninguna fila para importar.' });
  if (filas.length > 2000)
    return res.status(400).json({ error: 'El archivo es demasiado grande. Partilo en dos y probá de nuevo.' });
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  const nuevos = await data.previaImportacion(req.cuentaId, { filasRutina: filas });
  const control = await controlImportacion(req.cuenta, nuevos);
  if (!control.entra) return res.status(402).json({ error: control.mensaje, tope: 'ejercicios', control });
  const r = await data.enTransaccion(() => data.importarRutina(req.cuentaId, req.params.id, { nombre, filas }));
  res.json(r);
}));

// Vista previa: cuánto agrega el archivo y si entra en el plan. No escribe nada.
app.post('/api/importar/revisar', auth, ruta(async (req, res) => {
  const b = req.body || {};
  const nuevos = await data.previaImportacion(req.cuentaId,
    { alumnos: lista(b.alumnos), ejercicios: lista(b.ejercicios), rutinas: lista(b.rutinas) });
  res.json(Object.assign({ permitido: !!limites(req.cuenta.plan).importar },
    await controlImportacion(req.cuenta, nuevos)));
}));

app.post('/api/importar', auth, ruta(async (req, res) => {
  if (!limites(req.cuenta.plan).importar)
    return res.status(402).json({
      error: 'La carga desde Excel es del plan completo. Es lo que te deja pasar tu planilla entera de una vez.',
      tope: 'importar' });
  const b = req.body || {};
  const alumnos = lista(b.alumnos), ejercicios = lista(b.ejercicios), rutinas = lista(b.rutinas), turnos = lista(b.turnos);
  const total = alumnos.length + ejercicios.length + rutinas.length + turnos.length;
  if (!total) return res.status(400).json({ error: 'El archivo no trae datos para importar.' });
  if (total > 5000)
    return res.status(400).json({ error: 'El archivo es demasiado grande. Partilo en dos y probá de nuevo.' });
  const control = await controlImportacion(req.cuenta,
    await data.previaImportacion(req.cuentaId, { alumnos, ejercicios, rutinas }));
  if (!control.entra)
    return res.status(402).json({ error: control.mensaje,
      tope: ['alumnos', 'ejercicios', 'plantillas'].find(k => control.nuevos[k] > control.libres[k]), control });
  res.json(await data.enTransaccion(() => data.importarTodo(req.cuentaId, { alumnos, ejercicios, rutinas, turnos })));
}));

/* ------------------------------------------------------------------
   PLANTILLAS
------------------------------------------------------------------- */
app.get('/api/plantillas', auth, ruta(async (req, res) => res.json(await data.plantillas(req.cuentaId))));

app.get('/api/plantillas/:id', auth, ruta(async (req, res) => {
  const p = await data.plantillaCompleta(req.cuentaId, req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontramos esa plantilla.' });
  res.json(p);
}));

app.post('/api/plantillas', auth, ruta(async (req, res) => {
  if (!String((req.body || {}).nombre || '').trim())
    return res.status(400).json({ error: 'Poné un nombre a la plantilla.' });
  const tope = await topeAlcanzado(req.cuenta, 'plantillas');
  if (tope) return res.status(402).json({ error: tope, tope: 'plantillas' });
  res.json(await data.crearPlantilla(req.cuentaId, req.body));
}));

app.patch('/api/plantillas/:id', auth, ruta(async (req, res) => {
  if (!String((req.body || {}).nombre || '').trim())
    return res.status(400).json({ error: 'Poné un nombre a la plantilla.' });
  if (!await data.editarPlantilla(req.cuentaId, req.params.id, req.body))
    return res.status(404).json({ error: 'No encontramos esa plantilla.' });
  res.json({ ok: true });
}));

app.post('/api/plantillas/:id/dias', auth, ruta(async (req, res) => {
  const r = await data.agregarDiaPlantilla(req.cuentaId, req.params.id, req.body);
  if (!r) return res.status(404).json({ error: 'No encontramos esa plantilla.' });
  res.json(r);
}));

app.patch('/api/plantilla-dias/:id', auth, ruta(async (req, res) => {
  if (!await data.editarDiaPlantilla(req.cuentaId, req.params.id, req.body))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.delete('/api/plantilla-dias/:id', auth, ruta(async (req, res) => {
  if (!await data.borrarDiaPlantilla(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.post('/api/plantilla-dias/:id/items', auth, ruta(async (req, res) => {
  const pres = revisarPrescripcion(req.body);
  if (pres.error) return res.status(400).json({ error: pres.error });
  const r = await data.agregarItemPlantilla(req.cuentaId, req.params.id, Object.assign({}, req.body, pres.valores));
  if (!r) return res.status(404).json({ error: 'No encontramos ese día o ese ejercicio.' });
  res.json(r);
}));

app.patch('/api/plantilla-dias/:id/orden', auth, ruta(async (req, res) => {
  const ids = (req.body || {}).ids;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'Falta el orden nuevo.' });
  if (!await data.ordenarItemsPlantilla(req.cuentaId, req.params.id, ids))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
}));

app.patch('/api/plantilla-items/:id', auth, ruta(async (req, res) => {
  const pres = revisarPrescripcion(req.body);
  if (pres.error) return res.status(400).json({ error: pres.error });
  if (!await data.editarItemPlantilla(req.cuentaId, req.params.id, Object.assign({}, req.body, pres.valores)))
    return res.status(404).json({ error: 'No encontramos ese ejercicio.' });
  res.json({ ok: true });
}));

app.delete('/api/plantilla-items/:id', auth, ruta(async (req, res) => {
  await data.borrarItemPlantilla(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

app.post('/api/rutinas/:id/plantilla', auth, ruta(async (req, res) => {
  const tope = await topeAlcanzado(req.cuenta, 'plantillas');
  if (tope) return res.status(402).json({ error: tope, tope: 'plantillas' });
  const p = await data.guardarComoPlantilla(req.cuentaId, req.params.id, (req.body || {}).nombre);
  if (!p) return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json(p);
}));

app.post('/api/plantillas/:id/usar', auth, ruta(async (req, res) => {
  const { cliente_id, nombre } = req.body || {};
  const r = await data.usarPlantilla(req.cuentaId, req.params.id, cliente_id, nombre);
  if (!r) return res.status(404).json({ error: 'Revisá la plantilla y el alumno.' });
  res.json(r);
}));

app.delete('/api/plantillas/:id', auth, ruta(async (req, res) => {
  await data.borrarPlantilla(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   AGENDA
   La superposición se calcula acá: dos turnos del mismo día que se
   pisan en horario quedan marcados para que el PT los vea.
------------------------------------------------------------------- */
const aMinutos = h => { const [a, b] = String(h).split(':').map(Number); return (a || 0) * 60 + (b || 0); };

// Muchos entrenadores atienden a dos o tres alumnos a la vez: solo avisamos
// cuando un horario supera la capacidad que el entrenador declaró.
function marcarChoques(turnos, capacidad = 1) {
  const cap = Math.max(1, Number(capacidad) || 1);
  const choques = new Set();
  for (const a of turnos) {
    const ia = aMinutos(a.hora), fa = ia + (a.duracion || 60);
    const simultaneos = turnos.filter(b =>
      b.dia_semana === a.dia_semana &&
      aMinutos(b.hora) < fa && ia < aMinutos(b.hora) + (b.duracion || 60));
    if (simultaneos.length > cap) simultaneos.forEach(t => choques.add(t.id));
  }
  return turnos.map(t => Object.assign({}, t, { choca: choques.has(t.id) }));
}

app.get('/api/turnos', auth, ruta(async (req, res) => {
  const todos = marcarChoques(await data.turnos(req.cuentaId), req.cuenta.capacidad);
  // ?fecha=AAAA-MM-DD devuelve solo los de ese día de la semana, en orden de horario.
  if (req.query.fecha) {
    const d = new Date(req.query.fecha + 'T00:00:00');
    if (isNaN(d)) return res.status(400).json({ error: 'Fecha inválida.' });
    const delDia = todos.filter(t => t.dia_semana === d.getDay())
      .sort((a, b) => a.hora.localeCompare(b.hora));
    return res.json({ fecha: req.query.fecha, dia_semana: d.getDay(), turnos: delDia });
  }
  res.json(todos);
}));

app.get('/api/asistencias', auth, ruta(async (req, res) => {
  if (!esFecha(req.query.fecha)) return res.status(400).json({ error: 'Fecha inválida.' });
  res.json(await data.asistenciasDe(req.cuentaId, req.query.fecha));
}));

app.post('/api/asistencias', auth, ruta(async (req, res) => {
  const { cliente_id, fecha, estado } = req.body || {};
  if (!esFecha(fecha)) return res.status(400).json({ error: 'Fecha inválida.' });
  if (estado && !['presente', 'ausente'].includes(estado))
    return res.status(400).json({ error: 'Ese estado no existe.' });
  const r = await data.marcarAsistencia(req.cuentaId, { cliente_id, fecha, estado });
  if (!r) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(r);
}));

app.get('/api/clientes/:id/indicaciones', auth, ruta(async (req, res) => {
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.indicacionesDe(req.cuentaId, req.params.id));
}));

app.post('/api/clientes/:id/indicaciones', auth, ruta(async (req, res) => {
  const texto = String((req.body || {}).texto || '').trim();
  if (!texto) return res.status(400).json({ error: 'Escribí la indicación.' });
  if (texto.length > 1000) return res.status(400).json({ error: 'La indicación es muy larga.' });
  const r = await data.crearIndicacion(req.cuentaId, req.params.id, texto);
  if (!r) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(r);
}));

app.delete('/api/indicaciones/:id', auth, ruta(async (req, res) => {
  await data.borrarIndicacion(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

app.get('/api/clientes/:id/progreso', auth, ruta(async (req, res) => {
  if (!limites(req.cuenta.plan).progreso)
    return res.status(402).json({
      error: 'El registro detallado de progreso es del plan completo. Ahí ves serie por serie lo que hizo cada alumno.',
      tope: 'progreso' });
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.progresoDe(req.cuentaId, req.params.id));
}));

app.get('/api/clientes/:id/evolucion/:ejercicio', auth, ruta(async (req, res) => {
  if (!limites(req.cuenta.plan).progreso)
    return res.status(402).json({ error: 'El registro detallado es del plan completo.', tope: 'progreso' });
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.evolucionEjercicio(req.cuentaId, req.params.id, req.params.ejercicio));
}));

app.get('/api/clientes/:id/ultimos', auth, ruta(async (req, res) => {
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(await data.ultimosPesos(req.cuentaId, req.params.id));
}));

app.get('/api/clientes/:id/turnos', auth, ruta(async (req, res) => {
  if (!await data.cliente(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos ese alumno.' });
  const todos = marcarChoques(await data.turnos(req.cuentaId), req.cuenta.capacidad);
  res.json(todos.filter(t => t.cliente_id === req.params.id));
}));

function revisarTurno(b) {
  if (numeroEn((b || {}).dia_semana, 0, 6) === null) return 'Elegí un día de la semana.';
  if (!esHora((b || {}).hora)) return 'La hora tiene que ser del estilo 09:30.';
  if (b.duracion != null && b.duracion !== '' && numeroEn(b.duracion, ...RANGOS.duracion) === null)
    return 'La duración tiene que estar entre 5 y 300 minutos.';
  return null;
}

app.post('/api/turnos', auth, ruta(async (req, res) => {
  const { cliente_id } = req.body || {};
  if (!cliente_id) return res.status(400).json({ error: 'Elegí el alumno.' });
  const mal = revisarTurno(req.body);
  if (mal) return res.status(400).json({ error: mal });
  const cuantos = Number((await data.q(
    'SELECT COUNT(*) AS n FROM turnos WHERE cuenta_id = ?', [req.cuentaId]))[0].n);
  if (cuantos >= 400) return res.status(402).json({ error: 'Llegaste al tope de turnos. Escribinos y lo ampliamos.' });
  const r = await data.crearTurno(req.cuentaId, req.body);
  if (!r) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  res.json(marcarChoques(await data.turnos(req.cuentaId), req.cuenta.capacidad).find(t => t.id === r.id));
}));

app.patch('/api/turnos/:id', auth, ruta(async (req, res) => {
  const mal = revisarTurno(req.body);
  if (mal) return res.status(400).json({ error: mal });
  if (!await data.editarTurno(req.cuentaId, req.params.id, req.body))
    return res.status(404).json({ error: 'No encontramos ese turno.' });
  res.json({ ok: true });
}));

app.delete('/api/turnos/:id', auth, ruta(async (req, res) => {
  await data.borrarTurno(req.cuentaId, req.params.id);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   PERFIL Y ADMINISTRACIÓN
------------------------------------------------------------------- */
app.get('/api/perfil', auth, ruta(async (req, res) => {
  const lim = limites(req.cuenta.plan);
  res.json(Object.assign({}, req.cuenta, {
    capacidad: req.cuenta.capacidad || 1,
    plan_nombre: lim.nombre,
    limites: lim,
    uso: req.cuenta.plan === 'pausado' ? { alumnos: 0, ejercicios: 0, plantillas: 0 } : await usoDe(req.cuentaId)
  }));
}));

app.get('/api/admin/cuentas', auth, soloAdmin, ruta(async (req, res) => {
  res.json(await data.q(
    `SELECT c.id, c.email, c.nombre, c.rol, c.plan, c.creada,
            (SELECT COUNT(*) FROM clientes x WHERE x.cuenta_id = c.id AND x.activo = 1) AS alumnos,
            (SELECT COUNT(*) FROM ejercicios e WHERE e.cuenta_id = c.id) AS ejercicios,
            (SELECT COUNT(*) FROM mensajes m WHERE m.cuenta_id = c.id AND m.estado = 'abierto') AS consultas
       FROM cuentas c ORDER BY c.creada DESC`));
}));

app.patch('/api/admin/cuentas/:id', auth, soloAdmin, ruta(async (req, res) => {
  const { plan, rol } = req.body || {};
  // Sin esto, un admin puede pausarse o degradarse a sí mismo y quedar afuera sin vuelta.
  if (req.params.id === req.cuentaId && (plan === 'pausado' || rol === 'pt'))
    return res.status(400).json({ error: 'No podés dejar tu propia cuenta de administración sin acceso.' });
  if (plan && !['prueba', 'activo', 'pausado'].includes(plan))
    return res.status(400).json({ error: 'Ese plan no existe.' });
  if (rol && !['pt', 'admin'].includes(rol))
    return res.status(400).json({ error: 'Ese rol no existe.' });
  if (plan) await data.run('UPDATE cuentas SET plan = ? WHERE id = ?', [plan, req.params.id]);
  if (rol) await data.run('UPDATE cuentas SET rol = ? WHERE id = ?', [rol, req.params.id]);
  res.json({ ok: true });
}));

app.delete('/api/admin/cuentas/:id', auth, soloAdmin, ruta(async (req, res) => {
  const id = req.params.id;
  if (id === req.cuentaId)
    return res.status(400).json({ error: 'No podés eliminar tu propia cuenta de administración.' });
  for (const t of ['seguimiento', 'series_log', 'rutina_items', 'rutina_dias', 'rutinas',
                   'plantilla_items', 'plantilla_dias', 'plantillas', 'turnos', 'clientes',
                   'ejercicios', 'grupos', 'mensajes', 'asistencias', 'observaciones', 'indicaciones',
                   'pagos', 'recuperaciones', 'sesiones'])
    await data.run(`DELETE FROM ${t} WHERE cuenta_id = ?`, [id]);
  await data.run('DELETE FROM cuentas WHERE id = ?', [id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   CONSULTAS Y SUGERENCIAS
------------------------------------------------------------------- */
function soloAdmin(req, res, next) {
  if (!req.cuenta || req.cuenta.rol !== 'admin')
    return res.status(403).json({ error: 'Esta sección es solo para la cuenta de administración.' });
  next();
}

const TIPOS = ['pregunta', 'idea', 'problema'];

app.get('/api/mensajes', auth, ruta(async (req, res) =>
  res.json(await data.misMensajes(req.cuentaId))));

app.post('/api/mensajes', auth, ruta(async (req, res) => {
  const { tipo, texto } = req.body || {};
  const t = String(texto || '').trim();
  if (!t) return res.status(400).json({ error: 'Escribí tu consulta antes de enviarla.' });
  if (t.length > 2000) return res.status(400).json({ error: 'La consulta es muy larga. Contala en menos palabras.' });
  if (!limitar('msg:' + req.cuentaId, 10, 60))
    return res.status(429).json({ error: 'Ya nos mandaste varias consultas seguidas. Esperá un rato.' });
  res.json(await data.crearMensaje(req.cuentaId, { tipo: TIPOS.includes(tipo) ? tipo : 'pregunta', texto: t }));
}));

/* ------------------------------------------------------------------
   MÉTRICAS DEL PRODUCTO (solo administración)
------------------------------------------------------------------- */
app.get('/api/admin/metricas', auth, soloAdmin, ruta(async (req, res) => {
  const uno = async (sql, args = []) => Number((await data.q(sql, args))[0].n);
  const haceDias = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

  const cuentas = await data.q(
    `SELECT c.id, c.nombre, c.email, c.plan, c.creada,
            (SELECT COUNT(*) FROM clientes x WHERE x.cuenta_id = c.id AND x.activo = 1) AS alumnos,
            (SELECT COUNT(*) FROM rutinas r WHERE r.cuenta_id = c.id) AS rutinas,
            (SELECT MAX(s.fecha) FROM series_log s WHERE s.cuenta_id = c.id) AS ultima_serie
       FROM cuentas c ORDER BY c.creada DESC`);

  // Altas por semana de las últimas 8 semanas.
  const altas = [];
  for (let i = 7; i >= 0; i--) {
    const desde = haceDias((i + 1) * 7), hasta = haceDias(i * 7);
    altas.push({ hasta, n: cuentas.filter(c => c.creada > desde && c.creada <= hasta).length });
  }

  // Actividad de los alumnos: cuántos anotaron algo en los últimos 7 y 30 días.
  const activos7 = await uno(
    'SELECT COUNT(DISTINCT cliente_id) AS n FROM series_log WHERE fecha >= ?', [haceDias(7)]);
  const activos30 = await uno(
    'SELECT COUNT(DISTINCT cliente_id) AS n FROM series_log WHERE fecha >= ?', [haceDias(30)]);

  const dormidas = cuentas.filter(c =>
    (!c.ultima_serie || c.ultima_serie < haceDias(15)) && c.plan !== 'pausado');

  res.json({
    cuentas: {
      total: cuentas.length,
      gratis: cuentas.filter(c => c.plan === 'prueba').length,
      pagas: cuentas.filter(c => c.plan === 'activo').length,
      pausadas: cuentas.filter(c => c.plan === 'pausado').length
    },
    altas,
    volumen: {
      alumnos: await uno('SELECT COUNT(*) AS n FROM clientes WHERE activo = 1'),
      ejercicios: await uno('SELECT COUNT(*) AS n FROM ejercicios'),
      rutinas: await uno('SELECT COUNT(*) AS n FROM rutinas'),
      series: await uno('SELECT COUNT(*) AS n FROM series_log'),
      turnos: await uno('SELECT COUNT(*) AS n FROM turnos'),
      plantillas: await uno('SELECT COUNT(*) AS n FROM plantillas')
    },
    uso: {
      alumnos_activos_7: activos7,
      alumnos_activos_30: activos30,
      series_ultimos_7: await uno('SELECT COUNT(*) AS n FROM series_log WHERE fecha >= ?', [haceDias(7)]),
      cuentas_dormidas: dormidas.length,
      consultas_abiertas: await uno("SELECT COUNT(*) AS n FROM mensajes WHERE estado = 'abierto'")
    },
    // Ranking para ver quién le está sacando jugo y quién está por irse.
    ranking: cuentas
      .map(c => ({ nombre: c.nombre, email: c.email, plan: c.plan, alumnos: c.alumnos,
                   rutinas: c.rutinas, ultima_serie: c.ultima_serie }))
      .sort((a, b) => b.alumnos - a.alumnos).slice(0, 15),
    dormidas: dormidas.map(c => ({ nombre: c.nombre, email: c.email, plan: c.plan,
                                   ultima_serie: c.ultima_serie, creada: c.creada })).slice(0, 15)
  });
}));

/* ------------------------------------------------------------------
   EXPORTAR TODO LO DEL ENTRENADOR
------------------------------------------------------------------- */
app.get('/api/exportar', auth, ruta(async (req, res) => {
  const id = req.cuentaId;
  const clientes = await data.q(
    `SELECT nombre, contacto, inicio, vence, precio AS cuota, nacimiento, peso_inicial, altura, notas
       FROM clientes WHERE cuenta_id = ? AND activo = 1`, [id]);
  const ejercicios = await data.q(
    'SELECT nombre, grupo, video_url FROM ejercicios WHERE cuenta_id = ?', [id]);
  const rutinas = await data.q(
    `SELECT c.nombre AS alumno, r.nombre AS rutina, d.nombre AS dia, d.dia_sugerido,
            e.nombre AS ejercicio, i.series, i.reps, i.nota, i.peso_sugerido,
            i.descanso AS descanso_seg, i.intensidad, i.tempo, i.bloque AS superserie
       FROM rutina_items i
       JOIN rutina_dias d ON d.id = i.dia_id
       JOIN rutinas r ON r.id = d.rutina_id
       JOIN clientes c ON c.id = r.cliente_id
       JOIN ejercicios e ON e.id = i.ejercicio_id
      WHERE i.cuenta_id = ? ORDER BY c.nombre, r.inicio, d.orden, i.orden`, [id]);
  const turnos = await data.q(
    `SELECT c.nombre AS alumno, t.dia_semana, t.hora, t.duracion, t.nota
       FROM turnos t JOIN clientes c ON c.id = t.cliente_id
      WHERE t.cuenta_id = ? ORDER BY t.dia_semana, t.hora`, [id]);
  const registros = await data.q(
    `SELECT c.nombre AS alumno, s.fecha, s.semana, d.nombre AS dia, e.nombre AS ejercicio,
            s.numero, s.kg, s.reps
       FROM series_log s
       JOIN clientes c ON c.id = s.cliente_id
       JOIN ejercicios e ON e.id = s.ejercicio_id
       LEFT JOIN rutina_dias d ON d.id = s.dia_id
      WHERE s.cuenta_id = ? ORDER BY s.fecha DESC, c.nombre, s.numero LIMIT 20000`, [id]);
  const seguimiento = await data.q(
    `SELECT c.nombre AS alumno, g.fecha, g.semana, g.peso, g.nota
       FROM seguimiento g JOIN clientes c ON c.id = g.cliente_id
      WHERE g.cuenta_id = ? ORDER BY g.fecha DESC`, [id]);
  const pagos = await data.q(
    `SELECT c.nombre AS alumno, p.fecha, p.monto, p.medio, p.vence AS plan_hasta, p.nota
       FROM pagos p JOIN clientes c ON c.id = p.cliente_id
      WHERE p.cuenta_id = ? ORDER BY p.fecha DESC`, [id]);
  const sesiones = await data.q(
    `SELECT c.nombre AS alumno, s.fecha, s.semana, d.nombre AS dia, s.esfuerzo, s.duracion AS minutos, s.nota
       FROM sesiones s JOIN clientes c ON c.id = s.cliente_id
       LEFT JOIN rutina_dias d ON d.id = s.dia_id
      WHERE s.cuenta_id = ? ORDER BY s.fecha DESC`, [id]);
  res.json({ generado: ahora(), cuenta: req.cuenta.nombre,
             clientes, ejercicios, rutinas, turnos, registros, seguimiento, pagos, sesiones });
}));

app.get('/api/admin/mensajes', auth, soloAdmin, ruta(async (req, res) =>
  res.json(await data.todosLosMensajes())));

app.patch('/api/admin/mensajes/:id', auth, soloAdmin, ruta(async (req, res) => {
  const { respuesta, estado } = req.body || {};
  if (estado && !['abierto', 'respondido', 'cerrado'].includes(estado))
    return res.status(400).json({ error: 'Ese estado no existe.' });
  if (!await data.responderMensaje(req.params.id, { respuesta, estado }))
    return res.status(404).json({ error: 'No encontramos esa consulta.' });
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------
   VISTA DEL ALUMNO (sin contraseña, con código en la URL)
------------------------------------------------------------------- */
/* ------------------------------------------------------------------
   MARCA PROPIA (plan completo)
   El entrenador pone su nombre comercial, su color y su logo en lo que ve
   el alumno. "SmartTrainner" sigue figurando siempre (lo pone la interfaz,
   no se puede configurar). Si la cuenta deja el plan completo, los datos
   quedan guardados pero no se muestran.
------------------------------------------------------------------- */
const COLOR_OK = /^#[0-9a-fA-F]{6}$/;
const LOGO_MAX = 200 * 1024;
// El tipo se decide mirando los primeros bytes, no lo que dice el navegador.
function tipoDeImagen(buf) {
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
const marcaVisible = cuenta => !!(cuenta && limites(cuenta.plan).marca);
const datosMarca = cuenta => ({
  nombre: cuenta.marca_nombre || null,
  color: cuenta.marca_color || null,
  logo: !!cuenta.marca_logo_tipo,
  version: cuenta.marca_version || 0
});
function exigirMarca(req, res) {
  if (marcaVisible(req.cuenta)) return true;
  res.status(402).json({ error: 'Tu marca (logo, color y nombre) es del plan completo.', tope: 'marca' });
  return false;
}
async function enviarLogo(res, cuentaId) {
  const f = (await data.q('SELECT marca_logo, marca_logo_tipo, plan FROM cuentas WHERE id = ?', [cuentaId]))[0];
  if (!f || !f.marca_logo || !limites(f.plan).marca) return res.status(404).json({ error: 'No hay logo.' });
  res.set({ 'Content-Type': f.marca_logo_tipo, 'Cache-Control': 'private, max-age=86400',
            'Content-Disposition': 'inline; filename="logo"', 'Content-Security-Policy': "default-src 'none'" });
  res.send(Buffer.from(f.marca_logo, 'base64'));
}

app.get('/api/marca', auth, ruta(async (req, res) =>
  res.json(Object.assign({ permitido: marcaVisible(req.cuenta) }, datosMarca(req.cuenta)))));

app.put('/api/marca', auth, ruta(async (req, res) => {
  if (!exigirMarca(req, res)) return;
  const b = req.body || {};
  // Sin caracteres de control: el nombre se muestra tal cual en el celular del alumno.
  const nombre = String(b.nombre || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (nombre.length > 40) return res.status(400).json({ error: 'El nombre de tu marca puede tener hasta 40 caracteres.' });
  const color = b.color ? String(b.color).trim() : '';
  if (color && !COLOR_OK.test(color)) return res.status(400).json({ error: 'El color no es válido.' });
  await data.run('UPDATE cuentas SET marca_nombre = ?, marca_color = ?, marca_version = COALESCE(marca_version, 0) + 1 WHERE id = ?',
    [nombre || null, color ? color.toUpperCase() : null, req.cuentaId]);
  res.json(datosMarca(await data.cuenta(req.cuentaId)));
}));

app.put('/api/marca/logo', auth, ruta(async (req, res) => {
  if (!exigirMarca(req, res)) return;
  const m = String((req.body || {}).imagen || '').match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: 'El logo tiene que ser una imagen PNG, JPG o WebP.' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > LOGO_MAX) return res.status(400).json({ error: 'El logo es muy pesado: tiene que pesar menos de 200 KB.' });
  const tipo = tipoDeImagen(buf);
  if (!tipo) return res.status(400).json({ error: 'Ese archivo no es una imagen válida.' });
  await data.run(`UPDATE cuentas SET marca_logo = ?, marca_logo_tipo = ?, marca_version = COALESCE(marca_version, 0) + 1
                   WHERE id = ?`, [buf.toString('base64'), tipo, req.cuentaId]);
  res.json(datosMarca(await data.cuenta(req.cuentaId)));
}));

app.delete('/api/marca/logo', auth, ruta(async (req, res) => {
  await data.run(`UPDATE cuentas SET marca_logo = NULL, marca_logo_tipo = NULL,
                   marca_version = COALESCE(marca_version, 0) + 1 WHERE id = ?`, [req.cuentaId]);
  res.json(datosMarca(await data.cuenta(req.cuentaId)));
}));

app.get('/api/marca/logo', auth, ruta(async (req, res) => enviarLogo(res, req.cuentaId)));

// Busca al alumno por su link. Los links inválidos se cuentan por IP: probar
// códigos al azar hasta dar con uno queda frenado enseguida.
async function alumnoDelLink(req, res) {
  if (!limitar('linkmal:' + req.ip, 30, 15, true))
    { res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos.' }); return null; }
  const t = String(req.params.token || '');
  const c = /^[a-f0-9]{10,32}$/.test(t) ? await data.clientePorToken(t) : null;
  if (!c) {
    limitar('linkmal:' + req.ip, 30, 15);
    res.status(404).json({ error: 'Este link no es válido. Pedile uno nuevo a tu profe.' });
    return null;
  }
  return c;
}

// Cuánto le falta al plan. Lo usa el alumno para ver el aviso de pago.
const estadoDelPlan = c => {
  if (!c.vence || !esFecha(c.vence)) return { vence: null, dias_para_vencer: null };
  return { vence: c.vence, dias_para_vencer: diasEntre(hoy(), c.vence) };
};

app.get('/api/alumno/:token', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const rutinas = await data.rutinasDe(c.cuenta_id, c.id);
  const enCurso = semanaDe(c.inicio);
  // Puede mirar semanas pasadas y las que vienen; por defecto cae en la que está entrenando.
  const pedida = numeroEn(req.query.semana, 1, 52);
  const semana = pedida === null ? enCurso : pedida;
  const indicacion = await data.indicacionActiva(c.cuenta_id, c.id);
  const seguimiento = await data.seguimientoDe(c.cuenta_id, c.id);
  res.json({
    nombre: c.nombre,
    inicio: c.inicio,
    semana,
    semana_en_curso: enCurso,
    // Hasta dónde puede mirar hacia adelante: las semanas que tiene el ciclo actual.
    semanas_totales: Math.max(
      c.vence && esFecha(c.vence) && c.inicio ? Math.ceil(diasEntre(c.inicio, c.vence) / 7) : 4, enCurso),
    ...estadoDelPlan(c),
    // La marca del profe, si su plan la incluye.
    marca: await (async () => {
      const cta = await data.cuenta(c.cuenta_id);
      // Sin nada configurado, el alumno ve la cabecera normal de SmartTrainner.
      const tiene = cta && (cta.marca_nombre || cta.marca_color || cta.marca_logo_tipo);
      return marcaVisible(cta) && tiene ? datosMarca(cta) : null;
    })(),
    rutina: rutinas[0] ? await data.rutinaCompleta(c.cuenta_id, rutinas[0].id) : null,
    // La planilla arranca limpia cada semana, pero lo anterior queda en el historial.
    series: await data.seriesDeLaSemana(c.cuenta_id, c.id, semana, c.inicio),
    observaciones: await data.observacionesDeLaSemana(c.cuenta_id, c.id, semana, c.inicio),
    sesiones: await data.sesionesDeLaSemana(c.cuenta_id, c.id, semana, c.inicio),
    indicacion: indicacion || null,
    peso_hoy: (seguimiento.find(x => x.fecha === hoy()) || {}).peso || null,
    seguimiento
  });
}));

app.get('/api/alumno/:token/logo', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  await enviarLogo(res, c.cuenta_id);
}));

app.post('/api/alumno/:token/series', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('serie:' + req.params.token, 300, 60))
    return res.status(429).json({ error: 'Anotaste muchísimas series seguidas. Esperá un momento.' });
  const { item_id, ejercicio_id, numero, kg, reps } = req.body || {};
  if (!item_id && !ejercicio_id)
    return res.status(400).json({ error: 'No sabemos de qué ejercicio es esta serie.' });
  const pesoOk = numeroEn(decimal(kg), ...RANGOS.kg), repsOk = numeroEn(reps, ...RANGOS.reps);
  if (pesoOk === null || repsOk === null)
    return res.status(400).json({ error: 'Revisá el peso y las repeticiones: hay algo raro en esos números.' });
  const nOk = numero == null ? null : numeroEn(numero, 1, 20);
  if (numero != null && nOk === null)
    return res.status(400).json({ error: 'Ese número de serie no es válido.' });
  const r = await data.registrarSerie(c, { item_id, ejercicio_id, numero: nOk, kg: pesoOk, reps: repsOk });
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio en tu rutina.' });
  res.json({ series: await data.seriesDeLaSemana(c.cuenta_id, c.id, semanaDe(c.inicio), c.inicio) });
}));

app.delete('/api/alumno/:token/series/:id', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  await data.borrarSerie(c.cuenta_id, c.id, req.params.id);
  res.json({ series: await data.seriesDeLaSemana(c.cuenta_id, c.id, semanaDe(c.inicio), c.inicio) });
}));

app.post('/api/alumno/:token/observacion', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('obs:' + req.params.token, 120, 60))
    return res.status(429).json({ error: 'Guardaste muchas observaciones seguidas. Esperá un momento.' });
  const { item_id, ejercicio_id, texto } = req.body || {};
  if (!item_id && !ejercicio_id)
    return res.status(400).json({ error: 'No sabemos de qué ejercicio es esta observación.' });
  if (String(texto || '').length > 500)
    return res.status(400).json({ error: 'La observación es muy larga. Contala en menos palabras.' });
  const r = await data.guardarObservacion(c, { item_id, ejercicio_id, texto });
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio en tu rutina.' });
  res.json({ observaciones: await data.observacionesDeLaSemana(c.cuenta_id, c.id, semanaDe(c.inicio), c.inicio) });
}));

// El alumno termina el entrenamiento del día y cuenta cómo le fue.
app.post('/api/alumno/:token/sesion', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('ses:' + req.params.token, 60, 60))
    return res.status(429).json({ error: 'Cerraste el entrenamiento muchas veces seguidas. Esperá un momento.' });
  const { dia_id, esfuerzo, nota, duracion } = req.body || {};
  if (!dia_id) return res.status(400).json({ error: 'No sabemos qué día de la rutina terminaste.' });
  const esf = esfuerzo == null || esfuerzo === '' ? null : numeroEn(esfuerzo, 1, 10);
  if (esfuerzo != null && esfuerzo !== '' && (esf === null || !Number.isInteger(esf)))
    return res.status(400).json({ error: 'El esfuerzo va del 1 al 10.' });
  const texto = String(nota || '').trim();
  if (texto.length > 500) return res.status(400).json({ error: 'El comentario es muy largo. Contalo en menos palabras.' });
  // La duración la mide el celular; si viene algo raro, no se guarda.
  const minutos = numeroEn(duracion, 0, 600);
  const r = await data.terminarSesion(c, { dia_id, esfuerzo: esf, nota: texto || null,
    duracion: minutos === null ? null : Math.round(minutos) });
  if (!r) return res.status(404).json({ error: 'No encontramos ese día en tu rutina.' });
  res.json({ sesiones: await data.sesionesDeLaSemana(c.cuenta_id, c.id, semanaDe(c.inicio), c.inicio) });
}));

app.post('/api/alumno/:token/indicacion-leida', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!await data.marcarLeida(c, (req.body || {}).id))
    return res.status(404).json({ error: 'No encontramos esa indicación.' });
  res.json({ ok: true });
}));

app.post('/api/alumno/:token/seguimiento', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('seg:' + req.params.token, 60, 60))
    return res.status(429).json({ error: 'Guardaste el seguimiento muchas veces seguidas. Esperá un momento.' });
  const { peso, nota } = req.body || {};
  const pesoOk = numeroEn(decimal(peso), ...RANGOS.peso);
  if (pesoOk === null)
    return res.status(400).json({ error: 'El peso tiene que estar entre 20 y 400 kg.' });
  // Uno por día: si vuelve a cargarlo, se corrige en vez de apilarse.
  const ya = (await data.q('SELECT id FROM seguimiento WHERE cliente_id = ? AND fecha = ?',
    [c.id, hoy()]))[0];
  const notaLimpia = String(nota || '').trim().slice(0, 300) || null;
  if (ya) await data.run('UPDATE seguimiento SET peso = ?, nota = ?, creado = ? WHERE id = ?',
    [pesoOk, notaLimpia, ahora(), ya.id]);
  else await data.run(
    'INSERT INTO seguimiento (id, cuenta_id, cliente_id, fecha, peso, nota, semana, creado) VALUES (?,?,?,?,?,?,?,?)',
    [uid(), c.cuenta_id, c.id, hoy(), pesoOk, notaLimpia, semanaDe(c.inicio), ahora()]);
  res.json({ ok: true, peso: pesoOk });
}));

app.get('/api/salud', (req, res) => res.json({ ok: true }));

/* ------------------------------------------------------------------
   APP INSTALABLE (PWA)
   El entrenador instala la app general. El alumno instala SU rutina: el
   manifiesto de /r/CODIGO arranca en su link, con el nombre de la marca
   del profe si la tiene. El trabajo sin conexión lo hace public/sw.js.
------------------------------------------------------------------- */
const TOKEN_OK = /^[a-f0-9]{10,32}$/;
const ICONOS = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
];
const manifiesto = (extra = {}) => Object.assign({
  id: '/', name: 'SmartTrainner', short_name: 'SmartTrainner',
  description: 'Rutinas, agenda, cobros y seguimiento de tus alumnos.',
  lang: 'es-AR', dir: 'ltr', start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: '#FBF9F7', theme_color: '#E8621F', icons: ICONOS
}, extra);
const enviarManifiesto = (res, m) => {
  res.set('Cache-Control', 'no-cache');
  res.type('application/manifest+json').send(JSON.stringify(m));
};

app.get('/manifest.webmanifest', (req, res) => enviarManifiesto(res, manifiesto()));

app.get('/r/:token/manifest.webmanifest', ruta(async (req, res) => {
  const t = String(req.params.token || '');
  if (!TOKEN_OK.test(t)) return enviarManifiesto(res, manifiesto());
  const propio = { id: '/r/' + t, name: 'Mi rutina', short_name: 'Mi rutina', start_url: '/r/' + t, scope: '/r/' + t };
  // Mismo freno que el resto de las rutas del alumno contra quien prueba códigos.
  if (!limitar('linkmal:' + req.ip, 30, 15, true)) return enviarManifiesto(res, manifiesto(propio));
  const c = await data.clientePorToken(t);
  if (!c) { limitar('linkmal:' + req.ip, 30, 15); return enviarManifiesto(res, manifiesto(propio)); }
  const cta = await data.cuenta(c.cuenta_id);
  if (marcaVisible(cta)) {
    if (cta.marca_nombre) Object.assign(propio, { name: cta.marca_nombre, short_name: cta.marca_nombre.slice(0, 15) });
    if (cta.marca_color) propio.theme_color = cta.marca_color;
  }
  enviarManifiesto(res, manifiesto(propio));
}));

// Link corto y prolijo para el alumno: /r/CODIGO. La página apunta a su propio manifiesto.
app.get('/r/:token', (req, res) => {
  const t = String(req.params.token || '');
  if (!TOKEN_OK.test(t)) return enviarApp(req, res);
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(FRONT.html.replace('href="/manifest.webmanifest"', `href="/r/${t}/manifest.webmanifest"`));
});

app.use((err, req, res, next) => {
  console.error('Error en', req.method, req.path, '->', err.message);
  res.status(500).json({ error: 'Se nos complicó del lado del servidor. Probá de nuevo en un momento.' });
});
process.on('unhandledRejection', e => console.error('Promesa sin capturar:', e));

const PORT = process.env.PORT || 3000;
prepararBase()
  .then(() => app.listen(PORT, () => console.log('SmartTrainner escuchando en el puerto ' + PORT)))
  .catch(e => { console.error('No pudimos preparar la base:', e.message); process.exit(1); });
