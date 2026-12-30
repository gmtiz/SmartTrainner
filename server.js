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
// Claves que nunca son datos: se descartan al leer el JSON (evita prototype pollution y
// objetos con toString/valueOf de mentira que rompen las conversiones a texto).
const CLAVES_PROHIBIDAS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'toJSON']);
app.use(express.json({ limit: '2mb', reviver: (k, v) => (CLAVES_PROHIBIDAS.has(k) ? undefined : v) }));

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
  // La API son datos privados: ningún caché intermedio ni el del navegador los guarda
  // (las rutas que necesitan otra cosa la pisan), y otros sitios no los pueden incrustar.
  // La rutina del alumno sin conexión la guarda el service worker, que no mira estas cabeceras.
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  }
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
// El que entrena de noche puede pasarse de las 00:00: hasta esta hora puede terminar
// el entrenamiento del día anterior, aunque haya cambiado la semana (ver data.jornada).
const HORA_CORTE = 4;
const formatoHora = new Intl.DateTimeFormat('en-US', { timeZone: ZONA, hour: '2-digit', hourCycle: 'h23' });
const horaActual = () => Number(formatoHora.format(new Date()));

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
  // Nota del entrenador para un ejercicio en una semana puntual del ciclo (ciclo = arranque del plan).
  `CREATE TABLE IF NOT EXISTS notas_semana (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL, item_id TEXT NOT NULL,
     ciclo TEXT NOT NULL, semana INTEGER NOT NULL, texto TEXT NOT NULL, creado TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_notas_semana ON notas_semana(cliente_id, item_id, ciclo, semana)`,
  // Cuestionario de individualización. La plantilla base es una por entrenador (si no
  // tiene fila, vale la precargada); cada alumno tiene su copia, que se edita aparte.
  `CREATE TABLE IF NOT EXISTS cuestionario_base (
     cuenta_id TEXT PRIMARY KEY, secciones TEXT NOT NULL, preguntas TEXT NOT NULL, actualizado TEXT)`,
  `CREATE TABLE IF NOT EXISTS cuestionarios (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     secciones TEXT NOT NULL, preguntas TEXT NOT NULL,
     estado TEXT NOT NULL, obligatorio INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 0,
     borrador TEXT, paso INTEGER, pendientes TEXT, alcance TEXT,
     asignado TEXT, empezado TEXT, completado TEXT, pedido TEXT, visto_pt INTEGER NOT NULL DEFAULT 1)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_cuestionarios_cliente ON cuestionarios(cliente_id)`,
  `CREATE INDEX IF NOT EXISTS ix_cuestionarios_cuenta ON cuestionarios(cuenta_id)`,
  // Cada envío guarda la "foto" de las preguntas con sus respuestas: el historial sigue
  // siendo legible aunque después se editen o se quiten preguntas.
  `CREATE TABLE IF NOT EXISTS cuestionario_envios (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     version INTEGER NOT NULL, enviado TEXT NOT NULL, respuestas TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_envios_cliente ON cuestionario_envios(cliente_id, version)`,
  // PDFs: plan nutricional (por alumno) y guía "Cómo empezar" (general si cliente_id es NULL).
  // El archivo va en la base, en partes, porque el disco del hosting se borra en cada deploy.
  `CREATE TABLE IF NOT EXISTS documentos (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT, tipo TEXT NOT NULL,
     nombre TEXT NOT NULL, tamano INTEGER NOT NULL, nota TEXT, vigente INTEGER NOT NULL DEFAULT 1,
     subido TEXT NOT NULL, publicado TEXT NOT NULL, partes INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_documentos_cuenta ON documentos(cuenta_id, tipo, cliente_id)`,
  `CREATE TABLE IF NOT EXISTS documento_partes (
     documento_id TEXT NOT NULL, cuenta_id TEXT NOT NULL, n INTEGER NOT NULL, datos BLOB NOT NULL,
     PRIMARY KEY (documento_id, n))`,
  `CREATE TABLE IF NOT EXISTS documento_vistas (
     documento_id TEXT NOT NULL, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL,
     primera TEXT NOT NULL, ultima TEXT NOT NULL, PRIMARY KEY (documento_id, cliente_id))`,
  // Planificación por semana: series y reps de un ejercicio en una semana puntual
  // (si no hay fila, vale lo de la rutina). item_id es de rutina_items o de plantilla_items.
  `CREATE TABLE IF NOT EXISTS plan_semanas (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, item_id TEXT NOT NULL, semana INTEGER NOT NULL,
     series TEXT, reps TEXT, creado TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_plan_semanas ON plan_semanas(item_id, semana)`,
  // Indicación del entrenador para una semana entera (dia_id = '') o para un día de esa semana.
  `CREATE TABLE IF NOT EXISTS notas_dia (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL, rutina_id TEXT NOT NULL,
     dia_id TEXT NOT NULL, ciclo TEXT NOT NULL, semana INTEGER NOT NULL, texto TEXT NOT NULL, creado TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_notas_dia ON notas_dia(rutina_id, dia_id, ciclo, semana)`,
  // Fotos de progreso del registro corporal. La imagen (y una miniatura para la galería) van
  // en la base, como los PDF: el disco del hosting se borra en cada deploy. Llegan comprimidas
  // desde el celular (JPEG de hasta 1600 px), así que pesan unos cientos de KB.
  `CREATE TABLE IF NOT EXISTS fotos (
     id TEXT PRIMARY KEY, cuenta_id TEXT NOT NULL, cliente_id TEXT NOT NULL, fecha TEXT NOT NULL,
     pose TEXT NOT NULL, tipo TEXT NOT NULL, tamano INTEGER NOT NULL, datos BLOB NOT NULL,
     miniatura BLOB, origen TEXT NOT NULL, creado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_fotos_cliente ON fotos(cuenta_id, cliente_id, fecha)`,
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
  ['plantilla_items', 'bloque', 'TEXT'],
  // Tipo de serie especial del bloque: biserie, triserie, superserie o antagonista (TIPOS_BLOQUE).
  ['rutina_items', 'bloque_tipo', 'TEXT'],
  ['plantilla_items', 'bloque_tipo', 'TEXT'],
  // Registro corporal: además del peso, cintura y cuello. "origen" dice si lo cargó
  // el alumno o salió del cuestionario. El peso puede quedar vacío si solo midió.
  ['seguimiento', 'cintura', 'REAL'],
  ['seguimiento', 'cuello', 'REAL'],
  ['seguimiento', 'origen', 'TEXT'],
  ['seguimiento', 'actualizado', 'TEXT'],
  // Programa por semanas: cuántas dura la rutina (4, 6, 8, 12...) y desde qué día se cuentan.
  // Sin "semanas", la rutina sigue el ciclo del plan mensual como siempre.
  ['rutinas', 'semanas', 'INTEGER'],
  ['rutinas', 'arranque', 'TEXT'],
  ['plantillas', 'semanas', 'INTEGER'],
  // Intensidad de cada serie que anota el alumno: RIR 3-2, 2-1, 1-0 o 0 / fallo.
  ['series_log', 'rir', 'TEXT'],
  // Cómo terminó el día: sin problemas, costó o dejando la vida.
  ['sesiones', 'sensacion', 'TEXT'],
  // Indicación que el entrenador sacó: el alumno deja de verla, pero queda en el historial.
  ['indicaciones', 'quitada', 'TEXT'],
  // Cómo le pagan los alumnos al entrenador: link de pago y alias para transferir.
  ['cuentas', 'cobro_link', 'TEXT'],
  // Cómo estaba el plan antes de que un pago lo renovara: si se borra el pago, vuelve a eso.
  ['pagos', 'inicio_antes', 'TEXT'],
  ['pagos', 'vence_antes', 'TEXT'],
  ['pagos', 'dia_antes', 'INTEGER'],
  ['cuentas', 'cobro_alias', 'TEXT'],
  // Descanso que eligió el alumno (segundos): vale donde el profe no puso pausa, o en
  // todos los ejercicios si marcó "usar siempre mi tiempo" (descanso_siempre = 1).
  ['clientes', 'descanso_pref', 'INTEGER'],
  ['clientes', 'descanso_siempre', 'INTEGER'],
  // Desde cuándo el profe le permite completar semanas y días pasados (NULL = no puede).
  ['clientes', 'editar_pasado', 'TEXT'],
  // 1 = lo cargó o lo corrigió después, con ese permiso.
  ['series_log', 'tardia', 'INTEGER'],
  ['sesiones', 'tardia', 'INTEGER']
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
  // Registro corporal: uno por alumno y día. Si se colaron dos, queda el último.
  await db.execute(
    `DELETE FROM seguimiento WHERE rowid NOT IN (SELECT MAX(rowid) FROM seguimiento GROUP BY cliente_id, fecha)`);
  await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS ux_seguimiento_dia ON seguimiento(cliente_id, fecha)');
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
// Estricta: "2026-02-31" no es una fecha (JavaScript la pasaba al 3 de marzo).
const esFecha = v => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
};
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
// Intensidad de una serie (repeticiones en reserva). '0-F' = 0 o al fallo.
const RIRS = ['3-2', '2-1', '1-0', '0-F'];
// Cómo terminó el día el alumno.
const SENSACIONES = ['bien', 'costo', 'vida'];
const SEMANAS_MAX = 24;   // duración máxima de un programa por semanas
// Texto corto de un campo libre, sin caracteres de control.
const textoLimpio = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);

/* Prescripción de un ejercicio: descanso, intensidad, tempo y serie especial (bloque y tipo).
   Devuelve { error } o { valores }. Lo que no viene en el pedido queda afuera,
   así al editar se respeta lo que ya estaba. */
const BLOQUES = ['A', 'B', 'C', 'D', 'E', 'F'];
/* Series especiales: los ejercicios de un bloque se hacen seguidos y se descansa al terminar
   la vuelta. El tipo le pone nombre al bloque y fija cuántos ejercicios lleva.
   Un bloque sin tipo (los viejos) se muestra como superserie. */
const TIPOS_BLOQUE = {
  biserie:     { nombre: 'Biserie', min: 2, max: 2 },
  triserie:    { nombre: 'Triserie', min: 3, max: 3 },
  superserie:  { nombre: 'Superserie', min: 2, max: 6 },
  antagonista: { nombre: 'Superserie antagonista', min: 2, max: 2 },
};
const EXTRAS = ['descanso', 'intensidad', 'tempo', 'bloque', 'bloque_tipo'];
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
    if (!valores.bloque) valores.bloque_tipo = null;   // sin bloque no hay tipo
  }
  if (b.bloque_tipo !== undefined && valores.bloque_tipo === undefined) {
    const t = String(b.bloque_tipo == null ? '' : b.bloque_tipo).trim().toLowerCase();
    if (t && !TIPOS_BLOQUE[t]) return { error: 'El tipo de serie tiene que ser biserie, triserie, superserie o superserie antagonista.' };
    valores.bloque_tipo = t || null;
  }
  return { valores };
}
// Los valores de EXTRAS para un INSERT (lo que no vino, vacío).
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
const MAIL_DESDE = (process.env.MAIL_DESDE || 'SmartTrainner <onboarding@resend.dev>').trim();
const EN_PRODUCCION = process.env.NODE_ENV === 'production';
const proveedorMail = () => process.env.RESEND_API_KEY ? 'resend' : process.env.BREVO_API_KEY ? 'brevo' : null;
// El remitente partido en nombre y dirección ("SmartTrainner <hola@dominio.com>").
function remitente() {
  const m = MAIL_DESDE.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  return m ? { nombre: m[1].replace(/^"|"$/g, '') || 'SmartTrainner', email: m[2] }
           : { nombre: 'SmartTrainner', email: MAIL_DESDE };
}
// Lo que falta para que los mails salgan de verdad. Lo ve el admin y se avisa al arrancar.
function estadoMail() {
  const avisos = [];
  const prov = proveedorMail();
  if (!prov) avisos.push('Falta RESEND_API_KEY o BREVO_API_KEY: los mails no salen (solo quedan en el log).');
  if (!process.env.URL_APP) avisos.push('Falta URL_APP (ej: https://smarttrainner.onrender.com): sin eso no se arman los links de los mails.');
  const { email } = remitente();
  if (!/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(email)) avisos.push('MAIL_DESDE no tiene un mail válido (formato: Nombre <hola@tudominio.com>).');
  if (prov === 'resend' && /@resend\.dev$/i.test(email))
    avisos.push('MAIL_DESDE usa @resend.dev: Resend solo entrega a tu propio mail. Verificá tu dominio en Resend y usá una dirección de ese dominio.');
  return { proveedor: prov, desde: MAIL_DESDE, url_app: process.env.URL_APP || null, listo: !avisos.length, avisos };
}

// Manda un mail con el proveedor que esté configurado. Si el proveedor lo rechaza, el error
// trae su explicación (dominio sin verificar, clave mala...), así se entiende qué arreglar.
async function enviarMail({ para, asunto, texto, html }) {
  const prov = proveedorMail();
  const de = remitente();
  const leerError = async (r, nombre) => {
    let det = '';
    try { const j = await r.json(); det = j.message || j.error || j.code || ''; } catch { /* sin detalle */ }
    return new Error(`${nombre} respondió ${r.status}${det ? ': ' + String(det).slice(0, 300) : ''}`);
  };
  if (prov === 'resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      body: JSON.stringify({ from: `${de.nombre} <${de.email}>`, to: [para], subject: asunto, text: texto, html })
    });
    if (!r.ok) throw await leerError(r, 'Resend');
    return { proveedor: 'resend' };
  }
  if (prov === 'brevo') {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'api-key': process.env.BREVO_API_KEY },
      body: JSON.stringify({ sender: { name: de.nombre, email: de.email },
        to: [{ email: para }], subject: asunto, textContent: texto, htmlContent: html })
    });
    if (!r.ok) throw await leerError(r, 'Brevo');
    return { proveedor: 'brevo' };
  }
  // Sin proveedor: en desarrollo se muestra el mail en la consola para poder probar.
  // En producción no: el log lo pueden leer otros y un link de recuperación ahí es una llave.
  if (EN_PRODUCCION) console.warn('[SIN PROVEEDOR DE MAIL] No se mandó "' + asunto + '". Configurá RESEND_API_KEY o BREVO_API_KEY.');
  else console.log('[SIN PROVEEDOR DE MAIL] Para:', para, '|', asunto, '\n', texto);
  return { proveedor: null };
}
// Para los pedidos públicos: el mail sale en segundo plano. Así la respuesta tarda lo mismo
// exista o no la cuenta (la demora no delata qué mails están registrados).
const enviarMailDeFondo = (m, que) =>
  enviarMail(m).catch(e => console.error('No pudimos mandar el mail de ' + que + ':', e.message));

