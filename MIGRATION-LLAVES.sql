-- Ejecutar una sola vez en la base de datos mega_weekend.
-- No elimina ni modifica equipos, partidos o resultados existentes.
USE mega_weekend;

CREATE TABLE IF NOT EXISTS tournament_brackets (
  tournament_id BIGINT UNSIGNED NOT NULL,
  category VARCHAR(32) NOT NULL,
  bracket_json JSON NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tournament_id, category),
  CONSTRAINT fk_brackets_tournament FOREIGN KEY (tournament_id) REFERENCES tournaments (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SELECT 'Migración de llaves completada; no se alteraron partidos existentes.' AS resultado;

