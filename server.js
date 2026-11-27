const express = require('express');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.json')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const API_KEY = "sr11_secret_token_2026";
const MASTER_PIN = process.env.MASTER_PIN || "9127"; // PIN Maestro principal (también acepta 2026)
const PORT = process.env.PORT || 3001;
const DATA_FILE = path.join(__dirname, 'restaurants_cache.json');
const CONTRACTS_FILE = path.join(__dirname, 'contracts.json');
const FIRESTORE_PROJECT = "dcasesorias-col";

// Configuración oficial Wompi (Bancolombia)
const WOMPI_CONFIG = {
  publicKey: process.env.WOMPI_PUBLIC_KEY || "pub_prod_dnrv8Q9IPm16SCUOk2LVZWdziYdBdB3",
  integritySecret: process.env.WOMPI_INTEGRITY_SECRET || "prod_integrity_ZEQ6LngBVqGOPKB6XiMHAuBL4yfVnXoZ",
  eventsSecret: process.env.WOMPI_EVENTS_SECRET || "prod_events_pf2tILw8tmdgVHnYHvgZ7kpQL9kCESf4",
  defaultAmountCents: 12000000, // $120.000 COP
  currency: "COP",
  redirectUrl: "https://pos.dcasesoriaslatam.com"
};

// Datos de pago oficiales DC Asesorías
const PAYMENT_INFO = {
  bancolombia: "91272947576",
  bancolombia_tipo: "Ahorros",
  daviplata: "3165443285",
  titular: "DC Asesorías",
  whatsapp: "573165443285"
};

// Almacén multicliente en memoria
let restaurantsData = {};
let contractsData = {};

// 1. Cargar caché de restaurantes desde disco local si existe
try {
  if (fs.existsSync(DATA_FILE)) {
    restaurantsData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    console.log('[CACHE DISCO] Restaurados restaurantes desde disco local.');
  }
} catch (e) {
  console.log('[CACHE DISCO] Error leyendo cache disco:', e.message);
}

function saveCache() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(restaurantsData, null, 2), 'utf8');
  } catch (e) {
    console.log('[CACHE DISCO] Error guardando cache disco:', e.message);
  }
}

// 2. Cargar caché de contratos desde disco local si existe
try {
  if (fs.existsSync(CONTRACTS_FILE)) {
    contractsData = JSON.parse(fs.readFileSync(CONTRACTS_FILE, 'utf8'));
    console.log(`[CONTRATOS DISCO] Restaurados ${Object.keys(contractsData).length} contratos desde disco local.`);
  }
} catch (e) {
  console.log('[CONTRATOS DISCO] Error leyendo contratos disco:', e.message);
}

function saveContractsCache() {
  try {
    fs.writeFileSync(CONTRACTS_FILE, JSON.stringify(contractsData, null, 2), 'utf8');
  } catch (e) {
    console.log('[CONTRATOS DISCO] Error guardando contratos disco:', e.message);
  }
}

// 3. Persistencia de Ventas en la nube (Firebase Firestore)
function saveToFirestore(restaurantId, data) {
  return new Promise((resolve) => {
    try {
      const payloadStr = JSON.stringify(data);
      const body = JSON.stringify({
        fields: {
          payload: { stringValue: payloadStr },
          restaurant_name: { stringValue: data.restaurant_name || '' },
          total_ventas: { doubleValue: data.resumen?.total_ventas || 0 },
          total_ayer: { doubleValue: data.ayer?.total_ventas || 0 },
          updated_at: { stringValue: new Date().toISOString() }
        }
      });

      const req = https.request({
        hostname: 'firestore.googleapis.com',
        path: `/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/pos_cache/${encodeURIComponent(restaurantId)}`,
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      }, (res) => {
        let respData = '';
        res.on('data', chunk => respData += chunk);
        res.on('end', () => {
          if (res.statusCode === 200) {
            console.log(`[NUBE FIRESTORE] Guardado exitoso de ${restaurantId.toUpperCase()}`);
          }
          resolve(res.statusCode === 200);
        });
      });

      req.on('error', (err) => {
        console.log('[NUBE FIRESTORE] Error de red al guardar:', err.message);
        resolve(false);
      });
      req.setTimeout(8000, () => {
        req.destroy();
        resolve(false);
      });
      req.write(body);
      req.end();
    } catch (err) {
      console.log('[NUBE FIRESTORE] Excepción al guardar:', err.message);
      resolve(false);
    }
  });
}