// Mail con el diseño de la app: un saludo, el texto y, si hay, un botón.
function armarMail({ nombre, parrafos, boton, pie }) {
  const p = t => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#2B2622">${escaparHtml(t)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#FBF9F7;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:14px;border:1px solid #EEE6DF">
<tr><td style="padding:22px 26px 6px;font-size:18px;font-weight:bold;color:#E8621F">SmartTrainner</td></tr>
<tr><td style="padding:12px 26px 8px">${p('Hola ' + nombre + ':')}${parrafos.map(p).join('')}
${boton ? `<p style="margin:22px 0"><a href="${escaparHtml(boton.link)}" style="background:#E8621F;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:bold;display:inline-block">${escaparHtml(boton.texto)}</a></p>
<p style="margin:0 0 14px;font-size:12px;color:#8A817A">Si el botón no anda, copiá este link: ${escaparHtml(boton.link)}</p>` : ''}
${pie ? `<p style="margin:18px 0 0;font-size:12px;color:#8A817A">${escaparHtml(pie)}</p>` : ''}</td></tr>
<tr><td style="padding:10px 26px 22px;font-size:11px;color:#B0A79F">Este mail lo mandó SmartTrainner automáticamente. No hace falta responderlo.</td></tr>
</table></td></tr></table></body></html>`;
  const texto = ['Hola ' + nombre + ':', '', ...parrafos, ...(boton ? ['', boton.texto + ': ' + boton.link] : []), ...(pie ? ['', pie] : [])].join('\n');
  return { html, texto };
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
for (const a of estadoMail().avisos) console.warn('AVISO (mails): ' + a);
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

/* Cómo se cuentan las semanas de una rutina.
   - Con duración (programa de 4, 6, 12... semanas): desde su arranque, sin cortarse
     cuando se renueva el plan mensual. Pasada la última semana se sigue contando,
     y "terminado" avisa que el programa ya se cumplió.
   - Sin duración: como siempre, desde el arranque del plan (se reinicia al renovar).
   ciclo separa las notas del entrenador: en un programa valen para toda su duración. */
const esPrograma = r => !!(r && r.semanas && esFecha(r.arranque));
function relojDe(c, r) {
  if (esPrograma(r)) {
    const enCurso = semanaDe(r.arranque);
    return { programa: true, inicio: r.arranque, total: Number(r.semanas), en_curso: enCurso,
             terminado: r.arranque <= hoy() && enCurso > Number(r.semanas), ciclo: 'programa' };
  }
  const enCurso = semanaDe(c.inicio);
  const delPlan = c.vence && esFecha(c.vence) && esFecha(c.inicio) ? Math.ceil(diasEntre(c.inicio, c.vence) / 7) : 4;
  return { programa: false, inicio: c.inicio, total: Math.max(delPlan, enCurso), en_curso: enCurso,
           terminado: false, ciclo: esFecha(c.inicio) ? c.inicio : '-' };
}

// Series en el orden en que se leen: por fecha, los ejercicios como están en la rutina
// y las series de la 1 en adelante. Lo anotado fuera de la rutina va al final del día.
const ordenarSeries = filas => filas.sort((a, b) =>
  String(a.fecha).localeCompare(String(b.fecha)) ||
  (a.item_orden == null ? 1e6 : a.item_orden) - (b.item_orden == null ? 1e6 : b.item_orden) ||
  String(a.item_id || a.ejercicio_id).localeCompare(String(b.item_id || b.ejercicio_id)) ||
  (a.numero || 0) - (b.numero || 0) ||
  String(a.creado || '').localeCompare(String(b.creado || '')));

// Transacción en curso (si la hay). Todo lo que pasa por data.q / data.run dentro de
// data.enTransaccion() va a la misma transacción: o se guarda todo, o nada.
const txActual = new AsyncLocalStorage();
const conexion = () => txActual.getStore() || db;

// Clave para comparar nombres igual que la base: lower(trim()) de SQLite
// (solo quita espacios y solo pasa a minúscula letras sin tilde).
const claveNombre = t => String(t == null ? '' : t).replace(/^ +| +$/g, '').replace(/[A-Z]/g, c => c.toLowerCase());
// Nombre de rutina de una fila importada (el mismo agrupa rutinas y plantillas).
const nombreDeRutina = f => String(f.rutina || 'Rutina importada').trim().slice(0, 200) || 'Rutina importada';

/* Lo que llega del pedido puede venir con cualquier tipo ({ "id": { ... } }, listas...).
   Antes de ir a la base: lo que falta pasa a NULL (no encuentra nada) y un objeto o
   una lista donde va un valor corta el pedido con un 400 en vez de un error 500. */
class DatoInvalido extends Error {}
function argsSeguros(args) {
  return args.map(v => {
    if (v === undefined) return null;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return v;
    if (Buffer.isBuffer(v) || v instanceof Uint8Array || v instanceof ArrayBuffer) return v;
    throw new DatoInvalido('Dato con formato inválido para la base');
  });
}

const data = {
  async q(sql, args = []) { return (await conexion().execute({ sql, args: argsSeguros(args) })).rows; },
  async run(sql, args = []) { return conexion().execute({ sql, args: argsSeguros(args) }); },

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
              marca_nombre, marca_color, marca_logo_tipo, marca_version, cobro_link, cobro_alias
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
  /* El primer pago que se le registra a un alumno arranca su plan: el mes se cuenta desde
     el día del pago (el alta y el cuestionario son antes de pagar). Si su rutina es un
     programa por semanas y todavía no anotó nada, la semana 1 también arranca ese día. */
  async primerPago(cuentaId, c, fecha) {
    const desde = esFecha(fecha) ? fecha : hoy(), dia = diaDe(desde), vence = sumarMes(desde, dia);
    await data.run('UPDATE clientes SET inicio = ?, vence = ?, dia_cobro = ? WHERE id = ? AND cuenta_id = ?',
      [desde, vence, dia, c.id, cuentaId]);
    await data.run(
      `UPDATE rutinas SET arranque = ? WHERE cuenta_id = ? AND cliente_id = ? AND semanas IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM series_log s WHERE s.rutina_id = rutinas.id AND s.cuenta_id = rutinas.cuenta_id)`,
      [desde, cuentaId, c.id]);
    return { renovado: true, primero: true, inicio: desde, vence, faltan: diasEntre(hoy(), vence) };
  },

  async pagarPlan(cuentaId, clienteId, fecha) {
    const c0 = await data.cliente(cuentaId, clienteId);
    if (!c0) return null;
    if (!await data.tienePagos(cuentaId, clienteId)) return data.primerPago(cuentaId, c0, fecha);
    const r = await data.renovarPlan(cuentaId, clienteId);
    if (!r || r.renovado) return r;
    const c = await data.cliente(cuentaId, clienteId);
    // El mes que está haciendo todavía no tiene un pago que lo cubra (por ejemplo, el
    // primer pago de un alumno nuevo): este pago es ese mes y el vencimiento no se mueve.
    if (!await data.periodoPagado(cuentaId, c))
      return { renovado: false, cubre: true, inicio: c.inicio, vence: c.vence, faltan: diasEntre(hoy(), c.vence) };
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
    const plan = renovar ? await data.pagarPlan(cuentaId, clienteId, fecha) : null;
    const id = uid();
    const vence = plan ? plan.vence : c.vence;
    // Si el pago movió el plan, se guarda cómo estaba para poder deshacerlo al borrarlo.
    const movio = plan && plan.renovado;
    await data.run(
      `INSERT INTO pagos (id, cuenta_id, cliente_id, fecha, monto, medio, nota, vence, creado,
                          inicio_antes, vence_antes, dia_antes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, clienteId, fecha || hoy(), monto, medio || null, nota || null, vence || null, ahora(),
       movio ? c.inicio : null, movio ? (c.vence || '') : null, movio ? c.dia_cobro : null]);
    return { id, fecha: fecha || hoy(), monto, medio: medio || null, vence: vence || null, plan };
  },

  tienePagos: async (cuentaId, clienteId) => (await data.q(
    'SELECT 1 FROM pagos WHERE cuenta_id = ? AND cliente_id = ? LIMIT 1', [cuentaId, clienteId])).length > 0,

  // ¿Hay un pago que cubra el período actual? (uno que dejó el plan al día hasta este vencimiento o más).
  periodoPagado: async (cuentaId, c) => !!c.vence && (await data.q(
    'SELECT 1 FROM pagos WHERE cuenta_id = ? AND cliente_id = ? AND vence >= ? LIMIT 1',
    [cuentaId, c.id, c.vence])).length > 0,

  pagosDe: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM pagos WHERE cuenta_id = ? AND cliente_id = ?
             ORDER BY fecha DESC, creado DESC LIMIT 60`, [cuentaId, clienteId]),

  // Borrar un pago cargado por error. El vencimiento del plan no se toca.
  /* Borrar un pago cargado por error. Si ese pago renovó o adelantó el plan, el plan vuelve
     a como estaba, siempre que sea el último pago que lo movió y nada lo haya cambiado
     después (si no, el vencimiento queda y se corrige editando al alumno). */
  async borrarPago(cuentaId, id) {
    const p = (await data.q('SELECT * FROM pagos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!p) return null;
    let restaurado = false;
    if (p.vence_antes != null) {
      const c = await data.cliente(cuentaId, p.cliente_id);
      const despues = (await data.q(
        `SELECT 1 FROM pagos WHERE cuenta_id = ? AND cliente_id = ? AND id <> ? AND vence_antes IS NOT NULL
           AND creado > ? LIMIT 1`, [cuentaId, p.cliente_id, id, p.creado])).length;
      if (c && c.vence === p.vence && !despues) {
        await data.run('UPDATE clientes SET inicio = ?, vence = ?, dia_cobro = ? WHERE id = ? AND cuenta_id = ?',
          [p.inicio_antes, p.vence_antes || null, p.dia_antes, c.id, cuentaId]);
        restaurado = true;
      }
    }
    await data.run('DELETE FROM pagos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return { ok: true, restaurado };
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

  // Lo que no viene en el pedido queda como estaba. semanas = null vuelve al ciclo del plan.
  async editarRutina(cuentaId, id, b) {
    const r = (await data.q('SELECT * FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!r) return false;
    const nombre = b.nombre !== undefined ? String(b.nombre).trim() : r.nombre;
    const semanas = b.semanas !== undefined ? b.semanas : r.semanas;
    let arranque = b.arranque !== undefined ? b.arranque : r.arranque;
    if (semanas && !esFecha(arranque)) {
      // Al pasar a programa, la semana 1 es la del plan actual: el alumno no salta de semana.
      const c = await data.cliente(cuentaId, r.cliente_id);
      arranque = c && esFecha(c.inicio) ? c.inicio : hoy();
    }
    await data.run('UPDATE rutinas SET nombre = ?, semanas = ?, arranque = ? WHERE id = ? AND cuenta_id = ?',
      [nombre, semanas || null, semanas ? arranque : null, id, cuentaId]);
    return true;
  },

  async borrarRutina(cuentaId, id) {
    const r = (await data.q('SELECT id FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!r) return false;
    const dias = await data.q('SELECT id FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [id, cuentaId]);
    for (const d of dias) {
      await data.run(`DELETE FROM plan_semanas WHERE cuenta_id = ? AND item_id IN
                       (SELECT id FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?)`, [cuentaId, d.id, cuentaId]);
      await data.run('DELETE FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?', [d.id, cuentaId]);
    }
    await data.run('DELETE FROM notas_dia WHERE rutina_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM rutinas WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
    return true;
  },

  dia: async (cuentaId, id) =>
    (await data.q('SELECT * FROM rutina_dias WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0],

  async agregarDia(cuentaId, rutinaId, { nombre, dia_sugerido }) {
    const r = (await data.q('SELECT id FROM rutinas WHERE id = ? AND cuenta_id = ?', [rutinaId, cuentaId]))[0];
    if (!r) return null;
    // Va al final aunque se hayan borrado o movido días (el orden puede tener huecos).
    const f = (await data.q(
      'SELECT COUNT(*) AS n, MAX(orden) AS max FROM rutina_dias WHERE rutina_id = ? AND cuenta_id = ?', [rutinaId, cuentaId]))[0];
    const n = Number(f.n), orden = f.max == null ? 0 : Number(f.max) + 1;
    const id = uid();
    await data.run(
      'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
      [id, cuentaId, rutinaId, orden, nombre || `Día ${n + 1}`, dia_sugerido || null]);
    return { id };
  },

  /* Reordenar los días enteros de una rutina o plantilla (con sus ejercicios).
     ids tiene que traer todos los días, cada uno una vez. El día de la semana queda en su
     lugar (el 1° sigue siendo el lunes) y los nombres que empiezan con "Día N" se renumeran,
     así "Día 1 Torso" que pasa al segundo lugar queda "Día 2 Torso". */
  async ordenarDias(cuentaId, tipo, padreId, ids) {
    const [tabla, col, padre] = tipo === 'plantilla'
      ? ['plantilla_dias', 'plantilla_id', 'plantillas'] : ['rutina_dias', 'rutina_id', 'rutinas'];
    if (!(await data.q(`SELECT id FROM ${padre} WHERE id = ? AND cuenta_id = ?`, [padreId, cuentaId]))[0]) return null;
    const dias = await data.q(`SELECT id, nombre, dia_sugerido FROM ${tabla} WHERE ${col} = ? AND cuenta_id = ? ORDER BY orden`,
      [padreId, cuentaId]);
    if (!Array.isArray(ids) || ids.length !== dias.length || new Set(ids).size !== ids.length ||
        !ids.every(id => dias.some(d => d.id === id))) return false;
    const sugeridos = dias.map(d => d.dia_sugerido);
    for (let i = 0; i < ids.length; i++) {
      const d = dias.find(x => x.id === ids[i]);
      const nombre = /^d[ií]a\s*\d+/i.test(d.nombre || '')
        ? d.nombre.replace(/^(d[ií]a\s*)\d+/i, (_, a) => a + (i + 1)) : d.nombre;
      await data.run(`UPDATE ${tabla} SET orden = ?, nombre = ?, dia_sugerido = ? WHERE id = ? AND cuenta_id = ?`,
        [i, nombre, sugeridos[i], d.id, cuentaId]);
    }
    return true;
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
    await data.run(`DELETE FROM plan_semanas WHERE cuenta_id = ? AND item_id IN
                     (SELECT id FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?)`, [cuentaId, id, cuentaId]);
    await data.run('DELETE FROM rutina_items WHERE dia_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM notas_dia WHERE dia_id = ? AND cuenta_id = ?', [id, cuentaId]);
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
                                 descanso, intensidad, tempo, bloque, bloque_tipo)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, diaId, ejercicio_id, n, series || null, reps || null, nota || null,
       peso_sugerido || null, ...extrasDe(b)]);
    await data.alinearBloque('rutina_items', cuentaId, id, b.bloque_tipo !== undefined);
    return { id };
  },

  // La prescripción (descanso, intensidad, tempo, bloque) que no viene en el pedido queda como estaba.
  async editarItem(cuentaId, id, b) {
    const { series, reps, nota, peso_sugerido } = b;
    const it = (await data.q('SELECT * FROM rutina_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!it) return false;
    const tipoPedido = b.bloque_tipo !== undefined;
    // Si pasa a otro bloque sin decir el tipo, toma el del bloque nuevo.
    if (b.bloque !== undefined && (b.bloque || null) !== (it.bloque || null) && !tipoPedido) b = { ...b, bloque_tipo: null };
    await data.run(
      `UPDATE rutina_items SET series = ?, reps = ?, nota = ?, peso_sugerido = ?,
                               descanso = ?, intensidad = ?, tempo = ?, bloque = ?, bloque_tipo = ?
        WHERE id = ? AND cuenta_id = ?`,
      [series || null, reps || null, nota || null,
       peso_sugerido === '' ? null : (peso_sugerido || null),
       ...EXTRAS.map(k => (b[k] !== undefined ? b[k] : it[k])), id, cuentaId]);
    await data.alinearBloque('rutina_items', cuentaId, id, tipoPedido);
    return true;
  },

  async borrarItem(cuentaId, id) {
    await data.run('DELETE FROM plan_semanas WHERE item_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM rutina_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
  },

  // Copia las series y reps semana por semana de un ejercicio a su copia (rutina <-> plantilla).
  async copiarPlan(cuentaId, deItem, aItem) {
    const filas = await data.q('SELECT semana, series, reps FROM plan_semanas WHERE item_id = ? AND cuenta_id = ?',
      [deItem, cuentaId]);
    for (const f of filas)
      await data.run('INSERT INTO plan_semanas (id, cuenta_id, item_id, semana, series, reps, creado) VALUES (?,?,?,?,?,?,?)',
        [uid(), cuentaId, aItem, f.semana, f.series, f.reps, ahora()]);
  },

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

  /* Series especiales (biserie, triserie, superserie, antagonista). Todo el bloque comparte el tipo:
     si se pidió un tipo para este ejercicio, pasa a todo su bloque; si no, lo toma de sus compañeros.
     `tabla` es rutina_items o plantilla_items (nunca viene del pedido). */
  async alinearBloque(tabla, cuentaId, itemId, tipoPedido) {
    const it = (await data.q(`SELECT dia_id, bloque, bloque_tipo FROM ${tabla} WHERE id = ? AND cuenta_id = ?`,
      [itemId, cuentaId]))[0];
    if (!it) return;
    if (!it.bloque) {
      if (it.bloque_tipo) await data.run(`UPDATE ${tabla} SET bloque_tipo = NULL WHERE id = ? AND cuenta_id = ?`, [itemId, cuentaId]);
      return;
    }
    if (tipoPedido && it.bloque_tipo) {
      await data.run(`UPDATE ${tabla} SET bloque_tipo = ? WHERE dia_id = ? AND bloque = ? AND cuenta_id = ?`,
        [it.bloque_tipo, it.dia_id, it.bloque, cuentaId]);
      return;
    }
    const otro = (await data.q(
      `SELECT bloque_tipo FROM ${tabla} WHERE dia_id = ? AND bloque = ? AND cuenta_id = ? AND id <> ? AND bloque_tipo IS NOT NULL LIMIT 1`,
      [it.dia_id, it.bloque, cuentaId, itemId]))[0];
    if (otro && otro.bloque_tipo !== it.bloque_tipo)
      await data.run(`UPDATE ${tabla} SET bloque_tipo = ? WHERE id = ? AND cuenta_id = ?`, [otro.bloque_tipo, itemId, cuentaId]);
  },

  /* Armar (o rearmar) una serie especial en un día: { tipo, ids, letra }.
     Sin letra usa la primera libre; con letra rearma ese bloque. Los ejercicios del bloque
     quedan seguidos, en el orden de ids, donde estaba el primero de ellos.
     Devuelve null si no está el día, { error } o { letra }. */
  async armarBloque(tipoDia, cuentaId, diaId, b) {
    const tabla = tipoDia === 'plantilla' ? 'plantilla_items' : 'rutina_items';
    const dia = tipoDia === 'plantilla' ? await data.plantillaDia(cuentaId, diaId) : await data.dia(cuentaId, diaId);
    if (!dia) return null;
    b = b || {};
    const tipo = String(b.tipo || '').trim().toLowerCase();
    const regla = TIPOS_BLOQUE[tipo];
    if (!regla) return { error: 'Elegí el tipo: biserie, triserie, superserie o superserie antagonista.' };
    const items = await data.q(`SELECT id, bloque, bloque_tipo FROM ${tabla} WHERE dia_id = ? AND cuenta_id = ? ORDER BY orden`,
      [diaId, cuentaId]);
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    if (new Set(ids).size !== ids.length || ids.some(id => !items.find(x => x.id === id)))
      return { error: 'Los ejercicios tienen que ser de este día, una vez cada uno. Recargá la página.' };
    if (ids.length < regla.min || ids.length > regla.max)
      return { error: regla.min === regla.max
        ? `Una ${regla.nombre.toLowerCase()} lleva ${regla.min} ejercicios.`
        : `Una ${regla.nombre.toLowerCase()} lleva de ${regla.min} a ${regla.max} ejercicios.` };
    let letra = b.letra ? String(b.letra).trim().toUpperCase() : null;
    if (letra && !BLOQUES.includes(letra)) return { error: 'Ese bloque no existe.' };
    if (!letra) {
      const usadas = new Set(items.filter(x => x.bloque && !ids.includes(x.id)).map(x => x.bloque));
      letra = BLOQUES.find(l => !usadas.has(l));
      if (!letra) return { error: `Un día puede tener hasta ${BLOQUES.length} series especiales.` };
    }
    // Quien tenía esta letra y ya no está en el bloque, queda suelto.
    for (const x of items) {
      if (ids.includes(x.id)) { x.bloque = letra; x.bloque_tipo = tipo; continue; }
      if (x.bloque === letra) x.bloque = null;
    }
    // Un bloque que se quedó con un solo ejercicio (se lo llevaron a este) ya no es serie.
    const cuenta = {};
    items.forEach(x => { if (x.bloque) cuenta[x.bloque] = (cuenta[x.bloque] || 0) + 1; });
    items.forEach(x => { if (x.bloque && cuenta[x.bloque] < 2) x.bloque = null; if (!x.bloque) x.bloque_tipo = null; });
    // Orden nuevo: el bloque entero donde estaba el primero de sus ejercicios.
    const pos = items.findIndex(x => ids.includes(x.id));
    const resto = items.filter(x => !ids.includes(x.id));
    const antes = items.slice(0, pos).filter(x => !ids.includes(x.id)).length;
    const orden = [...resto.slice(0, antes), ...ids.map(id => items.find(x => x.id === id)), ...resto.slice(antes)];
    for (let i = 0; i < orden.length; i++) {
      const x = orden[i];
      await data.run(`UPDATE ${tabla} SET orden = ?, bloque = ?, bloque_tipo = ? WHERE id = ? AND dia_id = ? AND cuenta_id = ?`,
        [i, x.bloque, x.bloque_tipo, x.id, diaId, cuentaId]);
    }
    return { letra };
  },

  // Deshacer una serie especial: sus ejercicios quedan sueltos, en el mismo lugar.
  async deshacerBloque(tipoDia, cuentaId, diaId, letra) {
    const tabla = tipoDia === 'plantilla' ? 'plantilla_items' : 'rutina_items';
    const dia = tipoDia === 'plantilla' ? await data.plantillaDia(cuentaId, diaId) : await data.dia(cuentaId, diaId);
    if (!dia) return false;
    await data.run(`UPDATE ${tabla} SET bloque = NULL, bloque_tipo = NULL WHERE dia_id = ? AND bloque = ? AND cuenta_id = ?`,
      [diaId, String(letra || '').toUpperCase(), cuentaId]);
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
    // Un programa por semanas se copia con su duración y arranca de nuevo hoy.
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio, semanas, arranque) VALUES (?,?,?,?,?,?,?)',
      [nuevaId, cuentaId, destinoClienteId, String(nombre || src.nombre).trim(), hoy(),
       src.semanas || null, src.semanas ? hoy() : null]);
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
        const nuevoItem = uid();
        await data.run(
          `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                     descanso, intensidad, tempo, bloque, bloque_tipo)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [nuevoItem, cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, peso, ...extrasDe(it)]);
        await data.copiarPlan(cuentaId, it.id, nuevoItem);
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
    const f = (await data.q(
      'SELECT COUNT(*) AS n, MAX(orden) AS max FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ?',
      [plantillaId, cuentaId]))[0];
    const n = Number(f.n), orden = f.max == null ? 0 : Number(f.max) + 1;
    const id = uid();
    await data.run(
      'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
      [id, cuentaId, plantillaId, orden, nombre || `Día ${n + 1}`, dia_sugerido || null]);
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
                                    descanso, intensidad, tempo, bloque, bloque_tipo)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, cuentaId, diaId, ejercicio_id, n, series || null, reps || null, nota || null, ...extrasDe(b)]);
    await data.alinearBloque('plantilla_items', cuentaId, id, b.bloque_tipo !== undefined);
    return { id };
  },

  async editarItemPlantilla(cuentaId, id, b) {
    const { series, reps, nota } = b;
    const it = (await data.q('SELECT * FROM plantilla_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!it) return false;
    const tipoPedido = b.bloque_tipo !== undefined;
    // Si pasa a otro bloque sin decir el tipo, toma el del bloque nuevo.
    if (b.bloque !== undefined && (b.bloque || null) !== (it.bloque || null) && !tipoPedido) b = { ...b, bloque_tipo: null };
    await data.run(
      `UPDATE plantilla_items SET series = ?, reps = ?, nota = ?, descanso = ?, intensidad = ?, tempo = ?, bloque = ?, bloque_tipo = ?
        WHERE id = ? AND cuenta_id = ?`,
      [series || null, reps || null, nota || null,
       ...EXTRAS.map(k => (b[k] !== undefined ? b[k] : it[k])), id, cuentaId]);
    await data.alinearBloque('plantilla_items', cuentaId, id, tipoPedido);
    return true;
  },

  async borrarItemPlantilla(cuentaId, id) {
    await data.run('DELETE FROM plan_semanas WHERE item_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM plantilla_items WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
  },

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
    await data.run('INSERT INTO plantillas (id, cuenta_id, nombre, creada, semanas) VALUES (?,?,?,?,?)',
      [id, cuentaId, String(nombre || src.nombre).trim(), hoy(), src.semanas || null]);
    for (const d of src.dias) {
      const diaId = uid();
      await data.run(
        'INSERT INTO plantilla_dias (id, cuenta_id, plantilla_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [diaId, cuentaId, id, d.orden, d.nombre, d.dia_sugerido]);
      for (const it of d.items) {
        const nuevoItem = uid();
        await data.run(
          `INSERT INTO plantilla_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                        descanso, intensidad, tempo, bloque, bloque_tipo)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [nuevoItem, cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, it.peso_sugerido,
           ...extrasDe(it)]);
        await data.copiarPlan(cuentaId, it.id, nuevoItem);
      }
    }
    return data.plantillaCompleta(cuentaId, id);
  },

  // Crear una rutina para un alumno a partir de una plantilla.
  async usarPlantilla(cuentaId, plantillaId, clienteId, nombre) {
    const p = await data.plantillaCompleta(cuentaId, plantillaId);
    if (!p) return null;
    if (!await data.cliente(cuentaId, clienteId)) return null;
    const rutinaId = uid();
    await data.run('INSERT INTO rutinas (id, cuenta_id, cliente_id, nombre, inicio, semanas, arranque) VALUES (?,?,?,?,?,?,?)',
      [rutinaId, cuentaId, clienteId, String(nombre || p.nombre).trim(), hoy(), p.semanas || null, p.semanas ? hoy() : null]);
    for (const d of p.dias) {
      const diaId = uid();
      await data.run(
        'INSERT INTO rutina_dias (id, cuenta_id, rutina_id, orden, nombre, dia_sugerido) VALUES (?,?,?,?,?,?)',
        [diaId, cuentaId, rutinaId, d.orden, d.nombre, d.dia_sugerido]);
      for (const it of d.items) {
        const nuevoItem = uid();
        await data.run(
          `INSERT INTO rutina_items (id, cuenta_id, dia_id, ejercicio_id, orden, series, reps, nota, peso_sugerido,
                                     descanso, intensidad, tempo, bloque, bloque_tipo)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [nuevoItem, cuentaId, diaId, it.ejercicio_id, it.orden, it.series, it.reps, it.nota, it.peso_sugerido,
           ...extrasDe(it)]);
        await data.copiarPlan(cuentaId, it.id, nuevoItem);
      }
    }
    return data.rutinaCompleta(cuentaId, rutinaId);
  },

  async borrarPlantilla(cuentaId, id) {
    const dias = await data.q('SELECT id FROM plantilla_dias WHERE plantilla_id = ? AND cuenta_id = ?', [id, cuentaId]);
    for (const d of dias) {
      await data.run(`DELETE FROM plan_semanas WHERE cuenta_id = ? AND item_id IN
                       (SELECT id FROM plantilla_items WHERE dia_id = ? AND cuenta_id = ?)`, [cuentaId, d.id, cuentaId]);
      await data.run('DELETE FROM plantilla_items WHERE dia_id = ? AND cuenta_id = ?', [d.id, cuentaId]);
    }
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
  // Cada fila es una serie numerada. Si el alumno vuelve a anotar la misma serie del mismo
  // ejercicio en la misma semana, se corrige en vez de duplicarse (y conserva su fecha).
  /* En qué semana y con qué fecha se anota ahora. Casi siempre es la semana en curso y hoy.
     Entre las 00:00 y HORA_CORTE también vale el día anterior, para terminar lo que empezó:
     - si a medianoche cambió la semana, se elige con "semana" (la anterior o la nueva); sin
       elegir, sigue en la anterior si ayer dejó un día con series y sin cerrar.
     - si la semana es la misma, el día de la rutina que hizo ayer sigue con la fecha de ayer.
     Lo pasado está cerrado: las semanas anteriores y los días de esta que terminó en otra fecha.
     Con el permiso del profe (clientes.editar_pasado) se puede completar: queda con la fecha en
     que entrenó ese día o, si no hay nada anotado, con la que elige el alumno ("fecha").
     Devuelve { semana, fecha, inicio, tardia? }, o { error } si ahí no se puede anotar:
     'cerrada' (la semana), 'terminado' (el día) o 'fecha' (falta decir qué día lo hizo). */
  async jornada(cliente, rutina, { semana = null, dia = null, fecha = null } = {}) {
    const k = relojDe(cliente, rutina), h = hoy();
    const nueva = { semana: k.en_curso, fecha: h, inicio: k.inicio };
    const anterior = data.jornadaAnterior(k, h);
    let j;
    if (!anterior || anterior.semana === nueva.semana) {
      if (semana !== null && semana !== nueva.semana) j = null;
      else j = anterior && dia && await data.entrenoEl(cliente, dia, anterior.fecha) ? anterior : nueva;
    } else if (semana !== null) j = [anterior, nueva].find(x => x.semana === semana) || null;
    else j = await data.quedoSinCerrar(cliente, rutina, anterior) ? anterior : nueva;

    const permiso = !!cliente.editar_pasado;
    if (j) {
      const cerro = dia ? await data.cierreDelDia(cliente, dia, j) : null;
      if (!cerro || cerro >= j.fecha) return j;
      return permiso ? { ...j, fecha: cerro, tardia: 1 } : { error: 'terminado', fecha: cerro };
    }
    if (!permiso || !rutina || !esFecha(k.inicio) || semana >= k.en_curso) return { error: 'cerrada' };
    const pasada = { semana, inicio: k.inicio, tardia: 1 };
    const ya = dia ? await data.cierreDelDia(cliente, dia, pasada) || await data.fechaAnotada(cliente, dia, pasada) : null;
    if (ya) return { ...pasada, fecha: ya };
    const desde = inicioDeSemana(k.inicio, semana);
    return esFecha(fecha) && fecha >= desde && fecha <= sumarDias(desde, 6) ? { ...pasada, fecha } : { error: 'fecha' };
  },
  // Cuándo terminó un día de la rutina en una semana, y desde cuándo tiene series anotadas.
  cierreDelDia: async (cliente, diaId, { semana, inicio }) => (await data.q(
    'SELECT MAX(fecha) AS f FROM sesiones WHERE cliente_id = ? AND cuenta_id = ? AND dia_id = ? AND semana = ? AND fecha >= ?',
    [cliente.id, cliente.cuenta_id, diaId, semana, desdeCiclo(inicio)]))[0].f || null,
  fechaAnotada: async (cliente, diaId, { semana, inicio }) => (await data.q(
    'SELECT MIN(fecha) AS f FROM series_log WHERE cliente_id = ? AND cuenta_id = ? AND dia_id = ? AND semana = ? AND fecha >= ?',
    [cliente.id, cliente.cuenta_id, diaId, semana, desdeCiclo(inicio)]))[0].f || null,
  // La de ayer, si todavía se puede terminar. Si el ciclo arrancó hoy, no hay.
  jornadaAnterior(k, h) {
    const ayer = sumarDias(h, -1);
    if (horaActual() >= HORA_CORTE || !esFecha(k.inicio) || k.inicio > ayer) return null;
    return { semana: semanaDe(k.inicio, ayer), fecha: ayer, inicio: k.inicio };
  },
  entrenoEl: async (cliente, diaId, fecha) => (await data.q(
    `SELECT 1 FROM series_log WHERE cliente_id = ? AND cuenta_id = ? AND dia_id = ? AND fecha = ?
     UNION SELECT 1 FROM sesiones WHERE cliente_id = ? AND cuenta_id = ? AND dia_id = ? AND fecha = ? LIMIT 1`,
    [cliente.id, cliente.cuenta_id, diaId, fecha, cliente.id, cliente.cuenta_id, diaId, fecha])).length > 0,
  quedoSinCerrar: async (cliente, rutina, j) => !!rutina && (await data.q(
    `SELECT 1 FROM series_log s WHERE s.cliente_id = ? AND s.cuenta_id = ? AND s.rutina_id = ? AND s.fecha = ? AND s.semana = ?
        AND NOT EXISTS (SELECT 1 FROM sesiones x WHERE x.cliente_id = s.cliente_id AND x.dia_id = s.dia_id AND x.fecha = s.fecha)
      LIMIT 1`, [cliente.id, cliente.cuenta_id, rutina.id, j.fecha, j.semana])).length > 0,
  // Lo mismo, a partir del id de la rutina (sin id, el reloj es el del plan).
  async jornadaDe(cliente, rutinaId, opciones) {
    const r = rutinaId ? (await data.q('SELECT * FROM rutinas WHERE id = ? AND cuenta_id = ? AND cliente_id = ?',
      [rutinaId, cliente.cuenta_id, cliente.id]))[0] : null;
    return data.jornada(cliente, r || null, opciones);
  },

  async registrarSerie(cliente, { item_id, ejercicio_id, numero, kg, reps, rir, semana = null, fecha = null }) {
    rir = RIRS.includes(rir) ? rir : null;
    let rutina_id = null, dia_id = null, ejId = ejercicio_id, pedidas = null, j;
    if (item_id) {
      const it = (await data.q(
        `SELECT i.id, i.ejercicio_id, i.series, d.id AS dia_id, d.rutina_id
           FROM rutina_items i JOIN rutina_dias d ON d.id = i.dia_id
          WHERE i.id = ? AND i.cuenta_id = ?`, [item_id, cliente.cuenta_id]))[0];
      if (!it) return null;
      rutina_id = it.rutina_id; dia_id = it.dia_id; ejId = it.ejercicio_id;
      j = await data.jornadaDe(cliente, rutina_id, { semana, dia: dia_id, fecha });
      if (j.error) return j;
      // Tope: las series que pidió el profe para esa semana (o las de la rutina).
      const p = (await data.q('SELECT series FROM plan_semanas WHERE cuenta_id = ? AND item_id = ? AND semana = ?',
        [cliente.cuenta_id, item_id, j.semana]))[0];
      pedidas = cuantasSeries(p && p.series ? p.series : it.series);
    } else {
      const ej = (await data.q('SELECT id FROM ejercicios WHERE id = ? AND cuenta_id = ?',
        [ejercicio_id, cliente.cuenta_id]))[0];
      if (!ej) return null;
      j = await data.jornadaDe(cliente, null, { semana, fecha });
      if (j.error) return j;
    }

    // Las de un ejercicio de la rutina se buscan en toda la semana; las sueltas, en el día.
    const [donde, args] = item_id
      ? ['item_id = ? AND semana = ? AND fecha >= ?', [item_id, j.semana, desdeCiclo(j.inicio)]]
      : ['ejercicio_id = ? AND fecha = ?', [ejId, j.fecha]];
    let n = numero;
    if (n == null) {                       // sin número: va después de la última
      const previas = await data.q(`SELECT MAX(numero) AS m, COUNT(*) AS n FROM series_log WHERE cliente_id = ? AND ${donde}`,
        [cliente.id, ...args]);
      n = Math.max(Number(previas[0].m || 0), Number(previas[0].n)) + 1;
    }

    const ya = (await data.q(
      `SELECT id FROM series_log WHERE cliente_id = ? AND numero = ? AND ${donde} ORDER BY fecha DESC LIMIT 1`,
      [cliente.id, n, ...args]))[0];

    // Más series que las pedidas no: se puede corregir una que ya estaba, no sumar otra.
    if (pedidas !== null && n > pedidas && !ya) return { tope: pedidas };
    if (ya) {
      await data.run('UPDATE series_log SET kg = ?, reps = ?, rir = ?, creado = ?, tardia = COALESCE(?, tardia) WHERE id = ?',
        [Number(kg), Number(reps), rir, ahora(), j.tardia, ya.id]);
      return { id: ya.id, numero: n };
    }
    const id = uid();
    try {
      await data.run(
        `INSERT INTO series_log (id, cuenta_id, cliente_id, ejercicio_id, fecha, kg, reps,
                                 rutina_id, dia_id, item_id, semana, numero, creado, rir, tardia)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, cliente.cuenta_id, cliente.id, ejId, j.fecha, Number(kg), Number(reps),
         rutina_id, dia_id, item_id || null, j.semana, n, ahora(), rir, j.tardia]);
    } catch (e) {
      // Dos toques seguidos en "Guardar": el segundo llega antes de que exista la fila
      // y choca con el índice único. Esa serie ya está: se corrige en vez de duplicarse.
      if (!item_id || !/UNIQUE/i.test(String(e.message))) throw e;
      const otra = (await data.q(
        'SELECT id FROM series_log WHERE cliente_id = ? AND fecha = ? AND item_id = ? AND numero = ?',
        [cliente.id, j.fecha, item_id, n]))[0];
      if (!otra) throw e;
      await data.run('UPDATE series_log SET kg = ?, reps = ?, rir = ?, creado = ?, semana = ?, tardia = COALESCE(?, tardia) WHERE id = ?',
        [Number(kg), Number(reps), rir, ahora(), j.semana, j.tardia, otra.id]);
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
  async guardarObservacion(cliente, { item_id, ejercicio_id, texto, semana = null, fecha = null }) {
    let ejId = ejercicio_id, rutinaId = null, diaId = null;
    if (item_id) {
      const it = (await data.q(
        `SELECT i.ejercicio_id, i.dia_id, d.rutina_id FROM rutina_items i JOIN rutina_dias d ON d.id = i.dia_id
          WHERE i.id = ? AND i.cuenta_id = ?`, [item_id, cliente.cuenta_id]))[0];
      if (!it) return null;
      ejId = it.ejercicio_id; rutinaId = it.rutina_id; diaId = it.dia_id;
    }
    const j = await data.jornadaDe(cliente, rutinaId, { semana, dia: diaId, fecha });
    if (j.error) return j;
    const limpio = String(texto || '').trim().slice(0, 500);
    const ya = (await data.q(
      'SELECT id FROM observaciones WHERE cliente_id = ? AND fecha = ? AND item_id IS ?',
      [cliente.id, j.fecha, item_id || null]))[0] ||
      // Completando lo pasado, corrige la que haya dejado esa semana aunque sea de otra fecha.
      (j.tardia && item_id ? (await data.q(`SELECT id FROM observaciones WHERE cliente_id = ? AND item_id = ? AND semana = ?
         AND fecha >= ? ORDER BY fecha DESC LIMIT 1`, [cliente.id, item_id, j.semana, desdeCiclo(j.inicio)]))[0] : null);
    if (!limpio) {
      if (ya) await data.run('DELETE FROM observaciones WHERE id = ?', [ya.id]);
      return { ok: true, texto: '' };
    }
    if (ya) await data.run('UPDATE observaciones SET texto = ?, creado = ? WHERE id = ?',
      [limpio, ahora(), ya.id]);
    else await data.run(
      `INSERT INTO observaciones (id, cuenta_id, cliente_id, item_id, ejercicio_id, fecha, semana, texto, creado)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [uid(), cliente.cuenta_id, cliente.id, item_id || null, ejId, j.fecha,
       j.semana, limpio, ahora()]);
    return { ok: true, texto: limpio };
  },

  observacionesDeLaSemana: (cuentaId, clienteId, semana, desde) =>
    data.q('SELECT * FROM observaciones WHERE cuenta_id = ? AND cliente_id = ? AND semana = ? AND fecha >= ?',
      [cuentaId, clienteId, semana, desdeCiclo(desde)]),

  /* --- entrenamiento terminado: el alumno cierra el día y cuenta cómo le fue --- */
  // Uno por día de rutina y fecha: si lo vuelve a cerrar, se corrige.
  // Lo que no viene en el pedido (por ejemplo, solo la sensación del día) queda como estaba.
  async terminarSesion(cliente, { dia_id, esfuerzo, nota, duracion, sensacion, semana = null, fecha = null }) {
    const d = (await data.q(
      `SELECT d.id, d.rutina_id FROM rutina_dias d JOIN rutinas r ON r.id = d.rutina_id AND r.cuenta_id = d.cuenta_id
        WHERE d.id = ? AND d.cuenta_id = ? AND r.cliente_id = ?`, [dia_id, cliente.cuenta_id, cliente.id]))[0];
    if (!d) return null;
    const j = await data.jornadaDe(cliente, d.rutina_id, { semana, dia: d.id, fecha });
    if (j.error) return j;
    const ya = (await data.q('SELECT id FROM sesiones WHERE cliente_id = ? AND dia_id = ? AND fecha = ?',
      [cliente.id, d.id, j.fecha]))[0];
    const v = { esfuerzo, nota, duracion, sensacion };
    if (ya) {
      const campos = Object.keys(v).filter(k => v[k] !== undefined);
      await data.run(`UPDATE sesiones SET ${campos.map(k => k + ' = ?').join(', ')}${campos.length ? ', ' : ''}creado = ?, tardia = COALESCE(?, tardia) WHERE id = ?`,
        [...campos.map(k => v[k]), ahora(), j.tardia, ya.id]);
    } else await data.run(
      `INSERT INTO sesiones (id, cuenta_id, cliente_id, rutina_id, dia_id, fecha, semana, esfuerzo, nota, duracion, creado, sensacion, tardia)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [uid(), cliente.cuenta_id, cliente.id, d.rutina_id, d.id, j.fecha, j.semana,
       esfuerzo ?? null, nota ?? null, duracion ?? null, ahora(), sensacion ?? null, j.tardia]);
    return { ok: true };
  },

  sesionesDeLaSemana: (cuentaId, clienteId, semana, desde) =>
    data.q('SELECT * FROM sesiones WHERE cuenta_id = ? AND cliente_id = ? AND semana = ? AND fecha >= ?',
      [cuentaId, clienteId, semana, desdeCiclo(desde)]),

  // Cómo viene cada semana del reloj, para la fila de semanas del alumno: cuántos días de la
  // rutina terminó (hechos de dias) y si anotó algo aunque no haya cerrado el día.
  async resumenSemanas(cuentaId, clienteId, rutina, desde, total) {
    const dias = rutina.dias.filter(d => d.items.length).map(d => d.id);
    const args = [cuentaId, clienteId, rutina.id, desdeCiclo(desde)];
    const ses = await data.q(`SELECT DISTINCT semana, dia_id FROM sesiones
      WHERE cuenta_id = ? AND cliente_id = ? AND rutina_id = ? AND fecha >= ?`, args);
    const conSeries = new Set((await data.q(`SELECT DISTINCT semana FROM series_log
      WHERE cuenta_id = ? AND cliente_id = ? AND rutina_id = ? AND fecha >= ?`, args)).map(x => Number(x.semana)));
    return Array.from({ length: total }, (_, i) => {
      const hechos = ses.filter(x => Number(x.semana) === i + 1 && dias.includes(x.dia_id)).length;
      return { semana: i + 1, hechos, dias: dias.length, algo: hechos > 0 || conSeries.has(i + 1) };
    });
  },

  // Para el entrenador: los últimos entrenamientos terminados, con el nombre del día.
  sesionesDe: (cuentaId, clienteId) =>
    data.q(`SELECT s.*, d.nombre AS dia FROM sesiones s
              LEFT JOIN rutina_dias d ON d.id = s.dia_id AND d.cuenta_id = s.cuenta_id
             WHERE s.cuenta_id = ? AND s.cliente_id = ? ORDER BY s.fecha DESC, s.creado DESC LIMIT 30`,
      [cuentaId, clienteId]),

  /* --- indicaciones del entrenador --- */
  // Vale la última. Si el entrenador la sacó, el alumno no ve ninguna (no reaparece la anterior).
  indicacionActiva: async (cuentaId, clienteId) => {
    const i = (await data.q('SELECT * FROM indicaciones WHERE cuenta_id = ? AND cliente_id = ? ORDER BY creado DESC LIMIT 1',
      [cuentaId, clienteId]))[0];
    return i && !i.quitada ? i : undefined;
  },

  async quitarIndicacion(cuentaId, id) {
    const i = (await data.q('SELECT id FROM indicaciones WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0];
    if (!i) return false;
    await data.run('UPDATE indicaciones SET quitada = ? WHERE id = ? AND cuenta_id = ?', [ahora(), id, cuentaId]);
    return true;
  },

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

  // Solo donde todavía se puede anotar: lo pasado no se borra sin permiso del profe.
  async borrarSerie(cliente, id) {
    const x = (await data.q('SELECT * FROM series_log WHERE id = ? AND cliente_id = ? AND cuenta_id = ?',
      [id, cliente.id, cliente.cuenta_id]))[0];
    if (!x) return { ok: true };
    if (x.fecha !== hoy()) {
      const j = await data.jornadaDe(cliente, x.rutina_id, { semana: Number(x.semana || 1), dia: x.dia_id, fecha: x.fecha });
      if (j.error) return j;
      if (x.fecha < desdeCiclo(j.inicio)) return { error: 'cerrada' };
    }
    await data.run('DELETE FROM series_log WHERE id = ? AND cliente_id = ? AND cuenta_id = ?', [id, cliente.id, cliente.cuenta_id]);
    return { ok: true };
  },

  seriesDeHoy: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM series_log WHERE cuenta_id = ? AND cliente_id = ? AND fecha = ?
             ORDER BY creado`, [cuentaId, clienteId, hoy()]),

  // Registros agrupados: semana -> fecha -> día de rutina -> ejercicio.
  // Se traen las 400 series más nuevas, pero se muestran en el orden en que se hicieron:
  // la semana más nueva primero y, adentro, los días por fecha, los ejercicios en el
  // orden de la rutina y las series de la 1 en adelante (antes salían al revés).
  async registrosDe(cuentaId, clienteId) {
    const filas = ordenarSeries(await data.q(
      `SELECT s.*, e.nombre AS ejercicio, d.nombre AS dia_nombre, r.nombre AS rutina_nombre, i.orden AS item_orden
         FROM series_log s
         JOIN ejercicios e ON e.id = s.ejercicio_id
         LEFT JOIN rutina_dias d ON d.id = s.dia_id
         LEFT JOIN rutinas r ON r.id = s.rutina_id
         LEFT JOIN rutina_items i ON i.id = s.item_id
        WHERE s.cuenta_id = ? AND s.cliente_id = ?
        ORDER BY s.fecha DESC, s.creado DESC LIMIT 400`, [cuentaId, clienteId]));

    const semanas = new Map();
    for (const f of filas) {
      const sem = f.semana || 1;
      if (!semanas.has(sem)) semanas.set(sem, new Map());
      const dias = semanas.get(sem);
      const clave = f.fecha + '|' + (f.dia_nombre || 'Sin día') + '|' + (f.rutina_nombre || '');
      if (!dias.has(clave)) dias.set(clave, { fecha: f.fecha, dia: f.dia_nombre, rutina: f.rutina_nombre, ejercicios: new Map() });
      const ejs = dias.get(clave).ejercicios;
      if (!ejs.has(f.ejercicio)) ejs.set(f.ejercicio, []);
      ejs.get(f.ejercicio).push({ id: f.id, kg: f.kg, reps: f.reps, rir: f.rir || null, creado: f.creado, tardia: f.tardia || null });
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
    const series = ordenarSeries(await data.q(
      `SELECT s.*, e.nombre AS ejercicio, d.nombre AS dia_nombre, r.nombre AS rutina_nombre, i.orden AS item_orden
         FROM series_log s
         JOIN ejercicios e ON e.id = s.ejercicio_id
         LEFT JOIN rutina_dias d ON d.id = s.dia_id
         LEFT JOIN rutinas r ON r.id = s.rutina_id
         LEFT JOIN rutina_items i ON i.id = s.item_id
        WHERE s.cuenta_id = ? AND s.cliente_id = ?`, [cuentaId, clienteId]));
    const obs = await data.q(
      'SELECT * FROM observaciones WHERE cuenta_id = ? AND cliente_id = ?', [cuentaId, clienteId]);
    const pesos = await data.q(
      'SELECT fecha, peso FROM seguimiento WHERE cuenta_id = ? AND cliente_id = ? AND peso IS NOT NULL',
      [cuentaId, clienteId]);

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

  // Los últimos pesos (los días que solo midió cintura o cuello no cuentan acá).
  seguimientoDe: (cuentaId, clienteId) =>
    data.q(`SELECT * FROM seguimiento WHERE cuenta_id = ? AND cliente_id = ? AND peso IS NOT NULL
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
      `SELECT s.id, s.cliente_id, s.fecha, s.esfuerzo, s.sensacion, s.nota, s.duracion, c.nombre AS alumno, d.nombre AS dia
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
   SEMANA POR SEMANA: notas del entrenador y "la última vez" del alumno
------------------------------------------------------------------- */
// Primer día de una semana del ciclo (la 1 arranca el día del inicio del plan).
const inicioDeSemana = (inicio, semana) =>
  esFecha(inicio) ? sumarDias(inicio, (Math.max(1, semana) - 1) * 7) : hoy();

// Cuántas series pidió el profe: "4" -> 4, "3-4" -> 4, texto libre -> 1 (igual que en el frontend).
function cuantasSeries(series) {
  const nums = String(series || '').match(/\d+/g);
  if (!nums) return 1;
  return Math.min(12, Math.max(1, Math.max(...nums.map(Number))));
}

// Pone en cada ejercicio las series y reps de la semana (si el entrenador las cambió para esa
// semana). Lo de la rutina queda en series_base / reps_base.
function aplicarSemana(rutina, plan) {
  for (const d of rutina.dias) for (const it of d.items) {
    it.series_base = it.series; it.reps_base = it.reps;
    const p = plan.find(x => x.item_id === it.id);
    it.cambia_semana = !!p;
    if (p && p.series) it.series = p.series;
    if (p && p.reps) it.reps = p.reps;
  }
  return rutina;
}

Object.assign(data, {
  // Las notas que dejó el entrenador para una semana de una rutina.
  // ciclo = el arranque del plan: si el plan se renueva con la misma rutina, la
  // semana 1 nueva no hereda las notas de la semana 1 anterior.
  notasDeLaSemana: (cuentaId, clienteId, rutinaId, semana, ciclo) =>
    data.q(`SELECT n.item_id, n.texto, n.creado FROM notas_semana n
              JOIN rutina_items i ON i.id = n.item_id AND i.cuenta_id = n.cuenta_id
              JOIN rutina_dias d ON d.id = i.dia_id
             WHERE n.cuenta_id = ? AND n.cliente_id = ? AND d.rutina_id = ? AND n.semana = ?
               AND (? IS NULL OR n.ciclo = ?)
             ORDER BY n.creado`, [cuentaId, clienteId, rutinaId, semana, ciclo || null, ciclo || null]),

  async guardarNotaSemana(cuentaId, itemId, semana, texto) {
    const it = (await data.q(
      `SELECT i.id, r.cliente_id, c.inicio, r.semanas, r.arranque FROM rutina_items i
         JOIN rutina_dias d ON d.id = i.dia_id JOIN rutinas r ON r.id = d.rutina_id
         JOIN clientes c ON c.id = r.cliente_id AND c.cuenta_id = r.cuenta_id
        WHERE i.id = ? AND i.cuenta_id = ? AND c.activo = 1`, [itemId, cuentaId]))[0];
    if (!it) return null;
    const ciclo = relojDe({ inicio: it.inicio }, it).ciclo;
    const limpio = String(texto || '').trim().slice(0, 500);
    const ya = (await data.q(
      'SELECT id FROM notas_semana WHERE cliente_id = ? AND item_id = ? AND ciclo = ? AND semana = ?',
      [it.cliente_id, itemId, ciclo, semana]))[0];
    if (!limpio) {
      if (ya) await data.run('DELETE FROM notas_semana WHERE id = ?', [ya.id]);
      return { ok: true, texto: '' };
    }
    if (ya) await data.run('UPDATE notas_semana SET texto = ?, creado = ? WHERE id = ?', [limpio, ahora(), ya.id]);
    else await data.run(
      `INSERT INTO notas_semana (id, cuenta_id, cliente_id, item_id, ciclo, semana, texto, creado)
       VALUES (?,?,?,?,?,?,?,?)`, [uid(), cuentaId, it.cliente_id, itemId, ciclo, semana, limpio, ahora()]);
    return { ok: true, texto: limpio };
  },

  /* Lo que el alumno hizo la última vez en cada ejercicio, antes de la semana que mira.
     Primero se busca el mismo ejercicio de la rutina; si es una rutina nueva (al renovar
     cambian los ítems), el mismo ejercicio del banco. Mira hasta 4 meses para atrás. */
  async ultimaVez(cuentaId, clienteId, items, antesDe) {
    if (!items.length) return {};
    const filas = await data.q(
      `SELECT item_id, ejercicio_id, fecha, semana, numero, kg, reps, rir, creado FROM series_log
        WHERE cuenta_id = ? AND cliente_id = ? AND fecha < ? AND fecha >= ?
        ORDER BY fecha DESC, numero, creado`,
      [cuentaId, clienteId, antesDe, sumarDias(antesDe, -120)]);
    const r = {};
    for (const it of items) {
      let base = filas.find(f => f.item_id === it.id);
      if (!base) base = filas.find(f => f.ejercicio_id === it.ejercicio_id);
      if (!base) continue;
      const mismas = filas.filter(f => f.fecha === base.fecha &&
        (base.item_id ? f.item_id === base.item_id : f.ejercicio_id === base.ejercicio_id && !f.item_id));
      r[it.id] = { fecha: base.fecha, semana: base.semana || null,
                   series: mismas.map((f, i) => ({ numero: f.numero || i + 1, kg: f.kg, reps: f.reps, rir: f.rir || null })) };
    }
    return r;
  },

  // Vista del entrenador: una semana de una rutina, con lo anotado y sus notas.
  // Series y reps semana por semana de los ejercicios de una rutina (de una semana o de todas).
  async planDe(cuentaId, rutina, semana) {
    const ids = rutina.dias.flatMap(d => d.items.map(i => i.id));
    if (!ids.length) return [];
    return data.q(`SELECT item_id, semana, series, reps FROM plan_semanas
                    WHERE cuenta_id = ? AND item_id IN (${ids.map(() => '?').join(',')})${semana ? ' AND semana = ?' : ''}
                    ORDER BY semana`, [cuentaId, ...ids, ...(semana ? [semana] : [])]);
  },

  // Indicaciones del entrenador para la semana entera (dia_id '') y para cada día.
  notasDia: (cuentaId, rutinaId, semana, ciclo) =>
    data.q(`SELECT dia_id, semana, texto, creado FROM notas_dia
             WHERE cuenta_id = ? AND rutina_id = ? AND (? IS NULL OR semana = ?) AND (? IS NULL OR ciclo = ?)
             ORDER BY semana, creado`, [cuentaId, rutinaId, semana || null, semana || null, ciclo || null, ciclo || null]),

  async guardarNotaDia(cuentaId, c, r, diaId, semana, texto) {
    if (diaId && !(await data.q('SELECT id FROM rutina_dias WHERE id = ? AND rutina_id = ? AND cuenta_id = ?',
      [diaId, r.id, cuentaId]))[0]) return null;
    const ciclo = relojDe(c, r).ciclo;
    const limpio = String(texto || '').trim().slice(0, 1000);
    const ya = (await data.q('SELECT id FROM notas_dia WHERE rutina_id = ? AND dia_id = ? AND ciclo = ? AND semana = ?',
      [r.id, diaId, ciclo, semana]))[0];
    if (!limpio) {
      if (ya) await data.run('DELETE FROM notas_dia WHERE id = ?', [ya.id]);
      return { ok: true, texto: '' };
    }
    if (ya) await data.run('UPDATE notas_dia SET texto = ?, creado = ? WHERE id = ?', [limpio, ahora(), ya.id]);
    else await data.run(
      `INSERT INTO notas_dia (id, cuenta_id, cliente_id, rutina_id, dia_id, ciclo, semana, texto, creado)
       VALUES (?,?,?,?,?,?,?,?,?)`, [uid(), cuentaId, c.id, r.id, diaId, ciclo, semana, limpio, ahora()]);
    return { ok: true, texto: limpio };
  },

  // Series y reps de una semana (vacío = vuelve a lo de la rutina) y el objetivo, que es la nota de la semana.
  async guardarPlanSemana(cuentaId, itemId, semana, b) {
    const it = (await data.q(
      `SELECT i.id FROM rutina_items i JOIN rutina_dias d ON d.id = i.dia_id JOIN rutinas r ON r.id = d.rutina_id
         JOIN clientes c ON c.id = r.cliente_id AND c.cuenta_id = r.cuenta_id
        WHERE i.id = ? AND i.cuenta_id = ? AND c.activo = 1`, [itemId, cuentaId]))[0];
    if (!it) return null;
    const r = { ok: true };
    if (b.series !== undefined || b.reps !== undefined) {
      const ya = (await data.q('SELECT * FROM plan_semanas WHERE item_id = ? AND semana = ? AND cuenta_id = ?',
        [itemId, semana, cuentaId]))[0];
      const series = b.series !== undefined ? textoLimpio(b.series, 10) || null : (ya ? ya.series : null);
      const reps = b.reps !== undefined ? textoLimpio(b.reps, 15) || null : (ya ? ya.reps : null);
      if (!series && !reps) { if (ya) await data.run('DELETE FROM plan_semanas WHERE id = ?', [ya.id]); }
      else if (ya) await data.run('UPDATE plan_semanas SET series = ?, reps = ?, creado = ? WHERE id = ?',
        [series, reps, ahora(), ya.id]);
      else await data.run('INSERT INTO plan_semanas (id, cuenta_id, item_id, semana, series, reps, creado) VALUES (?,?,?,?,?,?,?)',
        [uid(), cuentaId, itemId, semana, series, reps, ahora()]);
      Object.assign(r, { series, reps });
    }
    if (b.objetivo !== undefined) r.objetivo = (await data.guardarNotaSemana(cuentaId, itemId, semana, b.objetivo)).texto;
    return r;
  },

  // Copia series y reps de la semana "de" a la semana "a" (pisa lo que había en "a").
  async copiarSemana(cuentaId, rutinaId, de, a) {
    const rutina = await data.rutinaCompleta(cuentaId, rutinaId);
    const filas = await data.planDe(cuentaId, rutina, de);
    const ids = rutina.dias.flatMap(d => d.items.map(i => i.id));
    for (const id of ids)
      await data.run('DELETE FROM plan_semanas WHERE item_id = ? AND semana = ? AND cuenta_id = ?', [id, a, cuentaId]);
    for (const f of filas)
      await data.run('INSERT INTO plan_semanas (id, cuenta_id, item_id, semana, series, reps, creado) VALUES (?,?,?,?,?,?,?)',
        [uid(), cuentaId, f.item_id, a, f.series, f.reps, ahora()]);
    return { ok: true, copiados: filas.length };
  },

  // Todas las semanas de una rutina de un vistazo (para el entrenador).
  async planGeneral(cuentaId, c, r) {
    const rutina = await data.rutinaCompleta(cuentaId, r.id);
    const k = relojDe(c, r);
    const rutinas = await data.rutinasDe(cuentaId, c.id);
    const actual = rutinas[0] && rutinas[0].id === r.id;
    const ciclo = actual || k.programa ? k.ciclo : null;
    const ultima = (await data.q('SELECT MAX(semana) AS s FROM series_log WHERE cuenta_id = ? AND rutina_id = ?',
      [cuentaId, r.id]))[0];
    return {
      rutina, programa: k.programa, semanas_totales: Math.min(52, Math.max(actual || k.programa ? k.total : 4, Number(ultima.s || 0))),
      semana_en_curso: actual || k.programa ? k.en_curso : null,
      plan: await data.planDe(cuentaId, rutina),
      objetivos: await data.q(
        `SELECT n.item_id, n.semana, n.texto FROM notas_semana n
           JOIN rutina_items i ON i.id = n.item_id AND i.cuenta_id = n.cuenta_id JOIN rutina_dias d ON d.id = i.dia_id
          WHERE n.cuenta_id = ? AND d.rutina_id = ? AND (? IS NULL OR n.ciclo = ?)`, [cuentaId, r.id, ciclo, ciclo]),
      indicaciones: await data.notasDia(cuentaId, r.id, null, ciclo)
    };
  },

  async semanaDeRutina(cuentaId, c, rutinaId, pedida) {
    const rutinas = await data.rutinasDe(cuentaId, c.id);
    const elegida = rutinaId ? rutinas.find(r => r.id === rutinaId) : rutinas[0];
    if (!elegida) return null;
    const actual = rutinas[0] && rutinas[0].id === elegida.id;
    const rutina = await data.rutinaCompleta(cuentaId, elegida.id);
    const k = relojDe(c, elegida);
    // La actual y los programas por semanas tienen fecha: se sabe qué semana va.
    const conReloj = actual || k.programa;
    const enCurso = k.en_curso;
    const items = rutina.dias.flatMap(d => d.items);
    const desde = conReloj ? desdeCiclo(k.inicio) : '0000-01-01';
    const conDatos = (await data.q(
      'SELECT DISTINCT semana FROM series_log WHERE cuenta_id = ? AND cliente_id = ? AND rutina_id = ? AND fecha >= ?',
      [cuentaId, c.id, elegida.id, desde])).map(f => Number(f.semana || 1)).sort((a, b) => a - b);
    const total = Math.min(52, Math.max(conReloj ? k.total : 4, conDatos.length ? conDatos[conDatos.length - 1] : 0));
    const semana = pedida == null
      ? (conReloj ? Math.min(enCurso, total) : (conDatos[conDatos.length - 1] || 1))
      : Math.max(1, Math.min(total, pedida));
    aplicarSemana(rutina, await data.planDe(cuentaId, rutina, semana));
    return {
      rutinas: rutinas.map(r => ({ id: r.id, nombre: r.nombre, inicio: r.inicio, semanas: r.semanas || null })),
      edicion_pasada: c.editar_pasado || null,
      rutina, actual, semana, semana_en_curso: conReloj ? enCurso : null, semanas_totales: total,
      semanas_con_datos: conDatos,
      programa: k.programa ? { semanas: k.total, arranque: k.inicio, terminado: k.terminado } : null,
      inicio_semana: conReloj ? inicioDeSemana(k.inicio, semana) : null,
      indicaciones: await data.notasDia(cuentaId, elegida.id, semana, conReloj ? k.ciclo : null),
      series: await data.q(
        `SELECT * FROM series_log WHERE cuenta_id = ? AND cliente_id = ? AND rutina_id = ? AND semana = ? AND fecha >= ?
          ORDER BY fecha, numero`, [cuentaId, c.id, elegida.id, semana, desde]),
      observaciones: await data.q(
        `SELECT o.* FROM observaciones o JOIN rutina_items i ON i.id = o.item_id
           JOIN rutina_dias d ON d.id = i.dia_id
          WHERE o.cuenta_id = ? AND o.cliente_id = ? AND d.rutina_id = ? AND o.semana = ? AND o.fecha >= ?
          ORDER BY o.fecha`, [cuentaId, c.id, elegida.id, semana, desde]),
      sesiones: await data.q(
        `SELECT * FROM sesiones WHERE cuenta_id = ? AND cliente_id = ? AND rutina_id = ? AND semana = ? AND fecha >= ?`,
        [cuentaId, c.id, elegida.id, semana, desde]),
      // De la rutina actual (o de un programa), solo las notas de su ciclo; de una vieja, todas las que tenga.
      notas: await data.notasDeLaSemana(cuentaId, c.id, elegida.id, semana, conReloj ? k.ciclo : null),
      ultima_vez: conReloj ? await data.ultimaVez(cuentaId, c.id, items, inicioDeSemana(k.inicio, semana)) : {}
    };
  }
});

/* ------------------------------------------------------------------
   REGISTRO CORPORAL: peso, cintura y cuello, uno por día
   Usa la tabla "seguimiento" de siempre (el peso del día que ya cargaban
   los alumnos), con dos medidas más.
------------------------------------------------------------------- */
const RANGO_CORPORAL = { peso: [30, 300, 'El peso', 'kg'], cintura: [40, 200, 'La cintura', 'cm'],
                         cuello: [20, 70, 'El cuello', 'cm'] };

// Devuelve { error } o { valores: { peso, cintura, cuello, nota } } con un decimal.
function revisarRegistro(b) {
  b = b || {};
  const valores = {};
  for (const [k, [min, max, nombre, unidad]] of Object.entries(RANGO_CORPORAL)) {
    const v = b[k];
    if (v === '' || v === null || v === undefined) { valores[k] = null; continue; }
    const n = numeroEn(decimal(String(v)), min, max);
    if (n === null) return { error: `${nombre} tiene que estar entre ${min} y ${max} ${unidad}.` };
    valores[k] = Math.round(n * 10) / 10;
  }
  if (valores.peso === null && valores.cintura === null && valores.cuello === null)
    return { error: 'Cargá al menos el peso, la cintura o el cuello.' };
  const nota = String(b.nota || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (nota.length > 140) return { error: 'La nota puede tener hasta 140 caracteres.' };
  valores.nota = nota || null;
  return { valores };
}

// Resumen para la lista del entrenador: último peso, tendencia de la semana y días sin registrar.
// La tendencia es el promedio de los últimos 7 días contra el de los 7 anteriores.
function resumenCorporal(filas, h) {
  const conPeso = filas.filter(f => f.peso != null).sort((a, b) => b.fecha.localeCompare(a.fecha));
  const promedio = (desde, hasta) => {
    const xs = conPeso.filter(f => f.fecha >= desde && f.fecha <= hasta).map(f => Number(f.peso));
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
  };
  const ult7 = promedio(sumarDias(h, -6), h), ant7 = promedio(sumarDias(h, -13), sumarDias(h, -7));
  const ultimo = filas.map(f => f.fecha).filter(f => f <= h).sort().pop() || null;
  return {
    ultimo_peso: conPeso[0] ? Number(conPeso[0].peso) : null,
    fecha_peso: conPeso[0] ? conPeso[0].fecha : null,
    ultimo_registro: ultimo,
    dias_sin_registrar: ultimo ? diasEntre(ultimo, h) : null,
    promedio_7: ult7 === null ? null : Math.round(ult7 * 10) / 10,
    tendencia: ult7 !== null && ant7 !== null ? Math.round((ult7 - ant7) * 10) / 10 : null
  };
}

Object.assign(data, {
  registroDe: (cuentaId, clienteId) =>
    data.q(`SELECT id, fecha, peso, cintura, cuello, nota, origen, semana FROM seguimiento
             WHERE cuenta_id = ? AND cliente_id = ? ORDER BY fecha DESC LIMIT 1500`, [cuentaId, clienteId]),

  // Un registro por día. mezclar = true (cuestionario) solo completa los valores que trae.
  async guardarRegistro(c, fecha, v, origen = 'alumno', mezclar = false) {
    const ya = (await data.q('SELECT * FROM seguimiento WHERE cliente_id = ? AND fecha = ?', [c.id, fecha]))[0];
    const val = k => (mezclar && v[k] == null && ya ? ya[k] : v[k]);
    if (ya) {
      await data.run(
        `UPDATE seguimiento SET peso = ?, cintura = ?, cuello = ?, nota = ?, origen = ?, actualizado = ?
          WHERE id = ?`,
        [val('peso'), val('cintura'), val('cuello'), mezclar ? (ya.nota || v.nota || null) : v.nota,
         mezclar ? (ya.origen || origen) : origen, ahora(), ya.id]);
      return;
    }
    try {
      await data.run(
        `INSERT INTO seguimiento (id, cuenta_id, cliente_id, fecha, peso, cintura, cuello, nota, origen, semana, creado, actualizado)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [uid(), c.cuenta_id, c.id, fecha, v.peso, v.cintura, v.cuello, v.nota || null, origen,
         semanaDe(c.inicio, fecha), ahora(), ahora()]);
    } catch (e) {
      // Dos guardados seguidos del mismo día: el segundo corrige al primero.
      if (!/UNIQUE/i.test(String(e.message))) throw e;
      await data.run(`UPDATE seguimiento SET peso = ?, cintura = ?, cuello = ?, nota = ?, actualizado = ?
                       WHERE cliente_id = ? AND fecha = ?`,
        [v.peso, v.cintura, v.cuello, v.nota || null, ahora(), c.id, fecha]);
    }
  },

  // Fotos de progreso (sin los bytes: esos se piden de a una).
  fotosDe: (cuentaId, clienteId) =>
    data.q(`SELECT id, fecha, pose, tamano, origen, creado FROM fotos
             WHERE cuenta_id = ? AND cliente_id = ? ORDER BY fecha DESC, creado DESC`, [cuentaId, clienteId]),

  async guardarFoto(c, { fecha, pose, tipo, datos, miniatura, origen }) {
    const id = uid();
    await data.run(
      `INSERT INTO fotos (id, cuenta_id, cliente_id, fecha, pose, tipo, tamano, datos, miniatura, origen, creado)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [id, c.cuenta_id, c.id, fecha, pose, tipo, datos.length, new Uint8Array(datos),
       miniatura ? new Uint8Array(miniatura) : null, origen, ahora()]);
    return id;
  },

  foto: async (cuentaId, clienteId, id) =>
    (await data.q('SELECT * FROM fotos WHERE id = ? AND cuenta_id = ? AND cliente_id = ?', [id, cuentaId, clienteId]))[0],

  borrarFoto: (cuentaId, clienteId, id) =>
    data.run('DELETE FROM fotos WHERE id = ? AND cuenta_id = ? AND cliente_id = ?', [id, cuentaId, clienteId]),

  borrarRegistro: (c, fecha) =>
    data.run('DELETE FROM seguimiento WHERE cliente_id = ? AND cuenta_id = ? AND fecha = ?', [c.id, c.cuenta_id, fecha]),

  // Para la lista de alumnos: registro corporal y estado del cuestionario de cada uno.
  async indicadoresAlumnos(cuentaId) {
    const h = hoy();
    const corp = await data.q(
      `SELECT g.cliente_id, g.fecha, g.peso FROM seguimiento g
         JOIN clientes c ON c.id = g.cliente_id AND c.cuenta_id = g.cuenta_id
        WHERE g.cuenta_id = ? AND c.activo = 1 AND g.fecha >= ?`, [cuentaId, sumarDias(h, -400)]);
    const porAlumno = {};
    for (const f of corp) (porAlumno[f.cliente_id] = porAlumno[f.cliente_id] || []).push(f);
    const cues = await data.q('SELECT cliente_id, estado, visto_pt, obligatorio FROM cuestionarios WHERE cuenta_id = ?', [cuentaId]);
    const r = {};
    for (const c of await data.clientes(cuentaId)) {
      const q = cues.find(x => x.cliente_id === c.id);
      r[c.id] = {
        corporal: resumenCorporal(porAlumno[c.id] || [], h),
        cuestionario: q ? { estado: q.estado, nuevo: !q.visto_pt, obligatorio: !!q.obligatorio }
                        : { estado: 'no_enviado', nuevo: false, obligatorio: false }
      };
    }
    return r;
  }
});

/* ------------------------------------------------------------------
   CUESTIONARIO DE INDIVIDUALIZACIÓN
   La plantilla base viene precargada (cuestionario-base.json). Cada alumno
   tiene su copia: editarla no toca la de nadie más ni la base.
   Estados: no_enviado (sin fila), pendiente, en_progreso, completado y
   actualizacion (el entrenador le pidió responder lo nuevo o revisar todo).
------------------------------------------------------------------- */
const SEMILLA_CUESTIONARIO = require('./cuestionario-base.json');
const copia = x => JSON.parse(JSON.stringify(x));
const TIPOS_PREGUNTA = ['texto_corto', 'texto_largo', 'numero', 'si_no', 'opcion_unica', 'hora'];
const LARGO_TEXTO = { texto_corto: 200, texto_largo: 2000 };
const VINCULOS = ['peso', 'cintura', 'cuello'];
const CLAVE_PREGUNTA = /^[a-z0-9_]{1,40}$/;
const sinControl = v => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();

// Revisa y ordena un cuestionario armado en el editor. Devuelve { error } o { secciones, preguntas }.
function revisarCuestionario(b) {
  b = b || {};
  if (!Array.isArray(b.secciones) || !b.secciones.length || b.secciones.length > 12)
    return { error: 'El cuestionario tiene que tener entre 1 y 12 secciones.' };
  const secciones = [];
  for (const s of b.secciones) {
    const key = String((s || {}).key || '');
    if (!CLAVE_PREGUNTA.test(key) || secciones.some(x => x.key === key))
      return { error: 'Hay una sección con un identificador inválido.' };
    const titulo = sinControl(s.titulo);
    if (!titulo) return { error: 'Cada sección necesita un título.' };
    if (titulo.length > 80) return { error: 'El título de una sección puede tener hasta 80 caracteres.' };
    secciones.push({ key, titulo, orden: secciones.length + 1 });
  }
  if (!Array.isArray(b.preguntas) || b.preguntas.length > 100)
    return { error: 'El cuestionario puede tener hasta 100 preguntas.' };
  const preguntas = [], vinculos = new Set();
  for (const p0 of b.preguntas) {
    const p = p0 || {};
    const key = String(p.key || '');
    if (!CLAVE_PREGUNTA.test(key) || preguntas.some(x => x.key === key))
      return { error: 'Hay una pregunta con un identificador inválido o repetido.' };
    if (!secciones.some(s => s.key === p.seccion)) return { error: 'Cada pregunta tiene que estar en una sección.' };
    const texto = sinControl(p.texto);
    if (!texto) return { error: 'Escribí el texto de cada pregunta.' };
    if (texto.length > 300) return { error: 'Una pregunta puede tener hasta 300 caracteres.' };
    if (!TIPOS_PREGUNTA.includes(p.tipo)) return { error: `"${texto.slice(0, 40)}": el tipo de respuesta no es válido.` };
    const q = { key, seccion: p.seccion, texto, tipo: p.tipo, obligatoria: !!p.obligatoria };
    const ayuda = sinControl(p.ayuda);
    if (ayuda.length > 300) return { error: 'La ayuda de una pregunta puede tener hasta 300 caracteres.' };
    if (ayuda) q.ayuda = ayuda;
    if (p.tipo === 'numero') {
      const unidad = sinControl(p.unidad);
      if (unidad.length > 12) return { error: 'La unidad puede tener hasta 12 caracteres.' };
      if (unidad) q.unidad = unidad;
      for (const k of ['min', 'max']) {
        if (p[k] === '' || p[k] == null) continue;
        const n = Number(decimal(String(p[k])));
        if (!isFinite(n)) return { error: `"${texto.slice(0, 40)}": el mínimo y el máximo tienen que ser números.` };
        q[k] = n;
      }
      if (q.min != null && q.max != null && q.min > q.max)
        return { error: `"${texto.slice(0, 40)}": el mínimo no puede ser mayor que el máximo.` };
      const dec = p.decimales == null || p.decimales === '' ? 0 : Number(p.decimales);
      if (!Number.isInteger(dec) || dec < 0 || dec > 3) return { error: 'Los decimales van de 0 a 3.' };
      q.decimales = dec;
      if (p.vincula_registro) {
        if (!VINCULOS.includes(p.vincula_registro)) return { error: 'Ese vínculo con el registro corporal no existe.' };
        if (vinculos.has(p.vincula_registro)) return { error: 'Dos preguntas no pueden cargar la misma medida.' };
        vinculos.add(p.vincula_registro);
        q.vincula_registro = p.vincula_registro;
      }
    }
    if (p.tipo === 'opcion_unica') {
      const ops = (Array.isArray(p.opciones) ? p.opciones : []).map(sinControl).filter(Boolean);
      if (ops.length < 2 || ops.length > 30) return { error: `"${texto.slice(0, 40)}": poné entre 2 y 30 opciones.` };
      if (ops.some(o => o.length > 150)) return { error: 'Cada opción puede tener hasta 150 caracteres.' };
      if (new Set(ops).size !== ops.length) return { error: `"${texto.slice(0, 40)}": hay opciones repetidas.` };
      q.opciones = ops;
    }
    if (p.condicion && p.condicion.pregunta) {
      const valor = sinControl(p.condicion.valor);
      if (!['igual', 'distinto'].includes(p.condicion.operador) || !valor || valor.length > 150)
        return { error: `"${texto.slice(0, 40)}": la condición para mostrarla no es válida.` };
      q.condicion = { pregunta: String(p.condicion.pregunta), operador: p.condicion.operador, valor };
    }
    if (['si_no', 'opcion_unica'].includes(p.tipo) && p.destacar_si) {
      const v = sinControl(p.destacar_si);
      if (v.length > 150) return { error: 'El valor a destacar es muy largo.' };
      if (v) q.destacar_si = v;
    }
    if (['texto_corto', 'texto_largo'].includes(p.tipo) && p.destacar_si_no_vacio_distinto_de != null) {
      const v = sinControl(p.destacar_si_no_vacio_distinto_de);
      if (v.length > 60) return { error: 'El valor a destacar es muy largo.' };
      q.destacar_si_no_vacio_distinto_de = v;
    }
    preguntas.push(q);
  }
  // Las condiciones apuntan a otra pregunta de opciones, sin vueltas en círculo.
  const porKey = new Map(preguntas.map(q => [q.key, q]));
  for (const q of preguntas) {
    if (!q.condicion) continue;
    const ref = porKey.get(q.condicion.pregunta);
    if (!ref || ref.key === q.key || !['si_no', 'opcion_unica'].includes(ref.tipo))
      return { error: `"${q.texto.slice(0, 40)}": la condición tiene que depender de otra pregunta de Sí/No u opciones.` };
    let x = ref, vueltas = 0;
    while (x && x.condicion && vueltas++ < 100) {
      if (x.condicion.pregunta === q.key) return { error: 'Hay preguntas que dependen una de otra en círculo.' };
      x = porKey.get(x.condicion.pregunta);
    }
  }
  // Orden: el de las secciones y, adentro, el que trae la lista.
  const pos = new Map(secciones.map((s, i) => [s.key, i]));
  const enOrden = preguntas.map((q, i) => [q, i]).sort((a, b) => pos.get(a[0].seccion) - pos.get(b[0].seccion) || a[1] - b[1]);
  const cuenta = {};
  return { secciones, preguntas: enOrden.map(([q]) => Object.assign(q, { orden: (cuenta[q.seccion] = (cuenta[q.seccion] || 0) + 1) })) };
}

// Qué preguntas se ven con estas respuestas (las condicionales dependen de otra).
function preguntasVisibles(preguntas, resp) {
  const porKey = new Map(preguntas.map(p => [p.key, p]));
  const memo = {};
  const ver = (p, prof) => {
    if (memo[p.key] !== undefined) return memo[p.key];
    if (!p.condicion) return (memo[p.key] = true);
    const ref = porKey.get(p.condicion.pregunta);
    if (!ref || prof > 50) return (memo[p.key] = true);
    const v = ver(ref, prof + 1) ? resp[ref.key] : null;
    const hay = v != null && String(v) !== '';
    const igual = hay && String(v) === p.condicion.valor;
    return (memo[p.key] = p.condicion.operador === 'distinto' ? hay && !igual : igual);
  };
  return new Set(preguntas.filter(p => ver(p, 0)).map(p => p.key));
}

// Una respuesta: { valor } (null si está vacía) o { error } con el texto para el alumno.
function valorRespuesta(p, v) {
  if (v === null || v === undefined || String(v).trim() === '') return { valor: null };
  if (p.tipo === 'numero') {
    const n = Number(decimal(String(v)));
    const rango = `Revisá este número: tiene que estar entre ${p.min ?? '…'} y ${p.max ?? '…'}${p.unidad ? ' ' + p.unidad : ''}.`;
    if (!isFinite(n)) return { error: 'Escribí solo el número.' };
    if ((p.min != null && n < p.min) || (p.max != null && n > p.max)) return { error: rango };
    const f = Math.pow(10, p.decimales || 0);
    return { valor: Math.round(n * f) / f };
  }
  if (p.tipo === 'si_no') return ['Sí', 'No'].includes(String(v)) ? { valor: String(v) } : { error: 'Elegí Sí o No.' };
  if (p.tipo === 'opcion_unica')
    return (p.opciones || []).includes(String(v)) ? { valor: String(v) } : { error: 'Elegí una de las opciones.' };
  if (p.tipo === 'hora') return esHora(String(v)) ? { valor: String(v) } : { error: 'Poné la hora como 07:30.' };
  const t = sinControl(v), max = LARGO_TEXTO[p.tipo] || 200;
  if (t.length > max) return { error: `Puede tener hasta ${max} caracteres.` };
  return { valor: t };
}

// Revisa todas las respuestas para enviar. Las preguntas ocultas no se guardan.
function revisarRespuestas(c, resp) {
  resp = resp && typeof resp === 'object' ? resp : {};
  const crudas = {};
  for (const p of c.preguntas) if (resp[p.key] != null) crudas[p.key] = resp[p.key];
  const ver = preguntasVisibles(c.preguntas, crudas);
  const respuestas = {}, errores = {};
  for (const p of c.preguntas) {
    if (!ver.has(p.key)) continue;
    const r = valorRespuesta(p, crudas[p.key]);
    if (r.error) errores[p.key] = r.error;
    else if (r.valor === null) { if (p.obligatoria) errores[p.key] = 'Completá esta respuesta para seguir.'; }
    else respuestas[p.key] = r.valor;
  }
  return { respuestas, errores };
}

// Borrador: se guarda lo que haya escrito, sin validar, solo de preguntas que existen.
function limpiarBorrador(preguntas, resp) {
  const r = {};
  if (!resp || typeof resp !== 'object') return r;
  for (const p of preguntas) {
    const v = resp[p.key];
    if (v === null || v === undefined || v === '') continue;
    r[p.key] = sinControl(v).slice(0, LARGO_TEXTO.texto_largo);
  }
  return r;
}

// La "foto" de un envío: cada pregunta con su texto de ese momento y la respuesta.
const fotoDelEnvio = (c, respuestas) => c.preguntas.map(p => ({
  key: p.key, seccion: p.seccion,
  seccion_titulo: (c.secciones.find(s => s.key === p.seccion) || {}).titulo || '',
  texto: p.texto, tipo: p.tipo, unidad: p.unidad || null, opciones: p.opciones || null,
  destacar_si: p.destacar_si || null, destacar_si_no_vacio_distinto_de: p.destacar_si_no_vacio_distinto_de ?? null,
  valor: respuestas[p.key] === undefined ? null : respuestas[p.key]
}));

// Preguntas nuevas o cambiadas desde el último envío (las que el alumno tiene que responder).
function preguntasCambiadas(c, foto) {
  if (!foto) return c.preguntas.map(p => p.key);
  const antes = new Map(foto.map(x => [x.key, x]));
  return c.preguntas.filter(p => {
    const a = antes.get(p.key);
    if (!a) return true;
    if (a.texto !== p.texto || a.tipo !== p.tipo) return true;
    if (p.tipo === 'opcion_unica' && a.valor != null && !(p.opciones || []).includes(a.valor)) return true;
    return false;
  }).map(p => p.key);
}

const leerCuestionario = f => f && Object.assign({}, f, {
  secciones: JSON.parse(f.secciones), preguntas: JSON.parse(f.preguntas),
  borrador: f.borrador ? JSON.parse(f.borrador) : null,
  pendientes: f.pendientes ? JSON.parse(f.pendientes) : null,
  obligatorio: !!f.obligatorio, visto_pt: !!f.visto_pt
});

Object.assign(data, {
  async cuestionarioBase(cuentaId) {
    const f = (await data.q('SELECT * FROM cuestionario_base WHERE cuenta_id = ?', [cuentaId]))[0];
    if (f) return { secciones: JSON.parse(f.secciones), preguntas: JSON.parse(f.preguntas), actualizado: f.actualizado };
    return { secciones: copia(SEMILLA_CUESTIONARIO.secciones), preguntas: copia(SEMILLA_CUESTIONARIO.preguntas), actualizado: null };
  },

  guardarCuestionarioBase: (cuentaId, c) =>
    data.run(`INSERT INTO cuestionario_base (cuenta_id, secciones, preguntas, actualizado) VALUES (?,?,?,?)
              ON CONFLICT(cuenta_id) DO UPDATE SET secciones = excluded.secciones, preguntas = excluded.preguntas,
                                                   actualizado = excluded.actualizado`,
      [cuentaId, JSON.stringify(c.secciones), JSON.stringify(c.preguntas), ahora()]),

  restaurarCuestionarioBase: cuentaId => data.run('DELETE FROM cuestionario_base WHERE cuenta_id = ?', [cuentaId]),

  cuestionarioDe: async (cuentaId, clienteId) => leerCuestionario((await data.q(
    'SELECT * FROM cuestionarios WHERE cuenta_id = ? AND cliente_id = ?', [cuentaId, clienteId]))[0]),

  enviosDe: (cuentaId, clienteId) =>
    data.q(`SELECT id, version, enviado FROM cuestionario_envios WHERE cuenta_id = ? AND cliente_id = ?
             ORDER BY version DESC`, [cuentaId, clienteId]),

  async envio(cuentaId, clienteId, id) {
    const f = (await data.q(
      `SELECT * FROM cuestionario_envios WHERE cuenta_id = ? AND cliente_id = ? AND ${id ? 'id = ?' : '1 = 1'}
        ORDER BY version DESC LIMIT 1`, id ? [cuentaId, clienteId, id] : [cuentaId, clienteId]))[0];
    return f ? Object.assign({}, f, { respuestas: JSON.parse(f.respuestas) }) : null;
  },

  // Le manda el cuestionario a un alumno (copia de la base). Si ya lo tiene sin
  // terminar, solo cambia si es obligatorio. Si ya lo respondió, no hace nada.
  async asignarCuestionario(cuentaId, clienteId, obligatorio) {
    const ya = await data.cuestionarioDe(cuentaId, clienteId);
    if (ya) {
      if (ya.estado !== 'completado')
        await data.run('UPDATE cuestionarios SET obligatorio = ? WHERE id = ?', [obligatorio ? 1 : 0, ya.id]);
      return { ya: true, estado: ya.estado };
    }
    const base = await data.cuestionarioBase(cuentaId);
    try {
      await data.run(
        `INSERT INTO cuestionarios (id, cuenta_id, cliente_id, secciones, preguntas, estado, obligatorio, version, asignado, visto_pt)
         VALUES (?,?,?,?,?,'pendiente',?,0,?,1)`,
        [uid(), cuentaId, clienteId, JSON.stringify(base.secciones), JSON.stringify(base.preguntas),
         obligatorio ? 1 : 0, ahora()]);
    } catch (e) { if (!/UNIQUE/i.test(String(e.message))) throw e; }
    return { ya: false, estado: 'pendiente' };
  },

  async guardarBorrador(c, q, respuestas, paso) {
    const estado = q.estado === 'pendiente' ? 'en_progreso' : q.estado;
    await data.run(`UPDATE cuestionarios SET borrador = ?, paso = ?, estado = ?, empezado = COALESCE(empezado, ?)
                     WHERE id = ?`,
      [JSON.stringify(limpiarBorrador(q.preguntas, respuestas)), paso, estado, ahora(), q.id]);
    return estado;
  },

  async enviarCuestionario(c, q, respuestas) {
    const version = (q.version || 0) + 1, cuando = ahora(), h = hoy();
    await data.enTransaccion(async () => {
      await data.run(
        'INSERT INTO cuestionario_envios (id, cuenta_id, cliente_id, version, enviado, respuestas) VALUES (?,?,?,?,?,?)',
        [uid(), c.cuenta_id, c.id, version, cuando, JSON.stringify(fotoDelEnvio(q, respuestas))]);
      await data.run(`UPDATE cuestionarios SET estado = 'completado', version = ?, completado = ?, borrador = NULL,
                        paso = NULL, pendientes = NULL, alcance = NULL, pedido = NULL, visto_pt = 0
                       WHERE id = ?`, [version, cuando, q.id]);
      // Peso, cintura y cuello del cuestionario son el primer registro corporal.
      const med = { peso: null, cintura: null, cuello: null, nota: null };
      for (const p of q.preguntas) {
        const n = Number(respuestas[p.key]);
        if (p.vincula_registro && isFinite(n)) {
          const [min, max] = RANGO_CORPORAL[p.vincula_registro];
          if (n >= min && n <= max) med[p.vincula_registro] = Math.round(n * 10) / 10;
        }
      }
      if (med.peso != null || med.cintura != null || med.cuello != null)
        await data.guardarRegistro(c, h, med, 'cuestionario', true);
      // Si la ficha no tenía altura o peso inicial, se completan con lo que contestó.
      const alt = q.preguntas.find(p => p.key === 'altura' && p.tipo === 'numero');
      const altura = alt ? numeroEn(respuestas[alt.key], ...RANGOS.altura) : null;
      await data.run(`UPDATE clientes SET altura = COALESCE(altura, ?), peso_inicial = COALESCE(peso_inicial, ?)
                       WHERE id = ? AND cuenta_id = ?`, [altura, med.peso, c.id, c.cuenta_id]);
    });
    return { version };
  }
});

/* ------------------------------------------------------------------
   DOCUMENTOS (PDF): plan nutricional y guía "Cómo empezar"
   Se guardan en la base, partidos en pedazos de 512 KB: así sobreviven a los
   deploys sin depender del disco del servidor. Solo se sirven a través de la
   API, que revisa que el alumno (por su link) o el entrenador tengan acceso.
------------------------------------------------------------------- */
const TIPOS_DOC = ['nutricion', 'guia'];
const PDF_MAX = 15 * 1024 * 1024;
const PARTE_PDF = 512 * 1024;
const HISTORIAL_DOCS = 10;   // versiones anteriores que se guardan por alumno y tipo
const esPDF = buf => buf.length > 5 && buf.slice(0, 5).toString('latin1') === '%PDF-';
const nombrePDF = n => {
  let t = sinControl(n).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
  if (!t) t = 'documento.pdf';
  return /\.pdf$/i.test(t) ? t : t + '.pdf';
};
const datosDoc = d => d && { id: d.id, tipo: d.tipo, nombre: d.nombre, tamano: d.tamano, nota: d.nota,
  subido: d.subido, publicado: d.publicado, general: d.cliente_id == null };

Object.assign(data, {
  documento: async (cuentaId, id) =>
    (await data.q('SELECT * FROM documentos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]))[0],

  documentoVigente: async (cuentaId, clienteId, tipo) =>
    (await data.q(`SELECT * FROM documentos WHERE cuenta_id = ? AND tipo = ? AND cliente_id IS ? AND vigente = 1
                    ORDER BY publicado DESC LIMIT 1`, [cuentaId, tipo, clienteId || null]))[0],

  historialDocs: (cuentaId, clienteId, tipo) =>
    data.q(`SELECT * FROM documentos WHERE cuenta_id = ? AND tipo = ? AND cliente_id IS ? AND vigente = 0
             ORDER BY subido DESC LIMIT ?`, [cuentaId, tipo, clienteId || null, HISTORIAL_DOCS]),

  vista: async (docId, clienteId) =>
    (await data.q('SELECT primera, ultima FROM documento_vistas WHERE documento_id = ? AND cliente_id = ?',
      [docId, clienteId]))[0] || null,

  // Sube un PDF nuevo. El vigente anterior pasa al historial (y lo más viejo se borra).
  async subirDocumento(cuentaId, clienteId, tipo, nombre, buf) {
    const id = uid(), cuando = ahora(), partes = Math.ceil(buf.length / PARTE_PDF);
    await data.enTransaccion(async () => {
      await data.run('UPDATE documentos SET vigente = 0 WHERE cuenta_id = ? AND tipo = ? AND cliente_id IS ? AND vigente = 1',
        [cuentaId, tipo, clienteId || null]);
      await data.run(
        `INSERT INTO documentos (id, cuenta_id, cliente_id, tipo, nombre, tamano, nota, vigente, subido, publicado, partes)
         VALUES (?,?,?,?,?,?,NULL,1,?,?,?)`, [id, cuentaId, clienteId || null, tipo, nombre, buf.length, cuando, cuando, partes]);
      for (let n = 0; n < partes; n++)
        await data.run('INSERT INTO documento_partes (documento_id, cuenta_id, n, datos) VALUES (?,?,?,?)',
          [id, cuentaId, n, new Uint8Array(buf.subarray(n * PARTE_PDF, (n + 1) * PARTE_PDF))]);
      const viejos = await data.q(
        `SELECT id FROM documentos WHERE cuenta_id = ? AND tipo = ? AND cliente_id IS ? AND vigente = 0
          ORDER BY subido DESC LIMIT -1 OFFSET ?`, [cuentaId, tipo, clienteId || null, HISTORIAL_DOCS]);
      for (const v of viejos) await data.borrarDocumento(cuentaId, v.id);
    });
    return data.documento(cuentaId, id);
  },

  async borrarDocumento(cuentaId, id) {
    await data.run('DELETE FROM documento_partes WHERE documento_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM documento_vistas WHERE documento_id = ? AND cuenta_id = ?', [id, cuentaId]);
    await data.run('DELETE FROM documentos WHERE id = ? AND cuenta_id = ?', [id, cuentaId]);
  },

  // Vuelve a poner como vigente una versión del historial.
  async restaurarDocumento(cuentaId, d) {
    await data.enTransaccion(async () => {
      await data.run('UPDATE documentos SET vigente = 0 WHERE cuenta_id = ? AND tipo = ? AND cliente_id IS ? AND vigente = 1',
        [cuentaId, d.tipo, d.cliente_id || null]);
      await data.run('UPDATE documentos SET vigente = 1, publicado = ? WHERE id = ? AND cuenta_id = ?', [ahora(), d.id, cuentaId]);
    });
  },

  async archivoDocumento(d) {
    const partes = await data.q('SELECT datos FROM documento_partes WHERE documento_id = ? AND cuenta_id = ? ORDER BY n',
      [d.id, d.cuenta_id]);
    return Buffer.concat(partes.map(p => Buffer.from(p.datos)));
  },

  async marcarVisto(d, clienteId) {
    const t = ahora();
    await data.run(`INSERT INTO documento_vistas (documento_id, cuenta_id, cliente_id, primera, ultima) VALUES (?,?,?,?,?)
                    ON CONFLICT(documento_id, cliente_id) DO UPDATE SET ultima = excluded.ultima`,
      [d.id, d.cuenta_id, clienteId, t, t]);
  },

  // Los documentos que ve un alumno: su plan y su guía (la propia o la general).
  async documentosDelAlumno(c) {
    const r = {};
    for (const tipo of TIPOS_DOC) {
      let d = await data.documentoVigente(c.cuenta_id, c.id, tipo);
      if (!d && tipo === 'guia') d = await data.documentoVigente(c.cuenta_id, null, 'guia');
      if (!d) { r[tipo] = null; continue; }
      const v = await data.vista(d.id, c.id);
      r[tipo] = Object.assign(datosDoc(d), { visto: v ? v.primera : null, nuevo: !v || v.ultima < d.publicado });
    }
    return r;
  }
});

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
    [id, mail, await bcrypt.hash(String(password), 12), String(nombre).trim(), esAdmin ? 'admin' : 'pt', hoy()]);
  await cargarEjemplos(id);
  res.json({ token: ponerSesion(res, { cuentaId: id, v: 0 }),
             nombre: String(nombre).trim(), rol: esAdmin ? 'admin' : 'pt' });
}));

/* Tres frenos para el login:
   - la misma cuenta desde la misma conexión (el que se olvidó la clave);
   - muchas cuentas distintas desde una conexión (prueban una clave común contra todos);
   - la misma cuenta desde muchas conexiones (ataque repartido).
   Los dos últimos cuentan solo los intentos fallidos. */
const LOGIN_IP_FALLAS = 30, LOGIN_CUENTA_FALLAS = 20;
app.post('/api/login', ruta(async (req, res) => {
  const mail = String((req.body || {}).email || '').trim().toLowerCase().slice(0, 254);
  const clave = 'log:' + req.ip + ':' + mail, porIp = 'logip:' + req.ip, porCuenta = 'logmail:' + mail;
  if (!limitar(porIp, LOGIN_IP_FALLAS, 15, true) || !limitar(porCuenta, LOGIN_CUENTA_FALLAS, 60, true) || !limitar(clave, 8, 15))
    return res.status(429).json({ error: 'Muchos intentos fallidos. Esperá unos minutos o pedí un link para cambiar la contraseña.' });
  const pass = String((req.body || {}).password || '').slice(0, CLAVE_MAX);
  const c = (await data.q('SELECT * FROM cuentas WHERE email = ?', [mail]))[0];
  const coincide = await bcrypt.compare(pass, c ? c.password : HASH_RELLENO);
  if (!c || !coincide) {
    limitar(porIp, LOGIN_IP_FALLAS, 15);
    limitar(porCuenta, LOGIN_CUENTA_FALLAS, 60);
    return res.status(401).json({ error: 'Mail o contraseña incorrectos.' });
  }
  limpiarLimite(clave);
  limpiarLimite(porCuenta);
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
  if (!MAIL_OK.test(mail) || mail.length > 254) return res.json(respuesta);
  if (!limitar('rec:' + req.ip, 8, 60)) return res.json(respuesta);
  // Por mail también, exista o no: nadie puede llenarle la casilla a otro cambiando de conexión.
  if (!limitar('recmail:' + mail, 3, 60)) return res.json(respuesta);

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
  enviarMailDeFondo(Object.assign({ para: c.email, asunto: 'Cambiar tu contraseña de SmartTrainner' },
    mailRecuperacion(c.nombre, URL_APP + '/?recuperar=' + token)), 'recuperación');
  res.json(respuesta);
}));

const mailRecuperacion = (nombre, link) => armarMail({ nombre,
  parrafos: ['Pediste cambiar la contraseña de tu cuenta de SmartTrainner.'],
  boton: { texto: 'Poner una contraseña nueva', link },
  pie: 'El link vence en una hora y se puede usar una sola vez. Si no lo pediste, ignorá este mail: tu contraseña sigue igual.' });

// Aviso después de cada cambio: si no fue el dueño, se entera y puede recuperar la cuenta.
function avisarCambioDeClave(c) {
  if (!c || !c.email) return;
  enviarMailDeFondo(Object.assign({ para: c.email, asunto: 'Cambiaste tu contraseña de SmartTrainner' },
    armarMail({ nombre: c.nombre || '',
      parrafos: ['Te avisamos que la contraseña de tu cuenta se cambió recién y cerramos las sesiones abiertas en otros dispositivos.',
                 'Si fuiste vos, no tenés que hacer nada.'],
      boton: URL_APP ? { texto: 'No fui yo: recuperar mi cuenta', link: URL_APP + '/' } : null,
      pie: 'Si no fuiste vos, pedí un link para cambiar la contraseña desde "Me olvidé la contraseña" y escribinos desde Ayuda.' })),
    'aviso de cambio de contraseña');
}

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

  // Se marca usado antes de cambiar nada y solo si nadie lo usó en el medio:
  // dos pedidos al mismo tiempo con el mismo link no pueden pasar los dos.
  const marcado = await data.run('UPDATE recuperaciones SET usado = ? WHERE id = ? AND usado IS NULL', [ahora(), r.id]);
  if (!marcado || marcado.rowsAffected === 0)
    return res.status(400).json({ error: 'Este link ya no sirve. Pedí uno nuevo.' });
  const cuentaVieja = await data.cuenta(r.cuenta_id);
  if (!cuentaVieja) return res.status(400).json({ error: 'Este link ya no sirve. Pedí uno nuevo.' });
  await data.run(
    'UPDATE cuentas SET password = ?, sesiones_desde = ?, sesion_version = ? WHERE id = ?',
    [await bcrypt.hash(String(nueva), 12), ahora(), (cuentaVieja.sesion_version || 0) + 1, r.cuenta_id]);
  // Cualquier otro link pendiente de esta cuenta deja de valer.
  await data.run('UPDATE recuperaciones SET usado = ? WHERE cuenta_id = ? AND usado IS NULL', [ahora(), r.cuenta_id]);
  limpiarLimite('logmail:' + cuentaVieja.email);
  avisarCambioDeClave(cuentaVieja);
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
  const link = base + '/?recuperar=' + token;
  // Con { enviar: true } además se le manda por mail al dueño de la cuenta.
  let enviado = null, error = null;
  if ((req.body || {}).enviar === true) {
    try {
      enviado = (await enviarMail(Object.assign({ para: c.email, asunto: 'Cambiar tu contraseña de SmartTrainner' },
        mailRecuperacion(c.nombre, link)))).proveedor;
    } catch (e) { error = e.message; }
  }
  res.json({ link, enviado, error });
}));

// Estado del envío de mails y un mail de prueba (siempre al mail del propio admin:
// así este botón no sirve para mandarle cosas a terceros).
app.get('/api/admin/mail', auth, soloAdmin, ruta(async (req, res) => res.json(estadoMail())));
app.post('/api/admin/mail/prueba', auth, soloAdmin, ruta(async (req, res) => {
  if (!limitar('mailprueba:' + req.cuentaId, 10, 60))
    return res.status(429).json({ error: 'Mandaste varios mails de prueba seguidos. Esperá un rato.' });
  const estado = estadoMail();
  if (!estado.proveedor) return res.status(400).json({ error: estado.avisos[0], estado });
  try {
    await enviarMail(Object.assign({ para: req.cuenta.email, asunto: 'Prueba de mail de SmartTrainner' },
      armarMail({ nombre: req.cuenta.nombre, parrafos: ['Si te llegó este mail, el envío está funcionando: ' +
        'los links para cambiar la contraseña van a salir sin problema.'],
        boton: URL_APP ? { texto: 'Abrir SmartTrainner', link: URL_APP + '/' } : null })));
    res.json({ ok: true, para: req.cuenta.email, estado });
  } catch (e) {
    res.status(502).json({ error: 'El proveedor no mandó el mail. ' + e.message, estado });
  }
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
  if (!c || !await bcrypt.compare(String(actual || '').slice(0, CLAVE_MAX), c.password))
    return res.status(401).json({ error: 'La contraseña actual no coincide.' });
  const version = (req.cuenta.sesion_version || 0) + 1;
  await data.run('UPDATE cuentas SET password = ?, sesiones_desde = ?, sesion_version = ? WHERE id = ?',
    [await bcrypt.hash(String(nueva), 12), ahora(), version, req.cuentaId]);
  // Un link de recuperación que haya quedado pendiente ya no sirve.
  await data.run('UPDATE recuperaciones SET usado = ? WHERE cuenta_id = ? AND usado IS NULL', [ahora(), req.cuentaId]);
  avisarCambioDeClave(c);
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
// Cada alumno viene con su último pesaje y el estado de su cuestionario, para la lista.
app.get('/api/clientes', auth, ruta(async (req, res) => {
  const lista = await data.clientes(req.cuentaId);
  const ind = await data.indicadoresAlumnos(req.cuentaId);
  res.json(lista.map(c => Object.assign(c, ind[c.id] || {})));
}));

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
  const nuevo = await data.crearCliente(req.cuentaId, req.body);
  // Al alumno nuevo le llega el cuestionario obligatorio. Se puede pedir que no (cuestionario: false).
  if ((req.body || {}).cuestionario !== false) await data.asignarCuestionario(req.cuentaId, nuevo.id, true);
  res.json(nuevo);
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
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  c.cuestionario = q ? { estado: q.estado, nuevo: !q.visto_pt, obligatorio: q.obligatorio } : { estado: 'no_enviado' };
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

// Permiso para que el alumno complete semanas y días pasados. Dura hasta que el profe lo apague.
app.put('/api/clientes/:id/edicion-pasada', auth, ruta(async (req, res) => {
  const { activa } = req.body || {};
  if (typeof activa !== 'boolean') return res.status(400).json({ error: 'Decinos si lo activamos o no.' });
  const c = await data.cliente(req.cuentaId, req.params.id);
  if (!c) return res.status(404).json({ error: 'No encontramos ese alumno.' });
  const desde = activa ? c.editar_pasado || hoy() : null;
  await data.run('UPDATE clientes SET editar_pasado = ? WHERE id = ? AND cuenta_id = ?', [desde, c.id, req.cuentaId]);
  res.json({ editar_pasado: desde });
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

// Nombre, y si es un programa por semanas: cuántas dura y desde qué día se cuentan.
app.patch('/api/rutinas/:id', auth, ruta(async (req, res) => {
  const b = req.body || {}, cambios = {};
  if (b.nombre !== undefined || (b.semanas === undefined && b.arranque === undefined)) {
    if (!String(b.nombre || '').trim()) return res.status(400).json({ error: 'Poné un nombre a la rutina.' });
    cambios.nombre = String(b.nombre).trim().slice(0, 120);
  }
  if (b.semanas !== undefined) {
    if (b.semanas === null || b.semanas === '' || b.semanas === 0) cambios.semanas = null;
    else {
      const n = numeroEn(b.semanas, 1, SEMANAS_MAX);
      if (n === null || !Number.isInteger(n))
        return res.status(400).json({ error: `La rutina puede durar de 1 a ${SEMANAS_MAX} semanas.` });
      cambios.semanas = n;
    }
  }
  if (b.arranque !== undefined) {
    if (!esFecha(b.arranque)) return res.status(400).json({ error: 'Elegí el día en que arranca la semana 1.' });
    cambios.arranque = b.arranque;
  }
  if (!await data.editarRutina(req.cuentaId, req.params.id, cambios))
    return res.status(404).json({ error: 'No encontramos esa rutina.' });
  res.json({ ok: true });
}));

// La rutina de un alumno de esta cuenta, para las rutas de planificación.
async function rutinaDeLaCuenta(req, res) {
  const r = (await data.q('SELECT * FROM rutinas WHERE id = ? AND cuenta_id = ?', [String(req.params.id), req.cuentaId]))[0];
  const c = r ? await data.cliente(req.cuentaId, r.cliente_id) : null;
  if (!r || !c) { res.status(404).json({ error: 'No encontramos esa rutina.' }); return null; }
  return { r, c };
}
const semanaDelPedido = v => { const n = numeroEn(v, 1, 52); return n !== null && Number.isInteger(n) ? n : null; };

// Vista general: todas las semanas de la rutina con series, reps, objetivos e indicaciones.
app.get('/api/rutinas/:id/plan', auth, ruta(async (req, res) => {
  const x = await rutinaDeLaCuenta(req, res);
  if (!x) return;
  res.json(await data.planGeneral(req.cuentaId, x.c, x.r));
}));

// Series, reps y objetivo de un ejercicio en una semana. Vacío = lo de la rutina.
app.put('/api/items/:id/semana/:semana', auth, ruta(async (req, res) => {
  const s = semanaDelPedido(req.params.semana);
  if (s === null) return res.status(400).json({ error: 'Esa semana no es válida.' });
  const b = req.body || {};
  if (b.series !== undefined && String(b.series || '').length > 10)
    return res.status(400).json({ error: 'Las series pueden tener hasta 10 caracteres (ej: 4).' });
  if (b.reps !== undefined && String(b.reps || '').length > 15)
    return res.status(400).json({ error: 'Las repeticiones pueden tener hasta 15 caracteres (ej: 8-10).' });
  if (b.objetivo !== undefined && String(b.objetivo || '').length > 500)
    return res.status(400).json({ error: 'El objetivo puede tener hasta 500 caracteres.' });
  const r = await data.guardarPlanSemana(req.cuentaId, req.params.id, s, b);
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio.' });
  res.json(r);
}));

// Indicación para toda la semana (sin dia_id) o para un día de esa semana.
app.put('/api/rutinas/:id/indicacion/:semana', auth, ruta(async (req, res) => {
  const x = await rutinaDeLaCuenta(req, res);
  if (!x) return;
  const s = semanaDelPedido(req.params.semana);
  if (s === null) return res.status(400).json({ error: 'Esa semana no es válida.' });
  const { dia_id, texto } = req.body || {};
  if (String(texto || '').length > 1000) return res.status(400).json({ error: 'La indicación puede tener hasta 1000 caracteres.' });
  const r = await data.guardarNotaDia(req.cuentaId, x.c, x.r, dia_id || '', s, texto);
  if (!r) return res.status(404).json({ error: 'No encontramos ese día en la rutina.' });
  res.json(r);
}));

// Copia las series y reps de una semana a otra (los objetivos no: son de cada semana).
app.post('/api/rutinas/:id/plan/copiar', auth, ruta(async (req, res) => {
  const x = await rutinaDeLaCuenta(req, res);
  if (!x) return;
  const de = semanaDelPedido((req.body || {}).de), a = semanaDelPedido((req.body || {}).a);
  if (de === null || a === null || de === a) return res.status(400).json({ error: 'Elegí dos semanas distintas.' });
  res.json(await data.copiarSemana(req.cuentaId, x.r.id, de, a));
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

// Reordenar los días enteros: { ids: [todos los días en el orden nuevo] }.
const rutaOrdenDias = tipo => ruta(async (req, res) => {
  const ok = await data.ordenarDias(req.cuentaId, tipo, req.params.id, (req.body || {}).ids);
  if (ok === null) return res.status(404).json({ error: tipo === 'plantilla' ? 'No encontramos esa plantilla.' : 'No encontramos esa rutina.' });
  if (!ok) return res.status(400).json({ error: 'El orden nuevo tiene que traer todos los días, una vez cada uno. Recargá la página.' });
  res.json({ ok: true });
});
app.patch('/api/rutinas/:id/dias/orden', auth, rutaOrdenDias('rutina'));
app.patch('/api/plantillas/:id/dias/orden', auth, rutaOrdenDias('plantilla'));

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

// Series especiales: armar o rearmar un bloque { tipo, ids, letra? } y deshacerlo.
const rutaArmarBloque = tipoDia => ruta(async (req, res) => {
  const r = await data.armarBloque(tipoDia, req.cuentaId, req.params.id, req.body);
  if (!r) return res.status(404).json({ error: 'No encontramos ese día.' });
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(r);
});
const rutaDeshacerBloque = tipoDia => ruta(async (req, res) => {
  if (!await data.deshacerBloque(tipoDia, req.cuentaId, req.params.id, req.params.letra))
    return res.status(404).json({ error: 'No encontramos ese día.' });
  res.json({ ok: true });
});
app.post('/api/dias/:id/bloques', auth, rutaArmarBloque('rutina'));
app.delete('/api/dias/:id/bloques/:letra', auth, rutaDeshacerBloque('rutina'));
app.post('/api/plantilla-dias/:id/bloques', auth, rutaArmarBloque('plantilla'));
app.delete('/api/plantilla-dias/:id/bloques/:letra', auth, rutaDeshacerBloque('plantilla'));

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
  const r = await data.enTransaccion(() => data.borrarPago(req.cuentaId, req.params.id));
  if (!r) return res.status(404).json({ error: 'No encontramos ese pago.' });
  res.json(r);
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

// Sacarla: el alumno deja de verla, pero sigue en "Ver anteriores".
app.post('/api/indicaciones/:id/quitar', auth, ruta(async (req, res) => {
  if (!await data.quitarIndicacion(req.cuentaId, req.params.id))
    return res.status(404).json({ error: 'No encontramos esa indicación.' });
  res.json({ ok: true });
}));

// Borrarla del todo (también del historial).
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
                   'pagos', 'recuperaciones', 'sesiones', 'notas_semana', 'cuestionario_base', 'cuestionarios',
                   'cuestionario_envios', 'documento_partes', 'documento_vistas', 'documentos',
                   'plan_semanas', 'notas_dia', 'fotos'])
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
            i.descanso AS descanso_seg, i.intensidad, i.tempo, i.bloque AS superserie, i.bloque_tipo AS tipo_serie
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
            s.numero, s.kg, s.reps, s.rir
       FROM series_log s
       JOIN clientes c ON c.id = s.cliente_id
       JOIN ejercicios e ON e.id = s.ejercicio_id
       LEFT JOIN rutina_dias d ON d.id = s.dia_id
      WHERE s.cuenta_id = ? ORDER BY s.fecha DESC, c.nombre, s.numero LIMIT 20000`, [id]);
  const seguimiento = await data.q(
    `SELECT c.nombre AS alumno, g.fecha, g.semana, g.peso, g.cintura, g.cuello, g.nota
       FROM seguimiento g JOIN clientes c ON c.id = g.cliente_id
      WHERE g.cuenta_id = ? ORDER BY g.fecha DESC`, [id]);
  const pagos = await data.q(
    `SELECT c.nombre AS alumno, p.fecha, p.monto, p.medio, p.vence AS plan_hasta, p.nota
       FROM pagos p JOIN clientes c ON c.id = p.cliente_id
      WHERE p.cuenta_id = ? ORDER BY p.fecha DESC`, [id]);
  const sesiones = await data.q(
    `SELECT c.nombre AS alumno, s.fecha, s.semana, d.nombre AS dia, s.esfuerzo, s.sensacion, s.duracion AS minutos, s.nota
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

/* ---------- cómo le pagan los alumnos ----------
   El link de pago (Mercado Pago u otro) y el alias para transferir. El alumno los ve
   en su app: al arrancar, para el primer pago, y cuando se le está por vencer el plan. */
const ALIAS_OK = /^[A-Za-z0-9.\-]{6,30}$/;
app.get('/api/cobro', auth, ruta(async (req, res) =>
  res.json({ link: req.cuenta.cobro_link || null, alias: req.cuenta.cobro_alias || null })));

app.put('/api/cobro', auth, ruta(async (req, res) => {
  const b = req.body || {};
  const l = linkSeguro(b.link);
  if (l && l.invalido) return res.status(400).json({ error: 'Ese link de pago no es válido. Copialo entero (empieza con https://).' });
  const alias = String(b.alias || '').trim();
  if (alias && !ALIAS_OK.test(alias))
    return res.status(400).json({ error: 'El alias tiene de 6 a 30 letras, números, puntos o guiones (o pegá tu CBU/CVU).' });
  await data.run('UPDATE cuentas SET cobro_link = ?, cobro_alias = ? WHERE id = ?',
    [l ? l.url : null, alias || null, req.cuentaId]);
  res.json({ link: l ? l.url : null, alias: alias || null });
}));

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

/* ------------------------------------------------------------------
   SEMANA POR SEMANA (entrenador): lo que anotó el alumno en una semana
   de su rutina y una nota por ejercicio, aunque la semana no haya llegado.
------------------------------------------------------------------- */
async function alumnoDeLaCuenta(req, res) {
  const c = await data.cliente(req.cuentaId, req.params.id);
  if (!c || !c.activo) { res.status(404).json({ error: 'No encontramos ese alumno.' }); return null; }
  return c;
}

app.get('/api/clientes/:id/semana', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const pedida = req.query.semana ? numeroEn(req.query.semana, 1, 52) : null;
  const r = await data.semanaDeRutina(req.cuentaId, c, req.query.rutina ? String(req.query.rutina) : null,
    pedida === null ? null : Math.floor(pedida));
  if (!r) return res.status(404).json({ error: 'Este alumno todavía no tiene rutina.' });
  res.json(r);
}));

app.put('/api/items/:id/nota-semana', auth, ruta(async (req, res) => {
  const { semana, texto } = req.body || {};
  const s = numeroEn(semana, 1, 52);
  if (s === null || !Number.isInteger(s)) return res.status(400).json({ error: 'Esa semana no es válida.' });
  if (String(texto || '').length > 500) return res.status(400).json({ error: 'La nota puede tener hasta 500 caracteres.' });
  const r = await data.guardarNotaSemana(req.cuentaId, req.params.id, s, texto);
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio.' });
  res.json(r);
}));

/* ---------- registro corporal (solo lectura para el entrenador) ---------- */
app.get('/api/clientes/:id/registro', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  res.json({ registros: await data.registroDe(req.cuentaId, c.id), hoy: hoy(), altura: c.altura || null });
}));

/* ---------- cuestionario: plantilla base ---------- */
app.get('/api/cuestionario-base', auth, ruta(async (req, res) => res.json(await data.cuestionarioBase(req.cuentaId))));

app.put('/api/cuestionario-base', auth, ruta(async (req, res) => {
  const r = revisarCuestionario(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await data.guardarCuestionarioBase(req.cuentaId, r);
  res.json(await data.cuestionarioBase(req.cuentaId));
}));

// Volver a la plantilla precargada.
app.delete('/api/cuestionario-base', auth, ruta(async (req, res) => {
  await data.restaurarCuestionarioBase(req.cuentaId);
  res.json(await data.cuestionarioBase(req.cuentaId));
}));

// Pasa la base a los alumnos que todavía no empezaron a responder.
app.post('/api/cuestionario-base/aplicar', auth, ruta(async (req, res) => {
  const base = await data.cuestionarioBase(req.cuentaId);
  const sinEmpezar = await data.q(
    `SELECT q.id FROM cuestionarios q JOIN clientes c ON c.id = q.cliente_id AND c.cuenta_id = q.cuenta_id
      WHERE q.cuenta_id = ? AND q.estado = 'pendiente' AND q.borrador IS NULL AND c.activo = 1`, [req.cuentaId]);
  for (const q of sinEmpezar)
    await data.run('UPDATE cuestionarios SET secciones = ?, preguntas = ? WHERE id = ? AND cuenta_id = ?',
      [JSON.stringify(base.secciones), JSON.stringify(base.preguntas), q.id, req.cuentaId]);
  res.json({ ok: true, alumnos: sinEmpezar.length });
}));

/* ---------- cuestionario de cada alumno ---------- */
app.get('/api/clientes/:id/cuestionario', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  const ultimo = await data.envio(req.cuentaId, c.id);
  // El entrenador lo abrió: se va la marca "Nuevo" de la lista.
  if (q && !q.visto_pt) await data.run('UPDATE cuestionarios SET visto_pt = 1 WHERE id = ?', [q.id]);
  const base = q || await data.cuestionarioBase(req.cuentaId);
  res.json({
    estado: q ? q.estado : 'no_enviado', obligatorio: q ? q.obligatorio : false, version: q ? q.version : 0,
    secciones: base.secciones, preguntas: base.preguntas,
    pendientes: q ? q.pendientes : null, alcance: q ? q.alcance : null,
    asignado: q ? q.asignado : null, empezado: q ? q.empezado : null, completado: q ? q.completado : null,
    pedido: q ? q.pedido : null, con_borrador: !!(q && q.borrador && Object.keys(q.borrador).length),
    cambiadas: q && ultimo ? preguntasCambiadas(q, ultimo.respuestas) : [],
    ultimo, envios: await data.enviosDe(req.cuentaId, c.id)
  });
}));

app.get('/api/clientes/:id/cuestionario/envios/:envio', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const e = await data.envio(req.cuentaId, c.id, req.params.envio);
  if (!e) return res.status(404).json({ error: 'No encontramos ese envío.' });
  res.json(e);
}));

// Editar las preguntas de este alumno. No toca la base ni a otros alumnos.
app.put('/api/clientes/:id/cuestionario', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  if (!q) return res.status(404).json({ error: 'Primero mandale el cuestionario.' });
  const r = revisarCuestionario(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await data.run('UPDATE cuestionarios SET secciones = ?, preguntas = ? WHERE id = ?',
    [JSON.stringify(r.secciones), JSON.stringify(r.preguntas), q.id]);
  const ultimo = await data.envio(req.cuentaId, c.id);
  res.json({ ok: true, cambiadas: ultimo ? preguntasCambiadas(r, ultimo.respuestas).length : 0 });
}));

// Volver a la plantilla base (las respuestas anteriores quedan en el historial).
app.post('/api/clientes/:id/cuestionario/restaurar', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  if (!q) return res.status(404).json({ error: 'Primero mandale el cuestionario.' });
  const base = await data.cuestionarioBase(req.cuentaId);
  await data.run('UPDATE cuestionarios SET secciones = ?, preguntas = ? WHERE id = ?',
    [JSON.stringify(base.secciones), JSON.stringify(base.preguntas), q.id]);
  const ultimo = await data.envio(req.cuentaId, c.id);
  res.json({ ok: true, cambiadas: ultimo ? preguntasCambiadas(base, ultimo.respuestas).length : 0 });
}));

// Mandárselo a uno (obligatorio u opcional). Si ya lo tiene sin terminar, cambia si es obligatorio.
app.post('/api/clientes/:id/cuestionario/enviar', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const r = await data.asignarCuestionario(req.cuentaId, c.id, (req.body || {}).obligatorio !== false);
  if (r.ya && r.estado === 'completado')
    return res.status(409).json({ error: 'Ya lo respondió. Si querés que lo vuelva a ver, pedile una actualización.' });
  res.json({ ok: true, estado: r.estado });
}));

// Mandárselo a varios de una.
app.post('/api/cuestionarios/enviar', auth, ruta(async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 300) : [];
  if (!ids.length) return res.status(400).json({ error: 'Elegí al menos un alumno.' });
  let enviados = 0;
  for (const id of ids) {
    const c = await data.cliente(req.cuentaId, String(id));
    if (!c || !c.activo) continue;
    const r = await data.asignarCuestionario(req.cuentaId, c.id, req.body.obligatorio !== false);
    if (!r.ya) enviados++;
  }
  res.json({ ok: true, enviados });
}));

