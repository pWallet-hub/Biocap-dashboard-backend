const test = require('node:test');
const assert = require('node:assert/strict');
const IpBlock = require('../models/IpBlock');
const AuditLog = require('../models/AuditLog');
const ipBlocker = require('../middleware/ipBlocker');
const adminController = require('../controllers/adminController');

test('IP blocker denies blocked requests but preserves authentication and management access', async () => {
  const originalExists = IpBlock.exists;
  const checkedIps = [];

  try {
    IpBlock.exists = async ({ ip }) => {
      checkedIps.push(ip);
      return ip === '192.0.2.10' ? { _id: 'blocked' } : null;
    };

    const blockedResponse = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    let nextCalls = 0;
    await ipBlocker({ ip: '192.0.2.10', path: '/blogs' }, blockedResponse, () => nextCalls++);
    assert.equal(blockedResponse.statusCode, 403);
    assert.equal(nextCalls, 0);

    for (const path of ['/auth/login', '/auth/refresh', '/auth/sso/login', '/admin/ip-blocks']) {
      await ipBlocker({ ip: '192.0.2.10', path }, {}, () => nextCalls++);
    }

    assert.equal(nextCalls, 4);
    assert.deepEqual(checkedIps, ['192.0.2.10']);
  } finally {
    IpBlock.exists = originalExists;
  }
});

test('admin can create a persistent IP block and the action is audited', async () => {
  const originalBlockCreate = IpBlock.create;
  const originalAuditCreate = AuditLog.create;
  let createdBlock;
  let auditEntry;

  try {
    IpBlock.create = async (data) => {
      createdBlock = data;
      return { ...data, _id: '507f1f77bcf86cd799439011' };
    };
    AuditLog.create = async (data) => {
      auditEntry = data;
      return data;
    };

    const response = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    await adminController.createIpBlock(
      {
        body: { ip: ' 192.0.2.15 ', reason: 'Repeated automated requests' },
        user: { id: '507f1f77bcf86cd799439012', role: 'admin' },
        ip: '192.0.2.20',
        headers: {},
        method: 'POST',
        path: '/api/admin/ip-blocks',
      },
      response
    );

    assert.equal(response.statusCode, 201);
    assert.equal(createdBlock.ip, '192.0.2.15');
    assert.equal(createdBlock.reason, 'Repeated automated requests');
    assert.equal(auditEntry.action, 'ip_block.create');
    assert.equal(auditEntry.targetModel, 'IpBlock');
  } finally {
    IpBlock.create = originalBlockCreate;
    AuditLog.create = originalAuditCreate;
  }
});

test('admin can remove an IP block and the removal is audited', async () => {
  const originalDelete = IpBlock.findByIdAndDelete;
  const originalAuditCreate = AuditLog.create;
  let auditEntry;

  try {
    IpBlock.findByIdAndDelete = async () => ({
      _id: '507f1f77bcf86cd799439011',
      ip: '192.0.2.15',
    });
    AuditLog.create = async (data) => {
      auditEntry = data;
      return data;
    };

    const response = {
      json(body) {
        this.body = body;
        return this;
      },
    };
    await adminController.removeIpBlock(
      {
        params: { id: '507f1f77bcf86cd799439011' },
        user: { id: '507f1f77bcf86cd799439012', role: 'admin' },
        ip: '192.0.2.20',
        headers: {},
        method: 'DELETE',
        path: '/api/admin/ip-blocks/507f1f77bcf86cd799439011',
      },
      response
    );

    assert.equal(response.body.message, 'IP address unblocked.');
    assert.equal(auditEntry.action, 'ip_block.remove');
    assert.equal(auditEntry.targetLabel, '192.0.2.15');
  } finally {
    IpBlock.findByIdAndDelete = originalDelete;
    AuditLog.create = originalAuditCreate;
  }
});
