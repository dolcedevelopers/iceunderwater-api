import { startDeliveryWorker } from "./services/deliveryWorker.js";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { ensureLiveSchema } from "./db/ensureSchema.js";
import { seedFirstOwnerIfConfigured } from "./services/seedOwner.js";
import { seedDefaultProductCategories } from "./services/productService.js";

async function main() {
  const repaired = await ensureLiveSchema();
  const app = await buildApp();
  if (repaired.length) {
    app.log.warn({ repaired }, "Repaired and verified schema on the runtime database before starting workers");
  }
  await seedFirstOwnerIfConfigured(app.log);
  await seedDefaultProductCategories(app.log);
  // WordPress can be unavailable while a deployment starts. Retry the
  // idempotent seed so a transient host issue does not need another deploy.
  const categorySeedRetry = setInterval(() => {
    void seedDefaultProductCategories(app.log);
  }, 5 * 60_000);
  categorySeedRetry.unref();
  const stopWorker=startDeliveryWorker(error=>app.log.error({err:error},"Delivery worker failed"));
  app.addHook("onClose",async()=>{clearInterval(categorySeedRetry);stopWorker();});
  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info(`ICE UNDERWATER API listening on ${config.HOST}:${config.PORT}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
