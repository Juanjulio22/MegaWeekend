# Publicar TorneoEnVivo en internet

Esta guía publica el servidor Node.js y la base MySQL en Railway. Así las familias y los árbitros podrán entrar desde otros dispositivos con una dirección HTTPS. La computadora no tendrá que quedarse encendida.

## Antes de empezar

- Necesitas una cuenta de Railway e internet.
- Railway cobra según el plan y el uso. Su plan Hobby figura actualmente a USD 5 al mes e incluye USD 5 de uso; revisa el [precio vigente](https://docs.railway.com/pricing/plans) antes de activar un plan.
- Crea una base MySQL nueva en Railway. La base MySQL que tienes instalada en tu computadora no se publica ni se copia sola. El esquema actualizado comienza sin equipos ni partidos.
- Mantén una sola instancia del servidor: las sesiones de inicio y la actualización en vivo están guardadas en memoria.

## 1. Preparar el proyecto en Railway

Abre en VS Code la carpeta que contiene `package.json` y `server.js`. En la terminal integrada ejecuta, una línea a la vez:

```powershell
npm.cmd install --global @railway/cli
railway login
railway init --name TorneoEnVivo
railway add --database mysql
railway add --service TorneoEnVivo-App
```

`railway login` abrirá el navegador para iniciar sesión. `railway init` crea el proyecto; los siguientes comandos agregan MySQL y el servicio de la aplicación. Si Railway pide un nombre para MySQL, puedes dejar `MySQL`.

## 2. Crear las tablas y el usuario de aplicación en MySQL

En la terminal de VS Code ejecuta:

```powershell
railway connect MySQL --tunnel-only
```

Si la base aparece con otro nombre, reemplaza `MySQL` por ese nombre. El comando imprime un host, un puerto local y credenciales para conectarse desde Workbench, y mantiene abierto un túnel seguro. Déjalo abierto mientras importas la base.

En MySQL Workbench crea una conexión usando los datos que imprimió Railway. Abre y ejecuta `schema.mysql.sql`. Después ejecuta estas instrucciones en Workbench, sustituyendo el texto de ejemplo por una contraseña nueva, larga y exclusiva:

```sql
CREATE USER 'megaweekend_app'@'%' IDENTIFIED BY 'PON_AQUI_UNA_CLAVE_NUEVA';
GRANT SELECT, INSERT, UPDATE, DELETE ON mega_weekend.* TO 'megaweekend_app'@'%';
```

No uses la contraseña de `root` para la aplicación. Cierra el túnel con `Ctrl+C` cuando termines.

## 3. Configurar las variables privadas

En Railway abre el servicio `TorneoEnVivo-App` → **Variables** y agrega:

| Variable | Valor |
| --- | --- |
| `NODE_ENV` | `production` |
| `HOST` | `0.0.0.0` |
| `MYSQL_HOST` | `${{MySQL.MYSQLHOST}}` |
| `MYSQL_PORT` | `${{MySQL.MYSQLPORT}}` |
| `MYSQL_DATABASE` | `mega_weekend` |
| `MYSQL_USER` | `megaweekend_app` |
| `MYSQL_PASSWORD` | La contraseña nueva que diste al usuario `megaweekend_app` |
| `TOURNAMENT_ID` | `1` |
| `ORGANIZER_USER` | `organizadorMega` |
| `ORGANIZER_PASSWORD` | Una contraseña larga y exclusiva para el organizador |
| `REFEREE_INVITE_CODE` | Un código privado de 8 caracteres o más |

Si MySQL tiene otro nombre de servicio, cambia `MySQL` en `${{MySQL.MYSQLHOST}}` y `${{MySQL.MYSQLPORT}}` por el nombre exacto que muestra Railway. La sintaxis `${{servicio.variable}}` comparte valores entre servicios sin copiar las credenciales de MySQL a mano.

No agregues `PORT`: Railway lo proporciona. No pongas contraseñas en `server.js`, `package.json`, GitHub ni en capturas compartidas. En esta base nueva, el primer inicio crea la cuenta `organizadorMega` con `ORGANIZER_PASSWORD`; esas variables no restablecen la clave si la cuenta ya existe.

## 4. Desplegar y obtener el enlace público

Desde la misma carpeta del proyecto ejecuta:

```powershell
railway up --service TorneoEnVivo-App
```

Cuando el despliegue termine, en Railway abre `TorneoEnVivo-App` → **Settings** → **Networking** → **Generate Domain**. Railway mostrará la dirección pública HTTPS; compártela con familias y árbitros. La base de datos debe permanecer privada.

## Datos que estaban en tu computadora

Las cuentas de árbitros, la cuenta del organizador y los cambios de marcador guardados en tu MySQL local no se trasladan automáticamente. Si quieres conservarlos, hay que exportarlos e importarlos en la base nueva antes de usar el enlace público.

Si ya tienes TorneoEnVivo funcionando con una base MySQL y vas a subir esta versión de TorneoEnVivo, haz primero una copia de seguridad y ejecuta la versión incluida de `MIGRATION-REQUERIMIENTOS.sql`. Conserva equipos, partidos, marcadores e historial; se puede volver a ejecutar si solo tienes una versión anterior de la migración. No uses `ACTUALIZAR-Y-LIMPIAR-TORNEO.sql` para esta actualización: ese archivo elimina registros del torneo 1.

Si mantienes una base antigua ya creada, haz una copia de seguridad y ejecuta la versión incluida de `MIGRATION-REQUERIMIENTOS.sql` desde Workbench. Esta migración conserva equipos, partidos, marcadores, cuentas e historial. No ejecutes `ACTUALIZAR-Y-LIMPIAR-TORNEO.sql`: borra datos del torneo.

No configures `TEST_MODE=1` en Render. Los botones que omiten el formulario de acceso solo funcionan en una computadora local conectada a una base MySQL local; en producción permanecen el inicio de sesión y el registro normales.

## Enlaces oficiales

- [MySQL en Railway: variables de conexión](https://docs.railway.com/databases/mysql)
- [Comandos de Railway CLI](https://docs.railway.com/cli/init), [agregar servicios](https://docs.railway.com/cli/add) y [desplegar código](https://docs.railway.com/cli/up)
- [Conectar Workbench por un túnel](https://docs.railway.com/cli/connect)
- [Crear un dominio público](https://docs.railway.com/networking/domains/working-with-domains)



