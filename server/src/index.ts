import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config, PROJECT_ROOT } from './config/env.js';
import { initDatabase } from './db/index.js';
import { startSchedulers } from './jobs/scheduler.js';
import { registerApiRoutes } from './routes/api.js';
import { authGuard } from './utils/auth.js';

async function bootstrap() {
  initDatabase();

  const app = Fastify({
    logger: {
      level: config.logLevel,
    },
  });

  await app.register(cors, { origin: true });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Pixiv Vault API',
        description:
          'Pixiv favorites & artwork archiver with multi-account, encrypted storage backends, HEVC ugoira, and novel markdown support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'API Bearer Key (if enabled during setup or in settings)',
          },
        },
      },
      security: [{ bearerAuth: [] }],
      tags: [
        { name: 'Auth', description: 'Authentication, Web/API keys, and MIAOMC Passport' },
        { name: 'Artworks', description: 'Artwork archive, search, and manual save' },
        { name: 'Media', description: 'Thumbnails and decrypted media streaming' },
        { name: 'Artists', description: 'Followed artists and profile sync' },
        { name: 'Accounts', description: 'Multi-account Pixiv management' },
        { name: 'Storages', description: 'Abstracted storage backends & encryption policy' },
        { name: 'Jobs', description: 'Sync queue, retries, and baseline snapshots' },
        { name: 'Settings', description: 'Retry policy, FFmpeg, and Webhook settings' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  app.addHook('preHandler', authGuard);

  await registerApiRoutes(app);

  // Serve built React SPA if web/dist exists
  const webDist = path.join(PROJECT_ROOT, 'web', 'dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/docs')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  startSchedulers();

  await app.listen({ port: config.port, host: config.host });
  console.log(`Pixiv Vault server listening on http://localhost:${config.port}`);
  console.log(`API Docs available at http://localhost:${config.port}/docs`);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
