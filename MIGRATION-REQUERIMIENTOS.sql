-- Migración segura para las funciones nuevas de TorneoEnVivo.
-- Conserva equipos, partidos, marcadores, cuentas e historial.
-- Ejecutar desde MySQL Workbench conectado a mega_weekend para actualizar una base existente.
-- Esta versión puede repetirse si una migración anterior no incluía todos los campos/tablas.
USE mega_weekend;

-- Amplía las categorías para Infantil/Menores/Juvenil y conserva las ramas antiguas.
ALTER TABLE teams MODIFY COLUMN category VARCHAR(32) NOT NULL;

DELIMITER $$
DROP PROCEDURE IF EXISTS mw_add_column_if_missing$$
CREATE PROCEDURE mw_add_column_if_missing(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column
  ) THEN
    SET @mw_migration_sql = CONCAT(
      'ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition
    );
    PREPARE mw_migration_stmt FROM @mw_migration_sql;
    EXECUTE mw_migration_stmt;
    DEALLOCATE PREPARE mw_migration_stmt;
  END IF;
END$$
DELIMITER ;

CALL mw_add_column_if_missing('teams', 'image_data', 'LONGTEXT NULL');
CALL mw_add_column_if_missing('matches', 'scheduled_date', 'DATE NULL');
CALL mw_add_column_if_missing('matches', 'scheduled_time', 'TIME NOT NULL DEFAULT ''00:00:00''');
CALL mw_add_column_if_missing('matches', 'status_override', 'BOOLEAN NOT NULL DEFAULT FALSE');
CALL mw_add_column_if_missing('matches', 'round', 'VARCHAR(32) NOT NULL DEFAULT ''group''');
CALL mw_add_column_if_missing('matches', 'duration_minutes', 'SMALLINT UNSIGNED NOT NULL DEFAULT 120');
CALL mw_add_column_if_missing('matches', 'sets_count', 'TINYINT UNSIGNED NOT NULL DEFAULT 3');
CALL mw_add_column_if_missing('matches', 'points_set_1', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('matches', 'points_set_2', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('matches', 'points_set_3', 'SMALLINT UNSIGNED NOT NULL DEFAULT 15');
CALL mw_add_column_if_missing('matches', 'points_set_4', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('matches', 'points_set_5', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('tournaments', 'setup_complete', 'BOOLEAN NOT NULL DEFAULT FALSE');
CALL mw_add_column_if_missing('tournaments', 'selected_branches', 'JSON NULL');
CALL mw_add_column_if_missing('tournaments', 'age_categories', 'JSON NULL');
CALL mw_add_column_if_missing('tournaments', 'tournament_days', 'JSON NULL');
CALL mw_add_column_if_missing('tournaments', 'sets_count', 'TINYINT UNSIGNED NOT NULL DEFAULT 3');
CALL mw_add_column_if_missing('tournaments', 'points_set_1', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('tournaments', 'points_set_2', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('tournaments', 'points_set_3', 'SMALLINT UNSIGNED NOT NULL DEFAULT 15');
CALL mw_add_column_if_missing('tournaments', 'points_set_4', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');
CALL mw_add_column_if_missing('tournaments', 'points_set_5', 'SMALLINT UNSIGNED NOT NULL DEFAULT 25');

-- Los estados anteriores fijados manualmente se conservan tras activar el modo automático.
UPDATE matches SET status_override = TRUE WHERE status IN ('live', 'final') AND status_override = FALSE;

-- Una instalación antigua con datos se considera ya configurada; una fila inicial vacía queda lista para crear torneo.
UPDATE tournaments t SET setup_complete = TRUE
 WHERE setup_complete = FALSE
   AND (t.name NOT IN ('MegaWeekend', 'Torneo pendiente')
     OR EXISTS (SELECT 1 FROM teams WHERE tournament_id = t.id)
     OR EXISTS (SELECT 1 FROM matches WHERE tournament_id = t.id));

DROP PROCEDURE IF EXISTS mw_add_column_if_missing;

DELIMITER $$
DROP PROCEDURE IF EXISTS mw_fix_score_event_delete_rule$$
CREATE PROCEDURE mw_fix_score_event_delete_rule()
BEGIN
  DECLARE current_rule VARCHAR(16) DEFAULT NULL;
  SELECT delete_rule INTO current_rule
    FROM information_schema.referential_constraints
   WHERE constraint_schema = DATABASE()
     AND table_name = 'score_events'
     AND constraint_name = 'fk_score_events_reversed_event'
   LIMIT 1;
  IF current_rule IS NOT NULL AND current_rule <> 'CASCADE' THEN
    ALTER TABLE score_events DROP FOREIGN KEY fk_score_events_reversed_event;
    ALTER TABLE score_events
      ADD CONSTRAINT fk_score_events_reversed_event FOREIGN KEY (reversed_event_id) REFERENCES score_events (id)
      ON UPDATE CASCADE ON DELETE CASCADE;
  END IF;
END$$
DELIMITER ;

CALL mw_fix_score_event_delete_rule();
DROP PROCEDURE IF EXISTS mw_fix_score_event_delete_rule;

DELIMITER $$
DROP PROCEDURE IF EXISTS mw_extend_match_set_limit$$
CREATE PROCEDURE mw_extend_match_set_limit()
BEGIN
  DECLARE has_limit_check INT DEFAULT 0;
  SELECT COUNT(*) INTO has_limit_check
    FROM information_schema.table_constraints
   WHERE constraint_schema = DATABASE() AND table_name = 'match_sets'
     AND constraint_name = 'chk_match_sets_number' AND constraint_type = 'CHECK';
  IF has_limit_check > 0 THEN
    ALTER TABLE match_sets DROP CHECK chk_match_sets_number;
  END IF;
  ALTER TABLE match_sets ADD CONSTRAINT chk_match_sets_number CHECK (set_number BETWEEN 1 AND 5);
END$$
DELIMITER ;

CALL mw_extend_match_set_limit();
DROP PROCEDURE IF EXISTS mw_extend_match_set_limit;

CREATE TABLE IF NOT EXISTS tournament_group_assignments (
  tournament_id BIGINT UNSIGNED NOT NULL,
  publication_state ENUM('draft', 'published') NOT NULL,
  team_id VARCHAR(80) NOT NULL,
  category VARCHAR(32) NOT NULL,
  group_name VARCHAR(60) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tournament_id, publication_state, team_id),
  KEY ix_group_assignments_public (tournament_id, publication_state, category, group_name),
  CONSTRAINT fk_group_assignments_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_group_assignments_team FOREIGN KEY (team_id) REFERENCES teams (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tournament_group_configurations (
  tournament_id BIGINT UNSIGNED NOT NULL,
  publication_state ENUM('draft', 'published') NOT NULL,
  category VARCHAR(32) NOT NULL,
  tournament_name VARCHAR(100) NOT NULL,
  session_name VARCHAR(140) NOT NULL DEFAULT '',
  session_date DATE NULL,
  team_ids JSON NOT NULL,
  group_count TINYINT UNSIGNED NOT NULL DEFAULT 1,
  sets_count TINYINT UNSIGNED NOT NULL DEFAULT 3,
  points_set_1 SMALLINT UNSIGNED NOT NULL DEFAULT 25,
  points_set_2 SMALLINT UNSIGNED NOT NULL DEFAULT 25,
  points_set_3 SMALLINT UNSIGNED NOT NULL DEFAULT 15,
  points_set_4 SMALLINT UNSIGNED NOT NULL DEFAULT 25,
  points_set_5 SMALLINT UNSIGNED NOT NULL DEFAULT 25,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tournament_id, publication_state, category),
  CONSTRAINT fk_group_config_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT chk_group_config_sets CHECK (sets_count IN (1, 3, 5)),
  CONSTRAINT chk_group_config_groups CHECK (group_count BETWEEN 1 AND 16)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Los borradores y publicaciones anteriores reciben valores predeterminados compatibles.
INSERT IGNORE INTO tournament_group_configurations
  (tournament_id, publication_state, category, tournament_name, session_name, session_date, team_ids,
   group_count, sets_count, points_set_1, points_set_2, points_set_3, points_set_4, points_set_5)
SELECT a.tournament_id, a.publication_state, a.category, t.name, '', NULL,
       JSON_ARRAYAGG(a.team_id), LEAST(16, GREATEST(1, COUNT(DISTINCT a.group_name))), 3, 25, 25, 15, 25, 25
  FROM tournament_group_assignments a
  JOIN tournaments t ON t.id = a.tournament_id
 GROUP BY a.tournament_id, a.publication_state, a.category, t.name;

SELECT 'Migración completada: no se eliminaron los datos existentes.' AS resultado;


