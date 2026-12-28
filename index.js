const express = require('express');
const admin = require('firebase-admin');

// Render: leer la clave JSON desde la variable de entorno
const serviceAccount = JSON.parse(
  Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8')
);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  projectId: serviceAccount.project_id,
});

const db = admin.firestore();
const app = express();

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'easy-pos-fcm-backend' });
});

// Escuchar nuevos pedidos de todos los comercios
db.collectionGroup('pedidos').onSnapshot((snapshot) => {
  snapshot.docChanges().forEach(async (change) => {
    if (change.type !== 'added') return;

    const pedido = change.doc.data();
    const comercioId = change.doc.ref.parent.parent.id;
    const pedidoId = change.doc.id;

    try {
      const tokensSnap = await db
        .collection('comercios').doc(comercioId)
        .collection('dispositivos').get();

      const tokens = tokensSnap.docs.map((d) => d.data().token).filter(Boolean);
      if (tokens.length === 0) return;

      const res = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: {
          title: `Nueva comanda #${pedido.numOrden || ''}`,
          body: `${pedido.cliente?.nombre || 'Cliente'} · $${pedido.totalUsd || 0}`,
        },
        data: {
          pedidoId: String(pedidoId),
          comercioId: String(comercioId),
          url: '/#comandas',
        },
      });

      console.log(`[FCM] Pedido ${pedidoId}: ${res.successCount} OK / ${res.failureCount} fallos`);

      // Limpiar tokens inválidos
      const invalidos = [];
      res.responses.forEach((r, i) => {
        if (!r.success) {
          const code = r.error?.code || '';
          if (code.includes('registration-token-not-registered') || code.includes('invalid-argument')) {
            invalidos.push(tokens[i]);
          }
        }
      });
      if (invalidos.length > 0) {
        const batch = db.batch();
        invalidos.forEach((t) => {
          batch.delete(db.collection('comercios').doc(comercioId).collection('dispositivos').doc(t));
        });
        await batch.commit();
      }
    } catch (err) {
      console.error(`[FCM] Error:`, err);
    }
  });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Backend FCM escuchando en puerto ${PORT}`);
});
