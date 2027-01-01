require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const PORT = process.env.PORT || 5001;

// Middleware
app.use(cors());
app.use(express.json({ limit: '20mb' }));

// محاولة اتصال MongoDB (اختياري — السيرفر يعمل بدونه)
try {
  const mongoose = require('mongoose');
  const dbURI = process.env.MONGODB_URI;
  if (dbURI) {
    mongoose.connect(dbURI)
      .then(() => console.log("[DATABASE] CONNECTED SUCCESSFULLY!"))
      .catch((err) => console.log("[DATABASE] OFFLINE MODE — persistent data is unavailable:", err.message));
  } else {
    console.warn("[DATABASE] MONGODB_URI is not configured; persistent data is unavailable.");
  }
} catch (e) {
  console.log("[DATABASE] mongoose not available, running in memory mode");
}
// --- نماذج قاعدة البيانات الدائمة (الرتب، المحادثات الخاصة، طلبات الصداقة) ---
const mongoose = require('mongoose');
const RoomRoleSchema = new mongoose.Schema({
  roomId: { type: String, unique: true, required: true },
  owner: { type: String, required: true }, // المالك الأصلي المحمي
  coOwners: { type: [String], default: [] }, // أونر ممنوح
  admins: { type: [String], default: [] }, // مشرفين
  banned: { type: [String], default: [] }, // المحظورين من الدخول
});

const PrivateMsgSchema = new mongoose.Schema({
  from: { type: String, required: true },
  to: { type: String, required: true },
  text: { type: String, required: true },
  at: { type: Date, default: Date.now },
    isRead: { type: Boolean, default: false },

});
const FriendReqSchema = new mongoose.Schema({
  from: { type: String, required: true },
  to: { type: String, required: true },
  status: { type: String, default: 'pending' },
  at: { type: Date, default: Date.now },
});

const RoomRole = mongoose.models.RoomRole || mongoose.model('RoomRole', RoomRoleSchema);
const PrivateMsg = mongoose.models.PrivateMsg || mongoose.model('PrivateMsg', PrivateMsgSchema);
const FriendReq = mongoose.models.FriendReq || mongoose.model('FriendReq', FriendReqSchema);

// Base Route
app.get('/', (req, res) => {
  res.send('Nimbuzz Server is Running Successfully');
});

// ربط روترات المصادقة والغرف (مع حماية من غياب DB)
try { app.use('/api/auth', require('./routes/auth')); }
catch (e) { console.log('[ROUTES] auth disabled:', e.message); }
try { app.use('/api/rooms', require('./routes/roomRoutes')); }
catch (e) { console.log('[ROUTES] rooms disabled:', e.message); }
app.use('/api/chat', require('./routes/chat'));

// 🔐 دخول البوت — فحص حقيقي 100% من Firebase (نفس مصدر حسابات النمبز الحقيقي)
// حسابات النمبز تُنشأ في Firebase Auth + Firestore (collection: generated_accounts)
// لذا نتحقق من الحساب بنفس الطريقة تماماً بدلاً من MongoDB.
const FIREBASE_WEB_API_KEY = 'AIzaSyDk6ZvANIJfZVG9me426rxSsIALhcenP5A';
const FIREBASE_PROJECT_ID = 'talkinchat-pro-server';

// 🔎 تحويل اسم المستخدم (nickname) إلى بريد عبر Firestore generated_accounts
async function findNimbuzzEmailByNickname(nickname) {
    const norm = String(nickname || '').trim();
    if (!norm) return null;
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery?key=${FIREBASE_WEB_API_KEY}`;
    const body = {
        structuredQuery: {
            from: [{ collectionId: 'generated_accounts' }],
            where: {
                fieldFilter: {
                    field: { fieldPath: 'nickname' },
                    op: 'EQUAL',
                    value: { stringValue: norm },
                },
            },
            limit: 1,
        },
    };
    const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (r.status < 200 || r.status >= 300) return null;
    const rows = await r.json();
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
        const fields = row && row.document && row.document.fields;
        if (fields && fields.email && fields.email.stringValue) {
            return fields.email.stringValue;
        }
    }
    return null;
}

app.post('/api/bot/login', async (req, res) => {
    try {
        const { identity, password } = req.body || {};
        if (!identity || !password) {
            return res.status(400).json({ msg: 'اكتب اسم المستخدم وكلمة المرور' });
        }

        const identityStr = String(identity).trim();

        // 1) تحديد البريد: إما أنه بريد مباشرة، أو اسم مستخدم نبحث عنه في Firestore
        let email = null;
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(identityStr)) {
            email = identityStr;
        } else {
            email = await findNimbuzzEmailByNickname(identityStr);
        }

        // في حال كان nickname مخزّناً في Mongo (خيار احتياطي لو توفّر) — نحاول أيضاً
        if (!email) {
            try {
                const mongoose = require('mongoose');
                if (mongoose.connection && mongoose.connection.readyState === 1) {
                    const User = mongoose.models.User || require('./models/User');
                    const found = await User.findOne({ nickname: identityStr });
                    if (found && found.email) email = found.email;
                }
            } catch (_) { /* تجاهل */ }
        }

        if (!email) {
            return res.status(400).json({ msg: '❌ هذا الحساب غير موجود في شبكة النمبز!' });
        }

        // 2) التحقق من كلمة المرور عبر Firebase Auth (المصدر الحقيقي للحسابات)
        const signInUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_WEB_API_KEY}`;
        const sr = await fetch(signInUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, returnSecureToken: true }),
        });
        const sdata = await sr.json();

        if (sr.status < 200 || sr.status >= 300) {
            const code = sdata && sdata.error && sdata.error.message ? sdata.error.message : '';
            if (code.includes('PASSWORD') || code.includes('INVALID_LOGIN') || code.includes('EMAIL_NOT_FOUND')) {
                return res.status(400).json({ msg: '❌ كلمة المرور غير صحيحة!' });
            }
            return res.status(400).json({ msg: '❌ تعذر التحقق من الحساب عبر Firebase: ' + code });
        }

        // 🔒 نجح التحقق من Firebase — الحساب حقيقي
        const displayName = (sdata.displayName && String(sdata.displayName).trim()) || identityStr;
        return res.json({
            msg: 'تم دخول البوت بنجاح من حساب النمبز الحقيقي (Firebase)',
            token: sdata.idToken || ('demo-' + Date.now()),
            user: {
                id: sdata.localId || ('bot-' + identityStr.replace(/[^a-z0-9_-]/gi, '')),
                nickname: displayName,
                email: sdata.email || email,
            },
        });

    } catch (err) {
        return res.status(400).json({ msg: '❌ تعذر التحقق: ' + err.message });
    }
});


// --- حفظ دائم للغرف والرسائل في ملفات JSON (تبقى بعد إغلاق السيرفر) ---
const fs = require('fs');
const path = require('path');
const DATA_DIR = path.join(__dirname, 'data');
try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
function loadJson(name, fallback) {
  try {
    const f = path.join(DATA_DIR, name);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (_) {}
  return fallback;
}
function saveJson(name, data) {
  try { fs.writeFileSync(path.join(DATA_DIR, name), JSON.stringify(data), 'utf8'); } catch (_) {}
}

// --- Socket.io للغرف الحية ---
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 25 * 1024 * 1024, // 25MB لدعم الفيديو والصوت والصور
});
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR));

