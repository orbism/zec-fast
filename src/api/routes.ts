import type { FastifyInstance } from 'fastify';
import { configRoutes } from './config';
import { authRoutes } from './auth';
import { userRoutes } from './user';
import { bbsRoutes } from './bbs';
import { rpgRoutes } from './rpg';
import { contestRoutes } from './contest';
import { guestRoutes } from './guest';

export function registerRoutes(server: FastifyInstance) {
  server.register(configRoutes, { prefix: '/api/config' });
  server.register(authRoutes, { prefix: '/api/auth' });
  server.register(userRoutes, { prefix: '/api/user' });
  server.register(bbsRoutes, { prefix: '/api/bbs' });
  server.register(rpgRoutes, { prefix: '/api/rpg' });
  server.register(contestRoutes, { prefix: '/api/contest' });
  server.register(guestRoutes, { prefix: '/api/guest' });
  // NOTE: legacy characterRoutes/leaderboardRoutes (passphrase-based Character
  // identity) are retired — the RPG tournament is keyed to verified Users via
  // /api/rpg. Files remain on disk; tables untouched.
}
