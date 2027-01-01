/**
 * دالة مساعدة لجلب البوت المصنوع المتواجد فعلياً داخل الغرفة
 */
function getActiveRoomBot(roomId) {
  try {
    const chat = require('../routes/chat');
    const rr = require('../routes/roomRoutes');
    const keysToCheck = new Set([String(roomId || '').trim()]);

    if (typeof rr.__allRooms === 'function') {
      const found = rr.__allRooms().find(
        (r) => String(r._id) === String(roomId) || String(r.name).trim() === String(roomId).trim()
      );
      if (found) {
        if (found._id) keysToCheck.add(String(found._id));
        if (found.name) keysToCheck.add(String(found.name).trim());
      }
    }

    for (const key of keysToCheck) {
      const mem = (chat._members && chat._members[key]) ||
                  (typeof chat.__roomMembers === 'function' ? chat.__roomMembers(key) : []);
      if (!Array.isArray(mem)) continue;
      for (const m of mem) {
        if (m && typeof m === 'object' && m.isBot === true && m.nickname) {
          return m;
        }
      }
    }
    return null;
  } catch (_) {
    return null;
  }
}


/**
 * دالة للتحقق من أوامر المستخدم داخل الغرفة عبر البوت المصنوع المتواجد بها
 */
function checkBotCommands(io, msg) {
    try {
        if (!msg || !msg.text || !msg.roomId || msg.isBot) return;

        const activeBot = getActiveRoomBot(msg.roomId);
        // إذا لم يوجد بوت مصنوع داخل هذه الغرفة، لا يرد أي بوت
        if (!activeBot || msg.nickname === activeBot.nickname) return;

        const text = msg.text.trim();
        if (text === 'مساعدة' || text === 'help') {
            const responseText =
                `🔔 أهلاً بك يا ${msg.nickname}! أنا البوت [${activeBot.nickname}]، كيف يمكنني خدمتك؟\n` +
                `🔔 Hello! I am [${activeBot.nickname}], how can I help you?`;
            sendBotMessage(io, msg.roomId, activeBot.nickname, responseText);
        }
    } catch (error) {
        console.error('[BOT COMMAND ERROR]:', error);
    }
}

/**
 * دالة الترحيب والتوديع التلقائي عبر البوت المصنوع المتواجد في الغرفة فقط
 */
function botGreetOrFarewell(io, eventType, roomId, nickname) {
    try {
        if (!roomId || !nickname) return;

        const activeBot = getActiveRoomBot(roomId);
        if (!activeBot || nickname === activeBot.nickname) return;

        let responseText = '';
        if (eventType === 'join') {
            responseText = `🌹 أهلاً وسهلاً بك يا ${nickname} نورت الغرفة ✨`;
        } else if (eventType === 'leave') {
            responseText = `👋 مع السلامة يا ${nickname}، نشوفك على خير.`;
        }

        if (responseText) {
            sendBotMessage(io, roomId, activeBot.nickname, responseText);
        }
    } catch (error) {
        console.error('[BOT GREET ERROR]:', error);
    }
}

/**
 * دالة مساعدة موحدة لبث رسائل البوت المصنوع إلى الغرفة المحددة
 */
function sendBotMessage(io, roomId, botNickname, text) {
  const nowIso = new Date().toISOString();
   const botMessage = {
    id: `bot_msg_${Date.now()}`,
    roomId: roomId,
    user: botNickname,
    sender: botNickname,
    nickname: botNickname,
    msg: text,
    text: text,
    at: nowIso,
    isBot: true,
    createdAt: nowIso
  };


  setTimeout(() => {
    io.to(roomId).emit('room_message', botMessage);
    io.to(roomId).emit('message', botMessage);
    io.to(roomId).emit('new_message', botMessage);
  }, 800);
}


module.exports = {
    checkBotCommands,
    botGreetOrFarewell
};