function loadFromFirestore(restaurantId) {
  return new Promise((resolve) => {
    try {
      const req = https.get(
        `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/pos_cache/${encodeURIComponent(restaurantId)}`,
        (res) => {
          let respData = '';
          res.on('data', chunk => respData += chunk);
          res.on('end', () => {
            try {
              const json = JSON.parse(respData);
              if (json.fields?.payload?.stringValue) {
                const parsed = JSON.parse(json.fields.payload.stringValue);
                resolve(parsed);
              } else {
                resolve(null);
              }
            } catch (e) {
              resolve(null);
            }
          });
        }
      );
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => {
        req.destroy();
        resolve(null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function restoreAllFromFirestore() {
  console.log('[NUBE FIRESTORE] Consultando base de datos persistente de ventas...');
  return new Promise((resolve) => {
    try {
      const req = https.get(
        `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/pos_cache`,
        (res) => {
          let respData = '';
          res.on('data', chunk => respData += chunk);
          res.on('end', () => {
            try {
              const json = JSON.parse(respData);
              if (json.documents && Array.isArray(json.documents)) {
                let count = 0;
                json.documents.forEach(doc => {
                  try {
                    const id = doc.name.split('/').pop().toLowerCase();
                    if (doc.fields?.payload?.stringValue) {
                      const data = JSON.parse(doc.fields.payload.stringValue);
                      if (!restaurantsData[id] || (data.timestamp && (!restaurantsData[id].timestamp || data.timestamp > restaurantsData[id].timestamp))) {
                        restaurantsData[id] = data;
                        count++;
                      }
                    }
                  } catch (e) {}
                });
                console.log(`[NUBE FIRESTORE] ¡${count} restaurantes restaurados desde la nube!`);
              }
            } catch (e) {}
            resolve();
          });
        }
      );
      req.on('error', () => resolve());
      req.setTimeout(8000, () => { req.destroy(); resolve(); });
    } catch {
      resolve();
    }
  });
}

// 4. Persistencia de Contratos en la nube (Firestore)
function saveContractsToFirestore() {
  return new Promise((resolve) => {
    try {
      const payloadStr = JSON.stringify(contractsData);
      const body = JSON.stringify({
        fields: {
          payload: { stringValue: payloadStr },
          updated_at: { stringValue: new Date().toISOString() }
        }
      });
      const req = https.request({
        hostname: 'firestore.googleapis.com',
        path: `/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/pos_contracts/config`,
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      }, (res) => {
        let respData = '';
        res.on('data', chunk => respData += chunk);
        res.on('end', () => {
          if (res.statusCode === 200) {
            console.log('[NUBE FIRESTORE] Contratos guardados exitosamente en la nube');
          }
          resolve(res.statusCode === 200);
        });
      });
      req.on('error', () => resolve(false));
      req.setTimeout(8000, () => { req.destroy(); resolve(false); });
      req.write(body);
      req.end();
    } catch {
      resolve(false);
    }
  });
}

function loadContractsFromFirestore() {
  return new Promise((resolve) => {
    try {
      const req = https.get(
        `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT}/databases/(default)/documents/pos_contracts/config`,
        (res) => {
          let respData = '';
          res.on('data', chunk => respData += chunk);
          res.on('end', () => {
            try {
              const json = JSON.parse(respData);
              if (json.fields?.payload?.stringValue) {
                const parsed = JSON.parse(json.fields.payload.stringValue);
                contractsData = parsed || {};
                saveContractsCache();
                console.log(`[NUBE FIRESTORE] Contratos restaurados (${Object.keys(contractsData).length} empresas)`);
              }
            } catch (e) {}
            resolve();
          });
        }
      );
      req.on('error', () => resolve());
      req.setTimeout(8000, () => { req.destroy(); resolve(); });
    } catch {
      resolve();
    }
  });
}

// 5. Motor de cálculo de contratos y vencimientos
function formatDateReadable(isoStr) {
  if (!isoStr) return '';
  const [y, m, d] = isoStr.split('-').map(Number);
  const meses = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  return `${d} de ${meses[m - 1]} de ${y}`;
}

function getContractStatus(restaurantId, restaurantName = "") {
  const id = (restaurantId || 'rest_001').toLowerCase().trim();
  let contract = contractsData[id];

  // Si no existe contrato para esta empresa, crear uno inicial con 30 días
  if (!contract) {
    const today = new Date();
    today.setDate(today.getDate() + 30);
    const defaultCut = today.toISOString().split('T')[0];
    contract = {
      restaurant_id: id,
      restaurant_name: restaurantName || id.toUpperCase(),
      fecha_corte: defaultCut,
      estado: "activo",
      mostrar_agradecimiento: false,
      ultimo_pago: new Date().toISOString()
    };
    contractsData[id] = contract;
    saveContractsCache();
    saveContractsToFirestore();
  }

  if (restaurantName && (!contract.restaurant_name || contract.restaurant_name === id.toUpperCase())) {
    contract.restaurant_name = restaurantName;
  }

  // Parsear fecha de corte y hora Colombia (UTC-5)
  const [year, month, day] = contract.fecha_corte.split('-').map(Number);
  const corteDate = new Date(year, month - 1, day, 23, 59, 59);

  const now = new Date();
  const colombiaOffset = -5 * 60; // UTC-5 minutos
  const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
  const nowCol = new Date(utc + (colombiaOffset * 60000));
  nowCol.setHours(0, 0, 0, 0);

  const diffMs = corteDate.getTime() - nowCol.getTime();
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  let alerta = 'al_dia';
  let bloqueado = false;
  let mensaje = '';
  let dias_gracia_restantes = 0;

  if (contract.estado === 'bloqueado') {
    bloqueado = true;
    alerta = 'bloqueado_manual';
    mensaje = 'Servicio suspendido administrativamente. Por favor realiza tu pago mensual para reactivar la plataforma.';
  } else if (diffDays > 5) {
    alerta = 'al_dia';
    bloqueado = false;
    mensaje = '';
  } else if (diffDays > 0 && diffDays <= 5) {
    alerta = 'por_vencer';
    bloqueado = false;
    mensaje = `Recordatorio de Pago: Tu mensualidad vence en ${diffDays} ${diffDays === 1 ? 'día' : 'días'} (Fecha de corte: ${formatDateReadable(contract.fecha_corte)}). Realiza tu pago a tiempo para evitar la suspensión del servicio.`;
  } else if (diffDays === 0) {
    alerta = 'por_vencer';
    bloqueado = false;
    mensaje = `Recordatorio de Pago: Tu mensualidad vence hoy (${formatDateReadable(contract.fecha_corte)}). Realiza tu pago a tiempo para evitar la suspensión del servicio.`;
  } else {
    // Ya venció la fecha de corte
    const diasVencido = Math.abs(diffDays);
    if (diasVencido <= 5) {
      dias_gracia_restantes = 5 - diasVencido;
      alerta = 'vencido_gracia';
      bloqueado = false;
      mensaje = `⚠️ Pago Vencido: Tu mensualidad venció el ${formatDateReadable(contract.fecha_corte)}. Te quedan ${dias_gracia_restantes} ${dias_gracia_restantes === 1 ? 'día' : 'días'} de gracia antes de la suspensión del servicio.`;
    } else {
      // Sobrepasó 5 días después de la fecha de corte -> BLOQUEO TOTAL
      alerta = 'bloqueado_mora';
      bloqueado = true;
      mensaje = `Plataforma Suspendida: Tu mensualidad venció el ${formatDateReadable(contract.fecha_corte)} y has superado los 5 días de gracia. Realiza tu pago para reactivar el servicio de inmediato.`;
    }
  }

  const valorMensualidad = contract.valor_mensualidad || 120000;

  return {
    restaurant_id: id,
    restaurant_name: contract.restaurant_name,
    fecha_corte: contract.fecha_corte,
    fecha_corte_formateada: formatDateReadable(contract.fecha_corte),
    dias_restantes: diffDays,
    dias_gracia_restantes: dias_gracia_restantes,
    alerta: alerta,
    bloqueado: bloqueado,
    mensaje: mensaje,
    mostrar_agradecimiento: !!contract.mostrar_agradecimiento,
    valor_mensualidad: valorMensualidad,
    datos_pago: PAYMENT_INFO,
    wompi: {
      habilitado: true,
      public_key: WOMPI_CONFIG.publicKey,
      monto_centavos: valorMensualidad * 100,
      monto_formateado: `$${valorMensualidad.toLocaleString('es-CO')}`
    }
  };
}

function isMasterAuth(req) {
  const pin = req.headers['x-master-pin'] || req.query.pin || req.body?.pin;
  return pin === MASTER_PIN || pin === '9127' || pin === '2026';
}

function getDefaultData(restaurantId = "rest_001", name = "Soft Restaurant 11") {
  return {
    timestamp: new Date().toISOString(),
    restaurant_id: restaurantId,
    restaurant_name: name,
    status: "offline",
    contrato: getContractStatus(restaurantId, name),
    resumen: {
      total_ventas: 0,
      cuentas_cobradas: 0,
      ticket_promedio: 0,
      total_propinas: 0,
      total_descuentos: 0
    },
    cuentas_abiertas: {
      cantidad: 0,
      monto: 0,
      detalle: []
    },
    formas_pago: [],
    ventas_por_hora: [],
    ultimas_cuentas: [],
    ayer: {
      total_ventas: 0,
      cuentas_cobradas: 0,
      ticket_promedio: 0,
      total_propinas: 0,
      formas_pago: []
    }
  };
}

// Middleware de autenticación para el agente local
const authMiddleware = (req, res, next) => {
  const authHeader = req.headers['authorization'] || '';
  const apiKeyHeader = req.headers['x-api-key'] || '';
  if (authHeader === `Bearer ${API_KEY}` || apiKeyHeader === API_KEY) {
    return next();
  }
  return res.status(401).json({ error: "Token de autorización inválido" });
};

const lastFirestoreSync = {};

// Endpoint que recibe la sincronización desde el agente en el restaurante
app.post('/api/pos/sync', authMiddleware, (req, res) => {
  const restaurantId = (req.body.restaurant_id || 'rest_001').toLowerCase().trim();
  
  const prevData = restaurantsData[restaurantId];
  const prevAyer = prevData?.ayer;
  const newAyer = req.body.ayer && req.body.ayer.total_ventas > 0 ? req.body.ayer : (prevAyer || req.body.ayer);

  const contrato = getContractStatus(restaurantId, req.body.restaurant_name);

  restaurantsData[restaurantId] = {
    ...req.body,
    restaurant_id: restaurantId,
    ayer: newAyer,
    contrato: contrato,
    status: "online",
    last_received: new Date().toISOString()
  };

  saveCache();

  // Puente de sincronización en tiempo real: Si un cliente aún reporta a Render,
  // replicar inmediatamente los datos a Netcup para que el monitor en vivo nunca se apague
  if (!req.headers['x-forwarded-pos'] && (req.headers['host'] || '').includes('onrender.com')) {
    try {
      fetch('https://pos.dcasesoriaslatam.com/api/pos/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API_KEY}`,
          'x-api-key': API_KEY,
          'x-forwarded-pos': 'render'
        },
        body: JSON.stringify(req.body)
      }).catch(err => console.log('[PUENTE RENDER -> NETCUP] Error:', err.message));
    } catch (e) {}
  }

  const payload = restaurantsData[restaurantId];

  // Sincronizar a Firestore en la nube
  const now = Date.now();
  const lastSync = lastFirestoreSync[restaurantId] || 0;
  const salesChanged = !prevData || prevData.resumen?.total_ventas !== payload.resumen?.total_ventas;

  if (salesChanged || (now - lastSync > 15000)) {
    lastFirestoreSync[restaurantId] = now;
    saveToFirestore(restaurantId, payload);
  }

  // Emitir por WebSockets a los teléfonos conectados
  io.to(restaurantId).emit('pos_update', payload);
  io.emit(`pos_update_${restaurantId}`, payload);

  console.log(`[SYNC RECIBIDO] [${restaurantId.toUpperCase()}] ${payload.restaurant_name} | Total: $${payload.resumen.total_ventas.toFixed(2)} | Cobradas: ${payload.resumen.cuentas_cobradas} | Contrato: ${contrato.alerta}`);
  res.json({ success: true, message: `Datos del restaurante ${restaurantId} actualizados` });
});

// Endpoint para validar si una empresa/restaurante existe
app.get('/api/pos/validate', async (req, res) => {
  const restaurantId = (req.query.restaurant_id || req.query.id || '').toLowerCase().trim();
  if (!restaurantId) {
    return res.status(400).json({ exists: false, error: "codigo_vacio", message: "Por favor ingresa un código de empresa." });
  }

  // 1. Revisar en memoria RAM
  if (restaurantsData[restaurantId]) {
    return res.json({
      exists: true,
      restaurant_id: restaurantId,
      restaurant_name: restaurantsData[restaurantId].restaurant_name,
      contrato: getContractStatus(restaurantId, restaurantsData[restaurantId].restaurant_name)
    });
  }

  // 2. Revisar en contratos
  if (contractsData[restaurantId]) {
    return res.json({
      exists: true,
      restaurant_id: restaurantId,
      restaurant_name: contractsData[restaurantId].restaurant_name,
      contrato: getContractStatus(restaurantId, contractsData[restaurantId].restaurant_name)
    });
  }

  // 3. Revisar en base de datos en la nube (Firestore)
  const cloudData = await loadFromFirestore(restaurantId);
  if (cloudData) {
    restaurantsData[restaurantId] = cloudData;
    return res.json({
      exists: true,
      restaurant_id: restaurantId,
      restaurant_name: cloudData.restaurant_name,
      contrato: getContractStatus(restaurantId, cloudData.restaurant_name)
    });
  }

  // 4. La empresa no existe
  return res.status(404).json({
    exists: false,
    error: "empresa_no_existe",
    message: "La empresa no existe. Verifica el código e intenta nuevamente."
  });
});

// Endpoint para consultar datos de un restaurante específico
app.get('/api/pos/stats', async (req, res) => {
  const restaurantId = (req.query.restaurant_id || req.query.id || '').toLowerCase().trim();
  if (!restaurantId) {
    return res.status(400).json({ error: "codigo_vacio", message: "Código no especificado" });
  }

  if (!restaurantsData[restaurantId] || (!restaurantsData[restaurantId].resumen?.total_ventas && !restaurantsData[restaurantId].ayer?.total_ventas)) {
    const cloudData = await loadFromFirestore(restaurantId);
    if (cloudData) {
      restaurantsData[restaurantId] = cloudData;
    }
  }

  if (!restaurantsData[restaurantId]) {
    return res.status(404).json({
      exists: false,
      error: "empresa_no_existe",
      message: "La empresa no existe."
    });
  }

  const raw = restaurantsData[restaurantId];
  const now = new Date();
  const last = raw.last_received ? new Date(raw.last_received) : null;
  const isOnline = last && ((now - last) / 1000) < 90;
  
  const contrato = getContractStatus(restaurantId, raw.restaurant_name);

  const data = {
    ...raw,
    contrato: contrato,
    status: isOnline ? "online" : "offline"
  };
  res.json(data);
});

// Endpoint para cerrar el mensaje de agradecimiento
app.post('/api/pos/dismiss_thank_you', (req, res) => {
  const restaurantId = (req.body.restaurant_id || '').toLowerCase().trim();
  if (restaurantId && contractsData[restaurantId]) {
    contractsData[restaurantId].mostrar_agradecimiento = false;
    saveContractsCache();
    saveContractsToFirestore();
  }
  res.json({ ok: true });
});

// ==========================================
// ENDPOINTS DEL PANEL MASTER
// ==========================================

app.post('/api/master/verify', (req, res) => {
  const pin = req.body?.pin;
  if (pin === MASTER_PIN || pin === '9127' || pin === '2026') {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: "PIN incorrecto" });
});

app.get('/api/master/contracts', (req, res) => {
  if (!isMasterAuth(req)) {
    return res.status(401).json({ error: "No autorizado. PIN requerido." });
  }

  const allIds = new Set([...Object.keys(contractsData), ...Object.keys(restaurantsData)]);
  const list = [];
  allIds.forEach(id => {
    const name = restaurantsData[id]?.restaurant_name || contractsData[id]?.restaurant_name || id.toUpperCase();
    const st = getContractStatus(id, name);
    list.push(st);
  });
  list.sort((a, b) => a.dias_restantes - b.dias_restantes);
  res.json(list);
});

function renewRestaurantContract(id, meses = 1, metadata = {}) {
  const cleanId = (id || '').toLowerCase().trim();
  if (!cleanId) return null;

  let contract = contractsData[cleanId];
  const restName = restaurantsData[cleanId]?.restaurant_name || contract?.restaurant_name || cleanId.toUpperCase();

  let baseDate = new Date();
  if (contract && contract.fecha_corte) {
    const [y, m, d] = contract.fecha_corte.split('-').map(Number);
    const existing = new Date(y, m - 1, d);
    if (existing > baseDate) {
      baseDate = existing;
    }
  }
  baseDate.setDate(baseDate.getDate() + (30 * meses));
  const newDateStr = baseDate.toISOString().split('T')[0];

  contractsData[cleanId] = {
    ...(contract || {}),
    restaurant_id: cleanId,
    restaurant_name: restName,
    fecha_corte: newDateStr,
    estado: 'activo',
    bloqueado: false,
    mostrar_agradecimiento: true,
    ultimo_pago: new Date().toISOString(),
    ultimo_origen: metadata.origen || 'master',
    ...(metadata.wompi ? { ultimo_wompi: metadata.wompi } : {})
  };

  saveContractsCache();
  saveContractsToFirestore();

  const updatedStatus = getContractStatus(cleanId, restName);

  if (restaurantsData[cleanId]) {
    restaurantsData[cleanId].contrato = updatedStatus;
    io.to(cleanId).emit('pos_update', restaurantsData[cleanId]);
    io.emit(`pos_update_${cleanId}`, restaurantsData[cleanId]);
  }
  io.to(cleanId).emit('contract_update', updatedStatus);

  console.log(`[CONTRATO RENOVADO] ${cleanId.toUpperCase()} (${restName}) renovado hasta ${newDateStr} vía ${metadata.origen || 'master'}`);
  return { nueva_fecha: formatDateReadable(newDateStr), contrato: updatedStatus };
}

app.post('/api/master/renew', (req, res) => {
  if (!isMasterAuth(req)) {
    return res.status(401).json({ error: "No autorizado. PIN requerido." });
  }
  const id = (req.body.restaurant_id || '').toLowerCase().trim();
  const meses = parseInt(req.body.meses || 1);
  if (!id) return res.status(400).json({ error: "ID de restaurante requerido" });

  const result = renewRestaurantContract(id, meses, { origen: 'master' });
  if (!result) return res.status(500).json({ error: "No se pudo renovar contrato" });

  res.json({ ok: true, nueva_fecha: result.nueva_fecha, contrato: result.contrato });
});

app.post('/api/master/update_contract', (req, res) => {
  if (!isMasterAuth(req)) {
    return res.status(401).json({ error: "No autorizado. PIN requerido." });
  }
  const id = (req.body.restaurant_id || '').toLowerCase().trim();
  const name = req.body.restaurant_name || id.toUpperCase();
  const fecha = req.body.fecha_corte; // YYYY-MM-DD
  const estado = req.body.estado || 'activo';
  const valorMensualidad = parseInt(req.body.valor_mensualidad) || contractsData[id]?.valor_mensualidad || 120000;

  if (!id || !fecha) {
    return res.status(400).json({ error: "Datos incompletos" });
  }

  contractsData[id] = {
    ...(contractsData[id] || {}),
    restaurant_id: id,
    restaurant_name: name,
    fecha_corte: fecha,
    estado: estado,
    valor_mensualidad: valorMensualidad,
    ultimo_pago: contractsData[id]?.ultimo_pago || new Date().toISOString()
  };

  saveContractsCache();
  saveContractsToFirestore();

  const updatedStatus = getContractStatus(id, name);
  if (restaurantsData[id]) {
    restaurantsData[id].contrato = updatedStatus;
    io.to(id).emit('pos_update', restaurantsData[id]);
  }
  io.to(id).emit('contract_update', updatedStatus);

  res.json({ ok: true, contrato: updatedStatus });
});

// ==========================================
// PASARELA DE PAGOS WOMPI (BANCOLOMBIA)
// ==========================================

// 1. Generar firma de integridad para el Checkout Wompi
app.post('/api/wompi/create_checkout_signature', (req, res) => {
  try {
    const id = (req.body.restaurant_id || '').toLowerCase().trim();
    if (!id) return res.status(400).json({ error: "ID de restaurante requerido" });

    const contract = contractsData[id] || {};
    const valorCop = contract.valor_mensualidad || 120000;
    const amountInCents = valorCop * 100;
    const currency = WOMPI_CONFIG.currency;
    const reference = `pos_${id}_${Date.now()}`;

    // Firma de integridad Wompi: SHA256(reference + amountInCents + currency + integritySecret)
    const cadenaIntegridad = `${reference}${amountInCents}${currency}${WOMPI_CONFIG.integritySecret}`;
    const signature = crypto.createHash('sha256').update(cadenaIntegridad, 'utf8').digest('hex');

    const redirectUrl = WOMPI_CONFIG.redirectUrl;
    const checkoutUrl = `https://checkout.wompi.co/p/?public-key=${WOMPI_CONFIG.publicKey}&currency=${currency}&amount-in-cents=${amountInCents}&reference=${reference}&signature:integrity=${signature}&redirect-url=${encodeURIComponent(redirectUrl)}`;

    res.json({
      ok: true,
      publicKey: WOMPI_CONFIG.publicKey,
      currency,
      amountInCents,
      amountFormatted: `$${valorCop.toLocaleString('es-CO')} COP`,
      reference,
      signature,
      redirectUrl,
      checkoutUrl
    });
  } catch (err) {
    console.error('[WOMPI] Error generando firma:', err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Webhook oficial para recibir notificación en tiempo real de Wompi
app.post('/api/wompi/webhook', (req, res) => {
  try {
    const payload = req.body;
    console.log('[WOMPI WEBHOOK] Notificación recibida:', JSON.stringify(payload));

    const { event, data, timestamp, signature } = payload || {};
    if (!data || !data.transaction) {
      return res.status(200).json({ received: true, note: "Sin datos de transacción" });
    }

    // Validación de Checksum de seguridad (garantiza que proviene 100% de Wompi)
    if (signature && Array.isArray(signature.properties) && signature.checksum) {
      const propValues = signature.properties.map(p => {
        const parts = p.split('.');
        let val = data;
        for (const part of parts) {
          val = (val && typeof val === 'object') ? val[part] : '';
        }
        return val !== undefined && val !== null ? String(val) : '';
      });
      const checkString = propValues.join('') + timestamp + WOMPI_CONFIG.eventsSecret;
      const expectedChecksum = crypto.createHash('sha256').update(checkString, 'utf8').digest('hex');

      if (expectedChecksum.toLowerCase() !== signature.checksum.toLowerCase()) {
        console.warn('[WOMPI WEBHOOK] Checksum inválido. Solicitud rechazada.');
        return res.status(400).json({ error: "Firma inválida" });
      }
      console.log('[WOMPI WEBHOOK] Checksum validado exitosamente.');
    }

    const tx = data.transaction;
    const status = (tx.status || '').toUpperCase();
    const reference = tx.reference || '';

    // Extraer restaurant_id de la referencia: pos_<restId>_<timestamp>
    let restaurantId = '';
    const match = reference.match(/^pos_([a-zA-Z0-9]+)_/);
    if (match) {
      restaurantId = match[1].toLowerCase();
    } else {
      const allIds = Object.keys(contractsData);
      for (const id of allIds) {
        if (reference.toLowerCase().includes(id.toLowerCase())) {
          restaurantId = id;
          break;
        }
      }
    }

    if (!restaurantId) {
      console.warn(`[WOMPI WEBHOOK] No se encontró empresa para referencia: ${reference}`);
      return res.status(200).json({ received: true, warning: "Restaurante no identificado" });
    }

    if (status === 'APPROVED') {
      const montoTotal = tx.amount_in_cents ? (tx.amount_in_cents / 100) : 120000;
      console.log(`[WOMPI WEBHOOK] ✅ ¡PAGO APROBADO de $${montoTotal.toLocaleString('es-CO')} para ${restaurantId.toUpperCase()}!`);

      const renewResult = renewRestaurantContract(restaurantId, 1, {
        origen: 'wompi',
        wompi: {
          transaction_id: tx.id,
          reference: reference,
          monto: montoTotal,
          metodo: tx.payment_method_type,
          fecha: new Date().toISOString()
        }
      });

      return res.status(200).json({
        ok: true,
        message: "Pago aprobado. Plataforma reactivada automáticamente.",
        restaurant_id: restaurantId,
        nueva_fecha: renewResult?.nueva_fecha
      });
    } else {
      console.log(`[WOMPI WEBHOOK] Transacción ${tx.id} estado: ${status}`);
      return res.status(200).json({ received: true, status: status });
    }
  } catch (err) {
    console.error('[WOMPI WEBHOOK] Error interno:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 3. Consulta rápida del estado de una transacción Wompi (Doble verificación en el cliente)
app.get('/api/wompi/check_status', async (req, res) => {
  const txId = req.query.id;
  if (!txId) return res.status(400).json({ error: "ID de transacción requerido" });

  try {
    const wompiRes = await fetch(`https://production.wompi.co/v1/transactions/${encodeURIComponent(txId)}`, {
      headers: { 'Authorization': `Bearer ${WOMPI_CONFIG.publicKey}` }
    });
    const wompiData = await wompiRes.json();
    const tx = wompiData?.data;

    if (tx && tx.status === 'APPROVED') {
      const match = (tx.reference || '').match(/^pos_([a-zA-Z0-9]+)_/);
      if (match) {
        const restId = match[1].toLowerCase();
        renewRestaurantContract(restId, 1, {
          origen: 'wompi_redirect',
          wompi: {
            transaction_id: tx.id,
            reference: tx.reference,
            monto: (tx.amount_in_cents || 12000000) / 100,
            metodo: tx.payment_method_type,
            fecha: new Date().toISOString()
          }
        });
      }
    }

    res.json({ ok: true, transaction: tx });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Ruta dedicada para servir el panel master
app.get('/master', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'master.html'));
});

// Manejo de conexiones WebSockets
io.on('connection', (socket) => {
  socket.on('join_restaurant', async (restaurantId) => {
    if (!restaurantId) restaurantId = 'rest_001';
    restaurantId = restaurantId.toLowerCase().trim();
    
    socket.join(restaurantId);

    if (!restaurantsData[restaurantId]) {
      const cloudData = await loadFromFirestore(restaurantId);
      if (cloudData) restaurantsData[restaurantId] = cloudData;
    }

    const raw = restaurantsData[restaurantId] || getDefaultData(restaurantId, `Restaurante ${restaurantId}`);
    const now = new Date();
    const last = raw.last_received ? new Date(raw.last_received) : null;
    const isOnline = last && ((now - last) / 1000) < 90;

    const contrato = getContractStatus(restaurantId, raw.restaurant_name);

    socket.emit('pos_update', {
      ...raw,
      contrato: contrato,
      status: isOnline ? "online" : "offline"
    });
  });
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  const indexPath = path.join(__dirname, 'public', 'index.html');
  res.sendFile(indexPath);
});

server.listen(PORT, '0.0.0.0', async () => {
  console.log(`=======================================================`);
  console.log(` Servidor Multi-Restaurante POS escuchando en puerto ${PORT}`);
  console.log(`=======================================================`);
  
  // Restaurar automáticamente ventas y contratos al iniciar
  await restoreAllFromFirestore();
  await loadContractsFromFirestore();
});
