const mongoose = require('mongoose');
const { isIP } = require('node:net');

const IpBlockSchema = new mongoose.Schema(
  {
    ip: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
      validate: {
        validator: (value) => isIP(value) !== 0,
        message: 'A valid IPv4 or IPv6 address is required.',
      },
    },
    reason: { type: String, trim: true, maxlength: 500 },
    blockedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  { timestamps: { createdAt: 'createdAt', updatedAt: false } }
);

module.exports = mongoose.model('IpBlock', IpBlockSchema);
