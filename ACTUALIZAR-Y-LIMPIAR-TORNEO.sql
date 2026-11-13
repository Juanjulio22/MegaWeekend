-- ADVERTENCIA: este archivo es una limpieza destructiva y elimina equipos, partidos,
-- sets e historial del torneo 1. NO lo ejecutes para actualizar la aplicación.
-- Para conservar los datos y agregar las funciones nuevas, usa MIGRATION-REQUERIMIENTOS.sql.
-- Migracion antigua para una base mega_weekend previa a la separación por rama.
-- ADVERTENCIA: elimina los partidos, sets, historial de puntos y equipos del torneo 1.
-- Conserva las cuentas de usuarios y el registro del torneo. Haz una copia de seguridad antes.
-- Ejecuta este archivo una sola vez desde MySQL Workbench con una cuenta administradora.

USE mega_weekend;

ALTER TABLE teams
  ADD COLUMN category ENUM('masculino', 'femenino') NOT NULL DEFAULT 'masculino' AFTER name,
  DROP INDEX uq_teams_tournament_name,
  ADD UNIQUE KEY uq_teams_tournament_category_name (tournament_id, category, name);

ALTER TABLE score_events
  ADD COLUMN event_type ENUM('add', 'subtract', 'undo') NOT NULL DEFAULT 'add' AFTER set_number,
  ADD COLUMN reversed_event_id BIGINT UNSIGNED NULL AFTER points_b_after,
  ADD UNIQUE KEY uq_score_events_reversed_event (reversed_event_id),
  ADD CONSTRAINT fk_score_events_reversed_event
    FOREIGN KEY (reversed_event_id) REFERENCES score_events (id)
    ON UPDATE CASCADE ON DELETE CASCADE;

DELETE FROM matches WHERE tournament_id = 1;
DELETE FROM teams WHERE tournament_id = 1;

-- Verificacion: ambas consultas deben devolver 0.
SELECT COUNT(*) AS equipos_restantes FROM teams WHERE tournament_id = 1;
SELECT COUNT(*) AS partidos_restantes FROM matches WHERE tournament_id = 1;


