const mongoose = require('mongoose');

const RoomSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  description: { type: String, default: '' },
  isPrivate: { type: Boolean, default: false },
  password: { type: String, default: '' },

  // رتب الغرفة والتحكم (بصيغة نصية لتطابق الأسماء في التطبيق)
  owner: { type: String, default: '' },
  creator: { type: String, default: '' },
  owners: [{ type: String }],
  admins: [{ type: String }],
  officialMembers: [{ type: String }],
  members: [{ type: String }],
  bannedUsers: [{ type: String }],
  bannedIPs: [{ type: String }],
  lastActivityAt: { type: Number, default: Date.now }
}, { timestamps: true });

module.exports = mongoose.model('Room', RoomSchema);
