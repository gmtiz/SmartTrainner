# Configurar el envío de mails

SmartTrainner manda tres mails:

- **Link para cambiar la contraseña** ("Me olvidé la contraseña" en la pantalla de entrada). Vence en una hora y sirve una sola vez.
- **Aviso de contraseña cambiada**: sale después de cada cambio (desde Configuración o con el link). Si no fue el dueño, se entera.
- **Mail de prueba**: desde el panel de admin (pestaña Cuentas → "Envío de mails" → "Mandarme un mail de prueba"). Va siempre al mail del admin.

Funciona con **Resend** o con **Brevo** (se usa el que tenga la clave cargada; si están las dos, Resend).

## Opción A: Resend (recomendada)

1. Creá una cuenta en https://resend.com.
2. **Domains → Add Domain**: cargá tu dominio (ej. `smarttrainner.com.ar`). Resend te da 3 o 4 registros DNS (SPF, DKIM y opcionalmente DMARC/MX). Cargalos en donde compraste el dominio (NIC.ar, Cloudflare, DonWeb...). En unos minutos aparece **Verified**.
   - Sin dominio verificado, Resend solo deja mandar desde `onboarding@resend.dev` **y solo a tu propio mail**: los PT no reciben nada. El panel de admin lo avisa.
3. **API Keys → Create API Key** con permiso "Sending access". Copiala (empieza con `re_`).

## Opción B: Brevo (gratis hasta 300 mails por día)

1. Creá una cuenta en https://www.brevo.com.
2. **Senders, Domains & Dedicated IPs → Domains**: agregá y autenticá tu dominio (registros DKIM y DMARC). Si no tenés dominio, podés verificar un remitente suelto (un Gmail), pero va a caer más seguido en spam.
3. **SMTP & API → API Keys → Generate**. Copiala (empieza con `xkeysib-`).

## Variables de entorno (en Render: Environment)

| Variable | Ejemplo | Para qué |
|---|---|---|
| `RESEND_API_KEY` | `re_xxxxxxxx` | Clave de Resend (o `BREVO_API_KEY` si usás Brevo) |
| `MAIL_DESDE` | `SmartTrainner <hola@smarttrainner.com.ar>` | Remitente. La dirección tiene que ser del dominio verificado |
| `URL_APP` | `https://smarttrainner.onrender.com` | Dirección pública de la app, sin barra final. Los links de los mails se arman con esto (nunca con el Host del pedido) |
| `NODE_ENV` | `production` | En producción, si falta el proveedor, el link **no** se escribe en el log |

Además, para el resto de la seguridad: `JWT_SECRET` (64 caracteres al azar: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), `ADMIN_EMAIL` (tu mail) y `TRUST_PROXY=1` en Render.

## Probar que anda

1. Guardá las variables y dejá que Render reinicie. En el log de arranque no tiene que aparecer ningún `AVISO (mails)`.
2. Entrá con la cuenta de admin → **Cuentas** → tarjeta **Envío de mails**: tiene que decir **listo**.
3. Tocá **Mandarme un mail de prueba**. Si el proveedor lo rechaza, el cartel muestra su explicación (dominio sin verificar, clave mala, etc.).
4. Cerrá sesión, tocá **Me olvidé la contraseña** con tu mail y seguí el link.

## Si un PT no recibe el mail

- Que revise spam/promociones.
- Desde el panel de admin, en su tarjeta: **Mandarle link de contraseña** (lo manda y además lo copia) o **Copiar link de contraseña** para pasárselo por WhatsApp. Vence en una hora.
- Por seguridad, "Me olvidé la contraseña" acepta 3 pedidos por hora para un mismo mail y 8 por hora desde una misma conexión.
