# Nodo PostgreSQL 16 gestionado por Patroni (pg-1, pg-2).
FROM postgres:16

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv curl \
    && python3 -m venv /opt/patroni \
    && /opt/patroni/bin/pip install --no-cache-dir "patroni[etcd3]>=4.0,<4.1" psycopg2-binary \
    && rm -rf /var/lib/apt/lists/*

COPY patroni.yml /etc/patroni.yml
COPY post_bootstrap.sh /usr/local/bin/post_bootstrap.sh
COPY init.sql /docker-init/init.sql
RUN chmod +x /usr/local/bin/post_bootstrap.sh

USER postgres
EXPOSE 5432 8008
ENTRYPOINT []
CMD ["/opt/patroni/bin/patroni", "/etc/patroni.yml"]
