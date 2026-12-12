-- Puntos configurables por set, ganador W y prioridades actualizadas.
-- Ejecutar una vez en mega_weekend después de desplegar esta versión.
USE mega_weekend;

DELIMITER $$
DROP PROCEDURE IF EXISTS mw_add_points_w_column$$
CREATE PROCEDURE mw_add_points_w_column(IN p_table VARCHAR(64), IN p_column VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column
  ) THEN
    SET @sql = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END$$
DELIMITER ;

CALL mw_add_points_w_column('tournaments', 'points_per_set_won', 'SMALLINT UNSIGNED NOT NULL DEFAULT 1');
CALL mw_add_points_w_column('tournaments', 'points_per_set_lost', 'SMALLINT UNSIGNED NOT NULL DEFAULT 0');
CALL mw_add_points_w_column('matches', 'walkover_winner_team_id', 'VARCHAR(80) NULL');
DROP PROCEDURE IF EXISTS mw_add_points_w_column;

SET @walkover_fk_sql = IF(
  (SELECT COUNT(*) FROM information_schema.referential_constraints
    WHERE constraint_schema = DATABASE() AND table_name = 'matches'
      AND constraint_name = 'fk_matches_walkover_winner') = 0,
  'ALTER TABLE `matches` ADD CONSTRAINT `fk_matches_walkover_winner` FOREIGN KEY (`walkover_winner_team_id`) REFERENCES `teams` (`id`) ON UPDATE CASCADE ON DELETE SET NULL',
  'SELECT 1'
);
PREPARE mw_walkover_fk_stmt FROM @walkover_fk_sql;
EXECUTE mw_walkover_fk_stmt;
DEALLOCATE PREPARE mw_walkover_fk_stmt;

-- Las marcas W antiguas no tenían ganador registrado; se limpian para poder asignarlas de nuevo.
UPDATE matches SET is_walkover = FALSE WHERE is_walkover = TRUE AND walkover_winner_team_id IS NULL;

-- Actualiza únicamente la prioridad anterior predeterminada; conserva órdenes personalizados.
UPDATE tournaments
   SET bracket_settings = JSON_SET(bracket_settings, '$.rankingCriteria', JSON_ARRAY('performance', 'points', 'sets'))
 WHERE JSON_UNQUOTE(JSON_EXTRACT(bracket_settings, '$.rankingCriteria[0]')) = 'performance'
   AND JSON_UNQUOTE(JSON_EXTRACT(bracket_settings, '$.rankingCriteria[1]')) = 'sets'
   AND JSON_UNQUOTE(JSON_EXTRACT(bracket_settings, '$.rankingCriteria[2]')) = 'points';

UPDATE tournament_brackets
   SET bracket_json = JSON_SET(bracket_json, '$.rankingCriteria', JSON_ARRAY('performance', 'points', 'sets'))
 WHERE JSON_UNQUOTE(JSON_EXTRACT(bracket_json, '$.rankingCriteria[0]')) = 'performance'
   AND JSON_UNQUOTE(JSON_EXTRACT(bracket_json, '$.rankingCriteria[1]')) = 'sets'
   AND JSON_UNQUOTE(JSON_EXTRACT(bracket_json, '$.rankingCriteria[2]')) = 'points';
