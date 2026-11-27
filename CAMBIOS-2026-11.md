# SmartTrainner · Cambios de noviembre 2026

## Lo que pediste arreglar

**1. Registros al revés.** En la ficha del alumno ("Lo que carga tu alumno") y en el progreso detallado, las series salían de la última a la primera, igual que los ejercicios y los días. Ahora se ven en el orden en que se hicieron: días por fecha, ejercicios en el orden de la rutina y series de la 1 en adelante. Arriba queda la semana más nueva. En el progreso detallado, las semanas van en orden (Semana 1, 2, 3...).

**2. Semana por semana con notas.** Hay una pestaña nueva en la ficha, **Semana por semana**. Ahí recorrés cada semana de la rutina (las que pasaron y las que vienen) y ves lo que anotó el alumno en cada ejercicio. Debajo de cada ejercicio le podés dejar una **nota para esa semana**, aunque todavía no haya llegado. El alumno la ve en su rutina, debajo del ejercicio, cuando está en esa semana. Si el plan se renueva y arranca otro ciclo, las notas viejas no se repiten.

**3. Los pesos de la última vez.** Cuando el alumno entra a su semana, cada ejercicio muestra **"La última vez"** con la fecha y lo que levantó en cada serie (por ejemplo, 40 kg × 9 · 42,5 kg × 8). Además, en cada campo de peso aparece de fondo el peso que usó en esa misma serie. Si renovaste la rutina, se busca por el ejercicio, así que en la rutina nueva también ve lo del mes anterior. Esto también aparece en el modo entrenando.

## Lo que entró del documento de especificación

- **Cuestionario de individualización.** Viene precargado con las 27 preguntas. A cada alumno nuevo le llega como obligatorio: hasta que lo envía no ve el resto de la app, pero puede cortar y seguir otro día porque se guarda solo. Va de a una sección por pantalla, con validación y revisión final. Las preguntas condicionales aparecen y desaparecen solas, y las que quedan ocultas no se guardan.
  - Entrenador: pestaña **Cuestionario** en la ficha, con la tarjeta "A tener en cuenta", las respuestas por sección, el historial de versiones, la impresión y el pedido de actualización ("solo lo nuevo" o "que lo revise completo").
  - Editor de preguntas: podés agregar, editar, duplicar, quitar y reordenar con ↑↓, y armar condiciones. Se usa para la plantilla base (en **Configuración**) y para la copia de cada alumno.
  - Los alumnos que ya existían quedan "No enviado" y su app no se bloquea. Se lo mandás desde la ficha o a varios a la vez desde la lista ("Enviar cuestionario"), como obligatorio u opcional.
  - El peso, la cintura y el cuello que contesta pasan a ser su primer registro corporal.
- **Plan nutricional (PDF).** Lo subís en la pestaña **Documentos** de la ficha y el alumno lo ve dentro de su app, con zoom y botón para descargarlo. Le podés dejar una nota. Ves si lo abrió y cuándo. Si lo reemplazás, el anterior queda en el historial y lo podés restaurar.
- **Cómo empezar (PDF).** Subís una guía general en Configuración y la ven todos tus alumnos. A uno en particular le podés cargar una propia. El alumno la tiene en su propia pestaña y destacada en el inicio hasta que la abre.
- **Registro corporal.** El alumno carga peso, cintura y cuello del día (o de un día anterior, nunca futuro). Ve su último peso, el promedio de 7 días, la diferencia contra la semana anterior y los gráficos (4 semanas, 3 meses o todo). Si el peso salta más de 2 kg, la app le pregunta antes de guardar. Vos lo ves en la pestaña **Registro corporal** de la ficha, con tabla y Exportar CSV. En la lista de alumnos ves el último pesaje, la tendencia ▲▼ y el aviso "Sin registrar hace X días".
- **App del alumno con menú:** Inicio · Registro · Nutrición · Cómo empezar · Perfil. Un punto naranja marca lo que todavía no abrió. En el inicio aparecen "¿Ya te pesaste hoy?" y el aviso del cuestionario.

## Decisiones tomadas

- **Los PDFs se guardan en la base de datos (Turso), partidos en pedazos.** El disco de Render se borra en cada deploy. Así no hace falta contratar S3 ni un disco pago, y los archivos sobreviven a los deploys. Se aceptan solo PDFs reales (se revisa el contenido, no la extensión), de hasta 15 MB. Se guardan las últimas 10 versiones por alumno.
- **El registro corporal usa la misma tabla del "peso de hoy" que ya cargaban los alumnos:** no se pierde nada de lo anterior.
- **El visor de PDF es PDF.js** (como recomendaba el documento) y se sirve desde nuestro propio servidor, sin abrir la seguridad de la página.
- **El cuestionario no es solo una pantalla:** también el servidor revisa las respuestas. Ningún alumno puede abrir los datos ni los archivos de otro.
- **Fuera de esta versión** (como decía el documento, o por ser opcional): el % de grasa estimado, las notificaciones y arrastrar preguntas con el mouse (se reordenan con flechas, que también andan en el celular).
- Se corrigió de paso un detalle: fechas imposibles como 31/02 ya no se aceptan en ningún lado.

## Pruebas

Hay una prueba nueva, `pruebas-seguimiento.js`, con 127 casos: orden de los registros, notas por semana, "la última vez", registro corporal, cuestionario completo y documentos (incluye un .docx renombrado, un PDF de 20 MB y un alumno que intenta abrir el PDF de otro). En total pasan **905 pruebas** de las seis baterías. También se probó en el navegador, en tamaño celular y en compu, y la migración sobre una base de la versión anterior.
