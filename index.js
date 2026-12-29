const express = require('express');
const { initializeApp, cert, getApps, getApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

const DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || 'ai-studio-86858f40-d3a3-4970-b2a8-a36f84ba65a1';

if (!process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
  throw new Error('Falta la variable de entorno FIREBASE_SERVICE_ACCOUNT_BASE64');
}

const serviceAccount = JSON.parse(
  Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8')
);

const firebaseApp = getApps().length
  ? getApp()
  : initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id,
    });

const db = getFirestore(firebaseApp, DATABASE_ID);
const messaging = getMessaging(firebaseApp);

const app = express();
app.use(express.json({ limit: '16kb' }));

// CORS para permitir peticiones desde Web, Android APK y Easy Marketplace
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const TOKEN_CACHE_TTL_MS = 60_000;
const tokensCache = new Map(); // comercioId -> { ts, items: [{ ref, token }] }

const rateHits = new Map(); // ip -> { count, resetAt }
function permitirRate(ip) {
  const ahora = Date.now();
  const prev = rateHits.get(ip);
  if (!prev || ahora > prev.resetAt) {
    rateHits.set(ip, { count: 1, resetAt: ahora + 60_000 });
    return true;
  }
  if (prev.count >= 30) return false;
  prev.count += 1;
  return true;
}

const pedidosProcesados = new Set();
function marcarProcesado(clave) {
  pedidosProcesados.add(clave);
  if (pedidosProcesados.size > 500) {
    const primero = pedidosProcesados.values().next().value;
    pedidosProcesados.delete(primero);
  }
}

const estado = {
  iniciadoEn: new Date().toISOString(),
  databaseId: DATABASE_ID,
  listenerActivo: false,
  snapshotInicialListo: false,
  ultimoError: null,
  totalEnviados: 0,
  totalFallos: 0,
  ultimoPedidoId: null,
};

async function obtenerTokensComercio(comercioId) {
  const cached = tokensCache.get(comercioId);
  if (cached && Date.now() - cached.ts < TOKEN_CACHE_TTL_MS) {
    return cached.items;
  }
  const snap = await db
    .collection('comercios')
    .doc(comercioId)
    .collection('dispositivos')
    .get();

  const unicos = new Map();
  for (const d of snap.docs) {
    const token = String(d.data()?.token || '').trim();
    if (token && !unicos.has(token)) {
      unicos.set(token, d.ref);
    }
  }
  const items = Array.from(unicos.entries()).map(([token, ref]) => ({ token, ref }));
  tokensCache.set(comercioId, { ts: Date.now(), items });
  return items;
}

