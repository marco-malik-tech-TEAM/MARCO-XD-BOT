const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

/** Unwrap every way WhatsApp can wrap a view-once message (this list was the missing piece - older code only checked 2 of these 4). */
function unwrapViewOnce(m) {
    if (!m) return m;
    const wrapped = m.viewOnceMessageV2 || m.viewOnceMessage || m.viewOnceMessageV2Extension;
    return wrapped ? wrapped.message : m;
}

async function vvCommand(sock, from, msg) {
    const loadEmojis = ['⏳', '🔓', '👁️'];
    for (const emoji of loadEmojis) await sock.sendMessage(from, { react: { text: emoji, key: msg.key } }).catch(() => {});

    // the quote can sit on any message type, not only extendedTextMessage (e.g. replying with a plain text, an emoji, or no text at all)
    const content = msg.message || {};
    const ctxHolder = content.extendedTextMessage || content.imageMessage || content.videoMessage || content.conversation ? content : Object.values(content)[0];
    const ctx = content.extendedTextMessage?.contextInfo || ctxHolder?.contextInfo || Object.values(content).find(v => v && v.contextInfo)?.contextInfo;
    let quoted = ctx?.quotedMessage;
    if (!quoted) return sock.sendMessage(from, { text: "❌ Please reply to a View-Once message with .vv" }, { quoted: msg });

    quoted = unwrapViewOnce(quoted);
    let vType = Object.keys(quoted || {}).find(k => ['imageMessage', 'videoMessage', 'audioMessage'].includes(k));
    // some clients deliver the once-viewed media as a plain image/video/audio message with a "viewOnce" flag instead of the wrapper
    if (!vType) vType = Object.keys(quoted || {})[0];

    if (!quoted || !['imageMessage', 'videoMessage', 'audioMessage'].includes(vType)) {
        return sock.sendMessage(from, { text: "❌ That reply is not a View-Once photo/video/voice. Make sure you replied directly to the View-Once message itself." }, { quoted: msg });
    }

    try {
        const stream = await downloadContentFromMessage(quoted[vType], vType.replace('Message', ''));
        let buffer = Buffer.from([]);
        for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
        if (!buffer.length) throw new Error('empty download - the media may have expired or already been opened/deleted');

        if (vType === 'imageMessage') await sock.sendMessage(from, { image: buffer, caption: "✅ View-Once Image" }, { quoted: msg });
        else if (vType === 'videoMessage') await sock.sendMessage(from, { video: buffer, caption: "✅ View-Once Video" }, { quoted: msg });
        else await sock.sendMessage(from, { audio: buffer, mimetype: quoted[vType].mimetype || 'audio/mp4', ptt: !!quoted[vType].ptt }, { quoted: msg });
        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
    } catch (e) {
        console.error('[vv] failed:', e.message);
        await sock.sendMessage(from, { text: `❌ Failed to download View-Once media: ${e.message}` }, { quoted: msg });
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
    }
}

module.exports = vvCommand;
