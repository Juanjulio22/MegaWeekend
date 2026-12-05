-- TorneoEnVivo2: correo y cambios seguros de la cuenta del organizador.
-- Ejecutar en MySQL Workbench conectado a mega_weekend antes de desplegar esta versión.
-- No borra cuentas, marcadores ni partidos.
USE mega_weekend;

DELIMITER $$
DROP PROCEDURE IF EXISTS tev2_add_column_if_missing$$
CREATE PROCEDURE tev2_add_column_if_missing(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column
  ) THEN
    SET @tev2_sql = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE tev2_stmt FROM @tev2_sql;
    EXECUTE tev2_stmt;
    DEALLOCATE PREPARE tev2_stmt;
  END IF;
END$$

DROP PROCEDURE IF EXISTS tev2_update_user_identifier_check$$
CREATE PROCEDURE tev2_update_user_identifier_check()
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.table_constraints
     WHERE constraint_schema = DATABASE() AND table_name = 'users'
       AND constraint_name = 'chk_users_role_identifier' AND constraint_type = 'CHECK'
  ) THEN
    ALTER TABLE users DROP CHECK chk_users_role_identifier;
  END IF;
  ALTER TABLE users ADD CONSTRAINT chk_users_role_identifier CHECK (
    (role = 'organizer' AND username IS NOT NULL)
    OR (role = 'referee' AND email IS NOT NULL AND username IS NULL)
  );
END$$
DELIMITER ;

CALL tev2_add_column_if_missing('matches', 'finished_notified_at', 'TIMESTAMP NULL DEFAULT NULL');
CALL tev2_update_user_identifier_check();

DROP PROCEDURE IF EXISTS tev2_add_column_if_missing;
DROP PROCEDURE IF EXISTS tev2_update_user_identifier_check;

SELECT 'Migración terminada. Los datos anteriores se conservaron.' AS resultado;

