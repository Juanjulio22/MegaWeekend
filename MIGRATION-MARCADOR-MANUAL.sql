-- Habilita el registro de cambios escritos en el historial de puntos.
-- Ejecutar una vez en la base mega_weekend. Repetirlo es seguro.
USE mega_weekend;

ALTER TABLE score_events
  MODIFY COLUMN event_type ENUM('add', 'subtract', 'undo', 'manual') NOT NULL DEFAULT 'add';

SELECT 'Migración completada: se permite guardar marcadores escritos.' AS resultado;

