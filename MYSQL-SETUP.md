# Crear y conectar MySQL

## 1. Crear las tablas

En MySQL Workbench, conéctate a tu servidor, abre `schema.mysql.sql` y ejecútalo con el botón del rayo. Refresca **Schemas** y confirma que aparezca `mega_weekend`. El torneo queda vacío: agrega primero los equipos masculinos y femeninos desde la web.

El esquema incluye usuarios, torneo, equipos, partidos, sets e historial de puntos. También inserta el torneo y los partidos de demostración.

## 2. Crear un usuario para la aplicación

En Workbench, ejecuta con una clave propia (no uses literalmente `CAMBIA_ESTA_CLAVE`):

```sql
CREATE USER 'megaweekend_app'@'127.0.0.1' IDENTIFIED BY 'CAMBIA_ESTA_CLAVE';
GRANT SELECT, INSERT, UPDATE, DELETE ON mega_weekend.* TO 'megaweekend_app'@'127.0.0.1';
```

No configures el servidor con la cuenta `root`.

## 3. Conectar el servidor

Abre PowerShell en la carpeta del proyecto y ejecuta:

```powershell
npm install
$env:MYSQL_HOST = "127.0.0.1"
$env:MYSQL_PORT = "3306"
$env:MYSQL_DATABASE = "mega_weekend"
$env:MYSQL_USER = "megaweekend_app"
$env:MYSQL_PASSWORD = "LA_CLAVE_QUE_CONFIGURASTE_EN_MYSQL"
$env:TOURNAMENT_ID = "1"
$env:ORGANIZER_USER = "organizadorMega"
$env:ORGANIZER_PASSWORD = "UNA_CLAVE_LARGA_DE_ORGANIZADOR"
$env:REFEREE_INVITE_CODE = "CODIGO_PRIVADO_PARA_ARBITROS"
npm start
```

La primera vez que arranca, el servidor crea la cuenta de organizador en MySQL usando `ORGANIZER_USER` y `ORGANIZER_PASSWORD`, siempre que no haya otra cuenta de organizador. Los árbitros se registran desde la web con el código de invitación; su nombre, correo y hash scrypt quedan en `users`.

Abre `http://localhost:3000`. Desde ese momento, partidos y equipos se leen y guardan en MySQL, y cada punto se almacena también en `score_events` antes de actualizar a los navegadores conectados.

Si esta base ya existía, haz una copia de seguridad y ejecuta una sola vez `ACTUALIZAR-Y-LIMPIAR-TORNEO.sql` con una cuenta administradora de MySQL. Elimina los equipos, partidos y marcadores anteriores del torneo 1 y actualiza las tablas para las ramas masculina y femenina y para corregir puntos.

## Importante

El servidor necesita que hayas ejecutado primero `schema.mysql.sql`. Los datos previos de `data.json` y `users.json` no se importan automáticamente; el esquema crea datos de demostración. No compartas contraseñas de MySQL en chats ni las publiques en Git.
