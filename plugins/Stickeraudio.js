'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const {
  downloadContentFromMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto
} = require('@whiskeysockets/baileys');

const execFileAsync = promisify(execFile);

const TEMP_DIR = path.join(process.cwd(), 'temp');
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

const STICKER_PACK_NAME = 'Brunno𝑩𝒐𝒕';
const STICKER_AUTHOR = '';
const MAX_VIDEO_SEC = 6;
const SESSION_TIME = 2 * 60 * 1000;

// Sesiones independientes para cada usuario y chat
const s3States = new WeakMap();

// 🔧 PARCHE PARA BAILEYS
function patchProtoForSoundStickers() {
  const Message = proto.Message;
  const StickerMessage = proto.Message?.StickerMessage;
  const AudioMessage = proto.Message?.AudioMessage;
  const FutureProofMessage = proto.Message?.FutureProofMessage;

  if (StickerMessage && AudioMessage && !StickerMessage._soundStickerPatched) {
    const origEncode = StickerMessage.encode.bind(StickerMessage);

    StickerMessage.encode = function (message, writer) {
      writer = origEncode(message, writer);

      if (message?.audioMessage != null) {
        AudioMessage.encode(
          message.audioMessage,
          writer.uint32(210).fork()
        ).ldelim();
      }

      return writer;
    };

    const origFromObject = StickerMessage.fromObject.bind(StickerMessage);

    StickerMessage.fromObject = function (object) {
      const res = origFromObject(object);

      if (object?.audioMessage != null) {
        res.audioMessage = AudioMessage.fromObject(object.audioMessage);
      }

      return res;
    };

    const origToObject = StickerMessage.toObject.bind(StickerMessage);

    StickerMessage.toObject = function (message, options) {
      const obj = origToObject(message, options);

      if (message?.audioMessage != null) {
        obj.audioMessage = AudioMessage.toObject(
          message.audioMessage,
          options
        );
      }

      return obj;
    };

    StickerMessage._soundStickerPatched = true;
  }

  if (Message && FutureProofMessage && !Message._audioStickerWrapperPatched) {
    const origMsgEncode = Message.encode.bind(Message);

    Message.encode = function (message, writer) {
      writer = origMsgEncode(message, writer);

      if (message?.audioStickerMessage != null) {
        FutureProofMessage.encode(
          message.audioStickerMessage,
          writer.uint32(1074).fork()
        ).ldelim();
      }

      return writer;
    };

    const origMsgFromObject = Message.fromObject.bind(Message);

    Message.fromObject = function (object) {
      const res = origMsgFromObject(object);

      if (object?.audioStickerMessage != null) {
        res.audioStickerMessage = FutureProofMessage.fromObject(
          object.audioStickerMessage
        );
      }

      return res;
    };

    Message._audioStickerWrapperPatched = true;
  }
}

patchProtoForSoundStickers();

// 🔓 DESENVOLVER MENSAJES
function unwrapMessage(message = {}) {
  if (!message) return {};

  if (message.ephemeralMessage?.message) {
    return unwrapMessage(message.ephemeralMessage.message);
  }

  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }

  if (message.viewOnceMessage?.message) {
    return unwrapMessage(message.viewOnceMessage.message);
  }

  if (message.viewOnceMessageV2?.message) {
    return unwrapMessage(message.viewOnceMessageV2.message);
  }

  if (message.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(message.viewOnceMessageV2Extension.message);
  }

  return message;
}

// 📩 OBTENER CONTEXTO DEL MENSAJE
function getContextInfo(msg) {
  const m = unwrapMessage(msg?.message);

  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    null
  );
}

// 📩 OBTENER MENSAJE CITADO
function getQuotedMessage(msg) {
  const context = getContextInfo(msg);

  return context?.quotedMessage
    ? unwrapMessage(context.quotedMessage)
    : null;
}

