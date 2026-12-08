-- BD 1 (PostgreSQL): reportes registrados por el Módulo B.
-- Lo ejecuta post_bootstrap.sh una sola vez, cuando Patroni inicializa el clúster.
-- Las réplicas lo reciben por replicación streaming.

-- Particionamiento nativo LIST por categoria: una partición por categoría.
-- PostgreSQL exige que la columna de partición forme parte de la clave primaria,
-- por eso la PK es compuesta (id, categoria).
CREATE TABLE IF NOT EXISTS reportes (
  id            UUID         NOT NULL,
  categoria     VARCHAR(20)  NOT NULL
                CHECK (categoria IN ('INFRAESTRUCTURA', 'DOCENTE', 'ADMINISTRATIVO', 'SERVICIOS', 'OTRO')),
  titulo        VARCHAR(120) NOT NULL,
  descripcion   TEXT         NOT NULL,
  ubicacion     VARCHAR(120),
  anonimo       BOOLEAN      NOT NULL DEFAULT TRUE,
  autor_correo  VARCHAR(255),
  estado        VARCHAR(20)  NOT NULL DEFAULT 'RECIBIDO'
                CHECK (estado IN ('RECIBIDO', 'EN_REVISION', 'RESUELTO', 'RECHAZADO')),
  creado_en     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id, categoria)
) PARTITION BY LIST (categoria);

CREATE TABLE IF NOT EXISTS reportes_infraestructura PARTITION OF reportes FOR VALUES IN ('INFRAESTRUCTURA');
CREATE TABLE IF NOT EXISTS reportes_docente         PARTITION OF reportes FOR VALUES IN ('DOCENTE');
CREATE TABLE IF NOT EXISTS reportes_administrativo  PARTITION OF reportes FOR VALUES IN ('ADMINISTRATIVO');
CREATE TABLE IF NOT EXISTS reportes_servicios       PARTITION OF reportes FOR VALUES IN ('SERVICIOS');
CREATE TABLE IF NOT EXISTS reportes_otro            PARTITION OF reportes FOR VALUES IN ('OTRO');

-- El índice se crea en cada partición automáticamente.
CREATE INDEX IF NOT EXISTS idx_reportes_creado_en ON reportes (creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_reportes_id ON reportes (id);