// Pedirle que responda lo nuevo o modificado ("nuevas") o que revise todo ("todo").
app.post('/api/clientes/:id/cuestionario/actualizacion', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  const ultimo = await data.envio(req.cuentaId, c.id);
  if (!q || !ultimo) return res.status(409).json({ error: 'Todavía no respondió el cuestionario.' });
  const alcance = (req.body || {}).alcance === 'todo' ? 'todo' : 'nuevas';
  const cambiadas = preguntasCambiadas(q, ultimo.respuestas);
  if (alcance === 'nuevas' && !cambiadas.length)
    return res.status(400).json({ error: 'No hay preguntas nuevas ni modificadas. Si querés, pedile que lo revise completo.' });
  // Lo que ya había contestado aparece cargado.
  const previas = {};
  for (const x of ultimo.respuestas) if (x.valor != null && q.preguntas.some(p => p.key === x.key)) previas[x.key] = x.valor;
  await data.run(`UPDATE cuestionarios SET estado = 'actualizacion', alcance = ?, pendientes = ?, borrador = ?, paso = NULL,
                    pedido = ?, obligatorio = ? WHERE id = ?`,
    [alcance, alcance === 'nuevas' ? JSON.stringify(cambiadas) : null, JSON.stringify(limpiarBorrador(q.preguntas, previas)),
     ahora(), (req.body || {}).obligatorio ? 1 : 0, q.id]);
  res.json({ ok: true, alcance, preguntas: alcance === 'nuevas' ? cambiadas.length : q.preguntas.length });
}));