// 🎞️ IDENTIFICAR MULTIMEDIA
function getMediaInfo(message) {
  if (!message) return null;

  if (message.stickerMessage) {
    return {
      kind: 'sticker',
      media: message.stickerMessage,
      downloadType: 'sticker'
    };
  }

  if (message.videoMessage) {
    return {
      kind: 'video',
      media: message.videoMessage,
      downloadType: 'video'
    };
  }

  if (message.imageMessage) {
    return {
      kind: 'image',
      media: message.imageMessage,
      downloadType: 'image'
    };
  }

  if (message.audioMessage) {
    return {
      kind: 'audio',
      media: message.audioMessage,
      downloadType: 'audio'
    };
  }

  if (message.documentMessage) {
    const mime = message.documentMessage.mimetype || '';

    if (mime.startsWith('video/')) {
      return {
        kind: 'video',
        media: message.documentMessage,
        downloadType: 'document'
      };
    }

    if (mime.startsWith('image/')) {
      return {
        kind: 'image',
        media: message.documentMessage,
        downloadType: 'document'
      };
    }

    if (mime.startsWith('audio/')) {
      return {
        kind: 'audio',
        media: message.documentMessage,
        downloadType: 'document'
      };
    }
  }

  return null;
}

// 📥 DESCARGAR MULTIMEDIA
async function downloadMedia(media, downloadType) {
  const stream = await downloadContentFromMessage(media, downloadType);
  const chunks = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

// 🏷️ CREAR EXIF
function createExif(
  packName = STICKER_PACK_NAME,
  author = STICKER_AUTHOR
) {
  const json = {
    'sticker-pack-id': 'com.siriusbot.soundsticker',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['🔊']
  };

  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');

  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);

  exifHeader.writeUIntLE(jsonBuffer.length, 14, 4);

  return Buffer.concat([exifHeader, jsonBuffer]);
}

// 🔍 COMPROBAR MULTIMEDIA
async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json',
      filePath
    ]);

    const parsed = JSON.parse(stdout || '{}');
    const streams = Array.isArray(parsed.streams)
      ? parsed.streams
      : [];

    const hasAudio = streams.some(
      s => s.codec_type === 'audio'
    );

    const duration = parseFloat(
      parsed.format?.duration || '0'
    ) || 0;

    return { hasAudio, duration };

  } catch {
    return { hasAudio: false, duration: 0 };
  }
}

