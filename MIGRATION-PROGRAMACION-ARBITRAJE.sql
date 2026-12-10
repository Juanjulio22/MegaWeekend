-- Migración para programación, formato del último punto, W y autorización de reversión.
-- Ejecutar una vez en mega_weekend después de desplegar esta versión.
USE mega_weekend;
DELIMITER $$
DROP PROCEDURE IF EXISTS mw_add_feature_column$$
CREATE PROCEDURE mw_add_feature_column(IN p_table VARCHAR(64), IN p_column VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column) THEN
    SET @sql = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
  END IF;
END$$
DELIMITER ;
CALL mw_add_feature_column('tournaments', 'schedule_mode', 'ENUM(''continuous'',''by_time'') NOT NULL DEFAULT ''continuous''');
CALL mw_add_feature_column('tournaments', 'home_and_away', 'BOOLEAN NOT NULL DEFAULT FALSE');
CALL mw_add_feature_column('tournaments', 'sudden_death', 'BOOLEAN NOT NULL DEFAULT FALSE');
CALL mw_add_feature_column('matches', 'sudden_death', 'BOOLEAN NOT NULL DEFAULT FALSE');
CALL mw_add_feature_column('matches', 'is_walkover', 'BOOLEAN NOT NULL DEFAULT FALSE');
DROP PROCEDURE IF EXISTS mw_add_feature_column;
CREATE TABLE IF NOT EXISTS score_undo_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tournament_id BIGINT UNSIGNED NOT NULL,
  match_id VARCHAR(80) NOT NULL,
  referee_user_id BIGINT UNSIGNED NOT NULL,
  status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  requested_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  responded_at TIMESTAMP NULL DEFAULT NULL,
  responded_by BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY ix_undo_requests_pending (tournament_id, status, requested_at),
  CONSTRAINT fk_undo_requests_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_undo_requests_match FOREIGN KEY (match_id) REFERENCES matches (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_undo_requests_referee FOREIGN KEY (referee_user_id) REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_undo_requests_organizer FOREIGN KEY (responded_by) REFERENCES users (id) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
SELECT 'Migración completada.' AS resultado;
