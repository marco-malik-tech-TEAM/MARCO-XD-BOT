"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { downloadMediaMessage } = require("@whiskeysockets/baileys");
const execFileAsync = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH || require("ffmpeg-static") || "ffmpeg";

function quotedMedia(msg) {
  const content = msg && msg.message;
  const ctx = content && content.extendedTextMessage && content.extendedTextMessage.contextInfo;
  const quoted = ctx && ctx.quotedMessage;
  if (!quoted) return null;
  if (quoted.videoMessage) return { message: quoted, type: "video", ctx };
  if (quoted.audioMessage) return { message: quoted, type: "audio", ctx };
  return null;
}

module.exports = {
  name: "audiosticker",
  aliases: ["asticker", "soundsticker", "audiostick"],
  category: "media",
  description: "Extract the original audio from a replied video and send it as a voice note.",
  async execute(sock, msg) {
    const jid = msg.key.remoteJid;
    const media = quotedMedia(msg);
    if (!media) {
      return sock.sendMessage(jid, {
        text: "❌ Reply to a video or audio with .audiosticker\n\nThe original media audio is preserved; the result is sent as an audio voice note.",
      }, { quoted: msg });
    }
    const stamp = Date.now();
    const input = path.join(os.tmpdir(), `marco-audiosticker-${stamp}.input`);
    const output = path.join(os.tmpdir(), `marco-audiosticker-${stamp}.ogg`);
    try {
      await sock.sendMessage(jid, { react: { text: "🎧", key: msg.key } });
      const key = {
        remoteJid: jid,
        id: media.ctx.stanzaId,
        participant: media.ctx.participant,
        fromMe: false,
      };
      const buf = await downloadMediaMessage(
        { key, message: media.message },
        "buffer",
        {},
        { logger: require("pino")({ level: "silent" }), reuploadRequest: sock.updateMediaMessage },
      );
      fs.writeFileSync(input, buf);
      if (media.type === "audio") {
        await execFileAsync(ffmpeg, ["-y", "-i", input, "-vn", "-c:a", "libopus", "-b:a", "96k", output]);
      } else {
        await execFileAsync(ffmpeg, ["-y", "-i", input, "-vn", "-c:a", "libopus", "-b:a", "96k", "-application", "voip", output]);
      }
      await sock.sendMessage(jid, {
        audio: fs.readFileSync(output),
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      }, { quoted: msg });
      await sock.sendMessage(jid, { react: { text: "✅", key: msg.key } });
    } catch (e) {
      console.error("[audiosticker]", e && e.message);
      await sock.sendMessage(jid, { text: "❌ Could not extract the original audio: " + String(e && e.message || "unknown error").slice(0, 180) }, { quoted: msg });
    } finally {
      for (const f of [input, output]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
      }
    }
  },
};
