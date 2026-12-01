import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { WebPushService } from '../notifications/webpush.js';

const SubscribeBodySchema = z.union([
  z.object({
    endpoint: z.string().url(),
    keys: z.object({
      p256dh: z.string().min(1),
      auth: z.string().min(1),
    }),
  }),
  z.object({
    endpoint: z.string().url(),
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
]);

const UnsubscribeBodySchema = z.object({
  endpoint: z.string().url(),
});

export function registerPushRoutes(app: FastifyInstance, webPushService: WebPushService): void {
  app.get('/api/push/vapid-public-key', async () => {
    return {
      enabled: webPushService.isConfigured,
      publicKey: webPushService.getPublicKey(),
    };
  });

  app.post('/api/push/subscribe', async (request, reply) => {
    const parsed = SubscribeBodySchema.parse(request.body);
    const p256dh = 'keys' in parsed ? parsed.keys.p256dh : parsed.p256dh;
    const auth = 'keys' in parsed ? parsed.keys.auth : parsed.auth;

    const subscription = await webPushService.subscribe({
      endpoint: parsed.endpoint,
      p256dh,
      auth,
      userId: request.user?.subject ?? null,
    });

    return reply.code(201).send({ subscription });
  });

  app.delete('/api/push/subscribe', async (request, reply) => {
    const parsed = UnsubscribeBodySchema.parse(request.body);
    await webPushService.unsubscribe(parsed.endpoint);
    return reply.code(204).send();
  });
}