// Cancelar un pedido de actualización.
app.delete('/api/clientes/:id/cuestionario/actualizacion', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  if (!q || q.estado !== 'actualizacion') return res.status(409).json({ error: 'No hay ningún pedido de actualización.' });
  await data.run(`UPDATE cuestionarios SET estado = 'completado', alcance = NULL, pendientes = NULL, borrador = NULL,
                    paso = NULL, pedido = NULL WHERE id = ?`, [q.id]);
  res.json({ ok: true });
}));

// Sacarle el cuestionario si todavía no lo respondió nunca (vuelve a "No enviado").
app.delete('/api/clientes/:id/cuestionario', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(req.cuentaId, c.id);
  if (!q) return res.json({ ok: true });
  if (q.version > 0) return res.status(409).json({ error: 'Ya lo respondió: sus respuestas quedan guardadas.' });
  await data.run('DELETE FROM cuestionarios WHERE id = ? AND cuenta_id = ?', [q.id, req.cuentaId]);
  res.json({ ok: true });
}));

/* ---------- documentos (PDF) ---------- */
// El archivo llega tal cual en el cuerpo del pedido (no en JSON), con el nombre en X-Nombre.
const subidaPDF = express.raw({ type: () => true, limit: PDF_MAX + 64 * 1024 });
const MAL_PDF = 'Solo se pueden subir archivos PDF de hasta 15 MB.';
function recibirPDF(req, res) {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) { res.status(400).json({ error: 'No llegó ningún archivo.' }); return null; }
  if (buf.length > PDF_MAX) { res.status(413).json({ error: MAL_PDF }); return null; }
  // Se mira el contenido, no la extensión: un .docx renombrado a .pdf no pasa.
  if (!esPDF(buf)) { res.status(400).json({ error: 'Ese archivo no es un PDF. ' + MAL_PDF }); return null; }
  let nombre = '';
  try { nombre = decodeURIComponent(req.get('X-Nombre') || ''); } catch { /* nombre raro: se usa uno genérico */ }
  return { buf, nombre: nombrePDF(nombre) };
}

