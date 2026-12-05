-- Configura criterios de clasificación y llaves para Mega6.1.
-- No elimina ni modifica equipos, partidos, marcadores o llaves existentes.
-- Ejecutar una vez desde MySQL Workbench conectado a mega_weekend.
USE mega_weekend;

DELIMITER $$
DROP PROCEDURE IF EXISTS mw_add_bracket_settings_column$$
CREATE PROCEDURE mw_add_bracket_settings_column()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'tournaments'
       AND column_name = 'bracket_settings'
  ) THEN
    ALTER TABLE tournaments ADD COLUMN bracket_settings JSON NULL AFTER tournament_days;
  END IF;
END$$
DELIMITER ;

CALL mw_add_bracket_settings_column();
DROP PROCEDURE IF EXISTS mw_add_bracket_settings_column;

UPDATE tournaments
   SET bracket_settings = JSON_OBJECT(
     'qualifiersPerGroup', 2,
     'rankingCriteria', JSON_ARRAY('performance', 'sets', 'points')
   )
 WHERE bracket_settings IS NULL;

SELECT 'Configuración de clasificación agregada; se conservaron los datos existentes.' AS resultado;

