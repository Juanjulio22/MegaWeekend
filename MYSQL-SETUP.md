# Crear y conectar MySQL

## 1. Crear o actualizar las tablas

Para una base nueva, conéctate en MySQL Workbench, abre `schema.mysql.sql` y ejecútalo. Crea la base `mega_weekend` con las tablas de usuarios, torneos, equipos, partidos, sets, grupos e historial de marcadores.

Si ya tienes una base de una versión anterior, haz una copia de seguridad y ejecuta `MIGRATION-REQUERIMIENTOS.sql`, `MIGRATION-CUENTA-Y-CORREO.sql`, `MIGRATION-LLAVES.sql` y `MIGRATION-CLASIFICACION-ETAPAS.sql`. Estas migraciones conservan los registros actuales. No vuelvas a importar el esquema inicial sobre tu base existente.

## 2. Usuario de la aplicación

En Workbench crea el usuario con una clave propia:

```sql
CREATE USER 'megaweekend_app'@'127.0.0.1' IDENTIFIED BY 'CAMBIA_ESTA_CLAVE';
GRANT SELECT, INSERT, UPDATE, DELETE ON mega_weekend.* TO 'megaweekend_app'@'127.0.0.1';
```

No uses la cuenta `root` para el servidor web.

## 3. Iniciar TorneoEnVivo

Abre PowerShell dentro de la carpeta del proyecto y configura la conexión:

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
$env:RESEND_API_KEY = "CLAVE_PRIVADA_DE_RESEND"
$env:EMAIL_FROM = "TorneoEnVivo <avisos@tu-dominio-verificado.com>"
npm.cmd start
```

Abre `http://localhost:3000` e ingresa al panel del organizador. Al crear el torneo defines el nombre, las ramas y categorías, los días y el formato de juego. Después se habilitan las vistas del público y los árbitros.

Para revisar el sistema en modo de pruebas local, detén el servidor y antes de iniciarlo configura `$env:TEST_MODE = "1"` y `$env:HOST = "127.0.0.1"`. El modo de prueba solo funciona con MySQL local.

Configura también `RESEND_API_KEY` y `EMAIL_FROM` en Render para que funcionen los códigos de seguridad y avisos de partidos. Verifica el remitente en Resend. No compartas ni publiques las contraseñas de MySQL, la contraseña del organizador ni la clave de correo.