function enviarPDF(res, d, buf, descargar) {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Length': buf.length,
    'Content-Disposition': (descargar ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(d.nombre),
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
  });
  res.end(buf);
}

app.post('/api/clientes/:id/documentos/:tipo', auth, subidaPDF, ruta(async (req, res) => {
  if (!TIPOS_DOC.includes(req.params.tipo)) return res.status(404).json({ error: 'Ese tipo de documento no existe.' });
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const f = recibirPDF(req, res);
  if (!f) return;
  res.json(datosDoc(await data.subirDocumento(req.cuentaId, c.id, req.params.tipo, f.nombre, f.buf)));
}));

// Guía "Cómo empezar" general: la ven todos los alumnos que no tienen una propia.
app.post('/api/documentos/guia', auth, subidaPDF, ruta(async (req, res) => {
  const f = recibirPDF(req, res);
  if (!f) return;
  res.json(datosDoc(await data.subirDocumento(req.cuentaId, null, 'guia', f.nombre, f.buf)));
}));

app.get('/api/documentos/guia', auth, ruta(async (req, res) => {
  const d = await data.documentoVigente(req.cuentaId, null, 'guia');
  const vistas = d ? Number((await data.q(
    `SELECT COUNT(*) AS n FROM documento_vistas v JOIN clientes c ON c.id = v.cliente_id AND c.activo = 1
      WHERE v.documento_id = ? AND v.cuenta_id = ?`, [d.id, req.cuentaId]))[0].n) : 0;
  res.json({ vigente: d ? Object.assign(datosDoc(d), { vistas }) : null,
             historial: (await data.historialDocs(req.cuentaId, null, 'guia')).map(datosDoc) });
}));

