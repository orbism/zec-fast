import type { FastifyInstance } from 'fastify';
import { characterRoutes } from './character';
import { leaderboardRoutes } from './leaderboard';
import { configRoutes } from './config';
import { authRoutes } from './auth';
import { userRoutes } from './user';

export function registerRoutes(server: FastifyInstance) {
  server.register(configRoutes, { prefix: '/api/config' });
  server.register(characterRoutes, { prefix: '/api/character' });
  server.register(leaderboardRoutes, { prefix: '/api/leaderboard' });
  server.register(authRoutes, { prefix: '/api/auth' });
  server.register(userRoutes, { prefix: '/api/user' });
}
