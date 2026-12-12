# TorneoEnVivo

Aplicación web para administrar torneos de vóley. Al crear el torneo, el organizador define las categorías, el formato de juego y el orden inicial de clasificación para las llaves. Cada categoría puede gestionar sus grupos, partidos y eliminatorias sin bloquear a las otras.

## Secciones

- **Marcadores:** consulta pública de partidos organizados por fase de grupos, rondas preliminares, dieciseisavos, octavos, cuartos, semifinales y final; también muestra tablas y el campeón de cada categoría.
- **Mesa de árbitros:** los árbitros registrados pueden actualizar marcadores mientras el partido está en vivo. Los partidos finalizados quedan bloqueados.
- **Panel organizador:** crea o elimina el torneo, administra equipos e imágenes, y presenta la programación separada por etapa y categoría. Los grupos y llaves se publican de forma independiente para cada categoría.
- **Cuenta del organizador:** permite cambiar usuario, correo y contraseña con confirmación por correo. Si cambia el correo, se confirma primero la dirección actual y luego la nueva.

## Preparar la base de datos

1. En MySQL Workbench ejecuta `schema.mysql.sql` para crear la base `mega_weekend` y sus tablas.
2. Si ya tienes una base de datos usada por una versión anterior, haz una copia de seguridad y ejecuta `MIGRATION-REQUERIMIENTOS.sql`, `MIGRATION-CUENTA-Y-CORREO.sql`, `MIGRATION-LLAVES.sql`, `MIGRATION-CLASIFICACION-ETAPAS.sql`, `MIGRATION-PROGRAMACION-ARBITRAJE.sql` y `MIGRATION-PUNTOS-W-VALIDACION.sql`. Las migraciones agregan los campos necesarios sin borrar equipos, partidos ni marcadores.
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
$env:RESEND_API_KEY = "CLAVE_PRIVADA_DE_RESEND"
$env:EMAIL_FROM = "TorneoEnVivo <avisos@tu-dominio-verificado.com>"
npm.cmd start
```

Abre `http://localhost:3000`. Entra como organizador y crea el torneo. El formato de sets admite 1, 3 o 5 sets; se mantiene la regla de diferencia mínima de dos puntos. Los partidos se programan en las fechas configuradas para el torneo.

## Correo de seguridad y avisos

El correo se envía mediante Resend. Crea una cuenta, verifica un dominio o remitente compatible y configura `RESEND_API_KEY` y `EMAIL_FROM` tanto en el entorno local como en Render. No pongas la clave dentro del código ni la subas a GitHub. Sin estas dos variables, la página indicará que el correo no está configurado y no permitirá confirmar cambios de cuenta. Los códigos duran 10 minutos y permiten cinco intentos. Los partidos envían un aviso al correo del organizador cuando pasan a finalizado.

## Programación y mesa de árbitros

Al crear el torneo, el organizador puede elegir programación corrida o por horario, activar ida y vuelta y definir si el último punto se juega a punto muerte. Al publicar los grupos se crean automáticamente los cruces de todos contra todos; la franja amarilla de cada tabla muestra la cantidad por grupo. La programación corrida asigna turnos consecutivos y la opción por horario deja los turnos listos para ajustar desde Partidos.

El árbitro puede asignar un W y elegir cuál equipo gana; el partido queda finalizado y el ganador recibe los puntos máximos de clasificación, mientras el otro recibe 0. El sistema valida los puntos contra el objetivo del set: solo permite alargue con ventaja de dos cuando esa regla está activa. Los partidos de grupos muestran el nombre del grupo en la mesa arbitral y en los marcadores públicos. Para revertir el último cambio de marcador, el árbitro solicita confirmación al organizador desde Partidos. Los perfiles desactivados se pueden reactivar en Cuentas de árbitros.

## Tabla de posiciones

Al crear el torneo, el organizador define cuántos puntos se asignan por set ganado y por set perdido. La tabla ordena por rendimiento (puntos), luego por coeficiente de puntos (cociente de tantos) y por coeficiente de sets; el organizador puede ajustar ese orden. En celular, cada equipo muestra sus partidos jugados enumerados y el resultado frente a cada rival; la tabla completa permanece en pantallas amplias.

## Llaves de eliminación

En el panel del organizador abre **Llaves** cuando la fase de grupos de esa categoría esté completa. Cada partido debe tener sets registrados y un ganador; marcar en 0–0 un partido como finalizado no basta para avanzar. Elige cuántos equipos clasifican por grupo, ajusta el orden de los criterios para esa categoría y programa fecha, hora y cancha. En Partidos del panel organizador puedes filtrar la programación por fase de grupos, octavos, cuartos, semifinales o final. La existencia de llaves en otra categoría no impide publicar grupos ni crear su cuadro. Para seis clasificados, los dos mejores primeros lugares reciben pase directo a semifinales.

Los cruces se agregan a la programación y quedan disponibles para los árbitros. Antes de iniciar los partidos de una llave, el organizador puede reemplazar manualmente a los equipos clasificados y actualizar los cruces; también puede editar un cruce. Al finalizar cada partido, el ganador ocupa el siguiente lugar. El público y el organizador ven los encuentros organizados por etapa y categoría; al finalizar la final se destaca el campeón de esa categoría.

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
- `MYSQL_SSL`: TLS se activa por defecto para hosts MySQL remotos; usa `false` solo si el proveedor documenta que no admite TLS.
- `MYSQL_SSL_CA`: certificado CA PEM opcional del proveedor de base de datos; puedes pegarlo con saltos de línea o como `\\n`. La verificación del certificado permanece activa.
- `ORGANIZER_USER`, `ORGANIZER_PASSWORD`: credenciales de la primera cuenta de organización.
- `REFEREE_INVITE_CODE`: código privado para registrar árbitros.
- `TOURNAMENT_ID`: torneo atendido por esta instancia; por defecto es `1`.
- `HOST` y `PORT`: dirección y puerto del servidor web.
- `NODE_ENV=production`: activa la cookie segura para HTTPS.

Los cambios se guardan en MySQL antes de actualizar a los navegadores conectados.