app.get('/api/clientes/:id/documentos', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const conVista = async d => d ? Object.assign(datosDoc(d), { visto: await data.vista(d.id, c.id) }) : null;
  res.json({
    nutricion: { vigente: await conVista(await data.documentoVigente(req.cuentaId, c.id, 'nutricion')),
                 historial: (await data.historialDocs(req.cuentaId, c.id, 'nutricion')).map(datosDoc) },
    guia: { propia: await conVista(await data.documentoVigente(req.cuentaId, c.id, 'guia')),
            general: await conVista(await data.documentoVigente(req.cuentaId, null, 'guia')),
            historial: (await data.historialDocs(req.cuentaId, c.id, 'guia')).map(datosDoc) }
  });
}));

app.patch('/api/documentos/:id', auth, ruta(async (req, res) => {
  const d = await data.documento(req.cuentaId, req.params.id);
  if (!d) return res.status(404).json({ error: 'No encontramos ese documento.' });
  const nota = sinControl((req.body || {}).nota);
  if (nota.length > 500) return res.status(400).json({ error: 'La nota puede tener hasta 500 caracteres.' });
  await data.run('UPDATE documentos SET nota = ? WHERE id = ? AND cuenta_id = ?', [nota || null, d.id, req.cuentaId]);
  res.json({ ok: true, nota: nota || null });
}));

