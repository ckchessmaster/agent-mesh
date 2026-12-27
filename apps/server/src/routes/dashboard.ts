import { DashboardAnalyticsQuerySchema } from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { DashboardService } from '../dashboard/dashboard-service.js';

export interface DashboardRoutesDeps {
  dashboardService: DashboardService;
}

export function registerDashboardRoutes(
  app: FastifyInstance,
  deps: DashboardRoutesDeps,
): void {
  app.get('/api/dashboard/overview', async () => {
    return deps.dashboardService.getOverview();
  });

  app.get('/api/dashboard/analytics', async (request) => {
    const query = DashboardAnalyticsQuerySchema.parse(request.query ?? {});
    return deps.dashboardService.getAnalytics({
      range: query.range,
      projectId: query.projectId,
    });
  });
}
