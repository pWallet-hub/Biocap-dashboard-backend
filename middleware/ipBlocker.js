const { isIP } = require('node:net');
const IpBlock = require('../models/IpBlock');

const isAllowedWhileBlocked = (path) =>
  path === '/auth/login' ||
  path === '/auth/refresh' ||
  path === '/auth/sso' ||
  path.startsWith('/auth/sso/') ||
  path === '/admin/ip-blocks' ||
  path.startsWith('/admin/ip-blocks/');

const ipBlocker = async (req, res, next) => {
  if (isAllowedWhileBlocked(req.path)) return next();

  const ip = req.ip?.toLowerCase();
  if (!ip || isIP(ip) === 0) return next();

  const block = await IpBlock.exists({ ip });
  if (block) {
    return res.status(403).json({ error: 'Requests from this IP address are blocked.' });
  }

  return next();
};

module.exports = ipBlocker;
