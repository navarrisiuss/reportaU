// Inicializa el clúster sharded de MongoDB (lo ejecuta una vez el contenedor mongo-init).
// Es idempotente: si los replica sets o el sharding ya existen, no hace nada.

function conectar(host) {
  for (;;) {
    try {
      const c = new Mongo(host);
      c.getDB('admin').runCommand({ ping: 1 });
      return c;
    } catch (e) {
      print(`esperando ${host}...`);
      sleep(1000);
    }
  }
}

function iniciarReplicaSet(id, hosts, configsvr) {
  const admin = conectar(hosts[0]).getDB('admin');
  let iniciado = false;
  try { iniciado = admin.runCommand({ replSetGetStatus: 1 }).ok === 1; } catch (e) { /* aún sin config */ }
  if (iniciado) {
    print(`${id}: ya iniciado`);
  } else {
    const cfg = { _id: id, members: hosts.map((host, i) => ({ _id: i, host })) };
    if (configsvr) cfg.configsvr = true;
    printjson(admin.runCommand({ replSetInitiate: cfg }));
  }
  for (;;) {
    const hello = admin.runCommand({ hello: 1 });
    if (hello.primary) {
      print(`${id}: primario ${hello.primary}`);
      return;
    }
    sleep(1000);
  }
}

// 1) Config server replica set (guarda el mapa de chunks) y los dos shards.
iniciarReplicaSet('cfgrs', ['cfg-1:27017', 'cfg-2:27017', 'cfg-3:27017'], true);
iniciarReplicaSet('shard1', ['s1-1:27017', 's1-2:27017', 's1-3:27017']);
iniciarReplicaSet('shard2', ['s2-1:27017', 's2-2:27017', 's2-3:27017']);

// 2) Registrar los shards a través de un router mongos.
const admin = conectar('mongos-1:27017').getDB('admin');
for (const shard of ['shard1/s1-1:27017,s1-2:27017,s1-3:27017', 'shard2/s2-1:27017,s2-2:27017,s2-3:27017']) {
  for (;;) {
    try {
      admin.runCommand({ addShard: shard });
      print(`addShard ${shard}: ok`);
      break;
    } catch (e) {
      print(`addShard ${shard}: ${e.message}, reintentando...`);
      sleep(2000);
    }
  }
}

// 3) Shard key { _id: "hashed" }: _id es el evento_id que genera el gateway.
//    El hash reparte las escrituras de forma pareja entre shards (sin hotspots) y,
//    al ser _id, garantiza que un evento reintentado no se duplique.
printjson(admin.runCommand({ enableSharding: 'reportau_audit' }));
printjson(admin.runCommand({ shardCollection: 'reportau_audit.eventos_auditoria', key: { _id: 'hashed' } }));

const eventos = admin.getSiblingDB('reportau_audit').eventos_auditoria;
eventos.createIndex({ reporte_id: 1 });
eventos.createIndex({ registrado_en: -1 });
eventos.createIndex({ operacion: 1, registrado_en: -1 });
print('clúster MongoDB listo');
