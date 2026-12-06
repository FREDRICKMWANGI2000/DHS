import { Router } from "express";
import { asc, eq } from "drizzle-orm";
import { serviceCatalog } from "../db/schema";
import { DbExecutor } from "../services/auth/audit.service";
import { sendError, sendSuccess } from "../utils/api-response";

export function createServiceCatalogRouter(executor: DbExecutor): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    try {
      const services = await executor
        .select({
          id: serviceCatalog.id,
          name: serviceCatalog.name,
          slug: serviceCatalog.slug,
          description: serviceCatalog.description,
          price: serviceCatalog.price,
          currency: serviceCatalog.currency,
          pricingUnit: serviceCatalog.pricingUnit,
        })
        .from(serviceCatalog)
        .where(eq(serviceCatalog.isActive, true))
        .orderBy(asc(serviceCatalog.displayOrder), asc(serviceCatalog.name));

      sendSuccess(res, 200, { services });
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Could not load services.");
    }
  });

  return router;
}
