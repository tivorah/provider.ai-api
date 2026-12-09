import { buildApp } from "./app.js";

const port = Number(process.env.PORT ?? 4000);
const host = process.env.HOST ?? "127.0.0.1";

const app = buildApp();
// A promise nobody caught, or a throw outside a request, is logged as an error (and so reaches the alert email).
process.on("unhandledRejection", (reason) => { app.log.error({ err: reason instanceof Error ? { type: reason.name, message: reason.message, stack: reason.stack } : { message: String(reason).slice(0, 300) } }, "unhandled promise rejection"); });
process.on("uncaughtException", (error) => { app.log.fatal({ err: { type: error.name, message: error.message, stack: error.stack } }, "uncaught exception"); });

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
