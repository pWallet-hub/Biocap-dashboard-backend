require('dotenv').config();

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const morgan = require('morgan');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const swaggerJsdoc = require('swagger-jsdoc');
const connectDB = require('./config/db');
const { connectRedis, disconnectRedis, isRedisReady } = require('./config/redis');
const { apiLimiter, initRateLimiters } = require('./middleware/rateLimiter');
const ipBlocker = require('./middleware/ipBlocker');
const uploadRoutes = require('./routes/upload');
const galleryRoutes = require('./routes/gallery');

// Background event bus listener for non-blocking side effects
require('./services/blogEventListener');

// Fail fast on missing configuration instead of failing later on the first request that needs it
const requiredEnv = ['MONGO_URI', 'JWT_SECRET', 'REFRESH_TOKEN_SECRET'];
if (process.env.NODE_ENV === 'production') {
  requiredEnv.push('FRONTEND_URL', 'RESEND_API_KEY', 'RESEND_FROM', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET');
}
const missingEnv = requiredEnv.filter((name) => !process.env[name]);
if (missingEnv.length > 0) {
  console.error(`Missing required environment variables: ${missingEnv.join(', ')}`);
  process.exit(1);
}
const weakSecrets = ['JWT_SECRET', 'REFRESH_TOKEN_SECRET'].filter((name) => process.env[name].length < 32);
if (process.env.NODE_ENV === 'production' && weakSecrets.length > 0) {
  console.error(`These secrets must be at least 32 characters in production: ${weakSecrets.join(', ')}`);
  process.exit(1);
}
if (process.env.NODE_ENV === 'production') {
  // Browser-facing addresses must be HTTPS, or sign-in cookies and tokens would travel in clear text.
  const insecure = [
    ['FRONTEND_URL', (process.env.FRONTEND_URL || '').split(',').map((o) => o.trim()).filter(Boolean).every((o) => o.startsWith('https://'))],
    ['AFS_PORTAL_URL', !process.env.AFS_SSO_ENABLED || process.env.AFS_SSO_ENABLED !== 'true' || (process.env.AFS_PORTAL_URL || '').startsWith('https://')],
    ['AFS_OIDC_REDIRECT_URI', !process.env.AFS_SSO_ENABLED || process.env.AFS_SSO_ENABLED !== 'true' || (process.env.AFS_OIDC_REDIRECT_URI || '').startsWith('https://')],
    ['AFS_OIDC_ISSUER', !process.env.AFS_SSO_ENABLED || process.env.AFS_SSO_ENABLED !== 'true' || (process.env.AFS_OIDC_ISSUER || '').startsWith('https://')],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  if (insecure.length > 0) {
    console.error(`These addresses must be https:// in production: ${insecure.join(', ')}`);
    process.exit(1);
  }
}
// With AFS single sign-on on, every AFS setting must be present and valid before the server starts (not on first sign-in).
if (process.env.AFS_SSO_ENABLED === 'true') {
  try {
    require('./services/afsSso').ssoConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

const app = express();

// Behind a reverse proxy (nginx, load balancer), set TRUST_PROXY to the number of proxy hops
// so rate limits and req.ip use the real client address.
if (process.env.TRUST_PROXY) {
  app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
}

// --- Security & Core Middlewares ---

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// CORS allowlist. FRONTEND_URL may hold several comma-separated origins.
const allowedOrigins = [
  ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:3000']),
  ...(process.env.FRONTEND_URL || '').split(',').map((origin) => origin.trim()),
].filter(Boolean);

app.use(
  cors({
    origin: function (origin, callback) {
      // Requests without an Origin header (server-to-server, curl, same-origin) are not browser CORS requests
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// Body Parsers for Large Article Payloads (50MB)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Express 5 Compatibility: Make req.query writable so express-mongo-sanitize doesn't throw getter error
app.use((req, res, next) => {
  if (req.query) {
    Object.defineProperty(req, 'query', {
      value: { ...req.query },
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  next();
});

// Sanitize inputs against MongoDB Operator Injection
app.use(mongoSanitize());

// ─── SENIOR-GRADE OPENAPI 3.0 SPECIFICATION ────────────────────────────────────
const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Biocap Dashboard API',
      version: '1.0.0',
      description:
        'Interactive, production-ready API documentation for the Biocap Blog & User Dashboard platform. Built with OpenAPI 3.0 standards for multi-role workflows (Admin, Communication Officer, Communication Editor, Content Creator).',
      contact: {
        name: 'BIOCAP Engineering Team',
        url: 'https://biocap-rwanda.afs-rwanda.org',
        email: 'dev@biocap-rwanda.org',
      },
    },
    // 🟢 1. STRICT TAG TAXONOMY: Pins Authentication on top
    tags: [
      {
        name: 'Authentication',
        description: 'Public registration, login, token refresh, and password recovery management',
      },
      {
        name: 'Communication Officer',
        description: 'Communication Officer review & management endpoints',
      },
      {
        name: 'Communication Editor',
        description: 'Editor workspace & article review endpoints',
      },
      {
        name: 'Content Creator',
        description: 'Contributor/Creator story submission endpoints',
      },
      {
        name: 'Blogs',
        description: 'Public and member blog operations',
      },
      {
        name: 'Gallery',
        description: 'Media management endpoints for HD video and image folder collections',
      },
      {
        name: 'Admin Management',
        description: 'Administrative user management & platform settings',
      },
      {
        name: 'Uploads',
        description: 'Media and Cloudinary file upload endpoints',
      },
    ],
    // "Try it out" calls SERVER_URL when set, otherwise the public API host below.
    // Set SERVER_URL to point the docs at a different environment (for example http://localhost:5000 in development).
    servers: [
      {
        url: process.env.SERVER_URL || 'https://biocapapi.afs-rwanda.org',
        description: 'This server',
      },
      ...(process.env.NODE_ENV === 'production'
        ? []
        : [{ url: `http://localhost:${process.env.PORT || 5000}`, description: 'Local development' }]),
    ],
    components: {
      // 🟢 2. SECURITY SCHEMES: Standardized JWT Authentication
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Enter your JWT access token in the format: Bearer <your_token_here>',
        },
      },
      // 🟢 3. REUSABLE DATA SCHEMES (Rendered cleanly at the bottom of Swagger UI)
      schemas: {
        // --- User Domain ---
        User: {
          type: 'object',
          required: ['_id', 'username', 'email', 'firstName', 'lastName', 'role'],
          properties: {
            _id: { type: 'string', example: '66a12345bc67890123456789', description: 'MongoDB ObjectId' },
            username: { type: 'string', example: 'biocap_contributor' },
            email: { type: 'string', format: 'email', example: 'contributor@biocap-rwanda.org' },
            firstName: { type: 'string', example: 'Jean' },
            lastName: { type: 'string', example: 'Nkurunziza' },
            role: {
              type: 'string',
              enum: ['admin', 'communication_officer', 'editor', 'broadcast_content_creator', 'regular_user'],
              example: 'broadcast_content_creator',
            },
            organization: { type: 'string', example: 'Alliance for Science Rwanda (AfS-Rwanda)' },
            jobTitle: { type: 'string', example: 'Biotech Researcher' },
            organizationLink: { type: 'string', format: 'uri', example: 'https://afs-rwanda.org' },
            socialHandle: { type: 'string', example: 'Twitter: @jnkurunziza | LinkedIn: in/jnkurunziza' },
            isActive: { type: 'boolean', example: true },
            createdAt: { type: 'string', format: 'date-time', example: '2026-01-15T09:30:00.000Z' },
          },
        },
        AuthTokenResponse: {
          type: 'object',
          required: ['accessToken', 'refreshToken', 'role', 'username', 'expiresIn'],
          properties: {
            accessToken: { type: 'string', example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...' },
            refreshToken: { type: 'string', example: '8f921a9c33e2182b84234567890abcdef1234567' },
            role: { type: 'string', example: 'editor' },
            username: { type: 'string', example: 'editor_rwanda' },
            expiresIn: { type: 'string', example: '30m' },
          },
        },

        // --- Article / Blog Domain ---
        BlogBlock: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { type: 'string', enum: ['p', 'h2', 'quote', 'image'], example: 'p' },
            text: { type: 'string', example: 'Enhancing cassava drought tolerance using CRISPR technology.' },
            caption: { type: 'string', example: 'Cassava crop trial fields in Huye District.' },
            fitMode: { type: 'string', enum: ['cover', 'contain'], example: 'cover' },
            src: { type: 'string', format: 'uri', example: 'https://res.cloudinary.com/biocap/image/upload/v1/cassava.jpg' },
            fileKey: { type: 'string', example: 'section-img-123.jpg' },
          },
        },
        BlogPost: {
          type: 'object',
          required: ['_id', 'title', 'slug', 'status', 'author'],
          properties: {
            _id: { type: 'string', example: '66b98765dc43210987654321' },
            title: { type: 'string', example: 'Advancements in Rwandan Crop Biotechnology 2026' },
            slug: { type: 'string', example: 'advancements-in-rwandan-crop-biotechnology-2026' },
            excerpt: { type: 'string', example: 'A summary of new agricultural stewardship policies in Rwanda.' },
            img: { type: 'string', format: 'uri', example: 'https://res.cloudinary.com/biocap/image/upload/v1/banner.jpg' },
            tag: { type: 'string', example: 'Agriculture' },
            status: { type: 'string', enum: ['draft', 'under_review', 'published', 'rejected'], example: 'published' },
            author: { $ref: '#/components/schemas/User' },
            originalAuthor: { $ref: '#/components/schemas/User' },
            blocks: {
              type: 'array',
              items: { $ref: '#/components/schemas/BlogBlock' },
            },
            organizationLink: { type: 'string', format: 'uri', example: 'https://biocap-rwanda.afs-rwanda.org' },
            socialHandle: { type: 'string', example: '@RwandaBioCap' },
            documentUrl: { type: 'string', format: 'uri', example: 'https://res.cloudinary.com/biocap/raw/upload/v1/report.pdf' },
            documentName: { type: 'string', example: 'Annual_Stewardship_Report_2026.pdf' },
            publishedAt: { type: 'string', format: 'date-time', example: '2026-02-10T14:00:00.000Z' },
            createdAt: { type: 'string', format: 'date-time', example: '2026-02-01T10:00:00.000Z' },
          },
        },

        // --- Article Comments Domain ---
        ArticleComment: {
          type: 'object',
          required: ['_id', 'blog', 'content', 'email', 'name'],
          properties: {
            _id: { type: 'string', example: '66c111223344556677889900' },
            blog: { type: 'string', example: '66b98765dc43210987654321' },
            name: { type: 'string', example: 'Dr. Alice Mukamana' },
            email: { type: 'string', format: 'email', example: 'alice.m@rab.gov.rw' },
            content: { type: 'string', example: 'This is a well-researched publication on agricultural resilience.' },
            isVisible: { type: 'boolean', example: true },
            createdAt: { type: 'string', format: 'date-time', example: '2026-02-12T08:20:00.000Z' },
          },
        },

        // --- Gallery Domain ---
        GalleryItem: {
          type: 'object',
          required: ['_id', 'mediaType', 'title', 'category', 'caption'],
          properties: {
            _id: { type: 'string', example: '66d445566778899001122334' },
            mediaType: { type: 'string', enum: ['folder', 'video'], example: 'folder' },
            title: { type: 'string', example: 'RAB Rubona Cassava Field Trials' },
            category: { type: 'string', enum: ['events', 'team', 'activities'], example: 'activities' },
            caption: { type: 'string', example: 'Field evaluation of virus-resistant cassava strains in Huye.' },
            videoUrl: { type: 'string', format: 'uri', example: 'https://res.cloudinary.com/biocap/video/upload/v1/sample.mp4' },
            thumbnailUrl: { type: 'string', format: 'uri', example: 'https://res.cloudinary.com/biocap/image/upload/v1/thumb.jpg' },
            images: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', format: 'uri' },
                  publicId: { type: 'string' },
                },
              },
            },
            createdBy: { $ref: '#/components/schemas/User' },
            createdAt: { type: 'string', format: 'date-time', example: '2026-03-01T11:00:00.000Z' },
          },
        },

        // --- Audit History Domain ---
        AuditActor: {
          type: 'object',
          description: 'Populated actor details. This is null for anonymous events or deleted accounts.',
          nullable: true,
          properties: {
            _id: { type: 'string', example: '66a12345bc67890123456789' },
            username: { type: 'string', example: 'admin-user' },
            firstName: { type: 'string', example: 'Alice' },
            lastName: { type: 'string', example: 'Mukamana' },
            role: { type: 'string', enum: ['admin', 'communication_officer', 'editor', 'social_media_content_creator', 'media_correspondent', 'principal_investigator'] },
          },
        },
        AuditLogEntry: {
          type: 'object',
          required: ['_id', 'actorRole', 'action', 'targetModel', 'targetId', 'timestamp'],
          properties: {
            _id: { type: 'string', example: '67a12345bc67890123456789' },
            actor: {
              oneOf: [
                { type: 'string', description: 'Actor ID when not populated.' },
                { $ref: '#/components/schemas/AuditActor' },
              ],
              nullable: true,
            },
            actorRole: {
              type: 'string',
              enum: ['admin', 'communication_officer', 'editor', 'social_media_content_creator', 'media_correspondent', 'principal_investigator', 'system', 'anonymous'],
              example: 'admin',
            },
            actorLabel: { type: 'string', example: 'Alice Mukamana', description: 'Stored name snapshot, available even if the actor account is deleted.' },
            action: {
              type: 'string',
              example: 'user.create',
              description: 'Namespaced action. The full current action catalog and recommended display labels are documented in the Audit history API section of README.md.',
            },
            targetModel: { type: 'string', enum: ['Blog', 'User', 'Gallery'], example: 'User' },
            targetId: { type: 'string', example: '66b98765dc43210987654321' },
            targetLabel: { type: 'string', example: 'jane.creator', description: 'Human-readable target label captured at the time of the action.' },
            detail: {
              type: 'object',
              nullable: true,
              additionalProperties: true,
              example: { role: 'editor', updatedFields: ['firstName', 'organization'] },
              description: 'Optional action-specific context. Credential request fields and raw request bodies are excluded; selected workflow actions may include business notes.',
            },
            ip: { type: 'string', example: '192.0.2.10' },
            userAgent: { type: 'string', example: 'Mozilla/5.0' },
            requestMethod: { type: 'string', example: 'PATCH' },
            requestPath: { type: 'string', example: '/api/admin/users/66b98765dc43210987654321/role' },
            timestamp: { type: 'string', format: 'date-time', example: '2026-11-17T15:00:00.000Z' },
          },
        },
        AuditPagination: {
          type: 'object',
          required: ['page', 'limit', 'total', 'totalPages', 'hasNextPage', 'hasPrevPage'],
          properties: {
            page: { type: 'integer', example: 1 },
            limit: { type: 'integer', maximum: 100, example: 20 },
            total: { type: 'integer', example: 57 },
            totalPages: { type: 'integer', example: 3 },
            hasNextPage: { type: 'boolean', example: true },
            hasPrevPage: { type: 'boolean', example: false },
          },
        },
        AuditLogListResponse: {
          type: 'object',
          required: ['data', 'pagination'],
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/AuditLogEntry' } },
            pagination: { $ref: '#/components/schemas/AuditPagination' },
          },
        },
        BlogAuditTrailResponse: {
          type: 'object',
          required: ['count', 'logs'],
          properties: {
            count: { type: 'integer', example: 3 },
            logs: { type: 'array', items: { $ref: '#/components/schemas/AuditLogEntry' } },
          },
        },
        UserAuditTrailResponse: {
          type: 'object',
          required: ['actionsOnThisUser', 'actionsPerformedByThisUser'],
          properties: {
            actionsOnThisUser: { type: 'array', items: { $ref: '#/components/schemas/AuditLogEntry' } },
            actionsPerformedByThisUser: { type: 'array', items: { $ref: '#/components/schemas/AuditLogEntry' } },
          },
        },
        DashboardLoginActivity: {
          type: 'object',
          properties: {
            _id: { type: 'string', example: '66a12345bc67890123456789' },
            username: { type: 'string', example: 'jane.creator' },
            firstName: { type: 'string', example: 'Jane' },
            lastName: { type: 'string', example: 'Uwase' },
            role: { type: 'string', example: 'media_correspondent' },
            lastLoginAt: { type: 'string', format: 'date-time' },
            loginCount: { type: 'integer', example: 12 },
          },
        },
        AdminDashboardResponse: {
          type: 'object',
          required: ['users', 'blogs', 'pendingUserReviews', 'pendingBlogReviews', 'readyToPublish', 'recentActivity'],
          properties: {
            users: { type: 'object', additionalProperties: { type: 'object', properties: { total: { type: 'integer' }, active: { type: 'integer' } } } },
            blogs: { type: 'object', additionalProperties: { type: 'integer' }, example: { draft: 12, published: 4, deleted: 1 } },
            pendingUserReviews: { type: 'integer', example: 3 },
            pendingBlogReviews: { type: 'integer', example: 2 },
            readyToPublish: { type: 'integer', example: 1 },
            recentActivity: {
              type: 'object',
              required: ['lastLogins', 'actions'],
              properties: {
                lastLogins: { type: 'array', description: 'Up to five users with the most recent login activity.', items: { $ref: '#/components/schemas/DashboardLoginActivity' } },
                actions: { type: 'array', description: 'Ten most recent audit events, newest first.', items: { $ref: '#/components/schemas/AuditLogEntry' } },
              },
            },
          },
        },

        // --- Media & Cloudinary Domain ---
        CloudinarySignatureResponse: {
          type: 'object',
          required: ['signature', 'timestamp', 'apiKey', 'cloudName'],
          properties: {
            signature: {
              type: 'string',
              example: 'a1b2c3d4e5f67890abcdef1234567890abcdef12',
              description: 'Cryptographic SHA-1 signature',
            },
            timestamp: {
              type: 'number',
              example: 1770728000,
              description: 'UNIX timestamp used for signature generation',
            },
            apiKey: {
              type: 'string',
              example: '123456789012345',
              description: 'Cloudinary public API key',
            },
            cloudName: {
              type: 'string',
              example: 'biocap-rwanda',
              description: 'Cloudinary cloud environment name',
            },
          },
        },
        DirectUploadResponse: {
          type: 'object',
          required: ['url', 'public_id'],
          properties: {
            url: {
              type: 'string',
              format: 'uri',
              example: 'https://res.cloudinary.com/biocap/image/upload/v12345/sample.jpg',
              description: 'Cloudinary CDN image URL',
            },
            public_id: {
              type: 'string',
              example: 'blog_images/sample_123',
              description: 'Public asset identifier in Cloudinary',
            },
          },
        },

        // --- Error Domain ---
        ErrorResponse: {
          type: 'object',
          required: ['message'],
          properties: {
            message: {
              type: 'string',
              example: 'Invalid input parameters or authorization failed.',
            },
          },
        },
      },
      // 🟢 4. REUSABLE API RESPONSES
      responses: {
        UnauthorizedError: {
          description: 'Access token is missing, expired, or invalid',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        ForbiddenError: {
          description: 'Insufficient role permissions for requested action',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        NotFoundError: {
          description: 'Requested resource could not be found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
      },
    },
  },
  // 🟢 5. SINGLE ROUTE PATTERN MATCHING (Prevents duplicate endpoint scanning)
  apis: [path.join(__dirname, 'routes', '*.js'), path.join(__dirname, 'server.js')],
};

const swaggerDocs = swaggerJsdoc(swaggerOptions);

// Endpoint to inspect generated raw Swagger JSON
app.get('/api-docs.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerDocs);
});

// 🟢 6. SWAGGER UI DISPLAY OPTIONS
const swaggerUiOptions = {
  explorer: true,
  swaggerOptions: {
    filter: true, // Enables live endpoint search bar
    persistAuthorization: true, // Remembers Bearer JWT tokens across page reloads
    docExpansion: 'list', // Renders clean, shortened bar view
  },
};

// --- API Documentation Route ---
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocs, swaggerUiOptions));

// --- Route Declarations & Role-Based Mount Aliases ---
app.use('/api', apiLimiter);

// While the database is down, API calls fail fast with a clear message instead of hanging
app.use('/api', (req, res, next) => {
  if (mongoose.connection.readyState === 1) return next();
  return res.status(503).json({ error: 'Service temporarily unavailable: database not connected.' });
});

app.use('/api', ipBlocker);

/**
 * @swagger
 * /health/live:
 *   get:
 *     summary: 'Liveness: the process is running'
 *     description: Always 200 while the server process is up. Used by the container health check, so a database outage does not mark the container as dead.
 *     tags: [System]
 *     responses:
 *       200:
 *         description: Process is running
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status: { type: string, example: alive }
 *                 uptime: { type: integer, description: Seconds since start }
 */
app.get('/health/live', (req, res) => {
  res.json({ status: 'alive', uptime: Math.round(process.uptime()) });
});

/**
 * @swagger
 * /health/ready:
 *   get:
 *     summary: 'Readiness: the API can serve requests'
 *     description: 200 when the database is connected, 503 while it is not. Redis is reported in the body but does not change the status. Use for load balancers and monitoring.
 *     tags: [System]
 *     responses:
 *       200:
 *         description: Database connected
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status: { type: string, example: ok }
 *                 database: { type: string, example: up }
 *                 uptime: { type: integer, description: Seconds since start }
 *       503:
 *         description: Database not connected
 */
const readinessHandler = (req, res) => {
  const dbUp = mongoose.connection.readyState === 1;
  res.status(dbUp ? 200 : 503).json({
    status: dbUp ? 'ok' : 'unavailable',
    database: dbUp ? 'up' : 'down',
    // Informational only: Redis is optional, so its state never changes the status code
    redis: process.env.REDIS_URL ? (isRedisReady() ? 'up' : 'down') : 'disabled',
    uptime: Math.round(process.uptime()),
  });
};

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check (same as /health/ready)
 *     tags: [System]
 *     responses:
 *       200:
 *         description: Database connected
 *       503:
 *         description: Database not connected
 */
app.get('/health/ready', readinessHandler);
app.get('/health', readinessHandler);

app.use('/api/upload', uploadRoutes);

// Mount standalone signature route for direct browser uploads to Cloudinary
app.use('/api/upload/signature', require('./routes/signature'));

// Main blog routes module
const blogRouter = require('./routes/blog');

// Primary App Mount Points
app.use('/api/auth/sso', require('./routes/sso'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/blogs', blogRouter);
app.use('/api/gallery', galleryRoutes);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/officer', require('./routes/officer'));
app.use('/api/notifications', require('./routes/notifications'));

// ALIAS MOUNTS: Prevents 404s when Editor or Contributors hit role-prefixed URLs
// Editor proposals must be mounted before the blog alias so they never reach the live-update handler
app.use('/api/editor/blogs', require('./routes/editor').proposalRouter);
app.use('/api/editor/blogs', blogRouter);
app.use('/api/editor', require('./routes/editor'));

app.use('/api/contributor/blogs', blogRouter);
app.use('/api/contributor', require('./routes/creator'));

// Baseline health check route
app.get('/', (req, res) => {
  res.send('Biocap API is functional. Visit <a href="/api-docs">/api-docs</a> for interactive Swagger documentation.');
});

// Global error handler (must be after all routes)
const errorHandler = require('./middleware/errorHandler');
app.use(errorHandler);

// Start: connect dependencies first, then accept traffic
const PORT = process.env.PORT || 5000;

// Retry the database in the background instead of exiting. The HTTP server is already listening,
// so the proxy gets a clear 503 from the app, and the connection recovers when the database becomes reachable.
const connectWithRetry = async () => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await connectDB();
      return;
    } catch (err) {
      const delayMs = Math.min(attempt * 5000, 60000);
      console.error(`MongoDB connection failed (attempt ${attempt}): ${err.message}. Retrying in ${delayMs / 1000}s`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
};

// Redis is optional and must not hold up startup. Bounded wait, and failures only log.
const connectRedisOnce = async () => {
  if (!process.env.REDIS_URL) {
    console.warn('Redis not configured (REDIS_URL unset): using per-process cache and rate limits');
    return;
  }
  try {
    await Promise.race([
      connectRedis(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 10s')), 10000).unref()),
    ]);
    console.log('🟢 Redis connected (shared cache and rate limits)');
  } catch (err) {
    console.error(`Redis unavailable, using per-process fallbacks: ${err.message}`);
  }
};

const start = async () => {
  // Bind to all interfaces so the container is reachable from the proxy and from the host
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Biocap Server listening on port ${PORT}`);
    console.log(`📑 Swagger Docs available at /api-docs`);
  });

  // Database connection retries in the background; API calls get 503 until it succeeds
  const databaseReady = connectWithRetry();

  // Stop accepting traffic, finish in-flight requests, then close the database and Redis connections
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down`);
    server.close(async () => {
      try {
        await disconnectRedis();
        await mongoose.disconnect();
      } finally {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Limiters are built after the Redis attempt so they use the shared store. Until then, the wrappers
  // pass requests through, and API calls get 503 while the database is down anyway.
  await connectRedisOnce();
  initRateLimiters();

  await databaseReady;
};

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});