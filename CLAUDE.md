# SmartTrainner

SaaS para personal trainers (PT): banco de ejercicios, armado de rutinas, plantillas, turnos/asistencias y seguimiento del alumno. Cada PT es una "cuenta" y todo lo demás cuelga de ella (multi-cuenta). El alumno entra sin contraseña por un link con token (`/r/:token`).

Idioma: el código, los comentarios, los mensajes de error y la UI están en **español rioplatense** ("Volvé a entrar"). Mantener ese idioma y estilo. Zona horaria por defecto: `America/Argentina/Buenos_Aires`.

## Stack

- **Backend:** Node >= 18, Express 4, `@libsql/client` (Turso/SQLite), `jsonwebtoken`, `bcryptjs`. Todo el backend está en un solo archivo: `server.js`.
- **Frontend:** un único `public/index.html` con React en JSX dentro de `<script type="text/babel">`. El servidor lo **compila con Babel al arrancar** (`armarFrontend()` en `server.js`) y lo sirve como `/app.<huella>.js`. Hay que reiniciar el servidor para ver cambios en el frontend.
- `public/plantilla-carga.xlsx`: plantilla de Excel para importar ejercicios/rutinas. Si existe `public/vendor/xlsx.full.min.js` se usa en lugar de la copia de unpkg.
- **App instalable (PWA):** `/manifest.webmanifest` (entrenador) y `/r/:token/manifest.webmanifest` (alumno, arranca en su rutina y lleva la marca del profe). `/r/:token` reemplaza el link del manifiesto en el HTML: no sacar `href="/manifest.webmanifest"` de `index.html` (el arranque lo exige). `public/sw.js` es el service worker: solo guarda páginas, código, íconos, React/fuentes y `GET /api/alumno/...`; **nunca datos del entrenador**. Si se cambia cómo guarda, subir `VERSION`. Se sirve con su propia CSP (necesita `connect-src` a unpkg y Google Fonts). Íconos en `public/icons/`.

## Comandos

```bash
npm install
npm start                      # node server.js
```

Variables de entorno: `TURSO_URL`, `TURSO_TOKEN`, `JWT_SECRET` (obligatoria, >= 32 caracteres), `ADMIN_EMAIL`, `PORT` (3000 por defecto), `TRUST_PROXY` (1), `ZONA_HORARIA`, `URL_APP`, `MAIL_DESDE`, `RESEND_API_KEY` / `BREVO_API_KEY` (envío de mails de recuperación), `NODE_ENV=production` (en producción). Ver `CONFIGURAR-MAIL.md`.

### Pruebas

No hay framework: son scripts sueltos que pegan contra un servidor levantado. Primero el servidor, en otra terminal las pruebas:

```bash
# terminal 1
TURSO_URL="file:test.db" JWT_SECRET="test123456" PORT=3210 npm start
# terminal 2
node pruebas.js            # API general
node pruebas-plan.js       # plan mensual, renovación, login (toca la base directo)
node pruebas-seguridad.js  # importación, cookie de sesión, admin, marca propia
node pruebas-negocio.js    # cobros, pantalla Hoy, reportes, app instalable (toca la base directo)
node pruebas-entreno.js    # prescripción (descanso, RPE, tempo, superseries) y modo entrenando
node pruebas-seguimiento.js  # orden de registros, notas por semana, "la última vez", registro corporal, cuestionario y PDFs
node pruebas-semanas.js    # programa por semanas, series/reps/objetivo por semana, RIR, sensaciones, indicaciones y cobro (toca la base directo)
node pruebas-progreso.js   # tope de series del alumno, ordenar días, fotos de progreso, primer pago que cubre el mes y borrar pagos (toca la base directo)
node pruebas-vulnerabilidad.js  # ataque entre cuentas por TODAS las rutas (IDOR), JWT, CSRF, SQLi, archivos, fuerza bruta, recuperación de clave, mails, cabeceras (toca la base directo)
node pruebas-medianoche.js  # entrenar de noche: cruce de las 00:00 y cambio de semana (levanta su propio servidor con el reloj cambiado, no necesita la terminal 1)
node pruebas-pasado.js     # semanas y días terminados cerrados, permiso del profe para completarlos y series sin duplicar (también levanta su propio servidor)
```

