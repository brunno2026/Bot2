'use strict';

require('dotenv').config();

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  Browsers
} = require('@whiskeysockets/baileys');

const { Boom } = require('@hapi/boom');
const pino = require('pino');
const chalk = require('chalk');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const { messageHandler } = require('./handler');
const events = require('./lib/events');
const db = require('./lib/database'); // 🔥 IMPORTANTE

const SESSION_DIR = path.resolve(config.sessionPath || './session');

if (!fs.existsSync(SESSION_DIR)) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

const logger = pino({ level: config.debug ? 'debug' : 'fatal' });

const store = {
  contacts: {},
  messages: {}
};

let restarting = false;

// 🔥 EVITAR COMANDOS/MENSAJES DUPLICADOS AL RECONECTAR
const processedMessages = new Set();

// ─────────────────────────────────────────
// FORMATEAR NÚMERO
// ─────────────────────────────────────────
function extractNumber(jid = '') {
  if (!jid) return '';

  try {
    jid = jidNormalizedUser(jid);
  } catch {}

  let number = jid.split('@')[0].split(':')[0];
  number = number.replace(/\D/g, '');

  if (!number) return '';
  if (number.length > 15) number = number.slice(0, 15);

  return `+${number}`;
}

// ─────────────────────────────────────────
// TEXTO MENSAJE
// ─────────────────────────────────────────
function getMessageText(msg) {
  const m = msg.message;
  if (!m) return '';

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}

// ─────────────────────────────────────────
// INICIAR BOT
// ─────────────────────────────────────────
async function startBot(opts = {}) {

  // 🔥 INICIAR BASE DE DATOS (ANTES DE TODO)
  await db.init();

  const useCode = opts.method === 'code';
  const phoneNum = opts.phone || null;
  let codeRequested = false;

  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  console.log('Versión WA Web:', version.join('.'));

  const sock = makeWASocket({
    version,
    logger,
    browser: Browsers.ubuntu('Chrome'),

    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },

    printQRInTerminal: false,
    emitOwnEvents: true,
    markOnlineOnConnect: false
  });

  // ─────────────────────────────────────────
  // CONEXIÓN
  // ─────────────────────────────────────────
  sock.ev.on('connection.update', async update => {
    const { connection, qr, lastDisconnect } = update;

    if (qr && !useCode) {
      console.log(chalk.yellow('\nEscanea el QR:\n'));
      qrcode.generate(qr, { small: true });
    }

    // CÓDIGO DE EMPAREJAMIENTO
    if (qr && useCode && phoneNum && !codeRequested && !state.creds.registered) {
      codeRequested = true;

      try {
        const code = await sock.requestPairingCode(phoneNum.replace(/\D/g, ''));
        console.log(chalk.cyan('\nCódigo de vinculación:\n'));
        console.log(chalk.bgCyan.black(`   ${code}   \n`));
      } catch (e) {
        console.log(chalk.red('❌ Error generando código:'), e?.message || e);
      }
    }

    if (connection === 'open') {
      restarting = false;

      console.log(chalk.green('\n✅ BOT CONECTADO'));
      console.log(chalk.green('🤖 Nombre:'), config.botName);
      console.log(chalk.green('📱 Número:'), extractNumber(sock.user?.id || ''));

      // 🔥 INICIAR EVENTOS
      try {
        events.init(sock);
      } catch (e) {
        console.log(chalk.red('Error events:'), e);
      }
    }

    if (connection === 'close') {
      const reason =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : 0;

      console.log('CIERRE:', reason, lastDisconnect?.error?.message);

      const shouldReconnect = reason !== DisconnectReason.loggedOut;

      if (shouldReconnect && config.autoReconnect) {
        if (restarting) return;

        restarting = true;

        console.log(chalk.yellow('⚠️ Reconectando...'));

        setTimeout(() => {
          restarting = false;
          startBot(opts);
        }, config.reconnectDelay || 3000);
      } else {
        console.log(chalk.red('❌ Sesión cerrada.'));
      }
    }
  });

  // ─────────────────────────────────────────
  // GUARDAR CREDENCIALES
  // ─────────────────────────────────────────
  sock.ev.on('creds.update', saveCreds);

  // ─────────────────────────────────────────
  // CONTACTOS
  // ─────────────────────────────────────────
  sock.ev.on('contacts.upsert', contacts => {
    for (const c of contacts || []) {
      if (!c.id) continue;

      const jid = jidNormalizedUser(c.id);

      store.contacts[jid] = {
        id: jid,
        name: c.name || c.notify || '',
        number: extractNumber(jid)
      };
    }
  });

  // ─────────────────────────────────────────
  // MENSAJES
  // ─────────────────────────────────────────
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!['notify', 'append'].includes(type)) return;

    for (const msg of messages) {

      const msgId = msg.key?.id;

      if (!msgId) continue;

      // 🔥 Evitar que mensajes viejos o duplicados ejecuten comandos otra vez
      if (processedMessages.has(msgId)) {
        continue;
      }

      processedMessages.add(msgId);

      setTimeout(() => {
        processedMessages.delete(msgId);
      }, 60 * 1000);

      try {
        if (!msg.message) continue;
        if (!msg.key?.remoteJid) continue;
        if (msg.key.remoteJid === 'status@broadcast') continue;

        const remoteJid = msg.key.remoteJid;
        const fromGroup = remoteJid.endsWith('@g.us');

        const senderJid = fromGroup
          ? msg.key.participant
          : remoteJid;

        const body = getMessageText(msg);

        msg.bodyText = body;
        msg.realNumber = extractNumber(senderJid);

        // 🔥 EVENTOS
        try {
          // console.log(JSON.stringify(msg, null, 2));
          await events.onMessage({
            sock,
            remoteJid,
            body,
            sender: senderJid,
            pushName: msg.pushName || 'Usuario',
            fromGroup,
            msg
          });
        } catch (e) {
          console.log('Error events:', e);
        }

        // 🔥 HANDLER (COMANDOS)
        await messageHandler(sock, msg, store);

      } catch (e) {
        console.log('❌ Error mensaje:', e);
      }
    }
  });

  return sock;
}

module.exports = {
  startBot
};
