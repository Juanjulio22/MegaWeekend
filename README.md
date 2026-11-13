# TorneoEnVivo

Aplicación web para administrar torneos de vóley. El organizador crea primero el torneo y define sus ramas, categorías, fechas y formato de sets. Después gestiona equipos, grupos, partidos y árbitros; el público consulta los marcadores y los árbitros registran puntos en vivo.

## Secciones

- **Marcadores:** consulta pública de partidos, resultados, canchas, horarios y grupos publicados. Permanece vacía hasta que el organizador crea un torneo.
- **Mesa de árbitros:** los árbitros registrados pueden actualizar marcadores mientras el partido está en vivo. Los partidos finalizados quedan bloqueados.
- **Panel organizador:** crea o elimina el torneo, administra equipos e imágenes, partidos, grupos y cuentas de árbitros.

## Preparar la base de datos

1. En MySQL Workbench ejecuta `schema.mysql.sql` para crear la base `mega_weekend` y sus tablas.
2. Si ya tienes una base de datos usada por una versión anterior, haz una copia de seguridad y ejecuta `MIGRATION-REQUERIMIENTOS.sql`. La migración agrega los campos necesarios sin borrar equipos, partidos ni marcadores.
3. Crea un usuario de aplicación con permisos `SELECT`, `INSERT`, `UPDATE` y `DELETE` sobre `mega_weekend`.

La base debe estar preparada antes de iniciar el servidor. Las claves de acceso se almacenan como hashes scrypt.

## Instalar y arrancar en Windows PowerShell

Desde esta carpeta, instala dependencias y configura MySQL:

```powershell
npm install
$env:MYSQL_HOST = "127.0.0.1"
$env:MYSQL_PORT = "3306"
$env:MYSQL_DATABASE = "mega_weekend"
$env:MYSQL_USER = "megaweekend_app"
$env:MYSQL_PASSWORD = "TU_CLAVE_DE_MYSQL"
$env:TOURNAMENT_ID = "1"
$env:ORGANIZER_USER = "organizadorMega"
$env:ORGANIZER_PASSWORD = "UNA_CLAVE_LARGA_DE_ORGANIZADOR"
$env:REFEREE_INVITE_CODE = "CODIGO_PRIVADO_DE_8_CARACTERES_O_MAS"
npm.cmd start
```

Abre `http://localhost:3000`. Entra como organizador y crea el torneo. El formato de sets admite 1, 3 o 5 sets; se mantiene la regla de diferencia mínima de dos puntos. Los partidos se programan en las fechas configuradas para el torneo.

## Modo local de pruebas

Para probar los paneles localmente sin usar el formulario de acceso, detén el servidor y establece estas variables antes de iniciarlo:

```powershell
$env:TEST_MODE = "1"
$env:HOST = "127.0.0.1"
npm.cmd start
```

Este acceso de prueba solo funciona con una base MySQL local y no está disponible en producción. Para árbitros, el panel se habilita después de crear un torneo.

## Eliminar un torneo

En el panel del organizador, **Eliminar torneo** pide confirmación y borra los equipos, partidos, marcadores, grupos y perfiles de árbitros de este torneo. La cuenta del organizador se conserva y puede crear un torneo nuevo. La eliminación no se puede deshacer; haz una copia de seguridad si necesitas conservar esos datos.

## Variables de entorno

- `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`: conexión a MySQL.
- `ORGANIZER_USER`, `ORGANIZER_PASSWORD`: credenciales de la primera cuenta de organización.
- `REFEREE_INVITE_CODE`: código privado para registrar árbitros.
- `TOURNAMENT_ID`: torneo atendido por esta instancia; por defecto es `1`.
- `HOST` y `PORT`: dirección y puerto del servidor web.
- `NODE_ENV=production`: activa la cookie segura para HTTPS.

Los cambios se guardan en MySQL antes de actualizar a los navegadores conectados.