En PowerShell: `$env:TURSO_URL="file:test.db"; $env:JWT_SECRET="test123456"; $env:PORT=3210; npm start`. Antes de cada cambio en el backend, correr las once, con la base de prueba borrada antes (`test.db*`): `pruebas.js` cuenta cuentas y alumnos y falla sobre una base usada. `pruebas-seguridad.js` firma sesiones con `JWT_SECRET`: tiene que ser el mismo que usa el servidor.

**Node:** `@babel/core` 8 es solo ESM y `server.js` lo carga con `require()`. Eso necesita Node >= 20.19 o >= 22.12; con Node 20.17 el servidor no arranca (`ERR_REQUIRE_ESM`). En esta máquina hay Node 22.13 instalado con nvm.

## Arquitectura (server.js)

- Orden del archivo: cabeceras de seguridad y CSP -> compilación del frontend -> cliente de base -> tablas/migraciones (`TABLAS` + `ALTER TABLE ... ADD COLUMN` si faltan) -> mail -> auth -> capa `data.*` -> rutas `/api/...` -> `/api/alumno/:token/...` (público) -> `/api/salud` -> manejador de errores.
- **La fuente de verdad del esquema es el arreglo `TABLAS` de `server.js`**, que se aplica solo al arrancar. `schema.sql` es una versión vieja y **incompleta** (le faltan `turnos`, `grupos`, `plantillas*`, `recuperaciones`, `observaciones`, `indicaciones`, `asistencias`, `mensajes`). Si se cambia el esquema, tocar `server.js`.
- Las rutas se escriben como `app.<verbo>(ruta, auth, ruta(async (req, res) => {...}))`. El helper `ruta()` manda los errores async al manejador. `soloAdmin` restringe las de admin.
- **Aislamiento por cuenta:** casi toda tabla tiene `cuenta_id`, y toda consulta debe filtrar por `req.cuentaId`. No escribir consultas que lean o modifiquen por `id` sin ese filtro.
- Los ids se generan con `uid()` (hex), los links de alumno con `codigo()` (16 caracteres).
- Planes: vencen el mismo día del mes siguiente (`sumarMes`, con `dia_cobro` como ancla); se puede renovar `VENTANA_RENOVAR` (7) días antes.
- Cobros: tabla `pagos`. `POST /api/clientes/:id/pagos` anota el pago y renueva el plan (`data.pagarPlan`: como `renovarPlan`, pero si paga por adelantado corre el vencimiento un mes sin cortar el ciclo). El **primer pago** que se registra arranca el plan (`data.primerPago`): `inicio` = fecha del pago, vence un mes después, y los programas por semanas sin series anotadas pasan su `arranque` a ese día. Si faltan más de 7 días y el período actual no tiene un pago que lo cubra (`data.periodoPagado`: un pago con `vence >= clientes.vence`), el pago cubre ese mes y no mueve el vencimiento (`plan.cubre`); si ya estaba pagado, es adelantado. Con `renovar: false` solo anota la plata. Cada pago que movió el plan guarda `inicio_antes`/`vence_antes`/`dia_antes`: al borrarlo, el plan vuelve a eso si es el último pago que lo movió y el vencimiento no cambió después (`restaurado`). `clientes` guarda `precio` (cuota), `nacimiento`, `creado` (alta) y `baja` (la pone `borrarCliente`), que usan los reportes.
- `GET /api/hoy` arma la pantalla de inicio (`data.tablero`). `GET /api/negocio?mes=AAAA-MM` devuelve la caja del mes para todos los planes, y `reportes` solo con `limites(plan).reportes` (plan completo).
- Prescripción: `rutina_items` y `plantilla_items` tienen `descanso` (segundos, 0 a 900), `intensidad` (texto libre: "RPE 8", "RIR 2", "70%"), `tempo` y `bloque` (superserie, letra A a F; la misma letra va seguida). Se validan con `revisarPrescripcion()`; al editar, lo que no viene en el pedido se conserva. Toda copia de ítems (duplicar, renovar, plantilla ↔ rutina) tiene que llevar los cuatro con `extrasDe()`. La importación desde Excel todavía no los trae.
- Series especiales: `bloque_tipo` (`biserie` 2 ejercicios, `triserie` 3, `superserie` 2 a 6, `antagonista` 2; `TIPOS_BLOQUE` en server.js, `TIPOS_SERIE` en el frontend). Va en `EXTRAS`, así que se copia con el resto. Todo el bloque comparte el tipo (`data.alinearBloque`: si se pide un tipo pasa a todo el bloque; si no, lo hereda; cambiar de letra sin tipo toma el del bloque nuevo). `POST /api/dias/:id/bloques` y `/api/plantilla-dias/:id/bloques` con `{ tipo, ids, letra? }` arman o rearman el bloque (primera letra libre, ejercicios seguidos en el orden de `ids`, en el lugar del primero; un bloque que queda con uno solo se deshace); `DELETE .../bloques/:letra` lo deshace. Sin tipo (bloques viejos) se muestra como superserie.
- Modo entrenando: el alumno cierra el día con `POST /api/alumno/:token/sesion` (tabla `sesiones`, una por día de rutina y fecha; esfuerzo 1 a 10, comentario y minutos). El PT lo ve en la ficha (`sesiones`) y en Hoy. El temporizador, el sonido y la pantalla prendida (Wake Lock) viven solo en el frontend (`ModoEntreno`), y el avance se guarda en `localStorage` por 4 horas para retomar. "Salir" no lo borra (queda con `fuera: true`): volver a ese día sigue el cronómetro desde el arranque ("Seguir entrenando"); terminar el día sí lo borra. La cabecera muestra el cronómetro (`Cronometro`) y al cerrar la duración se puede corregir (1 a 600 min, vacío = sin dato).
- Aviso del fin del descanso: `MODOS_AVISO` (sonido y vibración / solo vibración / silencio), en `localStorage` (`st_aviso_descanso`), por celular. Se cambia con la campanita (`BotonAviso`) o en Perfil. Sin `navigator.vibrate` (iPhone) solo hay sonido o silencio. Los últimos 3 segundos hacen un pitido corto.
- Descanso del alumno: `clientes.descanso_pref` (15 a 600 s) y `descanso_siempre`; `PUT /api/alumno/:token/preferencias` con `{ descanso, descanso_siempre }` (solo se toca lo que viene; `descanso: null` vuelve a los 90 s y apaga "siempre"). El alumno lo recibe en `preferencias`. Vale donde el profe no puso pausa; con `descanso_siempre`, en todos salvo pausa 0 (`segundosDescanso` en el frontend). El PT lo ve en la ficha.
- Vista del alumno: los días se despliegan. Arranca abierto solo el que le toca (`diaQueToca`: el del `dia_sugerido` de hoy si no lo hizo, si no el primero sin terminar de la semana) y hay atajos D1, D2... con más de dos días.
- Semanas del alumno: `FilaSemanas` muestra todas (S1, S2...) como lista, actual, a medias o falta, con `semanas` de `GET /api/alumno/:token` (`data.resumenSemanas`: días terminados de los que tienen ejercicios, y `algo` si anotó series). Se puede mirar cualquiera hasta `semanas_totales`; solo se anota en la que está en curso. Cambiar de semana pasa por `irASemana`: si falla la red, se queda en la que estaba y avisa.
- Ventana de cuota (`VentanaCuota`): se abre al entrar el día antes y el día del vencimiento (`dias_para_vencer` 1 o 0), una vez por día (`st_cuota_<token>` en `localStorage`), también sin pagos registrados y en la pantalla del cuestionario. Sin conexión no sale. Es aparte del cartel fijo `AvisoPago`.
- Cartel de instalar (`AvisoInstalar`): "Ahora no" lo esconde 7 días; con `fijo` (Perfil del alumno) está siempre hasta instalarla. Sin `beforeinstallprompt` se dan los pasos según el celular (`pasosInstalar`: iPhone, Samsung, Android, y dentro de Instagram/Facebook). `st_instalada_<ruta>` recuerda que ya está instalada.
- Orden de registros: `ordenarSeries()` deja días por fecha, ejercicios por `rutina_items.orden` y series por número (la semana más nueva primero).
- Semana por semana: `notas_semana` (nota del PT por ítem, semana y `ciclo` = `clientes.inicio`, así una renovación no hereda notas). `GET /api/clientes/:id/semana` arma la vista del PT; el alumno recibe `notas` y `ultima_vez` (`data.ultimaVez`: lo último antes de la semana que mira, por ítem y si no por ejercicio) en `GET /api/alumno/:token`.
- Registro corporal: usa la tabla `seguimiento` (un registro por alumno y día, índice único) con `cintura`, `cuello`, `origen`. `peso` puede ser NULL: lo que espera peso filtra `peso IS NOT NULL`. Rangos en `RANGO_CORPORAL`.
- Cuestionario: plantilla precargada en `cuestionario-base.json`; `cuestionario_base` (una por cuenta, sin fila = la precargada), `cuestionarios` (copia por alumno, estados pendiente/en_progreso/completado/actualizacion; sin fila = no enviado) y `cuestionario_envios` (foto de preguntas + respuestas). `POST /api/clientes` le asigna uno obligatorio salvo `cuestionario: false` (la importación desde Excel no asigna). Validación en `revisarCuestionario` / `revisarRespuestas`; el frontend repite las reglas en `visiblesCuest` / `errorDeRespuesta`.
- Documentos (PDF): tabla `documentos` + `documento_partes` (BLOB de 512 KB) + `documento_vistas`. **Se guardan en la base porque el disco de Render es efímero.** Se suben con el PDF crudo en el cuerpo (`express.raw`, header `X-Nombre`), máx. 15 MB, y se valida `%PDF-`. Solo se sirven por la API (`no-store`). El visor es PDF.js 3.11.174, copiado en `public/vendor/pdfjs-3.11.174/` (no como dependencia npm), con `isEvalSupported: false`.
- Programa por semanas: `rutinas.semanas` (1 a 24) y `rutinas.arranque`. Con duración, las semanas se cuentan desde `arranque` y no se cortan al renovar el plan; sin duración siguen `clientes.inicio` como antes. Todo pasa por `relojDe(cliente, rutina)` (semana en curso, total, ciclo de notas = `'programa'` o `clientes.inicio`); las escrituras del alumno usan `data.jornada` / `semanaActual`.
- Entrenar de madrugada (`data.jornada`): la fecha y la semana de series, observaciones y cierres del alumno salen de ahí, **no de `hoy()`**. Entre las 00:00 y `HORA_CORTE` (4) se puede terminar lo del día anterior: si cambió la semana, el alumno elige (la anterior con fecha de ayer, o la nueva); sin elegir, sigue en la anterior si ayer dejó un día con series y sin cerrar. Si la semana es la misma, el día que hizo ayer sigue con fecha de ayer. El celular manda `semana` en cada escritura (`?semana=` al borrar); una que ya no se puede tocar da 409 con `semana_cerrada`. `GET /api/alumno/:token` devuelve `semana_activa` (donde puede anotar; el frontend usa esa, no `semana_en_curso`), `margen` (`{ anterior, nueva, fecha, hasta }` o null) y `fechas_dia`; el header `X-Sigue` lleva la semana del entrenamiento abierto en el celular (`st_entreno_<token>` guarda `semana`). Cuota, turnos y registro corporal siguen con el día real.
- Lo pasado está cerrado para el alumno: las semanas anteriores y, en la semana en curso, los días que ya terminó en otra fecha (`dias_cerrados`; un día sin terminar se puede seguir otro día). El profe lo abre por alumno con `PUT /api/clientes/:id/edicion-pasada` `{ activa }` (`clientes.editar_pasado` = fecha en que lo activó, NULL = cerrado); **no vence, dura hasta que lo apague**. Todo se decide en `data.jornada`, que devuelve `{ error }`: 'cerrada' (409 `semana_cerrada`), 'terminado' (409 `dia_cerrado`) o 'fecha' (400). Lo que se carga con permiso lleva la fecha en que hizo ese día (la del cierre, la de sus series o, si no hay nada, la que elige el alumno en `fecha`, dentro de esa semana), nunca la de hoy, y queda con `tardia = 1` en `series_log` / `sesiones` ("cargado después" para el profe). Solo sirve para la rutina actual y su ciclo: sin duración, al renovar el plan las semanas vuelven a 1. En el frontend: `PermisoPasado` (ficha y "Semana por semana"), `CartelPasado` y `FechaPasada`.
- Una serie de la rutina es única por ítem, semana y número: corregirla otro día actualiza la misma fila y conserva su fecha. `borrarSerie` respeta los mismos cierres.
- Plan semana por semana: `plan_semanas` (series y reps de un ítem en una semana; sin fila = lo de la rutina; `item_id` de rutina o plantilla, se copia con `data.copiarPlan`). `aplicarSemana()` pone los valores de la semana en los ítems (`series_base`/`reps_base` = lo de la rutina). El "peso objetivo / indicación" por ejercicio es la nota de `notas_semana`. `notas_dia`: indicación para la semana entera (`dia_id = ''`) o para un día. Rutas: `PUT /api/items/:id/semana/:n`, `PUT /api/rutinas/:id/indicacion/:n`, `GET /api/rutinas/:id/plan` (vista general), `POST /api/rutinas/:id/plan/copiar`.
- `series_log.rir` ('3-2', '2-1', '1-0', '0-F' = fallo) y `sesiones.sensacion` ('bien', 'costo', 'vida'). En `POST /api/alumno/:token/sesion` solo se toca lo que viene en el pedido. Los ejercicios del grupo "Movilidad" no llevan series en la vista del alumno (`esMovilidad` en el frontend).
- Tope de series: el alumno no puede anotar más series que las pedidas (`cuantasSeries` en server.js y en el frontend; "3-4" = 4). Vale la semana de `plan_semanas` si hay. Una serie ya anotada por encima del tope se puede corregir o borrar, no sumar otra. Las series sin `item_id` no tienen tope.
- Ordenar días: `PATCH /api/rutinas/:id/dias/orden` y `/api/plantillas/:id/dias/orden` con `{ ids }` (todos los días, una vez cada uno). El `dia_sugerido` queda en su lugar (el 1° sigue siendo el lunes) y los nombres "Día N ..." se renumeran (`ordenarDias`; el frontend repite la regla en `renumerarDia`). Agregar un día usa `MAX(orden) + 1`.
- Fotos de progreso: tabla `fotos` (BLOB `datos` + `miniatura`, `pose` frente/perfil/espalda/otra, `fecha`, `origen` alumno/entrenador). El frontend las comprime antes de subir (JPEG 1600 px + miniatura 360 px, `subirFoto`). El cuerpo es miniatura + foto crudas, con `X-Miniatura` (largo de la miniatura), `X-Pose` y `X-Fecha`; se valida el contenido (JPEG/PNG/WebP), máx. 2 MB, 8 por día y 300 por alumno. Se sirven con `no-store` por `/api/alumno/:token/fotos/:id` y `/api/clientes/:id/fotos/:id` (`?mini=1` = miniatura). El service worker no las guarda.
- Indicaciones: `POST /api/indicaciones/:id/quitar` (el alumno deja de verla, queda en el historial con `quitada`); `DELETE` la borra del todo.
- Cobro: `cuentas.cobro_link` y `cobro_alias` (`GET/PUT /api/cobro`, en Configuración). El alumno recibe `cobro` (link y alias) y `aviso_pago`: el cartel de pago (`AvisoPago`, con las formas de pago) sale **siempre mientras el alumno no tenga ningún pago registrado** (`primer_pago`: "Concretá tu pago así puedo empezar a diseñar tu entrenamiento") y, después, solo con 3 días o menos para vencer o con el plan vencido (`DIAS_AVISO_PAGO`). También en la pantalla del cuestionario. En el Perfil siempre ve "Cómo pagar tu plan".
- Recordatorios: el frontend arma links `wa.me` con el texto escrito (`MENSAJE`, `numeroWhatsApp` normaliza teléfonos argentinos). No hay envío automático ni API de WhatsApp.

