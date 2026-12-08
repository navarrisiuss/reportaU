#!/bin/sh
# Patroni lo ejecuta una sola vez en el primer primario, justo después de initdb.
# Crea el usuario y la base de la aplicación y el esquema particionado.
set -e
psql -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres -d postgres \
  -c "CREATE ROLE reportau_user LOGIN PASSWORD 'reportau_pass'" \
  -c "CREATE DATABASE reportau_db OWNER reportau_user"
psql -v ON_ERROR_STOP=1 -h /var/run/postgresql -U reportau_user -d reportau_db -f /docker-init/init.sql