app.post('/api/documentos/:id/restaurar', auth, ruta(async (req, res) => {
  const d = await data.documento(req.cuentaId, req.params.id);
  if (!d) return res.status(404).json({ error: 'No encontramos ese documento.' });
  await data.restaurarDocumento(req.cuentaId, d);
  res.json({ ok: true });
}));

app.delete('/api/documentos/:id', auth, ruta(async (req, res) => {
  const d = await data.documento(req.cuentaId, req.params.id);
  if (!d) return res.status(404).json({ error: 'No encontramos ese documento.' });
  await data.borrarDocumento(req.cuentaId, d.id);
  res.json({ ok: true });
}));

app.get('/api/documentos/:id/archivo', auth, ruta(async (req, res) => {
  const d = await data.documento(req.cuentaId, req.params.id);
  if (!d) return res.status(404).json({ error: 'No encontramos ese documento.' });
  enviarPDF(res, d, await data.archivoDocumento(d), req.query.descargar === '1');
}));

// Lo que ve el alumno no lleva datos internos de la cuenta del profe.
const INTERNOS_ALUMNO = new Set(['cuenta_id']);
function sinInternos(x) {
  if (Array.isArray(x)) return x.map(sinInternos);
  if (!x || typeof x !== 'object' || Buffer.isBuffer(x)) return x;
  const o = {};
  for (const [k, v] of Object.entries(x)) if (!INTERNOS_ALUMNO.has(k)) o[k] = sinInternos(v);
  return o;
}
app.use('/api/alumno/', (req, res, next) => {
  const json = res.json.bind(res);
  res.json = body => json(sinInternos(body));
  next();
});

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

// La semana en la que está anotando (la que mandó o la de ahora) y desde cuándo se cuenta, según el reloj de su rutina actual.
async function semanaActual(c, semana = null) {
  const r = (await data.rutinasDe(c.cuenta_id, c.id))[0];
  return [semana ?? (await data.jornada(c, r)).semana, relojDe(c, r).inicio];
}
// La semana que el celular dice estar anotando: null = no la mandó, undefined = no es válida.
const semanaQueAnota = v => {
  if (v == null || v === '') return null;
  const n = numeroEn(v, 1, 999);
  return n !== null && Number.isInteger(n) ? n : undefined;
};
const semanaMal = res => res.status(400).json({ error: 'Esa semana no es válida.' });
// Quiso anotar donde ya no se puede: el celular se pone al día (ver data.jornada).
const noSeAnota = (res, error) => error === 'fecha'
  ? res.status(400).json({ error: 'Elegí qué día de esa semana lo hiciste.' })
  : error === 'terminado'
  ? res.status(409).json({ dia_cerrado: true,
      error: 'No se guardó: ese día ya lo terminaste. Si tenés que corregirlo, pedile a tu profe que te habilite.' })
  : res.status(409).json({ semana_cerrada: true,
      error: 'No se guardó: esa semana ya se cerró. Te mostramos la que estás haciendo.' });

// Cuánto le falta al plan. Lo usa el alumno para ver el aviso de pago.
const estadoDelPlan = c => {
  if (!c.vence || !esFecha(c.vence)) return { vence: null, dias_para_vencer: null };
  return { vence: c.vence, dias_para_vencer: diasEntre(hoy(), c.vence) };
};
const DIAS_AVISO_PAGO = 3;
// Hasta que el profe le registra el primer pago, el cartel sale siempre. Después, solo
// con 3 días o menos para vencer o con el plan vencido.
const avisoDePago = (c, sinPagos) => { if (sinPagos) return true;
  const d = estadoDelPlan(c).dias_para_vencer; return d !== null && d <= DIAS_AVISO_PAGO; };

