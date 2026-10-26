# MegaWeekend

Plataforma web del torneo MegaWeekend. Los marcadores, las cuentas y la programación se guardan en MySQL; el servidor Node.js publica los cambios en vivo a los navegadores conectados.

## Accesos

| Sección | Quién puede entrar | Permisos |
| --- | --- | --- |
| Marcadores | Público, sin cuenta | Consultar partidos, resultados, canchas y horarios. |
| Árbitros | Árbitros registrados | Registrar puntos de partidos en vivo. |
| Organizador | Cuenta privada de organización | Crear y editar equipos y programación. No puede puntuar. |

## Preparar MySQL

1. Instala MySQL 8 o superior e inicia MySQL Workbench.
2. Ejecuta `schema.mysql.sql`. Crea la base `mega_weekend` y sus tablas; el torneo inicia sin equipos ni partidos.
3. Crea un usuario de aplicación con permisos `SELECT`, `INSERT`, `UPDATE` y `DELETE` sobre `mega_weekend`.

El servidor requiere el esquema antes de arrancar. No guarda contraseñas en texto plano: genera hashes scrypt individuales para árbitros y para la primera cuenta de organizador.

## Instalar y arrancar en Windows PowerShell

Necesitas Node.js 18 o superior. Desde esta carpeta, instala la dependencia y configura la conexión:

```powershell
npm install
$env:MYSQL_HOST = "127.0.0.1"
$env:MYSQL_PORT = "3306"
$env:MYSQL_DATABASE = "mega_weekend"
$env:MYSQL_USER = "megaweekend_app"
$env:MYSQL_PASSWORD = "CAMBIA_ESTA_CLAVE_DE_MYSQL"
$env:TOURNAMENT_ID = "1"
```

Solo en el primer arranque, configura también la cuenta del organizador. El servidor la crea en MySQL si aún no existe. Después, el inicio de sesión se verifica contra esa fila de `users`.

```powershell
$env:ORGANIZER_USER = "organizadorMega"
$env:ORGANIZER_PASSWORD = "USA_UNA_CLAVE_LARGA"
$env:REFEREE_INVITE_CODE = "CODIGO_PRIVADO_PARA_ARBITROS"
npm start
```

Abre `http://localhost:3000`. El organizador comparte el código de invitación con cada árbitro; ellos crean sus propias cuentas con correo y clave desde la sección Árbitros.

Si ya ejecutaste una versión anterior del esquema, haz primero una copia de seguridad y ejecuta una sola vez `ACTUALIZAR-Y-LIMPIAR-TORNEO.sql` desde Workbench. Ese archivo elimina los partidos, equipos, sets e historial del torneo 1, conserva las cuentas, y añade la separación masculina/femenina y las acciones para quitar o deshacer puntos.

Cada equipo se registra como **Masculino** o **Femenino**. El organizador solo puede programar partidos entre equipos de la misma rama. El tercer set se juega a 15 puntos con diferencia de 2; los dos primeros, a 25.

Variables de entorno importantes:

- `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`: conexión MySQL.
- `ORGANIZER_USER`, `ORGANIZER_PASSWORD`: crean la cuenta inicial si todavía no existe un organizador. La clave no se vuelve a sincronizar después de creada; para cambiarla, se debe implementar recuperación o actualizar su hash de forma segura.
- `REFEREE_INVITE_CODE`: código privado de registro, mínimo 8 caracteres.
- `TOURNAMENT_ID`: torneo atendido por esta instancia; por defecto `1`.
- `HOST` y `PORT`: dirección y puerto web. En local usa `127.0.0.1:3000`; en producción escucha en `0.0.0.0` y respeta el `PORT` del proveedor.
- `NODE_ENV=production`: activa la cookie `Secure`; úsalo detrás de HTTPS.
- `TRUST_PROXY=1`: solo al publicar detrás de un proxy confiable.

## Datos y sincronización

- `users`: cuentas de árbitros y organizador, con hashes y sales scrypt.
- `teams`, `matches`, `match_sets`: equipos por rama, programación y marcador actual.
- `score_events`: historial de puntos agregados, quitados y deshechos con la cuenta del árbitro.
- Los cambios se confirman en MySQL antes de enviarse a los clientes por eventos SSE.
- Las sesiones web duran ocho horas y se mantienen en memoria; si se reinicia el proceso, las personas deberán iniciar sesión otra vez.

Si antes usabas `data.json` o `users.json`, esos archivos no se importan automáticamente. El esquema no inserta equipos ni partidos de demostración.

## Logo

El archivo `logo.png` contiene la imagen del torneo. `index.html` la muestra junto al nombre MegaWeekend.

## Publicar en internet

Consulta [`PUBLICAR-EN-INTERNET.md`](PUBLICAR-EN-INTERNET.md) para desplegar el servidor y MySQL en Railway, configurar las variables privadas, importar el esquema y obtener una dirección HTTPS pública. Mantén una sola instancia mientras las sesiones y la difusión SSE estén en memoria.