app.post('/api/upload-media', express.raw({ type: '*/*', limit: '50mb' }), (req, res) => {
  try {
    const ext = String(req.headers['x-file-ext'] || 'mp4').replace(/[^a-zA-Z0-9]/g, '');
    const fileName = `vid_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, fileName), req.body);
    res.json({ ok: true, url: `/uploads/${fileName}` });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});
// جلب كل سجل المحادثات الخاصة لمستخدم معين عند الدخول أو التحديث
app.get('/api/private-history', async (req, res) => {
  try {
    const user = String(req.query.user || '').trim();
    if (!user || mongoose.connection.readyState !== 1) return res.json({ messages: [] });
    const msgs = await PrivateMsg.find({
      $or: [{ from: user }, { to: user }]
    })
      .sort({ createdAt: 1 })
      .limit(400)
      .lean();
    res.json({ messages: msgs });
  } catch (e) {
    res.status(500).json({ messages: [] });
  }
});

app.use(
  '/api/profiles',
  require('./routes/profileRoutes')({ firebaseApiKey: FIREBASE_WEB_API_KEY, io }),
);
app.set('io', io);
// جلب سجل المحادثات الخاصة بين شخصين
app.get('/api/private-messages', async (req, res) => {
  try {
    const { u1, u2 } = req.query;
    if (!u1 || !u2 || mongoose.connection.readyState !== 1) return res.json([]);
    const msgs = await PrivateMsg.find({
      $or: [
        { from: u1, to: u2 },
        { from: u2, to: u1 },
      ],
    }).sort({ at: 1 }).limit(200).lean();
    return res.json(msgs);
  } catch (e) {
    return res.json([]);
  }
});

// جلب قائمة الأصدقاء وطلبات الصداقة المعلقة للمستخدم
app.get('/api/friends/:nickname', async (req, res) => {
  try {
    const user = String(req.params.nickname || '').trim();
    if (!user || mongoose.connection.readyState !== 1) return res.json({ friends: [], pending: [] });
    const accepted = await FriendReq.find({
      status: 'accepted',
      $or: [{ from: user }, { to: user }],
    }).lean();
    const friends = accepted.map(r => (r.from === user ? r.to : r.from));
    const pending = await FriendReq.find({ to: user, status: 'pending' }).lean();
    return res.json({ friends, pending });
  } catch (e) {
    return res.json({ friends, pending });
  }
});

// سجل المحادثات والغرف دائم، أما الحضور فيبدأ فارغاً بعد كل تشغيل.
try {
  const chat = require('./routes/chat');
  const savedHist = loadJson('chat_history.json', {});
  for (const [k, v] of Object.entries(savedHist)) {
    if (Array.isArray(v)) chat.__roomHist(k).push(...v.slice(-300));
  }
  console.log('[DATA] chat history loaded:', Object.keys(savedHist).length, 'rooms');
} catch (e) { console.log('[DATA] chat load skipped:', e.message); }
try {
  const rr = require('./routes/roomRoutes');
  const savedRooms = loadJson('rooms.json', []);
  if (Array.isArray(savedRooms)) {
    for (const r of savedRooms) rr.__addRoom(r);
    console.log('[DATA] rooms loaded:', savedRooms.length);
  }
  // حفظ تلقائي كل 15 ثانية
  setInterval(() => {
    try {
      const chat = require('./routes/chat');
      saveJson('chat_history.json', chat.__history || {});
      saveJson('members.json', chat.__members || {});
      saveJson('rooms.json', rr.__allRooms());
    } catch (_) {}
  }, 15000);
  // حفظ عند الإغلاق
  const doSave = () => {
    try {
      const chat = require('./routes/chat');
      saveJson('chat_history.json', chat.__history || {});
      saveJson('members.json', chat.__members || {});
      saveJson('rooms.json', rr.__allRooms());
    } catch (_) {}
  };
  process.on('SIGINT', () => { doSave(); process.exit(0); });
  process.on('SIGTERM', () => { doSave(); process.exit(0); });
} catch (e) { console.log('[DATA] rooms load skipped:', e.message); }
const customBots = new Map();
const CustomBot = mongoose.models.CustomBot || mongoose.model('CustomBot', new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  owner: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
}));

io.on('connection', (socket) => {
  // Helper: normalize join payload (accepts {roomId, room, nickname} object OR (roomId, nickname))
  // استخرج أفضل اسم متاح من أي شكل للحقول الواردة
  function pickName(obj) {
    if (!obj || typeof obj !== 'object') return '';
    const keys = ['nickname', 'username', 'userName', 'user_name', 'name', 'sender', 'displayName', 'user', 'from'];
    for (const k of keys) {
      const v = obj[k];
      if (v != null) {
        const s = String(v).trim();
        if (s && s !== 'null' && s !== 'undefined') return s;
      }
    }
    // الحالة المتداخلة: { user: { name: ... } } أو { data: { nickname: ... } }
    const nested = obj.user || obj.data || obj.member || obj.from;
    if (nested && typeof nested === 'object') {
      for (const k of ['nickname', 'username', 'userName', 'name', 'sender']) {
        const v = nested[k];
        if (v != null) {
          const s = String(v).trim();
          if (s && s !== 'null' && s !== 'undefined') return s;
        }
      }
    }
    return '';
  }

  function parseJoin(a, b) {
    let roomId = '', nickname = '';
    if (a && typeof a === 'object') {
      roomId = String(a.roomId || a.room || a.roomName || a.name || '').trim();
      nickname = pickName(a);
    } else {
      roomId = String(a || '').trim();
      nickname = String(b || '').trim();
    }
    return { roomId: roomId || 'lobby', nickname: nickname || 'زائر' };
  }

    async function doJoin(rawRoom, nickname) {
    const roomId = String(rawRoom || 'lobby');
    // فحص الحظر عند البوابة الرئيسية للدخول لمنع المحظور نهائياً
    if (typeof isUserBannedFromRoom === 'function' && await isUserBannedFromRoom(roomId, nickname)) {
      socket.emit('join_error', { roomId, error: '🚫 أنت محظور من دخول هذه الغرفة!' });
      socket.emit('kicked_from_room', { roomId, msg: '🚫 أنت محظور من دخول هذه الغرفة!' });
      return;
    }

    socket.join(roomId);
    socket.data = socket.data || {};
    socket.data.roomId = roomId;
    socket.data.nickname = nickname;
    socket.data.roomIds = socket.data.roomIds || new Set();
    socket.data.roomIds.add(roomId);
    // Register member in the shared store so /members reflects live presence
    try {
      const chat = require('./routes/chat');
      const mem = chat.__roomMembers(roomId);
      if (nickname && !mem.find(m => m.nickname === nickname)) {
        mem.push({ nickname, joinedAt: new Date().toISOString(), socketId: socket.id });
      }
    } catch (_) {}
    SystemEvents.join(socket, roomId, nickname);
  }


  // ✅ دوال الأحداث النظامية الموحدة (انضمام/مغادرة/قائمة أعضاء)
   const SystemEvents = {
    join(sock, roomId, nickname) {
      const all = [];
      try {
        const chat = require('./routes/chat');
        const list = chat.__liveRoomMembers(roomId, io);
        for (const m of list) {
          const n = String((m && m.nickname) || '').trim();
          if (n && !all.includes(n)) all.push(n);
        }
        const rawMem = chat.__roomMembers(roomId);
        for (const m of rawMem) {
          if (m && typeof m === 'object' && m.isBot && m.nickname && !all.includes(m.nickname)) {
            all.push(m.nickname);
          }
        }
      } catch (_) {}
      if (nickname && !all.includes(nickname)) all.push(nickname);
      io.to(roomId).emit('user_joined', { roomId, nickname });
      io.to(roomId).emit('member_joined', { roomId, nickname });
      io.to(roomId).emit('room_members', { roomId, members: all });
      io.to(roomId).emit('members_list', { roomId, members: all });

      // ترحيب البوت بالعضو الجديد بالترتيب الصحيح للمعاملات
      try {
        require('./data/botManager').botGreetOrFarewell(io, 'join', roomId, nickname);
      } catch (_) {}
    },
    leave(roomId, nickname) {
      const all = [];
      try {
        const chat = require('./routes/chat');
        const list = chat.__liveRoomMembers(roomId, io);
        for (const m of list) {
          const n = String((m && m.nickname) || '').trim();
          if (n && !all.includes(n)) all.push(n);
        }
        const rawMem = chat.__roomMembers(roomId);
        for (const m of rawMem) {
          if (m && typeof m === 'object' && m.isBot && m.nickname && !all.includes(m.nickname)) {
            all.push(m.nickname);
          }
        }
      } catch (_) {}
      io.to(roomId).emit('user_left', { roomId, nickname });
      io.to(roomId).emit('member_left', { roomId, nickname });
      io.to(roomId).emit('room_members', { roomId, members: all });
      io.to(roomId).emit('members_list', { roomId, members: all });

      // وداع البوت للعضو المغادر بالترتيب الصحيح للمعاملات
      try {
        require('./data/botManager').botGreetOrFarewell(io, 'leave', roomId, nickname);
      } catch (_) {}
    },
  };

  async function doMessage(data) {
    data = data || {};
    const roomId = String(data.roomId || data.room || data.roomName || 'lobby');
    const chat = require('./routes/chat');
      const msg = {
    roomId,
    sender: data.sender || data.nickname || data.user || 'anon',
    nickname: data.nickname || data.user || data.sender || 'زائر',
    text: data.text || data.msg || '',
    at: new Date().toISOString(),
    ...(data.image ? { image: data.image } : {}),
    ...(data.fileData ? { fileData: data.fileData } : {}),
    ...(data.fileName ? { fileName: data.fileName } : {}),
    ...(data.mediaType ? { mediaType: data.mediaType } : {}),
  };

    if (!msg.text && !msg.image && !msg.fileData) return;

    
    // ✅ أي مرسل رسالة في الغرفة يُسجَّل كعضو حاضر
    try {
      if (msg.nickname && msg.nickname !== 'زائر') {
        const mem = chat.__roomMembers(roomId);
        if (!mem.find(m => m.nickname === msg.nickname)) {
          mem.push({ nickname: msg.nickname, joinedAt: new Date().toISOString(), socketId: socket.id });
          SystemEvents.join(socket, roomId, msg.nickname);
        }
      }
    } catch (_) {}
    
    const h = chat.__roomHist(roomId);
    h.push(msg);
    if (h.length > 300) h.splice(0, h.length - 300);
    
    // Broadcast to EVERYONE in the room (including sender so all clients stay in sync)
    io.to(roomId).emit('room_message', msg);
    io.to(roomId).emit('message', msg);
    
    // 🤖 [تحديث مسار البوت والربط المباشر] القراءة من المجلد الرئيسي الخارجي مباشرة
    try {
      await require('./data/botManager').checkBotCommands(io, msg);
    } catch (error) {
      console.error('[BOT COMMAND ERROR]:', error);
    }
}

    // التحقق من كلمة مرور الغرفة بالاسم وبالمعرف _id قبل السماح بالدخول
  const canJoinLockedRoom = (a, b, roomId) => {
    const rKey = String(roomId || '').trim();
    if (!rKey || typeof roomPasswordsMap === 'undefined') return true;

    let realPass = String(roomPasswordsMap[rKey] || '').trim();

    if (!realPass) {
      try {
        const rr = require('./routes/roomRoutes');
        const all = typeof rr.__allRooms === 'function' ? rr.__allRooms() : [];
        const match = all.find(
          (r) =>
            String(r._id || '').trim() === rKey ||
            String(r.name || '').trim().toLowerCase() === rKey.toLowerCase()
        );
        if (match) {
          const byId = String(roomPasswordsMap[String(match._id || '').trim()] || '').trim();
          const byName = String(roomPasswordsMap[String(match.name || '').trim()] || '').trim();
          realPass = byId || byName || String(match.password || '').trim();
        }
      } catch (_) {}
    }

    if (!realPass) return true; // الغرفة مفتوحة

    const providedPass = String(
      (a && typeof a === 'object' ? a.password || a.pass || a.pin : '') ||
      (b && typeof b === 'object' ? b.password || b.pass || b.pin : '') ||
      ''
    ).trim();

    return providedPass === realPass;
  };


  // Join (support both object and positional signatures)
    // دالة فحص الحظر قبل السماح بالدخول
   const isUserBannedFromRoom = async (roomId, nickname) => {
    try {
      const cleanNick = String(nickname || '').trim();
      const rawId = decodeURIComponent(String(roomId || '')).trim();
      const strippedId = rawId.replace(/^(room_|group_|chat_)/i, '').trim();
      const spaceVersion = strippedId.replace(/_/g, ' ');
      const underVersion = strippedId.replace(/\s+/g, '_');

      if (!cleanNick || !rawId || mongoose.connection.readyState !== 1) return false;

      const rr = require('./routes/roomRoutes');
      const keysToSearch = new Set([rawId, strippedId, spaceVersion, underVersion]);
      if (typeof rr.__allRooms === 'function') {
        const found = rr.__allRooms().find((r) => {
          const rId = String(r._id || '').trim();
          const rName = String(r.name || '').trim();
          return keysToSearch.has(rId) || keysToSearch.has(rName);
        });
        if (found) {
          if (found._id) keysToSearch.add(String(found._id).trim());
          if (found.name) {
            const fn = String(found.name).trim();
            keysToSearch.add(fn);
            keysToSearch.add(fn.replace(/\s+/g, '_'));
            keysToSearch.add(fn.replace(/_/g, ' '));
          }
        }
      }

      const roleDoc = await RoomRole.findOne({
        roomId: { $in: Array.from(keysToSearch) }
      }).lean();

      if (roleDoc && Array.isArray(roleDoc.banned) && roleDoc.banned.includes(cleanNick) && roleDoc.owner !== cleanNick) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  };

  // Join (support both object and positional signatures)
  socket.on('join_room', async (a, b) => {
    const { roomId, nickname } = parseJoin(a, b);
    if (await isUserBannedFromRoom(roomId, nickname)) {
      socket.emit('join_error', { roomId, error: `🚫 أنت محظور من دخول هذه الغرفة!` });
      socket.emit('kicked_from_room', { roomId, msg: `🚫 أنت محظور من دخول هذه الغرفة!` });
      return;
    }
    if (!canJoinLockedRoom(a, b, roomId)) {
      socket.emit('join_error', { roomId, error: 'هذه الغرفة مغلقة برمز سري.' });
      return;
    }
    doJoin(roomId, nickname);
    try { require('./routes/roomRoutes').__touchRoom(roomId); } catch (_) {}
  });

  socket.on('join', async (a, b) => {
    const { roomId, nickname } = parseJoin(a, b);
    if (await isUserBannedFromRoom(roomId, nickname)) {
      socket.emit('join_error', { roomId, error: `🚫 أنت محظور من دخول هذه الغرفة!` });
      socket.emit('kicked_from_room', { roomId, msg: `🚫 أنت محظور من دخول هذه الغرفة!` });
      return;
    }
    if (!canJoinLockedRoom(a, b, roomId)) {
      socket.emit('join_error', { roomId, error: 'هذه الغرفة مغلقة برمز سري.' });
      return;
    }
    doJoin(roomId, nickname);
    try { require('./routes/roomRoutes').__touchRoom(roomId); } catch (_) {}
  });



  // ✅ تطبيق النيمبوز يطلب قائمة الأعضاء بـ get_members — نرد فوراً بـ room_members
   socket.on('get_members', (a, b) => {
    const { roomId } = parseJoin(a, b);
    let all = [];
    try {
      const chat = require('./routes/chat');
      const rr = require('./routes/roomRoutes');
      all = chat.__liveRoomMembers(roomId, io)
        .map((m) => String((m && m.nickname) || '').trim())
        .filter(Boolean);

      // البحث عن كل المفاتيح الممكنة للغرفة (المعرّف والاسم) لضمان ثبات البوت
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
        const rawMem = (chat._members && chat._members[key]) || chat.__roomMembers(key);
        if (!Array.isArray(rawMem)) continue;
        for (const m of rawMem) {
          if (m && typeof m === 'object' && m.isBot && m.nickname && !all.includes(m.nickname)) {
            all.push(m.nickname);
          }
        }
      }
    } catch (_) {}
    socket.emit('room_members', { roomId, members: all });
    socket.emit('members_list', { roomId, members: all });
  });



  socket.on('add_bot_to_room', (data) => {
    try {
      const { roomId, botName } = data || {};
      if (!roomId || !botName) {
        socket.emit('bot_error', { message: 'اسم الغرفة واسم البوت مطلوبان' });
        return;
      }

      const added = require('./data/botManager').addBotToRoom(io, roomId, botName);
      if (!added) {
        socket.emit('bot_error', { message: 'هذا البوت موجود بالفعل في الغرفة!' });
        return;
      }
          try { require('./routes/roomRoutes').__touchRoom(roomId); } catch (_) {}

      console.log(`[BOT SYSTEM] Bot "${botName}" successfully added to room: ${roomId}`);
    } catch (error) {
      console.error('[BOT SYSTEM] Error adding bot:', error);
      socket.emit('bot_error', { message: 'تعذر إضافة البوت إلى الغرفة' });
    }
  });

      // مخزن البوتات المصنوعة للمستخدمين
 

  socket.on('bot_command', async (data) => {
    const text = String((data && data.text) || '').trim();
    const requester = String(
  (data && (data.from || data.sender || data.nickname)) ||
  (socket.data && socket.data.nickname) ||
  socket.nickname ||
  ''
).trim();


    if (!text) {
      socket.emit('bot_reply', { text: 'اكتب الأمر المطلوب أو أرسل كلمة (اوامر) لعرض طريقة صناعة البوتات.' });
      return;
    }

    const rr = require('./routes/roomRoutes');
    const chat = require('./routes/chat');
    const allRooms = typeof rr.__allRooms === 'function' ? rr.__allRooms() : [];

    // دالة إدخال البوت المخصص للغرفة
   const spawnCustomBotInRoom = (customBotName, targetRoomObj) => {
  const targetName = String(targetRoomObj.name || '').trim();
  const targetId = String(targetRoomObj._id || targetName);
  chat._members = chat._members || {};

  if (!Array.isArray(chat._members[targetId])) {
    chat._members[targetId] = Array.isArray(chat._members[targetName])
      ? chat._members[targetName]
      : [];
  }
  const mem = chat._members[targetId];

    const alreadyInside = mem.some((m) => (typeof m === 'string' ? m : m?.nickname) === customBotName);
  if (alreadyInside) {
    socket.emit('bot_reply', {
      text: `⚠️ البوت [${customBotName}] متواجد بالفعل داخل غرفة [${targetName}]!`,
    });
    return;
  }
  mem.push({ nickname: customBotName, isBot: true });

  // مزامنة القائمة تحت اسم الغرفة أيضاً لضمان تطابق العداد
  if (targetName && targetName !== targetId) {
    chat._members[targetName] = mem;
  }

  const payload = {
    roomId: targetId,
    nickname: customBotName,
    user: customBotName,
    isBot: true,
    members: mem,
  };

  io.to(targetId).emit('user_joined', payload);
  if (targetName && targetName !== targetId) {
    io.to(targetName).emit('user_joined', { ...payload, roomId: targetName });
  }

  // تحديث عداد المتصلين في شاشة الغرف الخارجية فوراً
  if (typeof rr.broadcastRooms === 'function') {
    rr.broadcastRooms(io);
  }

  socket.emit('bot_reply', {
    text: `ابشر! تم إرسال بوتك [${customBotName}] بنجاح وتفعيله داخل غرفة [${targetName}] 🤖`,
  });
};

    const findRoomEverywhere = async (nameQuery) => {
      const q = String(nameQuery || '').trim().toLowerCase();
      let found = allRooms.find((r) => String(r.name || '').trim().toLowerCase() === q);
      if (!found) {
        try {
          const mongoose = require('mongoose');
          if (mongoose.connection && mongoose.connection.readyState === 1) {
            const RoomModel = mongoose.models.Room || require('./models/Room');
            const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            found = await RoomModel.findOne({ name: new RegExp(`^${escaped}$`, 'i') }).lean();
          }
        } catch (_) {}
      }
      return found;
    };

    // 0. إذا كان المستخدم ينتظر إدخال الرمز السري لغرفة مغلقة
    if (socket.data && socket.data.pendingBotAction) {
      const pending = socket.data.pendingBotAction;
      delete socket.data.pendingBotAction;

      if (!text.startsWith('اصنع بوت') && !text.startsWith('ادخل بوت') && !text.startsWith('غادر بوت')) {
                const roomObj = await findRoomEverywhere(pending.roomName);

        if (!roomObj) {
          socket.emit('bot_reply', { text: `هذه الغرفة [${pending.roomName}] ليست موجودة.` });
          return;
        }
               const rNameKey = String(roomObj.name || '').trim();
        const rIdKey = String(roomObj._id || '').trim();
        const realPass = String(
          (typeof roomPasswordsMap !== 'undefined' && (roomPasswordsMap[rNameKey] || roomPasswordsMap[rIdKey])) ||
          roomObj.password ||
          ''
        ).trim();

        if (realPass && text !== realPass) {
          socket.data.pendingBotAction = pending;
          socket.emit('bot_reply', { text: 'الرمز السري غير صحيح، حاول مرة أخرى.' });
          return;
        }
        spawnCustomBotInRoom(pending.botName, roomObj);
        return;
      }
    }

    // 1. أمر صناعة بوت جديد: "اصنع بوت [اسم البوت]"
    if (text.startsWith('اصنع بوت')) {
      const newBotName = text.replace(/^اصنع بوت\s*/, '').trim();
      if (!newBotName || newBotName.length < 3) {
        socket.emit('bot_reply', { text: 'يرجى كتابة اسم مناسب للبوت، مثال: اصنع بوت حارس_الروم' });
        return;
      }
      if (newBotName.includes('بوت السيرفر')) {
        socket.emit('bot_reply', { text: 'هذا الاسم محجوز للنظام، اختر اسماً آخر لبوتك.' });
        return;
      }
      if (customBots.has(newBotName)) {
        const existing = customBots.get(newBotName);
        if (existing.owner === requester) {
          socket.emit('bot_reply', { text: `لديك بالفعل بوت بهذا الاسم [${newBotName}]، يمكنك إدخاله لأي غرفة عبر:\nادخل بوت ${newBotName} غرفة [اسم الغرفة]` });
        } else {
          socket.emit('bot_reply', { text: `الاسم [${newBotName}] مستخدم لبوت آخر، اختر اسماً مختلفاً.` });
        }
        return;
      }

      customBots.set(newBotName, {
        name: newBotName,
        owner: requester,
        createdAt: new Date().toISOString(),
      });
try {
  if (mongoose.connection.readyState === 1) {
    await CustomBot.findOneAndUpdate(
      { name: newBotName },
      { name: newBotName, owner: requester, createdAt: new Date() },
      { upsert: true }
    );
  }
} catch (_) {}

      socket.emit('bot_reply', {
        text: `✅ تم إنشاء بوتك بنجاح باسم: [${newBotName}]\n\nلإدخاله إلى غرفة اكتب:\nادخل بوت ${newBotName} غرفة [اسم الغرفة]`,
      });
      return;
    }

    // 2. أمر إدخال بوت مخصص للغرفة: "ادخل بوت [اسم البوت] غرفة [اسم الغرفة]"
    if (text.startsWith('ادخل بوت')) {
      const match = text.match(/^ادخل بوت\s+(.+?)\s+غرفة\s+(.+)$/);
      if (!match) {
        socket.emit('bot_reply', {
          text: 'صيغة الأمر غير مكتملة، اكتب:\nادخل بوت [اسم البوت] غرفة [اسم الغرفة]',
        });
        return;
      }

      const targetBotName = match[1].trim();
      const targetRoomName = match[2].trim();

      let botRecord = customBots.get(targetBotName);
if (!botRecord && mongoose.connection.readyState === 1) {
  botRecord = await CustomBot.findOne({ name: targetBotName }).lean();
  if (botRecord) customBots.set(targetBotName, botRecord);
}

      if (!botRecord) {
        socket.emit('bot_reply', {
          text: `البوت [${targetBotName}] غير موجود. اصنعه أولاً عبر الأمر:\nاصنع بوت ${targetBotName}`,
        });
        return;
      }
      if (botRecord.owner && requester && botRecord.owner !== requester) {
        socket.emit('bot_reply', { text: `عذراً، البوت [${targetBotName}] مملوك لمستخدم آخر.` });
        return;
      }

           const foundRoom = await findRoomEverywhere(targetRoomName);

      if (!foundRoom) {
        socket.emit('bot_reply', { text: `هذه الغرفة [${targetRoomName}] ليست موجودة.` });
        return;
      }

           const rNameKey = String(foundRoom.name || '').trim();
      const rIdKey = String(foundRoom._id || '').trim();
      const roomPass = String(
        (typeof roomPasswordsMap !== 'undefined' && (roomPasswordsMap[rNameKey] || roomPasswordsMap[rIdKey])) ||
        foundRoom.password ||
        ''
      ).trim();

      if (foundRoom.isPrivate === true || roomPass.length > 0) {
        socket.data = socket.data || {};
        socket.data.pendingBotAction = {
          botName: targetBotName,
          roomName: String(foundRoom.name).trim(),
        };
        socket.emit('bot_reply', {
          text: `غرفة [${foundRoom.name}] مغلقة، اكتب الرمز السري لإدخال بوتك [${targetBotName}]:`,
        });
        return;
      }

      spawnCustomBotInRoom(targetBotName, foundRoom);
      return;
    }

    // 3. أمر إخراج بوت مخصص من الغرفة: "غادر بوت [اسم البوت] غرفة [اسم الغرفة]"
    if (text.startsWith('غادر بوت')) {
      const match = text.match(/^غادر بوت\s+(.+?)\s+غرفة\s+(.+)$/);
      if (!match) {
        socket.emit('bot_reply', {
          text: 'صيغة الأمر غير مكتملة، اكتب:\nغادر بوت [اسم البوت] غرفة [اسم الغرفة]',
        });
        return;
      }

      const targetBotName = match[1].trim();
      const targetRoomName = match[2].trim();
      const foundRoom = allRooms.find(
        (r) => String(r.name || '').trim().toLowerCase() === targetRoomName.toLowerCase()
      );
      const targetId = foundRoom ? String(foundRoom._id || targetRoomName) : targetRoomName;

               chat._members = chat._members || {};
      const memById = Array.isArray(chat._members[targetId]) ? chat._members[targetId] : [];
      const memByName = Array.isArray(chat._members[targetRoomName]) ? chat._members[targetRoomName] : [];

      const matchBot = (m) => (typeof m === 'string' ? m : m?.nickname) === targetBotName;
      const idxId = memById.findIndex(matchBot);
      const idxName = memByName.findIndex(matchBot);

      if (idxId !== -1 || idxName !== -1) {
        if (idxId !== -1) memById.splice(idxId, 1);
        if (idxName !== -1) memByName.splice(idxName, 1);

            const updatedMembers = memById.length > 0 ? memById : memByName;
        io.to(targetId).emit('user_left', {
          roomId: targetId,
          nickname: targetBotName,
          user: targetBotName,
          isBot: true,
          members: updatedMembers,
        });
        io.to(targetRoomName).emit('user_left', {
          roomId: targetRoomName,
          nickname: targetBotName,
          user: targetBotName,
          isBot: true,
          members: updatedMembers,
        });
        
      if (typeof rr.broadcastRooms === 'function') {
        rr.broadcastRooms(io);
      }

        socket.emit('bot_reply', {
          text: `تم إخراج بوتك [${targetBotName}] من غرفة [${targetRoomName}] بنجاح.`,
        });
      } else {
        socket.emit('bot_reply', {
          text: `البوت [${targetBotName}] غير متواجد داخل غرفة [${targetRoomName}].`,
        });
      }


      return;
    }

    // 4. عرض بوتات المستخدم: "بوتاتي"
   if (text === 'بوتاتي') {
  const myBotsSet = new Set();
  customBots.forEach((b) => {
    if (!requester || b.owner === requester) myBotsSet.add(b.name);
  });
  try {
    if (mongoose.connection.readyState === 1) {
      const filter = requester ? { owner: requester } : {};
      const dbBots = await CustomBot.find(filter).lean();
      dbBots.forEach((b) => myBotsSet.add(b.name));
    }
  } catch (_) {}

  const myBots = Array.from(myBotsSet);
  if (myBots.length === 0) {
    socket.emit('bot_reply', { text: 'لم تصنع أي بوت بعد. اكتب: اصنع بوت [الاسم]' });
  } else {
    socket.emit('bot_reply', { text: `🤖 بوتاتك المصنوعة:\n• ${myBots.join('\n• ')}` });
  }
  return;
}

    // 5. عرض التعليمات لأي رسالة أخرى
    socket.emit('bot_reply', {
      text: '🏭 مرحباً بك في صانع البوتات!\n\nالأوامر المتاحة:\n' +
        '1️⃣ اصنع بوت [اسم البوت]\n' +
        '2️⃣ ادخل بوت [اسم البوت] غرفة [اسم الغرفة]\n' +
        '3️⃣ غادر بوت [اسم البوت] غرفة [اسم الغرفة]\n' +
        '4️⃣ بوتاتي (لعرض قائمة بوتاتك)',
    });
  });

  // تسجيل هوية المستخدم على السوكيت ليصله الخاص وطلبات الصداقة أينما كان
  socket.on('register_user', async (data) => {
    const nickname = String((data && data.nickname) || data || '').trim();
    if (!nickname) return;
    socket.data = socket.data || {};
    socket.data.nickname = nickname;
    socket.join('user:' + nickname);

    try {
      if (mongoose.connection.readyState === 1) {
        const pending = await FriendReq.find({ to: nickname, status: 'pending' }).lean();
        for (const reqItem of pending) {
          socket.emit('friend_request_received', {
            id: reqItem._id,
            from: reqItem.from,
            message: `لديك طلب صداقة جديد من ${reqItem.from}`,
          });
        }
      }
    } catch (_) {}
  });
  // جلب رتب الغرفة والمحظورين
     socket.on('get_room_roles', async (data) => {
    const rawId = String((data && data.roomId) || '').trim();
    const rawName = String((data && data.roomName) || '').trim();
    const requester = String((data && data.nickname) || '').trim();
    if (!rawId && !rawName) return;

    try {
      const rr = require('./routes/roomRoutes');
      const RoomModel = mongoose.models.Room || require('./models/Room');
      let canonicalKey = rawName || rawId;
      let altKey = rawId || rawName;
      let dbRoomOwner = '';

      if (typeof rr.__allRooms === 'function') {
        const found = rr.__allRooms().find(
          (r) => String(r._id) === rawId || String(r.name).trim() === (rawName || rawId)
        );
        if (found) {
          canonicalKey = String(found.name || found._id).trim();
          altKey = String(found._id || canonicalKey).trim();
          dbRoomOwner = String(found.owner || found.creator || '').trim();
        }
      }

      // جلب المالك الأصلي للغرفة من MongoDB لضمان ثباته بعد أي تحديث
      if (!dbRoomOwner && mongoose.connection.readyState === 1) {
        const roomInDb = await RoomModel.findOne({
          $or: [{ name: canonicalKey }, { name: rawName }, { _id: mongoose.isValidObjectId(rawId) ? rawId : undefined }]
        }).lean();
        if (roomInDb) {
          dbRoomOwner = String(roomInDb.owner || roomInDb.creator || '').trim();
          if (roomInDb.name) canonicalKey = String(roomInDb.name).trim();
        }
      }

      let roleDoc = await RoomRole.findOne({
        $or: [{ roomId: canonicalKey }, { roomId: altKey }, { roomId: rawId }]
      });

      const finalOwner = dbRoomOwner || (roleDoc && roleDoc.owner) || requester;

      if (!roleDoc && finalOwner) {
        roleDoc = await RoomRole.create({
          roomId: canonicalKey,
          owner: finalOwner,
          coOwners: [],
          admins: [],
          members: [],
          banned: []
        });
      } else if (roleDoc && dbRoomOwner && roleDoc.owner !== dbRoomOwner) {
        // تثبيت المالك الأصلي للغرفة في سجل الرتب دائماً
        roleDoc.owner = dbRoomOwner;
        await roleDoc.save();
      }

      if (roleDoc && Array.isArray(roleDoc.banned) && roleDoc.banned.includes(requester) && roleDoc.owner !== requester) {
        socket.emit('kicked_from_room', {
          roomId: rawId || canonicalKey,
          msg: `🚫 أنت محظور من دخول غرفة ${canonicalKey}!`,
        });
        return;
      }

      const payload = {
        roomId: rawId || canonicalKey,
        roomName: canonicalKey,
        owner: roleDoc ? roleDoc.owner : finalOwner,
        coOwners: roleDoc ? (roleDoc.coOwners || []) : [],
        admins: roleDoc ? (roleDoc.admins || []) : [],
        members: roleDoc ? (roleDoc.members || []) : [],
        banned: roleDoc ? (roleDoc.banned || []) : [],
      };

      socket.emit('room_roles_updated', payload);
      if (rawId) io.to(rawId).emit('room_roles_updated', payload);
      if (canonicalKey && canonicalKey !== rawId) io.to(canonicalKey).emit('room_roles_updated', payload);
    } catch (_) {}
  });


    // 🔐 قفل أو فتح الغرفة برقم سري وحفظه للجميع
  const roomPasswordsMap = global.roomPasswordsMap || (global.roomPasswordsMap = {});

  socket.on('set_room_password', async (data) => {
    const { roomId, roomName, owner, password } = data || {};
    const targetRoom = (roomId || roomName || '').trim();
    if (!targetRoom) return;

    try {
      const roleDoc = await RoomRole.findOne({ roomId: targetRoom });
      // التحقق أن مرسل الأمر هو منشئ الغرفة الأصلي
      if (roleDoc && roleDoc.owner && owner && roleDoc.owner !== owner) {
        socket.emit('admin_error', { msg: '⚠️ فقط منشئ الغرفة يمكنه قفلها برقم سري!' });
        return;
      }

      const cleanPass = (password || '').toString().trim();
      if (cleanPass) {
        roomPasswordsMap[targetRoom] = cleanPass;
      } else {
        delete roomPasswordsMap[targetRoom];
      }

      // بث التحديث لجميع المستخدمين فوراً
      io.emit('room_password_updated', {
        roomId: targetRoom,
        roomName: targetRoom,
        password: cleanPass,
      });
    } catch (_) {}
  });

  // إرسال قائمة كلمات المرور للغرف المقفلة فور اتصال أي مستخدم
  socket.emit('all_room_passwords', roomPasswordsMap);
  socket.on('get_all_room_passwords', () => {
    socket.emit('all_room_passwords', roomPasswordsMap);
  });

    // منح أو سحب الرتب (أونر / مشرف / عضو / زائر)
    socket.on('set_room_role', async (data) => {
    const { roomId, roomName, byUser, targetUser, role } = data || {};
    const rawId = String(roomId || '').trim();
    const rawName = String(roomName || '').trim();
    if ((!rawId && !rawName) || !byUser || !targetUser) return;
    try {
      const rr = require('./routes/roomRoutes');
      let canonicalKey = rawName || rawId;
      let altKey = rawId || rawName;
      if (typeof rr.__allRooms === 'function') {
        const found = rr.__allRooms().find(
          (r) => String(r._id) === rawId || String(r.name).trim() === (rawName || rawId)
        );
        if (found) {
          canonicalKey = String(found.name || found._id).trim();
          altKey = String(found._id || canonicalKey).trim();
        }
      }

      let roleDoc = await RoomRole.findOne({
        $or: [{ roomId: canonicalKey }, { roomId: altKey }, { roomId: rawId }]
      });
      if (!roleDoc) {
        roleDoc = await RoomRole.create({
          roomId: canonicalKey,
          owner: byUser,
          coOwners: [],
          admins: [],
          banned: []
        });
      }

      // حماية مطلقة للمالك الأصلي
      if (targetUser === roleDoc.owner) {
        socket.emit('admin_error', { msg: '🛡️ لا يمكن تعديل أو سحب رتبة مالك الغرفة الأصلي!' });
        return;
      }
      if (String(byUser).trim() === String(targetUser).trim()) {
        socket.emit('admin_error', { msg: '⚠️ لا يمكنك تعديل أو سحب رتبتك بنفسك!' });
        return;
      }

      const isCreator = roleDoc.owner === byUser;
      const isCoOwner = roleDoc.coOwners.includes(byUser);
      const isAdmin = roleDoc.admins.includes(byUser);

      // التحقق من الصلاحيات الهرمية:
      if (role === 'owner' && !isCreator) {
        socket.emit('admin_error', { msg: 'فقط مالك الغرفة الأصلي يمكنه منح أو سحب رتبة أونر!' });
        return;
      }
      if (role === 'admin' && !isCreator && !isCoOwner) {
        socket.emit('admin_error', { msg: 'فقط المالك أو الأونر يمكنه منح رتبة مشرف!' });
        return;
      }
      if (!isCreator && !isCoOwner && !isAdmin) {
        socket.emit('admin_error', { msg: 'ليس لديك صلاحية تعديل الرتب!' });
        return;
      }
      // المشرف لا يستطيع تغيير رتبة مشرف آخر أو أونر
      if (isAdmin && !isCreator && !isCoOwner) {
        if (roleDoc.coOwners.includes(targetUser) || roleDoc.admins.includes(targetUser)) {
          socket.emit('admin_error', { msg: 'لا يمكنك سحب صلاحية مشرف أو أونر!' });
          return;
        }
      }

           roleDoc.coOwners = roleDoc.coOwners.filter(u => u !== targetUser);
      roleDoc.admins = roleDoc.admins.filter(u => u !== targetUser);
      roleDoc.members = (roleDoc.members || []).filter(u => u !== targetUser);

      let label = 'عضو 👤';
      if (role === 'owner') {
        roleDoc.coOwners.push(targetUser);
        label = 'أونر (Owner) 👑';
      } else if (role === 'admin') {
        roleDoc.admins.push(targetUser);
        label = 'مشرف (Admin) 🛡️';
      } else if (role === 'member') {
        roleDoc.members.push(targetUser);
        label = 'عضو (Member) 👤';
      } else {
        label = 'زائر 🚶';
      }

           await roleDoc.save();

      const rolesPayload = {
        roomId: rawId || canonicalKey,
        roomName: canonicalKey,
        owner: roleDoc.owner,
        coOwners: roleDoc.coOwners,
        admins: roleDoc.admins,
        members: roleDoc.members || [],
        banned: roleDoc.banned,
      };

      socket.emit('room_roles_updated', rolesPayload);
      if (rawId) io.to(rawId).emit('room_roles_updated', rolesPayload);
      if (canonicalKey && canonicalKey !== rawId) {
        io.to(canonicalKey).emit('room_roles_updated', rolesPayload);
      }

           const msgPayload = {
        roomId: rawId || canonicalKey,
        user: byUser,
        sender: byUser,
        nickname: byUser,
        msg: `🎖️ قام ${byUser} بتعيين رتبة ${targetUser} إلى: ${label}`,
        text: `🎖️ قام ${byUser} بتعيين رتبة ${targetUser} إلى: ${label}`,
        at: new Date().toISOString(),
      };

      if (rawId) io.to(rawId).emit('room_message', msgPayload);
      if (canonicalKey && canonicalKey !== rawId) {
        io.to(canonicalKey).emit('room_message', msgPayload);
      }

    } catch (_) {}
  });

  // 🚫 الطرد أو الحظر أو فك الحظر الحقيقي
    socket.on('moderate_user', async (data) => {
    const { roomId, roomName, byUser, targetUser, action } = data || {};
    const rawId = String(roomId || '').trim();
    const rawName = String(roomName || '').trim();
    if ((!rawId && !rawName) || !byUser || !targetUser) return;
    try {
      const rr = require('./routes/roomRoutes');
      let canonicalKey = rawName || rawId;
      let altKey = rawId || rawName;
      if (typeof rr.__allRooms === 'function') {
        const found = rr.__allRooms().find(
          (r) => String(r._id) === rawId || String(r.name).trim() === (rawName || rawId)
        );
        if (found) {
          canonicalKey = String(found.name || found._id).trim();
          altKey = String(found._id || canonicalKey).trim();
        }
      }
      const roleDoc = await RoomRole.findOne({
        $or: [{ roomId: canonicalKey }, { roomId: altKey }, { roomId: rawId }]
      });
      if (!roleDoc) return;

      if (targetUser === roleDoc.owner) {
        socket.emit('admin_error', { msg: '🛡️ لا يمكن طرد أو حظر مالك الغرفة الأصلي!' });
        return;
      }

      const isCreator = roleDoc.owner === byUser;
      const isCoOwner = roleDoc.coOwners.includes(byUser);
      const isAdmin = roleDoc.admins.includes(byUser);

      if (!isCreator && !isCoOwner && !isAdmin) {
        socket.emit('admin_error', { msg: 'ليس لديك صلاحية إدارية!' });
        return;
      }

      // المشرف لا يمكنه طرد أو حظر مشرف آخر أو أونر
      if (isAdmin && !isCreator && !isCoOwner) {
        if (roleDoc.coOwners.includes(targetUser) || roleDoc.admins.includes(targetUser)) {
          socket.emit('admin_error', { msg: 'لا يمكنك طرد أو حظر مشرف أو أونر!' });
          return;
        }
      }

      if (action === 'unban') {
        roleDoc.banned = roleDoc.banned.filter(u => u !== targetUser);
        await roleDoc.save();
        io.to(roomId).emit('room_roles_updated', {
          roomId,
          owner: roleDoc.owner,
          coOwners: roleDoc.coOwners,
          admins: roleDoc.admins,
          banned: roleDoc.banned,
        });
        io.to(roomId).emit('room_message', {
          roomId,
          sender: byUser,
          nickname: byUser,
          text: `✅ قام ${byUser} بفك الحظر عن ${targetUser}`,
          at: new Date().toISOString(),
        });
        return;
      }

      if (action === 'ban') {
        if (!roleDoc.banned.includes(targetUser)) roleDoc.banned.push(targetUser);
        roleDoc.coOwners = roleDoc.coOwners.filter(u => u !== targetUser);
        roleDoc.admins = roleDoc.admins.filter(u => u !== targetUser);
        await roleDoc.save();
        io.to(roomId).emit('room_roles_updated', {
          roomId,
          owner: roleDoc.owner,
          coOwners: roleDoc.coOwners,
          admins: roleDoc.admins,
          banned: roleDoc.banned,
        });
      }

      const roomSockets = io.sockets.adapter.rooms.get(roomId);
      if (roomSockets) {
        for (const sid of roomSockets) {
          const targetSock = io.sockets.sockets.get(sid);
          if (targetSock && targetSock.data && targetSock.data.nickname === targetUser) {
            targetSock.leave(roomId);
            if (targetSock.data.roomIds) targetSock.data.roomIds.delete(roomId);
            targetSock.emit('kicked_from_room', {
              roomId,
              byUser,
              msg: action === 'ban'
                ? `🚫 تم حظرك من غرفة ${roomId} بواسطة ${byUser}`
                : `👢 تم طردك من غرفة ${roomId} بواسطة ${byUser}`,
            });
          }
        }
      }

      const chat = require('./routes/chat');
      const mem = chat.__roomMembers(roomId);
      for (let i = mem.length - 1; i >= 0; i--) {
        if (mem[i].nickname === targetUser) mem.splice(i, 1);
      }

      // إرسال الإشعار باسم المنفذ مباشرة بدون كلمة "النظام"
      io.to(roomId).emit('room_message', {
        roomId,
        sender: byUser,
        nickname: byUser,
        text: action === 'ban'
          ? `🚫 قام ${byUser} بحظر ${targetUser} من الغرفة`
          : `👢 قام ${byUser} بطرد ${targetUser} من الغرفة`,
        at: new Date().toISOString(),
      });
      SystemEvents.leave(roomId, targetUser);
    } catch (_) {}
  });

    // ✅ تتبع حالات المستخدمين المتصلين (متصل / مشغول / غير متصل)
    
  if (!global.userStatuses) global.userStatuses = new Map();
  if (!global.offlinePrivateMsgs) global.offlinePrivateMsgs = new Map();

  // ربط المستخدم بغرفته الخاصة وتسجيل حالته وبثها للجميع + تسليم الرسائل المعلقة
  socket.on('register_user', async (data) => {
    const nick = String((data && (data.nickname || data.username)) || '').trim();
    if (!nick) return;
    socket.nickname = nick;
    socket.join('user:' + nick);

    const status = (data && data.status)
      ? String(data.status).trim()
      : 'متصل';

    global.userStatuses.set(nick, status);
    io.emit('user_status', { nickname: nick, username: nick, status });

    const statusesObj = Object.fromEntries(global.userStatuses);
    socket.emit('all_statuses', statusesObj);

    // تسليم أي رسائل خاصة وصلت للمستخدم أثناء غيابه
    const queued = global.offlinePrivateMsgs.get(nick);
    if (queued && queued.length > 0) {
      global.offlinePrivateMsgs.delete(nick);
      for (const m of queued) {
        socket.emit('private_message', m);
      }
    }
  });

  // ✅ استقبال تحديث الحالة (متصل / مشغول) وبثها فوراً للآخرين
  socket.on('update_status', (data) => {
    const nick = String((data && (data.nickname || data.username)) || socket.nickname || '').trim();
    if (!nick) return;
    const status = String((data && data.status) || 'متصل').trim();
    global.userStatuses.set(nick, status);
    io.emit('user_status', { nickname: nick, username: nick, status });
  });

  // ✅ تحويل الحالة إلى "غير متصل" عند إغلاق التطبيق أو انقطاع الإنترنت
    socket.on('disconnect', () => {
    const nick = socket.nickname;
    if (!nick) return;
    setTimeout(() => {
      let stillConnected = false;
      for (const [, s] of io.sockets.sockets) {
        if (s.connected && s.nickname === nick) {
          stillConnected = true;
          break;
        }
      }
      if (!stillConnected) {
        global.userStatuses.set(nick, 'غير متصل');
        io.emit('user_status', { nickname: nick, username: nick, status: 'غير متصل' });
      }
    }, 2000);
  });


  // 👥 جلب قائمة الأصدقاء المقبولين للمستخدم مع حالتهم الحقيقية
  socket.on('get_friends', async (data) => {
    const user = String((data && (data.username || data.nickname)) || '').trim();
    if (!user) return;
    try {
      if (mongoose.connection.readyState === 1) {
        const accepted = await FriendReq.find({
          status: 'accepted',
          $or: [{ from: user }, { to: user }],
        }).lean();

        const uniqueFriends = [...new Set(accepted.map((req) =>
          req.from === user ? req.to : req.from
        ))];

        const friendsWithStatus = uniqueFriends.map((friendName) => ({
          username: friendName,
          nickname: friendName,
          status: global.userStatuses.get(friendName) || 'غير متصل',
        }));

        socket.emit('friends_list', friendsWithStatus);
      }
    } catch (_) {}
  });
  global.userProfiles = global.userProfiles || new Map();

  // حفظ بيانات الملف التعريفي (تاريخ الميلاد، الجنس، البلد، المدينة)
  socket.on('update_profile_info', (data) => {
    const nick = String((data && data.username) || '').trim();
    if (!nick) return;
    global.userProfiles.set(nick, {
      username: nick,
            displayName: String((data && data.displayName) || nick).trim(),
      bio: String((data && data.bio) || '').trim(),

      birthDate: String((data && data.birthDate) || '').trim(),
      gender: String((data && data.gender) || '').trim(),
      country: String((data && data.country) || '').trim(),
      city: String((data && data.city) || '').trim(),
    });
  });
  // إلغاء الصداقة وحذف العلاقة من الطرفين فوراً 🗑️
  socket.on('remove_friend', async (data) => {
    const user = String((data && (data.username || data.nickname)) || '').trim();
    const friend = String((data && (data.friend || data.target)) || '').trim();
    if (!user || !friend) return;

    try {
      if (mongoose.connection.readyState === 1) {
        await FriendReq.deleteMany({
          $or: [
            { from: user, to: friend },
            { from: friend, to: user },
          ],
        });
      }

      // إبلاغ الطرفين فوراً لتحديث قائمة جهات الاتصال لديهما
      io.emit('friends_updated', { user, friend });
    } catch (err) {
      console.error('Error removing friend:', err);
    }
  });

  // جلب بيانات الملف التعريفي لصديق عند عرض ملفه
  socket.on('get_profile_info', (data) => {
    const target = String((data && data.username) || '').trim();
    if (!target) return;
    const info = global.userProfiles.get(target) || { username: target };
    socket.emit('profile_info_data', info);
  });


  // 💬 إرسال رسالة خاصة حقيقية وحفظها في MongoDB
  socket.on('private_message', async (data) => {
    const from = String((data && data.from) || '').trim();
    const to = String((data && data.to) || '').trim();
    const text = String((data && data.text) || '').trim();
    if (!from || !to || (!text && !data.mediaData)) return;


      const msgObj = {
    from,
    to,
    text,
    at: new Date().toISOString(),isRead: false,
    ...(data.mediaType ? { mediaType: data.mediaType } : {}),
    ...(data.mediaData ? { mediaData: data.mediaData } : {}),
    ...(data.fileName ? { fileName: data.fileName } : {}),
  };

    try {
      if (mongoose.connection.readyState === 1) {
        await PrivateMsg.create(msgObj);
      }
    } catch (_) {}
    if (from) socket.join('user:' + from);
    const recipientRoom = io.sockets.adapter.rooms.get('user:' + to);
    if (recipientRoom && recipientRoom.size > 0) {
      io.to('user:' + to).emit('private_message', msgObj);
    } else {
      if (!global.offlinePrivateMsgs) global.offlinePrivateMsgs = new Map();
      const list = global.offlinePrivateMsgs.get(to) || [];
      list.push(msgObj);
      global.offlinePrivateMsgs.set(to, list);
    }
    io.to('user:' + from).emit('private_message', msgObj);
  });

  // إشعار قراءة الرسائل لتحويل علامة الصح الواحدة إلى صحين زرقاء
    socket.on('mark_read', async (data) => {
    const from = String((data && data.from) || '').trim();
    const to = String((data && data.to) || '').trim();
    if (!from || !to) return;
    try {
      if (mongoose.connection.readyState === 1) {
        await PrivateMsg.updateMany(
          { from: to, to: from, isRead: { $ne: true } },
          { $set: { isRead: true } }
        );
      }
    } catch (_) {}
    if (from) socket.join('user:' + from);
    io.to('user:' + to).emit('messages_read', { from, to });
  });



  // 🤝 إرسال طلب صداقة مع تنبيه فوري للمستلم
  socket.on('send_friend_request', async (data) => {
    const from = String((data && data.from) || '').trim();
    const to = String((data && data.to) || '').trim();
    if (!from || !to || from === to) return;

    try {
      if (mongoose.connection.readyState === 1) {
        const exists = await FriendReq.findOne({
          $or: [
            { from, to },
            { from: to, to: from },
          ],
        });
        if (exists) {
          socket.emit('friend_info', { msg: 'يوجد طلب صداقة مسبق أو أنتما أصدقاء بالفعل.' });
          return;
        }
        const created = await FriendReq.create({ from, to, status: 'pending' });
        io.to('user:' + to).emit('friend_request_received', {
          id: created._id,
          from,
          message: `لديك طلب صداقة جديد من ${from}`,
        });
        socket.emit('friend_info', { msg: `تم إرسال طلب الصداقة إلى ${to} بنجاح.` });
      }
    } catch (_) {}
  });

  // الرد على طلب الصداقة (قبول أو رفض)
  socket.on('respond_friend_request', async (data) => {
    const { from, to, accept } = data || {};
    if (!from || !to) return;
    try {
      if (mongoose.connection.readyState === 1) {
        await FriendReq.findOneAndUpdate(
          { from, to, status: 'pending' },
          { status: accept ? 'accepted' : 'rejected' },
        );
        if (accept) {
          io.to('user:' + from).emit('friend_info', { msg: `وافق ${to} على طلب صداقتك!` });
          io.to('user:' + to).emit('friend_info', { msg: `أصبحت الآن صديقاً لـ ${from}!` });
        }
      }
    } catch (_) {}
  });

  // Messages (support both 'room_message' and 'message')
  socket.on('room_message', doMessage);
  socket.on('message', doMessage);

  // Leave
  socket.on('leave_room', (a, b) => {
    const { roomId, nickname } = parseJoin(a, b);
    require('./data/botManager').botGreetOrFarewell(io, 'leave', roomId, nickname);
    socket.leave(roomId);
    if (socket.data && socket.data.roomIds) socket.data.roomIds.delete(roomId);
    // إزالة العضو من قائمة الحاضرين عند الخروج الصريح
    try {
      const chat = require('./routes/chat');
      const mem = chat.__roomMembers(roomId);
      for (let i = mem.length - 1; i >= 0; i--) {
        if (mem[i].socketId === socket.id || (mem[i].nickname === nickname && !mem[i].socketId)) {
          mem.splice(i, 1);
        }
      }
    } catch (_) {}
    SystemEvents.leave(roomId, nickname);
  });

  // عند انقطاع الاتصال: نزيل العضو من كل الغرف التي كان فيها ونبث مغادرته
  socket.on('disconnect', () => {
    try {
      const nickname = socket.data && socket.data.nickname;
      const roomIds = Array.from((socket.data && socket.data.roomIds) || []);
      if (!nickname || roomIds.length === 0) return;
      const sidClosed = socket.id;
      // ⚡ فترة سماح: لا نبثّ "خرج" فوراً، بل ننتظر لحظات قصيرة.
      // إن أعاد العميل الاتصال بنفس الاسم خلال هذه الفترة (شائع لدى البوت/الموبايل)
      // نلغي الخروج تماماً حتى لا يصبح البوت "أعمى" بعد انقطاع خاطف.
      setTimeout(() => {
        for (const roomId of roomIds) {
          try {
            const stillHere = io.sockets.adapter.rooms.get(roomId);
            let preserved = false;
            if (stillHere) {
              for (const sid of stillHere) {
                if (sid === sidClosed) continue;
                const other = io.sockets.sockets.get(sid);
                if (other && other.data && other.data.nickname === nickname) {
                  preserved = true;
                  break;
                }
              }
            }
            if (preserved) continue;
            const chat = require('./routes/chat');
            const mem = chat.__roomMembers(roomId);
            for (let i = mem.length - 1; i >= 0; i--) {
              if (mem[i].socketId === sidClosed || (mem[i].nickname === nickname && !mem[i].socketId)) {
                mem.splice(i, 1);
              }
            }
            SystemEvents.leave(roomId, nickname);
          } catch (_) {}
        }
      }, 1500);
    } catch (_) {}
  });
});

// Start Server
server.listen(PORT, () => {
  console.log('==========================================');
  console.log('[NIMBUZZ SERVER STATUS: ONLINE]');
  console.log('[RUNNING ON PORT: ' + PORT + ']');
  console.log('[SOCKET.IO: ENABLED]');
  console.log('==========================================');
  require('./data/botManager');


});
