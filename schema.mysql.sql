-- Esquema inicial de MegaWeekend para MySQL 8+
-- Ejecutar este archivo en MySQL Workbench o con el cliente mysql.
-- No contiene contraseñas: el servidor debe guardar hashes scrypt y nunca claves en texto plano.

CREATE DATABASE IF NOT EXISTS mega_weekend
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE mega_weekend;

-- DROP DATABASE mega_weekend;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  role ENUM('organizer', 'referee') NOT NULL,
  username VARCHAR(64) NULL,
  email VARCHAR(120) NULL,
  display_name VARCHAR(60) NOT NULL,
  password_algorithm VARCHAR(16) NOT NULL DEFAULT 'scrypt',
  password_salt VARCHAR(64) NOT NULL,
  password_hash VARCHAR(128) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  UNIQUE KEY uq_users_email (email),
  KEY ix_users_role_active (role, is_active),
  CONSTRAINT chk_users_role_identifier CHECK (
    (role = 'organizer' AND username IS NOT NULL AND email IS NULL)
    OR (role = 'referee' AND email IS NOT NULL AND username IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tournaments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  owner_user_id BIGINT UNSIGNED NULL,
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  description VARCHAR(500) NULL,
  time_zone VARCHAR(64) NOT NULL DEFAULT 'America/Bogota',
  status ENUM('planned', 'active', 'completed') NOT NULL DEFAULT 'planned',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_tournaments_slug (slug),
  KEY ix_tournaments_owner (owner_user_id),
  CONSTRAINT fk_tournaments_owner FOREIGN KEY (owner_user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS teams (
  id VARCHAR(80) NOT NULL,
  tournament_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(40) NOT NULL,
  category ENUM('masculino', 'femenino') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_teams_tournament_category_name (tournament_id, category, name),
  KEY ix_teams_tournament (tournament_id),
  CONSTRAINT fk_teams_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS matches (
  id VARCHAR(80) NOT NULL,
  tournament_id BIGINT UNSIGNED NOT NULL,
  team_a_id VARCHAR(80) NOT NULL,
  team_b_id VARCHAR(80) NOT NULL,
  court VARCHAR(80) NOT NULL,
  scheduled_date DATE NULL,
  scheduled_time TIME NOT NULL,
  status ENUM('scheduled', 'live', 'final') NOT NULL DEFAULT 'scheduled',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_matches_tournament_schedule (tournament_id, scheduled_date, scheduled_time),
  KEY ix_matches_status (status),
  KEY ix_matches_team_a (team_a_id),
  KEY ix_matches_team_b (team_b_id),
  -- CONSTRAINT chk_matches_different_teams CHECK (team_a_id <> team_b_id),
  CONSTRAINT fk_matches_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_matches_team_a FOREIGN KEY (team_a_id) REFERENCES teams (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_matches_team_b FOREIGN KEY (team_b_id) REFERENCES teams (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS match_sets (
  match_id VARCHAR(80) NOT NULL,
  set_number TINYINT UNSIGNED NOT NULL,
  points_a SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  points_b SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (match_id, set_number),
  CONSTRAINT chk_match_sets_number CHECK (set_number BETWEEN 1 AND 3),
  CONSTRAINT chk_match_sets_points CHECK (points_a <= 99 AND points_b <= 99),
  CONSTRAINT fk_match_sets_match FOREIGN KEY (match_id) REFERENCES matches (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Historial de cada punto para saber qué árbitro lo registró y poder auditar el marcador.
CREATE TABLE IF NOT EXISTS score_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  match_id VARCHAR(80) NOT NULL,
  referee_user_id BIGINT UNSIGNED NOT NULL,
  set_number TINYINT UNSIGNED NOT NULL,
  event_type ENUM('add', 'subtract', 'undo') NOT NULL DEFAULT 'add',
  scoring_side ENUM('A', 'B') NOT NULL,
  points_a_after SMALLINT UNSIGNED NOT NULL,
  points_b_after SMALLINT UNSIGNED NOT NULL,
  reversed_event_id BIGINT UNSIGNED NULL,
  recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_score_events_match_time (match_id, recorded_at),
  KEY ix_score_events_referee_time (referee_user_id, recorded_at),
  UNIQUE KEY uq_score_events_reversed_event (reversed_event_id),
  CONSTRAINT fk_score_events_match FOREIGN KEY (match_id) REFERENCES matches (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT fk_score_events_referee FOREIGN KEY (referee_user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT fk_score_events_reversed_event FOREIGN KEY (reversed_event_id) REFERENCES score_events (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Torneo inicial. owner_user_id queda NULL hasta que el servidor cree la cuenta del organizador.
INSERT IGNORE INTO tournaments (id, owner_user_id, name, slug, description, time_zone, status)
VALUES (1, NULL, 'MegaWeekend', 'mega-weekend', 'Torneo de voleibol', 'America/Bogota', 'active');

-- El torneo inicia sin equipos ni partidos; el organizador los agrega desde la web.