app.get('/api/alumno/:token', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const rutinas = await data.rutinasDe(c.cuenta_id, c.id);
  // Las semanas se cuentan con el reloj de su rutina (un programa de 12 semanas no se corta al renovar).
  const k = relojDe(c, rutinas[0]);
  const enCurso = k.en_curso;
  // Puede mirar semanas pasadas y las que vienen; por defecto cae en la que está entrenando.
  const pedida = numeroEn(req.query.semana, 1, 52);
  // Pasadas las 00:00 puede estar terminando el entrenamiento de ayer, que era de otra semana.
  // X-Sigue: la semana del entrenamiento que el celular tiene abierto (todavía sin series anotadas).
  const anterior = data.jornadaAnterior(k, hoy());
  const cambioSemana = !!anterior && anterior.semana !== enCurso;
  const sigue = semanaQueAnota(req.get('X-Sigue'));
  const activa = (cambioSemana && [pedida, sigue].find(x => x === anterior.semana || x === enCurso)) ||
    (await data.jornada(c, rutinas[0])).semana;
  const semana = pedida === null ? activa : Math.floor(pedida);
  const indicacion = await data.indicacionActiva(c.cuenta_id, c.id);
  const seguimiento = await data.seguimientoDe(c.cuenta_id, c.id);
  const rutina = rutinas[0] ? await data.rutinaCompleta(c.cuenta_id, rutinas[0].id) : null;
  if (rutina) aplicarSemana(rutina, await data.planDe(c.cuenta_id, rutina, semana));
  // Con qué fecha se anota cada día, si no es la de hoy, y cuáles ya no se pueden tocar.
  const fechasDia = {}, cerrados = [];
  if (rutina && semana <= enCurso) for (const d of rutina.dias) {
    const j = await data.jornada(c, rutinas[0], { semana, dia: d.id });
    if (j.error === 'terminado') cerrados.push(d.id);
    if (j.fecha && j.fecha !== hoy()) fechasDia[d.id] = j.fecha;
  }
  const cta = await data.cuenta(c.cuenta_id);
  const sinPagos = !await data.tienePagos(c.cuenta_id, c.id);
  const q = await data.cuestionarioDe(c.cuenta_id, c.id);
  const hoyCorporal = (await data.q('SELECT peso, cintura, cuello FROM seguimiento WHERE cliente_id = ? AND fecha = ?',
    [c.id, hoy()]))[0] || null;
  res.json({
    nombre: c.nombre,
    inicio: c.inicio,
    semana,
    semana_en_curso: enCurso,
    // En la que puede anotar: la de curso, o la anterior si la está terminando de madrugada.
    semana_activa: activa,
    margen: cambioSemana ? { anterior: anterior.semana, nueva: enCurso, fecha: anterior.fecha, hasta: HORA_CORTE + ':00' } : null,
    fechas_dia: fechasDia,
    dias_cerrados: cerrados,
    // El profe lo dejó completar semanas y días pasados; "inicio_semana" es para elegir qué día lo hizo.
    edicion_pasada: !!c.editar_pasado && !!rutina && esFecha(k.inicio),
    inicio_semana: esFecha(k.inicio) ? inicioDeSemana(k.inicio, semana) : null,
    // Hasta dónde puede mirar hacia adelante: las semanas del programa o del ciclo actual.
    semanas_totales: Math.max(k.total, enCurso),
    // Cómo viene cada una: completa, a medias o sin nada.
    semanas: rutina ? await data.resumenSemanas(c.cuenta_id, c.id, rutina, k.inicio, Math.max(k.total, enCurso)) : [],
    programa: k.programa ? { semanas: k.total, terminado: k.terminado } : null,
    ...estadoDelPlan(c),
    // El cartel de pago: siempre hasta el primer pago; después, con 3 días o menos o vencido.
    primer_pago: sinPagos,
    aviso_pago: avisoDePago(c, sinPagos),
    // La marca del profe, si su plan la incluye. Sin nada configurado, ve la cabecera normal.
    marca: cta && (cta.marca_nombre || cta.marca_color || cta.marca_logo_tipo) && marcaVisible(cta) ? datosMarca(cta) : null,
    // Cómo pagarle al profe (link y alias). Lo ve en el cartel de pago y en su perfil.
    cobro: cta && (cta.cobro_link || cta.cobro_alias) ? { link: cta.cobro_link || null, alias: cta.cobro_alias || null } : null,
    rutina,
    // La planilla arranca limpia cada semana, pero lo anterior queda en el historial.
    series: await data.seriesDeLaSemana(c.cuenta_id, c.id, semana, k.inicio),
    observaciones: await data.observacionesDeLaSemana(c.cuenta_id, c.id, semana, k.inicio),
    sesiones: await data.sesionesDeLaSemana(c.cuenta_id, c.id, semana, k.inicio),
    // Las notas que le dejó el profe para esta semana: debajo de cada ejercicio (objetivo),
    // para toda la semana y para cada día.
    notas: rutina ? await data.notasDeLaSemana(c.cuenta_id, c.id, rutina.id, semana, k.ciclo) : [],
    indicaciones_semana: rutina ? await data.notasDia(c.cuenta_id, rutina.id, semana, k.ciclo) : [],
    // Lo que hizo la última vez en cada ejercicio, como guía para la semana que mira.
    ultima_vez: rutina
      ? await data.ultimaVez(c.cuenta_id, c.id, rutina.dias.flatMap(d => d.items), inicioDeSemana(k.inicio, semana)) : {},
    indicacion: indicacion || null,
    peso_hoy: (seguimiento.find(x => x.fecha === hoy()) || {}).peso || null,
    registro_hoy: hoyCorporal,
    hoy: hoy(),
    seguimiento,
    cuestionario: q ? { estado: q.estado, obligatorio: q.obligatorio, alcance: q.alcance } : { estado: 'no_enviado' },
    documentos: await data.documentosDelAlumno(c),
    preferencias: preferenciasDe(c)
  });
}));

// Preferencias del alumno para el modo entrenando: su descanso entre series.
const RANGO_DESCANSO_PREF = [15, 600];
const preferenciasDe = c => ({ descanso: c.descanso_pref ?? null, descanso_siempre: !!c.descanso_siempre });
app.put('/api/alumno/:token/preferencias', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('pref:' + req.params.token, 60, 60))
    return res.status(429).json({ error: 'Cambiaste tus preferencias muchas veces seguidas. Esperá un momento.' });
  const b = req.body || {};
  let descanso = c.descanso_pref ?? null, siempre = c.descanso_siempre ? 1 : 0;
  if ('descanso' in b) {
    if (b.descanso == null || b.descanso === '') descanso = null;
    else {
      const n = numeroEn(b.descanso, ...RANGO_DESCANSO_PREF);
      if (n === null || !Number.isInteger(n))
        return res.status(400).json({ error: 'El descanso va de 15 segundos a 10 minutos.' });
      descanso = n;
    }
  }
  if ('descanso_siempre' in b) {
    if (typeof b.descanso_siempre !== 'boolean') return res.status(400).json({ error: 'Opción inválida.' });
    siempre = b.descanso_siempre ? 1 : 0;
  }
  if (descanso === null) siempre = 0;   // sin tiempo propio no hay nada que usar siempre
  await data.run('UPDATE clientes SET descanso_pref = ?, descanso_siempre = ? WHERE id = ? AND cuenta_id = ?',
    [descanso, siempre, c.id, c.cuenta_id]);
  res.json({ preferencias: { descanso, descanso_siempre: !!siempre } });
}));

/* ---------- registro corporal del alumno ---------- */
const fechaRegistro = f => esFecha(f) && f <= hoy() && f >= '2000-01-01';

/* ---------- fotos de progreso ----------
   El cuerpo del pedido es la miniatura seguida de la foto, sin JSON (como los PDF): el largo
   de la miniatura va en X-Miniatura, la pose en X-Pose y el día en X-Fecha (hoy si no viene). */
const FOTO_MAX = 2 * 1024 * 1024, MINI_MAX = 200 * 1024;
const POSES = ['frente', 'perfil', 'espalda', 'otra'];
const FOTOS_POR_DIA = 8, FOTOS_POR_ALUMNO = 300;
const subidaFoto = express.raw({ type: () => true, limit: FOTO_MAX + MINI_MAX + 16 * 1024 });
// Se mira el contenido, no lo que dice el navegador: JPEG, PNG o WebP.
function tipoImagen(b) {
  if (b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function recibirFoto(req, res, c, origen) {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) { res.status(400).json({ error: 'No llegó ninguna foto.' }); return null; }
  const largoMini = numeroEn(req.get('X-Miniatura') || 0, 0, MINI_MAX);
  if (largoMini === null || !Number.isInteger(largoMini) || largoMini >= buf.length)
    { res.status(400).json({ error: 'La foto llegó incompleta. Probá de nuevo.' }); return null; }
  const miniatura = largoMini ? buf.subarray(0, largoMini) : null;
  const datos = buf.subarray(largoMini);
  if (datos.length > FOTO_MAX)
    { res.status(413).json({ error: 'La foto es muy pesada (máximo 2 MB). Probá sacarla de nuevo.' }); return null; }
  const tipo = tipoImagen(datos);
  if (!tipo || (miniatura && !tipoImagen(miniatura)))
    { res.status(400).json({ error: 'Ese archivo no es una foto. Subí una imagen JPG, PNG o WebP.' }); return null; }
  const pose = POSES.includes(req.get('X-Pose')) ? req.get('X-Pose') : 'otra';
  const fecha = req.get('X-Fecha') || hoy();
  if (!fechaRegistro(fecha))
    { res.status(400).json({ error: 'Elegí un día de hoy para atrás.' }); return null; }
  const fotos = await data.fotosDe(c.cuenta_id, c.id);
  if (fotos.length >= FOTOS_POR_ALUMNO)
    { res.status(400).json({ error: 'Llegaste a ' + FOTOS_POR_ALUMNO + ' fotos. Borrá alguna vieja para subir otra.' }); return null; }
  if (fotos.filter(f => f.fecha === fecha).length >= FOTOS_POR_DIA)
    { res.status(400).json({ error: 'Ese día ya tiene ' + FOTOS_POR_DIA + ' fotos. Borrá alguna para subir otra.' }); return null; }
  await data.guardarFoto(c, { fecha, pose, tipo, datos, miniatura, origen });
  return data.fotosDe(c.cuenta_id, c.id);
}

// Una foto o su miniatura. Nunca se guarda en caché: son fotos del cuerpo del alumno.
async function enviarFoto(req, res, c) {
  const f = await data.foto(c.cuenta_id, c.id, String(req.params.foto));
  if (!f) return res.status(404).json({ error: 'Esa foto ya no está.' });
  const mini = req.query.mini === '1' && f.miniatura;
  const buf = Buffer.from(mini ? f.miniatura : f.datos);
  res.set({
    'Content-Type': mini ? (tipoImagen(buf) || 'image/jpeg') : f.tipo,
    'Content-Length': buf.length,
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(buf);
}

app.get('/api/alumno/:token/fotos', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  res.json({ fotos: await data.fotosDe(c.cuenta_id, c.id), hoy: hoy() });
}));

app.post('/api/alumno/:token/fotos', subidaFoto, ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('foto:' + req.params.token, 40, 60))
    return res.status(429).json({ error: 'Subiste muchas fotos seguidas. Esperá un rato.' });
  const fotos = await recibirFoto(req, res, c, 'alumno');
  if (fotos) res.json({ ok: true, fotos });
}));

app.get('/api/alumno/:token/fotos/:foto', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  await enviarFoto(req, res, c);
}));

app.delete('/api/alumno/:token/fotos/:foto', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  await data.borrarFoto(c.cuenta_id, c.id, String(req.params.foto));
  res.json({ ok: true, fotos: await data.fotosDe(c.cuenta_id, c.id) });
}));

/* ---------- fotos de progreso (el entrenador las ve, puede subir en una clase presencial y borrar) ---------- */
app.get('/api/clientes/:id/fotos', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  res.json({ fotos: await data.fotosDe(req.cuentaId, c.id), hoy: hoy() });
}));

app.post('/api/clientes/:id/fotos', auth, subidaFoto, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  const fotos = await recibirFoto(req, res, c, 'entrenador');
  if (fotos) res.json({ ok: true, fotos });
}));

app.get('/api/clientes/:id/fotos/:foto', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  await enviarFoto(req, res, c);
}));

app.delete('/api/clientes/:id/fotos/:foto', auth, ruta(async (req, res) => {
  const c = await alumnoDeLaCuenta(req, res);
  if (!c) return;
  await data.borrarFoto(req.cuentaId, c.id, String(req.params.foto));
  res.json({ ok: true, fotos: await data.fotosDe(req.cuentaId, c.id) });
}));

app.get('/api/alumno/:token/registro', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  res.json({ registros: await data.registroDe(c.cuenta_id, c.id), hoy: hoy() });
}));

// Carga o corrige el registro de un día (hoy o uno anterior, nunca futuro).
app.put('/api/alumno/:token/registro/:fecha', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('seg:' + req.params.token, 120, 60))
    return res.status(429).json({ error: 'Guardaste muchos registros seguidos. Esperá un momento.' });
  if (!fechaRegistro(req.params.fecha))
    return res.status(400).json({ error: 'Elegí un día de hoy para atrás: no se pueden cargar días que no pasaron.' });
  const r = revisarRegistro(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  await data.guardarRegistro(c, req.params.fecha, r.valores);
  res.json({ ok: true, registros: await data.registroDe(c.cuenta_id, c.id) });
}));

app.delete('/api/alumno/:token/registro/:fecha', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!esFecha(req.params.fecha)) return res.status(400).json({ error: 'Esa fecha no es válida.' });
  await data.borrarRegistro(c, req.params.fecha);
  res.json({ ok: true, registros: await data.registroDe(c.cuenta_id, c.id) });
}));

/* ---------- cuestionario del alumno ---------- */
app.get('/api/alumno/:token/cuestionario', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const q = await data.cuestionarioDe(c.cuenta_id, c.id);
  const ultimo = await data.envio(c.cuenta_id, c.id);
  if (!q) return res.json({ estado: 'no_enviado', ultimo });
  res.json({ estado: q.estado, obligatorio: q.obligatorio, secciones: q.secciones, preguntas: q.preguntas,
             borrador: q.borrador || {}, paso: q.paso, pendientes: q.pendientes, alcance: q.alcance,
             completado: q.completado, ultimo });
}));

// Se guarda solo mientras responde: al salir de cada campo y cada pocos segundos.
app.put('/api/alumno/:token/cuestionario/borrador', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('cuest:' + req.params.token, 900, 60))
    return res.status(429).json({ error: 'Guardaste muchas veces seguidas. Esperá un momento.' });
  const q = await data.cuestionarioDe(c.cuenta_id, c.id);
  if (!q || q.estado === 'completado') return res.status(409).json({ error: 'No tenés un cuestionario para responder.' });
  const { respuestas, paso } = req.body || {};
  const p = numeroEn(paso, 0, 30);
  const estado = await data.guardarBorrador(c, q, respuestas, p === null ? null : Math.floor(p));
  res.json({ ok: true, estado });
}));

app.post('/api/alumno/:token/cuestionario/enviar', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('cuest:' + req.params.token, 900, 60))
    return res.status(429).json({ error: 'Probaste muchas veces seguidas. Esperá un momento.' });
  const q = await data.cuestionarioDe(c.cuenta_id, c.id);
  if (!q || q.estado === 'completado') return res.status(409).json({ error: 'No tenés un cuestionario para responder.' });
  const { respuestas, errores } = revisarRespuestas(q, (req.body || {}).respuestas);
  if (Object.keys(errores).length)
    return res.status(400).json({ error: 'Revisá las respuestas marcadas en rojo.', errores });
  const r = await data.enviarCuestionario(c, q, respuestas);
  res.json({ ok: true, version: r.version });
}));

/* ---------- documentos del alumno ---------- */
// Solo los propios: el plan y la guía vigentes de este alumno, o la guía general de su profe.
async function documentoDelAlumno(req, res, c) {
  const d = (await data.q('SELECT * FROM documentos WHERE id = ?', [String(req.params.id)]))[0];
  if (!d) { res.status(404).json({ error: 'Este documento ya no está disponible.' }); return null; }
  const suyo = d.cuenta_id === c.cuenta_id && d.vigente &&
    (d.cliente_id === c.id || (d.cliente_id == null && d.tipo === 'guia' &&
      !(await data.documentoVigente(c.cuenta_id, c.id, 'guia'))));
  if (!suyo) { res.status(403).json({ error: 'No tenés acceso a este documento.' }); return null; }
  return d;
}

app.get('/api/alumno/:token/documentos/:id/archivo', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const d = await documentoDelAlumno(req, res, c);
  if (!d) return;
  enviarPDF(res, d, await data.archivoDocumento(d), req.query.descargar === '1');
}));

app.post('/api/alumno/:token/documentos/:id/visto', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const d = await documentoDelAlumno(req, res, c);
  if (!d) return;
  await data.marcarVisto(d, c.id);
  res.json({ ok: true });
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
  const { item_id, ejercicio_id, numero, kg, reps, rir } = req.body || {};
  const semana = semanaQueAnota((req.body || {}).semana);
  if (semana === undefined) return semanaMal(res);
  if (!item_id && !ejercicio_id)
    return res.status(400).json({ error: 'No sabemos de qué ejercicio es esta serie.' });
  if (rir != null && rir !== '' && !RIRS.includes(rir))
    return res.status(400).json({ error: 'Elegí la intensidad de la lista (RIR 3-2, 2-1, 1-0 o fallo).' });
  const pesoOk = numeroEn(decimal(kg), ...RANGOS.kg), repsOk = numeroEn(reps, ...RANGOS.reps);
  if (pesoOk === null || repsOk === null)
    return res.status(400).json({ error: 'Revisá el peso y las repeticiones: hay algo raro en esos números.' });
  const nOk = numero == null ? null : numeroEn(numero, 1, 20);
  if (numero != null && nOk === null)
    return res.status(400).json({ error: 'Ese número de serie no es válido.' });
  const r = await data.registrarSerie(c, { item_id, ejercicio_id, numero: nOk, kg: pesoOk, reps: repsOk, rir: rir || null, semana, fecha: (req.body || {}).fecha });
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio en tu rutina.' });
  if (r.error) return noSeAnota(res, r.error);
  if (r.tope) return res.status(400).json({ error: 'Tu profe te pidió ' + r.tope + (r.tope === 1 ? ' serie' : ' series') +
    ' en este ejercicio. Si querés cambiar una, tocá el lápiz.' });
  res.json({ series: await data.seriesDeLaSemana(c.cuenta_id, c.id, ...(await semanaActual(c, semana))) });
}));

app.delete('/api/alumno/:token/series/:id', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  const semana = semanaQueAnota(req.query.semana);
  if (semana === undefined) return semanaMal(res);
  const r = await data.borrarSerie(c, req.params.id);
  if (r.error) return noSeAnota(res, r.error);
  res.json({ series: await data.seriesDeLaSemana(c.cuenta_id, c.id, ...(await semanaActual(c, semana))) });
}));

app.post('/api/alumno/:token/observacion', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('obs:' + req.params.token, 120, 60))
    return res.status(429).json({ error: 'Guardaste muchas observaciones seguidas. Esperá un momento.' });
  const { item_id, ejercicio_id, texto } = req.body || {};
  const semana = semanaQueAnota((req.body || {}).semana);
  if (semana === undefined) return semanaMal(res);
  if (!item_id && !ejercicio_id)
    return res.status(400).json({ error: 'No sabemos de qué ejercicio es esta observación.' });
  if (String(texto || '').length > 500)
    return res.status(400).json({ error: 'La observación es muy larga. Contala en menos palabras.' });
  const r = await data.guardarObservacion(c, { item_id, ejercicio_id, texto, semana, fecha: (req.body || {}).fecha });
  if (!r) return res.status(404).json({ error: 'No encontramos ese ejercicio en tu rutina.' });
  if (r.error) return noSeAnota(res, r.error);
  res.json({ observaciones: await data.observacionesDeLaSemana(c.cuenta_id, c.id, ...(await semanaActual(c, semana))) });
}));

// El alumno termina el entrenamiento del día y cuenta cómo le fue.
app.post('/api/alumno/:token/sesion', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!limitar('ses:' + req.params.token, 60, 60))
    return res.status(429).json({ error: 'Cerraste el entrenamiento muchas veces seguidas. Esperá un momento.' });
  const b = req.body || {};
  const { dia_id, esfuerzo, nota, duracion, sensacion } = b;
  if (!dia_id) return res.status(400).json({ error: 'No sabemos qué día de la rutina terminaste.' });
  const semana = semanaQueAnota(b.semana);
  if (semana === undefined) return semanaMal(res);
  const esf = esfuerzo == null || esfuerzo === '' ? null : numeroEn(esfuerzo, 1, 10);
  if (esfuerzo != null && esfuerzo !== '' && (esf === null || !Number.isInteger(esf)))
    return res.status(400).json({ error: 'El esfuerzo va del 1 al 10.' });
  const texto = String(nota || '').trim();
  if (texto.length > 500) return res.status(400).json({ error: 'El comentario es muy largo. Contalo en menos palabras.' });
  if (sensacion != null && sensacion !== '' && !SENSACIONES.includes(sensacion))
    return res.status(400).json({ error: 'Elegí cómo te fue de la lista.' });
  // La duración la mide el celular; si viene algo raro, no se guarda.
  const minutos = numeroEn(duracion, 0, 600);
  // Solo se toca lo que vino: elegir la sensación del día no borra el esfuerzo que ya había puesto.
  const v = {};
  if ('esfuerzo' in b) v.esfuerzo = esf;
  if ('nota' in b) v.nota = texto || null;
  if ('duracion' in b) v.duracion = minutos === null ? null : Math.round(minutos);
  if ('sensacion' in b) v.sensacion = sensacion || null;
  const r = await data.terminarSesion(c, { dia_id, ...v, semana, fecha: b.fecha });
  if (!r) return res.status(404).json({ error: 'No encontramos ese día en tu rutina.' });
  if (r.error) return noSeAnota(res, r.error);
  res.json({ sesiones: await data.sesionesDeLaSemana(c.cuenta_id, c.id, ...(await semanaActual(c, semana))) });
}));

app.post('/api/alumno/:token/indicacion-leida', ruta(async (req, res) => {
  const c = await alumnoDelLink(req, res);
  if (!c) return;
  if (!await data.marcarLeida(c, String((req.body || {}).id || '')))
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

// Una ruta de la API que no existe responde en JSON, no con la página ni con texto de Express.
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontramos lo que pediste.' }));

app.use((err, req, res, next) => {
  // Archivo o pedido más grande de lo permitido: se avisa claro en vez de un error genérico.
  if (err && err.type === 'entity.too.large')
    return res.status(413).json({ error: req.path.includes('documentos') ? MAL_PDF : 'El pedido es demasiado grande.' });
  if (err && err.type === 'entity.parse.failed')
    return res.status(400).json({ error: 'El pedido llegó mal armado. Recargá la página y probá de nuevo.' });
  // Un objeto donde va un texto ({ "nombre": { ... } }) no es un error nuestro: es un pedido mal armado.
  if (err instanceof DatoInvalido || (err instanceof TypeError && /convert object to primitive/.test(err.message)))
    return res.status(400).json({ error: 'El pedido trae datos con un formato que no esperábamos. Recargá la página y probá de nuevo.' });
  // El log no lleva la ruta completa: en /api/alumno/... va el link del alumno.
  console.error('Error en', req.method, req.path.replace(/\/api\/alumno\/[^/]+/, '/api/alumno/***'), '->', err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Se nos complicó del lado del servidor. Probá de nuevo en un momento.' });
});
process.on('unhandledRejection', e => console.error('Promesa sin capturar:', e));

const PORT = process.env.PORT || 3000;
prepararBase()
  .then(() => app.listen(PORT, () => console.log('SmartTrainner escuchando en el puerto ' + PORT)))
  .catch(e => { console.error('No pudimos preparar la base:', e.message); process.exit(1); });
