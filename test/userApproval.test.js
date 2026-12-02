const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const Blog = require('../models/Blog');
const auditLogger = require('../utils/auditLogger');
const { ROLES, EXTERNAL_CREATORS } = require('../constants/roles');

const originalWriteAuditLog = auditLogger.writeAuditLog;
auditLogger.writeAuditLog = async () => {};
const userController = require('../controllers/userController');
auditLogger.writeAuditLog = originalWriteAuditLog;

const makeResponse = () => ({
  json(body) {
    this.body = body;
    return this;
  },
  status(statusCode) {
    this.statusCode = statusCode;
    return this;
  },
});

test('user approval activates pending accounts and lists them for the right reviewers', async () => {
  const originalFindById = User.findById;
  const originalFind = User.find;
  const originalAggregate = Blog.aggregate;

  try {
    const pendingUser = {
      _id: 'user-id',
      username: 'new-user',
      role: ROLES.SOCIAL_MEDIA_CONTENT_CREATOR,
      profileReviewStatus: 'pending',
      isActive: false,
      profileReviewHistory: [],
      canBeReviewedBy: () => true,
      save: async () => {},
      toObject() {
        return {
          profileReviewStatus: this.profileReviewStatus,
          isActive: this.isActive,
        };
      },
    };
    User.findById = async () => pendingUser;

    const approvalResponse = makeResponse();
    await userController.reviewUser(
      {
        body: { decision: 'verified' },
        params: { id: 'user-id' },
        user: { id: 'reviewer-id', role: ROLES.ADMIN },
      },
      approvalResponse
    );
    assert.equal(pendingUser.isActive, true);
    assert.equal(pendingUser.profileReviewStatus, 'verified');
    assert.equal(approvalResponse.body.user.isActive, true);

    const disabledUser = {
      ...pendingUser,
      profileReviewStatus: 'verified',
      isActive: false,
      profileReviewHistory: [],
    };
    User.findById = async () => disabledUser;
    await userController.reviewUser(
      {
        body: { decision: 'verified' },
        params: { id: 'user-id' },
        user: { id: 'reviewer-id', role: ROLES.ADMIN },
      },
      makeResponse()
    );
    assert.equal(disabledUser.isActive, false);

    let capturedFilter;
    User.find = (filter) => {
      capturedFilter = filter;
      return {
        select() {
          return this;
        },
        sort: async () => [],
      };
    };
    Blog.aggregate = async () => [];

    await userController.getUserReviewQueue(
      { user: { role: ROLES.ADMIN } },
      makeResponse()
    );
    assert.deepEqual(capturedFilter, {
      profileReviewStatus: { $in: ['pending', 'needs_attention'] },
    });

    await userController.getUserReviewQueue(
      { user: { role: ROLES.COMMUNICATION_OFFICER } },
      makeResponse()
    );
    assert.deepEqual(capturedFilter, {
      role: { $in: EXTERNAL_CREATORS },
      profileReviewStatus: { $in: ['pending', 'needs_attention'] },
    });
  } finally {
    User.findById = originalFindById;
    User.find = originalFind;
    Blog.aggregate = originalAggregate;
  }
});
