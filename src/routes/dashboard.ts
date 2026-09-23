import type { FastifyPluginAsync } from "fastify";

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  app.get("/dashboard", async (request) => ({
    data: {
      greeting: `Welcome back, ${request.principal!.firstName}`,
      summary: "Your operational overview is not connected yet.",
      // Operational aggregates are not implemented yet. Never present the
      // design fixtures as live tenant data; demo data lives in the mock API.
      widgets: [],
      roster: [],
      attention: [],
    },
  }));
};