## Seguridad (no romper)

- La sesión va en cookie `st_sesion` (httpOnly, secure, sameSite strict, path `/api`). Con cookie, toda escritura exige el header `X-ST: 1`. El header `Authorization: Bearer` queda para integraciones y pruebas.
- CSP estricta: solo scripts propios y de unpkg, sin `unsafe-eval` ni scripts inline. No agregar `eval`, `onclick=` inline ni scripts sueltos en el HTML.
- Contraseñas siempre con bcrypt; nunca texto plano ni en logs.
- Hay límite de intentos de login por IP, por eso `TRUST_PROXY` importa detrás de un proxy. Tres frenos: misma cuenta y misma IP (8 / 15 min), fallas desde una IP contra cualquier cuenta (30 / 15 min) y fallas de una cuenta desde cualquier IP (20 / hora). Recuperación: 8 por hora por IP y 3 por hora por mail.
- `pruebas-vulnerabilidad.js` lee las rutas de `server.js` con una expresión regular (`app.<verbo>('/api/...'`): una ruta nueva entra sola en el barrido entre cuentas. Si el parámetro es nuevo, sumarlo en `rellenar()`.
- `data.q` / `data.run` pasan los argumentos por `argsSeguros`: `undefined` pasa a NULL y un objeto o lista corta con 400 (`DatoInvalido`). El JSON descarta las claves `__proto__`, `constructor`, `prototype`, `toString`, `valueOf`, `toJSON`.
- Todo `/api/` sale con `Cache-Control: private, no-store` y `Cross-Origin-Resource-Policy: same-origin` (una ruta puede pisar la caché). Una ruta `/api` que no existe da 404 en JSON.
- Las respuestas de `/api/alumno/...` no llevan `cuenta_id` (`sinInternos`).
- Los mails públicos salen en segundo plano (`enviarMailDeFondo`) para que la demora no delate si el mail existe. Sin proveedor, en `NODE_ENV=production` el link de recuperación no va al log. Usar un link de recuperación lo marca usado con `AND usado IS NULL` antes de cambiar la clave (dos pedidos en paralelo no pasan los dos) y anula los demás; cambiar la clave también los anula y manda aviso por mail (`avisarCambioDeClave`).
- Mails: `estadoMail()` dice qué falta; admin: `GET /api/admin/mail`, `POST /api/admin/mail/prueba` (solo al mail del admin), `POST /api/admin/cuentas/:id/recuperacion` con `{ enviar: true }` lo manda además de devolver el link. Guía en `CONFIGURAR-MAIL.md`.

## Git

- Remoto: `https://github.com/gmtiz/SmartTrainner.git`, rama `main`. El historial son subidas por la web ("Add files via upload").
- `.gitignore` excluye `node_modules/`, `test.db*` y `.env*`: nunca commitear secretos ni bases locales.
- Confirmar con el usuario antes de cada `git push`.
