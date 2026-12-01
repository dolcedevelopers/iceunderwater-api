import { startDeliveryWorker } from "./services/deliveryWorker.js";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { ensureLiveSchema } from "./db/ensureSchema.js";
import { seedFirstOwnerIfConfigured } from "./services/seedOwner.js";
import { seedDefaultProductCategories } from "./services/productService.js";

async function main() {
  await ensureLiveSchema();
  const app = await buildApp();
  await seedFirstOwnerIfConfigured(app.log);
  await seedDefaultProductCategories(app.log);
  // WordPress can be unavailable while a deployment starts. Retry the
  // idempotent seed so a transient host issue does not need another deploy.
  const categorySeedRetry = setInterval(() => {
    void seedDefaultProductCategories(app.log);
  }, 5 * 60_000);
  categorySeedRetry.unref();
  // The worker retries its own transient failures; avoid emitting routine logs.
  const stopWorker = startDeliveryWorker(() => undefined);
  app.addHook("onClose",async()=>{clearInterval(categorySeedRetry);stopWorker();});
  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
