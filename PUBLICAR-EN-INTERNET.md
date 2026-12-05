# Publicar Mega v6 en Render

Esta versión usa Render para ejecutar la página, Aiven para MySQL y Resend para correos de confirmación y avisos. Los servicios se configuran por separado; las contraseñas y claves privadas se guardan como variables de entorno de Render y nunca en el repositorio.

## 1. Preparar la base Aiven

En MySQL Workbench, conéctate a la instancia Aiven y selecciona `mega_weekend`.

- Para una base nueva, ejecuta `schema.mysql.sql`.
- Para una base existente, haz una copia de seguridad y ejecuta `MIGRATION-REQUERIMIENTOS.sql`, `MIGRATION-CUENTA-Y-CORREO.sql` y `MIGRATION-LLAVES.sql`.

Las migraciones conservan los torneos y sus resultados; no ejecutes `ACTUALIZAR-Y-LIMPIAR-TORNEO.sql` para publicar esta versión.

## 2. Configurar el proveedor de correo

En Resend crea una clave API y verifica el dominio o remitente que usarás. Copia la clave solo a Render. `EMAIL_FROM` debe ser el remitente que Resend autoriza, por ejemplo `TorneoEnVivo <avisos@tu-dominio.com>`.

## 3. Conectar Render con GitHub y Aiven

En Render abre o crea el servicio Web Service conectado al repositorio que contiene la carpeta `Mega v6`. Configura:

- **Root Directory:** `Mega v6` si el repositorio contiene la carpeta superior `MegaWeekend`; si conectas directamente esa carpeta, déjalo vacío.
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Runtime:** Node

En **Environment** agrega las variables privadas:

| Variable | Valor |
| --- | --- |
| `NODE_ENV` | `production` |
| `MYSQL_HOST` | Host de Aiven, sin `https://` |
| `MYSQL_PORT` | Puerto de Aiven |
| `MYSQL_DATABASE` | `mega_weekend` |
| `MYSQL_USER` | Usuario de MySQL de Aiven o de la aplicación |
| `MYSQL_PASSWORD` | Contraseña de ese usuario MySQL |
| `TOURNAMENT_ID` | `1` |
| `ORGANIZER_USER` | Usuario inicial, solo para la primera creación de cuenta |
| `ORGANIZER_PASSWORD` | Contraseña inicial, solo para la primera creación de cuenta |
| `REFEREE_INVITE_CODE` | Código privado de invitación para árbitros |
| `RESEND_API_KEY` | Clave privada de Resend |
| `EMAIL_FROM` | Remitente verificado en Resend |

Render proporciona el puerto web automáticamente. No agregues `PORT` manualmente. No pegues contraseñas ni claves API en los archivos o en GitHub.

## 4. Desplegar y actualizar

Guarda los cambios en GitHub y Render iniciará un despliegue si está habilitado el despliegue automático. También puedes abrir el servicio y usar **Manual Deploy**. La página queda disponible en el dominio `onrender.com` que muestra Render.

## Notas

- Los códigos de confirmación duran 10 minutos y tienen cinco intentos. Si el organizador cambia el correo, se verifica primero el correo actual y después la nueva dirección.
- Cuando un partido cambia a finalizado, se manda un mensaje al correo registrado del organizador si el servicio de correo está configurado.
- En el plan gratuito de Render el servicio puede suspenderse por inactividad y la primera visita posterior puede tardar.
- No uses `TEST_MODE=1` en Render.