async function enviarPushPedido(comercioId, pedidoId, datos) {
  const estadoPedido = String(datos?.estado || '').toLowerCase();
  if (estadoPedido === 'cancelada' || estadoPedido === 'entregado') {
    return { ok: true, omitido: true };
  }

  const clave = `${comercioId}:${pedidoId}`;
  if (pedidosProcesados.has(clave)) {
    return { ok: true, duplicado: true };
  }
  marcarProcesado(clave);

  try {
    const dispositivos = await obtenerTokensComercio(comercioId);
    const tokens = dispositivos.map((d) => d.token);
    if (tokens.length === 0) {
      return { ok: true, sinTokens: true };
    }

    const numOrdenNum = Math.max(0, Math.trunc(Number(datos?.numOrden || 0)));
    const numOrdenStr = numOrdenNum > 0 ? String(numOrdenNum).padStart(4, '0') : '';
    const clienteNombre = String(datos?.clienteNombre || datos?.cliente?.nombre || 'Cliente')
      .trim()
      .slice(0, 60) || 'Cliente';
    const totalUsd = Number.isFinite(Number(datos?.totalUsd))
      ? Math.max(0, Number(datos.totalUsd)).toFixed(2)
      : '0.00';

    const titulo = numOrdenStr ? `Nueva Comanda #${numOrdenStr}` : 'Nueva Comanda';
    const cuerpo = `${clienteNombre} · $${totalUsd}`;

    const res = await messaging.sendEachForMulticast({
      tokens,
      notification: {
        title: titulo,
        body: cuerpo,
      },
      data: {
        pedidoId: String(pedidoId),
        comercioId: String(comercioId),
        numOrden: String(numOrdenNum > 0 ? numOrdenNum : ''),
        url: '/#comandas',
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'easy_comandas',
          sound: 'default',
        },
      },
      webpush: {
        headers: { Urgency: 'high' },
        fcmOptions: {
          link: `/?pedidoId=${encodeURIComponent(pedidoId)}&numOrden=${encodeURIComponent(
            numOrdenNum > 0 ? String(numOrdenNum) : ''
          )}#comandas`,
        },
      },
    });

    estado.totalEnviados += res.successCount;
    estado.totalFallos += res.failureCount;
    estado.ultimoPedidoId = pedidoId;
    console.log(`[FCM] Pedido ${pedidoId} (#${numOrdenStr}): ${res.successCount} OK / ${res.failureCount} fallos`);

    const refsInvalidos = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error?.code || '';
        const msg = r.error?.message || '';
        console.warn(`[FCM] Fallo token [${i}]: ${code} - ${msg}`);
        if (
          code.includes('registration-token-not-registered') ||
          code.includes('invalid-argument')
        ) {
          refsInvalidos.push(dispositivos[i].ref);
        }
      }
    });

    if (refsInvalidos.length > 0) {
      const batch = db.batch();
      refsInvalidos.forEach((ref) => batch.delete(ref));
      await batch.commit();
      tokensCache.delete(comercioId);
      console.log(`[FCM] Eliminados ${refsInvalidos.length} tokens inválidos.`);
    }

    return { ok: true, successCount: res.successCount, failureCount: res.failureCount };
  } catch (err) {
    estado.ultimoError = err?.message || String(err);
    console.error(`[FCM] Error enviando pedido ${pedidoId}:`, err);
    return { ok: false, error: estado.ultimoError };
  }
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'easy-pos-fcm-backend' });
});

app.get('/status', (req, res) => {
  res.json({ ok: true, ...estado });
});

// Despierta Render bajo demanda y envía la notificación SIN releer el pedido en Firestore
app.post('/notificar', async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (!permitirRate(ip)) {
    return res.status(429).json({ ok: false, error: 'rate_limit' });
  }

  const comercioId = String(req.body?.comercioId || '').trim();
  const pedidoId = String(req.body?.pedidoId || '').trim();
  if (!ID_RE.test(comercioId) || !ID_RE.test(pedidoId)) {
    return res.status(400).json({ ok: false, error: 'comercioId o pedidoId inválido' });
  }

  const resultado = await enviarPushPedido(comercioId, pedidoId, {
    numOrden: req.body?.numOrden,
    clienteNombre: req.body?.clienteNombre,
    totalUsd: req.body?.totalUsd,
  });

  return res.status(resultado.ok ? 200 : 500).json(resultado);
});

// Respaldo mientras Render está despierto (deduplicado con POST /notificar)
let snapshotInicial = true;
db.collectionGroup('pedidos').onSnapshot(
  (snapshot) => {
    estado.listenerActivo = true;
    estado.ultimoError = null;

    if (snapshotInicial) {
      snapshotInicial = false;
      estado.snapshotInicialListo = true;
      snapshot.docs.forEach((d) => {
        const comercioDoc = d.ref.parent?.parent;
        if (comercioDoc?.id) marcarProcesado(`${comercioDoc.id}:${d.id}`);
      });
      console.log(
        `[FCM] Listener activo en DB "${DATABASE_ID}" (${snapshot.size} pedidos previos indexados).`
      );
      return;
    }

    snapshot.docChanges().forEach((change) => {
      if (change.type !== 'added') return;
      const comercioDoc = change.doc.ref.parent?.parent;
      if (!comercioDoc?.id) return;
      enviarPushPedido(comercioDoc.id, change.doc.id, change.doc.data());
    });
  },
  (err) => {
    estado.listenerActivo = false;
    estado.ultimoError = err?.message || String(err);
    console.error('[FCM] Error en listener collectionGroup(pedidos):', err);
  }
);

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend FCM escuchando en puerto ${PORT} (DB: ${DATABASE_ID})`);
});
