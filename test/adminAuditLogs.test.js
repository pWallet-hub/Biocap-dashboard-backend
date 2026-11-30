const test = require('node:test');
const assert = require('node:assert/strict');
const AuditLog = require('../models/AuditLog');
const { getAuditLogs } = require('../controllers/adminController');

test('audit log query can filter to self-registration events', async () => {
  const originalFind = AuditLog.find;
  const originalCountDocuments = AuditLog.countDocuments;
  let findFilter;
  let countFilter;
  let responseBody;

  try {
    AuditLog.find = (filter) => {
      findFilter = filter;
      return {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        populate() { return Promise.resolve([{ ip: '192.0.2.10' }]); },
      };
    };
    AuditLog.countDocuments = async (filter) => {
      countFilter = filter;
      return 1;
    };

    await getAuditLogs(
      { query: { selfRegistration: 'true', action: 'user.create', targetModel: 'User' } },
      { json(body) { responseBody = body; } }
    );

    assert.equal(findFilter['detail.selfRegistration'], true);
    assert.equal(countFilter['detail.selfRegistration'], true);
    assert.equal(responseBody.data[0].ip, '192.0.2.10');
    assert.equal(responseBody.pagination.total, 1);
  } finally {
    AuditLog.find = originalFind;
    AuditLog.countDocuments = originalCountDocuments;
  }
});