// 🎞️ CREAR WEBP ANIMADO
async function buildAnimatedWebp(
  inputPath,
  outputPath,
  maxSec = MAX_VIDEO_SEC
) {
  const presets = [
    { size: 320, fps: 12, q: 52 },
    { size: 256, fps: 10, q: 45 },
    { size: 240, fps: 9, q: 38 },
    { size: 200, fps: 8, q: 30 },
    { size: 180, fps: 7, q: 25 }
  ];

  for (const p of presets) {
    await execFileAsync('ffmpeg', [
      '-y', '-i', inputPath,
      '-t', String(maxSec),
      '-vf',
      `scale=${p.size}:${p.size}:force_original_aspect_ratio=decrease:flags=lanczos,fps=${p.fps},format=rgba,pad=${p.size}:${p.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      '-vcodec', 'libwebp',
      '-q:v', String(p.q),
      '-compression_level', '4',
      '-loop', '0',
      '-an',
      outputPath
    ], { timeout: 90000 });

    if (
      fs.existsSync(outputPath) &&
      fs.statSync(outputPath).size <= 490 * 1024
    ) {
      return p.size;
    }
  }

  return 180;
}

// 🖼️ CREAR WEBP ESTÁTICO
async function buildStaticWebp(inputPath, outputPath) {
  await execFileAsync('ffmpeg', [
    '-y', '-i', inputPath,
    '-vf',
    'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    '-vcodec', 'libwebp',
    '-q:v', '65',
    '-preset', 'picture',
    '-loop', '0',
    outputPath
  ], { timeout: 60000 });

  return 512;
}

// 🎵 EXTRAER AUDIO (maxSec es opcional)
async function extractFullOggOpus(inputPath, outputPath, maxSec) {
  await execFileAsync('ffmpeg', [
    '-y', '-i', inputPath,
    ...(maxSec ? ['-t', String(maxSec)] : []),
    '-vn', '-map', '0:a:0',
    '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'libopus',
    '-b:a', '32k',
    '-ar', '48000',
    '-ac', '1',
    '-f', 'ogg',
    outputPath
  ], { timeout: 120000 });
}

// 🧹 ELIMINAR ARCHIVO
function removeFile(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {}
}

// 🔑 NORMALIZAR JID
function normalizeJid(jid) {
  if (!jid) return '';

  return String(jid)
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '');
}

// 🔑 IDENTIFICADOR DE USUARIO Y CHAT
function getSessionKey(remoteJid, sender) {
  return `${remoteJid}|${normalizeJid(sender)}`;
}

// 🧹 EXPIRACIÓN DE AUDIO
function scheduleAudioExpiration(state, audioId, audioData) {
  const timer = setTimeout(() => {
    const current = state.awaitingReaction.get(audioId);

    if (current === audioData) {
      state.awaitingReaction.delete(audioId);
      removeFile(audioData.path);
    }
  }, SESSION_TIME);

  if (timer.unref) timer.unref();

  audioData.timer = timer;
}

// 🎧 CONFIGURAR SISTEMA S3
function setupS3Listeners(sock) {
  if (s3States.has(sock)) {
    return s3States.get(sock);
  }

  const state = {
    awaitingAudio: new Map(),
    awaitingReaction: new Map(),
    selectedAudios: new Map()
  };

  s3States.set(sock, state);

  // 📩 DETECTAR AUDIO ENVIADO EN RESPUESTA AL BOT
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const message of messages || []) {
      try {
        if (!message?.message || message.key?.fromMe) continue;

        const remoteJid = message.key.remoteJid;
        const sender =
          message.key.participantPn ||
          message.key.participantAlt ||
          message.key.participant ||
          message.key.remoteJidAlt ||
          remoteJid;

        const sessionKey = getSessionKey(
          remoteJid,
          sender
        );

        const waiting = state.awaitingAudio.get(sessionKey);

        if (!waiting) continue;

        if (Date.now() > waiting.expiresAt) {
          state.awaitingAudio.delete(sessionKey);
          continue;
        }

        const context = getContextInfo(message);

        // Debe responder al mensaje exacto que pidió el audio
        if (context?.stanzaId !== waiting.promptId) {
          continue;
        }

        const content = unwrapMessage(message.message);
        const info = getMediaInfo(content);

        if (!info || info.kind !== 'audio') {
          await sock.sendMessage(remoteJid, {
            text: '❌ Tenés que responder con un audio. No se aceptan fotos ni videos en este paso.'
          }, { quoted: message });

          continue;
        }

        const id = `${Date.now()}_${Math.floor(Math.random() * 99999)}`;

        const rawPath = path.join(
          TEMP_DIR,
          `s3_raw_${id}`
        );

        const oggPath = path.join(
          TEMP_DIR,
          `s3_audio_${id}.ogg`
        );

        try {
          const buffer = await downloadMedia(
            info.media,
            info.downloadType
          );

          fs.writeFileSync(rawPath, buffer);

          const probe = await probeMedia(rawPath);

          if (!probe.hasAudio) {
            throw new Error('El archivo no contiene audio');
          }

          await extractFullOggOpus(rawPath, oggPath);

          const outProbe = await probeMedia(oggPath);

          if (!outProbe.hasAudio) {
            throw new Error('No se pudo convertir el audio');
          }

          const audioData = {
            path: oggPath,
            seconds: Math.max(
              1,
              Math.round(outProbe.duration || 1)
            ),
            expiresAt: Date.now() + SESSION_TIME
          };

          const audioId = message.key.id;

          // Registrar el audio exacto que deberá recibir la reacción
          state.awaitingReaction.set(
            `${remoteJid}|${audioId}`,
            {
              ...audioData,
              owner: sessionKey
            }
          );

          scheduleAudioExpiration(
            state,
            `${remoteJid}|${audioId}`,
            state.awaitingReaction.get(
              `${remoteJid}|${audioId}`
            )
          );

          state.awaitingAudio.delete(sessionKey);

          await sock.sendMessage(remoteJid, {
            text:
              '✅ *Audio recibido correctamente.*\n\n' +
              'Ahora reaccioná a TU AUDIO con cualquier emoji. 🔊\n\n' +
              'Después respondé a una foto, video o sticker con *.s3* para crear el sticker.'
          }, { quoted: message });

        } finally {
          removeFile(rawPath);
        }

      } catch (err) {
        console.log(
          '❌ Error recibiendo audio S3:',
          err?.message || err
        );
      }
    }
  });

  // 😀 DETECTAR REACCIONES
  sock.ev.on('messages.reaction', async (events) => {
    for (const event of Array.isArray(events) ? events : [events]) {
      try {
        const targetKey = event?.key;
        const reaction = event?.reaction;

        if (!targetKey?.id || !reaction?.text) continue;

        const remoteJid = targetKey.remoteJid;
        const audioId = `${remoteJid}|${targetKey.id}`;

        const audioData = state.awaitingReaction.get(audioId);

        if (!audioData) continue;

        if (Date.now() > audioData.expiresAt) {
          state.awaitingReaction.delete(audioId);
          removeFile(audioData.path);
          continue;
        }

        // Identificar quién hizo la reacción
        const reactionKey = reaction.key || {};

        const reactor =
          reactionKey.participantPn ||
          reactionKey.participantAlt ||
          reactionKey.participant ||
          reactionKey.remoteJidAlt ||
          reactionKey.remoteJid;

        const reactorSession = getSessionKey(
          remoteJid,
          reactor
        );

        // Solo acepta la reacción del dueño del audio
        if (reactorSession !== audioData.owner) {
          continue;
        }

        const previous = state.selectedAudios.get(
          audioData.owner
        );

        if (previous) {
          if (previous.timer) clearTimeout(previous.timer);
          removeFile(previous.path);
        }

        // Guardar audio seleccionado
        audioData.expiresAt = Date.now() + SESSION_TIME;

        state.selectedAudios.set(
          audioData.owner,
          audioData
        );

        state.awaitingReaction.delete(audioId);

        if (audioData.timer) {
          clearTimeout(audioData.timer);
        }

        await sock.sendMessage(remoteJid, {
          text:
            `✅ *Audio seleccionado correctamente.*\n\n` +
            `🎵 Reacción: ${reaction.text}\n\n` +
            `Ahora respondé a una foto, video o sticker con *.s3*.`
        });

      } catch (err) {
        console.log(
          '❌ Error procesando reacción S3:',
          err?.message || err
        );
      }
    }
  });

  return state;
}

// 🚀 MÓDULO PRINCIPAL
module.exports = {
  commands: ['s2', 's3'],
  name: 'stickeraudio',
  category: 'convertidores',

  desc: 'Crea stickers con audio mediante videos o selección por reacción',

  execute: async ({
    sock,
    msg,
    remoteJid,
    sender,
    args,
    command,
    reply
  }) => {
    const tempFiles = [];

    try {
      patchProtoForSoundStickers();

      const state = setupS3Listeners(sock);

      const cmd = (command || '').toLowerCase();

      const sessionKey = getSessionKey(
        remoteJid,
        sender
      );

      const targetMsg =
        getQuotedMessage(msg) ||
        unwrapMessage(msg.message);

      const info = getMediaInfo(targetMsg);

      const id = `${Date.now()}_${Math.floor(Math.random() * 99999)}`;

      // ==========================================
      // 🎬 COMANDO S2: AUDIO DIRECTO DEL VIDEO
      // ==========================================

      if (cmd === 's2') {

        if (!info || info.kind !== 'video') {
          return reply(
            '❌ Para usar *.s2* tenés que responder a un video con sonido.'
          );
        }

        const inputPath = path.join(TEMP_DIR, `s2_video_${id}.mp4`);
        const rawWebp = path.join(TEMP_DIR, `s2_raw_${id}.webp`);
        const exifPath = path.join(TEMP_DIR, `s2_exif_${id}.exif`);
        const finalWebp = path.join(TEMP_DIR, `s2_final_${id}.webp`);
        const audioPath = path.join(TEMP_DIR, `s2_audio_${id}.ogg`);

        tempFiles.push(
          inputPath,
          rawWebp,
          exifPath,
          finalWebp,
          audioPath
        );

        // Descargar video original
        const mediaBuffer = await downloadMedia(
          info.media,
          info.downloadType
        );

        fs.writeFileSync(inputPath, mediaBuffer);

        // Comprobar que tenga audio
        const probe = await probeMedia(inputPath);

        if (!probe.hasAudio) {
          return reply(
            '❌ El video no contiene audio. Probá con otro video.'
          );
        }

        // Extraer el audio, recortado igual que la animación
        await extractFullOggOpus(
          inputPath,
          audioPath,
          MAX_VIDEO_SEC
        );

        const audioProbe = await probeMedia(audioPath);

        if (!audioProbe.hasAudio) {
          throw new Error('No se pudo extraer el audio del video');
        }

        const dim = await buildAnimatedWebp(
          inputPath,
          rawWebp,
          MAX_VIDEO_SEC
        );

        fs.writeFileSync(exifPath, createExif());

        await execFileAsync('webpmux', [
          '-set', 'exif',
          exifPath,
          rawWebp,
          '-o', finalWebp
        ]);

        const webpBuffer = fs.readFileSync(finalWebp);
        const audioBuffer = fs.readFileSync(audioPath);

        const [stickerUpload, audioUpload] = await Promise.all([
          prepareWAMessageMedia(
            { sticker: webpBuffer },
            { upload: sock.waUploadToServer }
          ),

          prepareWAMessageMedia(
            {
              audio: audioBuffer,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: false
            },
            { upload: sock.waUploadToServer }
          )
        ]);

        const audioMsgObj = {
          ...audioUpload.audioMessage,
          seconds: Math.max(
            1,
            Math.round(audioProbe.duration || 1)
          ),
          ptt: false,
          mimetype: 'audio/ogg; codecs=opus'
        };

        const stickerMsgObj = {
          ...stickerUpload.stickerMessage,
          mimetype: 'image/webp',
          width: dim,
          height: dim,
          isAnimated: true,
          isAvatar: false,
          isAiSticker: false,
          isLottie: false,
          stickerSentTs: Date.now(),
          audioMessage: audioMsgObj
        };

        const waMsg = generateWAMessageFromContent(
          remoteJid,
          {
            stickerMessage: stickerMsgObj
          },
          {
            userJid: sock.user.id,
            quoted: msg
          }
        );

        await sock.relayMessage(
          remoteJid,
          waMsg.message,
          { messageId: waMsg.key.id }
        );

        return;
      }

      // ==========================================
      // 🎵 COMANDO S3: INICIAR SELECCIÓN DE AUDIO
      // ==========================================

      if (cmd === 's3') {

        // Si no hay foto ni video, iniciar selección
        if (!info) {
          const prompt = await sock.sendMessage(
            remoteJid,
            {
              text:
                '🎵 *SELECCIÓN DE AUDIO*\n\n' +
                '¿Qué audio querés ponerle a tu sticker?\n\n' +
                '1. Respondé a este mensaje con el audio.\n' +
                '2. Después reaccioná a ESE audio con cualquier emoji.\n' +
                '3. Respondé a una foto, video o sticker con *.s3*.\n\n' +
                '⏳ Tenés 2 minutos para completar la selección.'
            },
            { quoted: msg }
          );

          state.awaitingAudio.set(sessionKey, {
            promptId: prompt.key.id,
            expiresAt: Date.now() + SESSION_TIME
          });

          return;
        }

        // S3 acepta fotos, videos y stickers
        if (!['image', 'video', 'sticker'].includes(info.kind)) {
          return reply(
            '❌ Para usar *.s3* tenés que responder a una foto, video o sticker.'
          );
        }

        // Los stickers Lottie no son WebP y no se pueden usar
        if (info.kind === 'sticker' && info.media.isLottie) {
          return reply(
            '❌ Ese tipo de sticker animado no es compatible.'
          );
        }

        // Recuperar audio seleccionado
        const pending = state.selectedAudios.get(sessionKey);

        if (
          !pending ||
          Date.now() > pending.expiresAt ||
          !fs.existsSync(pending.path)
        ) {
          if (pending) {
            if (pending.timer) clearTimeout(pending.timer);
            removeFile(pending.path);
            state.selectedAudios.delete(sessionKey);
          }

          return reply(
            '❌ No tenés ningún audio seleccionado.\n\n' +
            'Primero escribí *.s3* sin responder a ningún archivo para seleccionar un audio.'
          );
        }

        const inputPath = path.join(
          TEMP_DIR,
          `s3_in_${id}.${{ video: 'mp4', image: 'jpg', sticker: 'webp' }[info.kind]}`
        );

        const rawWebp = path.join(
          TEMP_DIR,
          `s3_raw_${id}.webp`
        );

        const exifPath = path.join(
          TEMP_DIR,
          `s3_exif_${id}.exif`
        );

        const finalWebp = path.join(
          TEMP_DIR,
          `s3_final_${id}.webp`
        );

        tempFiles.push(
          inputPath,
          rawWebp,
          exifPath,
          finalWebp
        );

        const mediaBuffer = await downloadMedia(
          info.media,
          info.downloadType
        );

        fs.writeFileSync(inputPath, mediaBuffer);

        let dim;
        const isAnimated = info.kind === 'video';

        if (info.kind === 'sticker') {
          // Ya es WebP: se copia tal cual para conservar el movimiento
          fs.copyFileSync(inputPath, rawWebp);
          dim = info.media.width || 512;
        } else if (isAnimated) {
          dim = await buildAnimatedWebp(
            inputPath,
            rawWebp,
            MAX_VIDEO_SEC
          );
        } else {
          dim = await buildStaticWebp(
            inputPath,
            rawWebp
          );
        }

        const audioBuffer = fs.readFileSync(pending.path);

        fs.writeFileSync(exifPath, createExif());

        await execFileAsync('webpmux', [
          '-set', 'exif',
          exifPath,
          rawWebp,
          '-o', finalWebp
        ]);

        const webpBuffer = fs.readFileSync(finalWebp);

        const [stickerUpload, audioUpload] = await Promise.all([
          prepareWAMessageMedia(
            { sticker: webpBuffer },
            { upload: sock.waUploadToServer }
          ),

          prepareWAMessageMedia(
            {
              audio: audioBuffer,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: false
            },
            { upload: sock.waUploadToServer }
          )
        ]);

        const audioMsgObj = {
          ...audioUpload.audioMessage,
          seconds: pending.seconds,
          ptt: false,
          mimetype: 'audio/ogg; codecs=opus'
        };

        const stickerMsgObj = {
          ...stickerUpload.stickerMessage,
          mimetype: 'image/webp',
          width: dim,
          height: dim,
          isAnimated: true,
          isAvatar: false,
          isAiSticker: false,
          isLottie: false,
          stickerSentTs: Date.now(),
          audioMessage: audioMsgObj
        };

        const waMsg = generateWAMessageFromContent(
          remoteJid,
          {
            stickerMessage: stickerMsgObj
          },
          {
            userJid: sock.user.id,
            quoted: msg
          }
        );

        await sock.relayMessage(
          remoteJid,
          waMsg.message,
          { messageId: waMsg.key.id }
        );

        // Eliminar el audio después de enviar correctamente el sticker
        state.selectedAudios.delete(sessionKey);

        if (pending.timer) {
          clearTimeout(pending.timer);
        }

        removeFile(pending.path);

        return;
      }

    } catch (err) {
      console.log(
        '❌ Error en stickeraudio:',
        err?.stack || err?.message || err
      );

      return reply(
        '❌ Ocurrió un error creando el sticker con audio.'
      );

    } finally {
      tempFiles.forEach(removeFile);
    }
  }
};
