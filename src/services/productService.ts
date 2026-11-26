import {
  isAdmin, isCompany, isSupplier,
  assertOwnsRecord,
  resolveSupplierScope,
  type SessionLike,
} from "../authz/permissions.js";
import { accessDenied, validationError } from "../lib/errors.js";
import { config } from "../config.js";
import { toCatalogImageUrl } from "../lib/mediaUrl.js";
import { centsToRands, randsToCents, sellingCentsFromCost } from "../lib/money.js";
import type { ProductDto } from "../serializers/dto.js";
import { writeAudit } from "../repositories/auditRepo.js";
import {
  findProductOwner,
  listProductsFromWp,
  listProductMedia,
  softDeleteProductOwner,
  upsertProductOwner,
} from "../repositories/productRepo.js";
import { findSupplierById } from "../repositories/supplierRepo.js";
import { createWcProduct, deleteWcProduct, listWcCategories, createWcCategory, updateWcProduct } from "../clients/woocommerce.js";
import { ensureWcCategories } from "../clients/woocommerce.js";
import { uploadImageBuffer } from "./mediaService.js";
import { execute, query } from "../db/pool.js";
import type { RowDataPacket } from "mysql2";
import type { FastifyBaseLogger } from "fastify";

const DEFAULT_PRODUCT_CATEGORIES = ["Fitness Meals", "Supplements"] as const;

/** Seed the app's curated catalogue categories without modifying existing ones. */
export async function seedDefaultProductCategories(log: FastifyBaseLogger): Promise<void> {
  try {
    const created = await ensureWcCategories(DEFAULT_PRODUCT_CATEGORIES);
    if (created.length) log.info({ categories: created }, "Seeded product categories");
  } catch (error) {
    // The catalogue remains usable if WordPress/WooCommerce is temporarily
    // unavailable; a later restart will safely retry the seed.
    log.warn({ err: error }, "Could not seed product categories; will retry on next startup");
  }
}

function mapProduct(row: {
  id: number;
  supplier_id: string;
  name: string;
  category: string;
  price_cents: number;
  cost_cents: number;
  markup_percent: number;
  stock: number;
  description: string;
  image: string;
  active: number;
  unit: string;
  in_stock?: number;
  has_options?: number;
}): ProductDto {
  const costCents = Number(row.cost_cents) || 0;
  const priceCents = Number(row.price_cents) || 0;
  const markupPercent = Number(row.markup_percent) || 0;
  return {
    id: String(row.id),
    supplierId: row.supplier_id,
    name: row.name,
    category: row.category || "",
    costPrice: centsToRands(costCents),
    price: centsToRands(priceCents),
    markupPercent,
    stock: Number(row.stock) || 0,
    unit: row.unit || "",
    description: stripHtml(row.description || ""),
    image: toCatalogImageUrl(row.image),
    active: Boolean(row.active),
    inStock: row.in_stock !== 0,
    hasOptions: Boolean(row.has_options),
    permalink: `${config.WP_BASE_URL}/?post_type=product&p=${row.id}`,
  };
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

export type ProductPhoto = {id?:number;src?:string};
export async function validatedProductPhotos(photos: ProductPhoto[]) {
  if (!Array.isArray(photos) || photos.length>5) throw validationError("A product can have a maximum of 5 photos.");
  const ids=photos.filter(photo=>photo.id).map(photo=>Number(photo.id));
  const known=await listProductMedia(ids);
  return photos.map(photo=>{
    if(photo.id){if(!Number.isSafeInteger(photo.id)||!known.some(media=>Number(media.id)===photo.id))throw validationError("Choose a valid product photo.");return {id:photo.id};}
    try {const url=new URL(String(photo.src||""));if(url.origin!==new URL(config.WP_BASE_URL).origin||!url.pathname.startsWith("/wp-content/uploads/"))throw new Error();return {src:url.toString()};}
    catch {throw validationError("Choose a photo uploaded to ICE UNDERWATER.");}
  });
}
async function withProductPhotos(rows: Awaited<ReturnType<typeof listProductsFromWp>>) {
  const idsFor=(row:typeof rows[number])=>[...new Set([Number(row.thumbnail_id),...String(row.gallery_ids||"").split(",").map(Number)].filter(id=>Number.isSafeInteger(id)&&id>0))];
  const media=await listProductMedia(rows.flatMap(row=>idsFor(row).slice(0,5)));
  return rows.map(row=>{const product=mapProduct(row);const photos=idsFor(row).map(id=>media.find(photo=>Number(photo.id)===id)).filter((photo):photo is {id:number;src:string}=>Boolean(photo));
    if(product.image&&!photos.some(photo=>photo.src===product.image))photos.unshift({id:Number(row.thumbnail_id)||0,src:product.image});
    return {...product,images:photos.slice(0,5),image:photos[0]?.src||product.image};
  });
}
export async function listProductCategoriesFor(session: SessionLike) {
  resolveSupplierScope(session);
  return (await listWcCategories()).map(({id,name})=>({id:String(id),name}));
}
export async function createProductCategoryFor(session: SessionLike, name: string) {
  resolveSupplierScope(session);
  const clean=String(name||"").trim();if(!clean||clean.length>100)throw validationError("Enter a category name of up to 100 characters.");
  const find=async()=> (await listWcCategories()).find(row=>row.name.trim().toLowerCase()===clean.toLowerCase());
  const existing=await find();if(existing)return {id:String(existing.id),name:existing.name};
  let created;
  try{created=await createWcCategory(clean);}catch(error){if(/already exists/i.test((error as Error).message)){const match=await find();if(match)return {id:String(match.id),name:match.name};}throw error;}
  return {id:String(created.id),name:created.name};
}
export async function uploadProductPhotoFor(session:SessionLike,buffer:Buffer,filename:string,supplierId?:string) {
  resolveSupplierScope(session,supplierId);
  const photo=await uploadImageBuffer(buffer,filename);return {id:photo.mediaId,src:photo.url};
}

async function markupForSupplier(supplierId: string): Promise<number> {
  const supplier = await findSupplierById(supplierId);
  return Number(supplier?.markup_percent) || 0;
}

function resolveCostCents(data: { costPrice?: number; price?: number }): number {
  const raw = data.costPrice != null ? data.costPrice : data.price;
  if (raw == null || !Number.isFinite(Number(raw))) {
    throw validationError("Your stock price (ZAR) is required.");
  }
  const cents = randsToCents(Number(raw));
  if (cents < 0) throw validationError("Price cannot be negative.");
  return cents;
}

async function resolveCategoryId(raw: string): Promise<number | undefined> {
  const alias = raw.trim();
  const cats = await listWcCategories();
  const fallback =
    cats.find((c) => c.name.toLowerCase() === "uncategorized") ||
    cats.find((c) => c.name.toLowerCase() === "ice bags") ||
    cats[0];

  if (!alias) return fallback?.id;

  const normalized = alias.toLowerCase();
  const mapped = await query<(RowDataPacket & { wc_term_id: number | null; approved: number })[]>(
    `SELECT wc_term_id, approved FROM iuw_category_map WHERE alias_normalized = :n LIMIT 1`,
    { n: normalized },
  );
  if (mapped[0]?.approved && mapped[0].wc_term_id) return mapped[0].wc_term_id;

  const exact = cats.find((c) => c.name.toLowerCase() === normalized);
  if (exact) {
    await execute(
      `INSERT INTO iuw_category_map (alias, alias_normalized, wc_term_id, approved)
       VALUES (:alias, :normalized, :termId, 1)
       ON DUPLICATE KEY UPDATE wc_term_id = VALUES(wc_term_id), approved = 1`,
      { alias, normalized, termId: exact.id },
    );
    return exact.id;
  }

  const pending =
    cats.find((c) => c.name.toLowerCase() === "pending category") ||
    cats.find((c) => c.name === "Uncategorized") ||
    fallback;
  await execute(
    `INSERT INTO iuw_category_map (alias, alias_normalized, wc_term_id, approved)
     VALUES (:alias, :normalized, :termId, 0)
     ON DUPLICATE KEY UPDATE alias = VALUES(alias)`,
    { alias, normalized, termId: pending?.id ?? null },
  );
  return pending?.id;
}

function catalogueTier(session: SessionLike): "company" | "supplier" | undefined {
  if (isAdmin(session)) return undefined;
  if (isSupplier(session)) throw accessDenied("Suppliers manage their own products in the business console.");
  if (isCompany(session)) {
    if (session?.businessStatus !== "active") throw accessDenied("Your company must be approved before browsing suppliers.");
    return "supplier";
  }
  return undefined;
}
export async function listPublicProducts(session: SessionLike = null) {
  const rows = await listProductsFromWp({ publicOnly: true, businessType: catalogueTier(session) });
  return (await withProductPhotos(rows)).map(({costPrice,markupPercent,...product})=>product);
}

export async function getPublicProduct(id: string, session: SessionLike = null) {
  const rows = await listProductsFromWp({ publicOnly: true, productId: Number(id), businessType: catalogueTier(session) });
  if (!rows[0]) return null;
  const { costPrice, markupPercent, ...product } = (await withProductPhotos(rows))[0]!;
  return product;
}

export async function listCatalogueCategories(session: SessionLike = null) {
  const products = await listPublicProducts(session);
  const categories = new Map<string, { id: string; name: string; image: string; count: number }>();
  for (const product of products) {
    const name = product.category;
    if (!name || name === "Uncategorized") continue;
    const category = categories.get(name) || { id: name, name, image: product.image, count: 0 };
    category.count++; categories.set(name, category);
  }
  return [...categories.values()];
}

export async function listManagedProducts(session: SessionLike, supplierId?: string) {
  const scope = resolveSupplierScope(session, supplierId);
  const rows = await listProductsFromWp({ supplierId: scope });
  return withProductPhotos(rows);
}

/** Recompute Woo selling prices for every product owned by a supplier (after markup change). */
export async function repriceSupplierProducts(supplierId: string): Promise<number> {
  const markupPercent = await markupForSupplier(supplierId);
  const rows = await listProductsFromWp({ supplierId });
  let updated = 0;
  for (const row of rows) {
    const costCents = Number(row.cost_cents) || Number(row.price_cents) || 0;
    const sellCents = sellingCentsFromCost(costCents, markupPercent);
    await updateWcProduct(row.id, {
      regular_price: (sellCents / 100).toFixed(2),
      meta_data: [
        { key: "_iuw_cost_cents", value: String(costCents) },
        { key: "_iuw_supplier_id", value: supplierId },
      ],
    });
    updated += 1;
  }
  return updated;
}

export async function createProductFor(
  session: SessionLike,
  supplierId: string | undefined,
  data: {
    name: string;
    category?: string;
    /** Preferred: supplier cost / loaded price. */
    costPrice?: number;
    /** Back-compat: treated as cost when costPrice omitted. */
    price?: number;
    stock?: number;
    unit?: string;
    images?: ProductPhoto[];
    description?: string;
    active?: boolean;
  },
  ip?: string,
) {
  const scope = resolveSupplierScope(session, supplierId);
  if (!scope) throw accessDenied("Choose which supplier this product belongs to.");
  if (!data.name?.trim()) throw validationError("Product name is required.");

  const categoryId = await resolveCategoryId(data.category || "");
  const costCents = resolveCostCents(data);
  const markupPercent = await markupForSupplier(scope);
  const sellCents = sellingCentsFromCost(costCents, markupPercent);
  const stockQty = Math.max(0, Number(data.stock) || 0);

  const wc = await createWcProduct({
    name: data.name.trim(),
    regular_price: (sellCents / 100).toFixed(2),
    description: data.description || "",
    short_description: data.description || "",
    stock_quantity: stockQty,
    stock_status: stockQty > 0 ? "instock" : "outofstock",
    catalog_visibility: "visible",
    status: data.active === false ? "draft" : "publish",
    categories: categoryId ? [{ id: categoryId }] : undefined,
    images: data.images !== undefined ? await validatedProductPhotos(data.images) : undefined,
    meta_data: [
      { key: "_iuw_supplier_id", value: scope },
      { key: "_iuw_unit", value: data.unit || "" },
      { key: "_iuw_cost_cents", value: String(costCents) },
    ],
  });
  await upsertProductOwner(wc.id, scope);
  const product = (await listProductsFromWp({ productId: wc.id }))[0];
  const dto = product
    ? (await withProductPhotos([product]))[0]!
    : {
        id: String(wc.id),
        supplierId: scope,
        name: wc.name,
        category: data.category || "",
        costPrice: centsToRands(costCents),
        price: centsToRands(sellCents),
        markupPercent,
        stock: Number(data.stock) || 0,
        unit: data.unit || "",
        description: data.description || "",
        image: "",
        active: data.active !== false,
      };
  await writeAudit({ session, action: "product.create", targetType: "product", targetId: String(wc.id), ip, after: dto });
  return dto;
}

export async function updateProductFor(
  session: SessionLike,
  productId: string,
  changes: Record<string, unknown>,
  ip?: string,
) {
  const owner = await findProductOwner(Number(productId));
  assertOwnsRecord(session, owner ? { supplierId: owner.supplier_id } : null, "product");

  const patch: Parameters<typeof updateWcProduct>[1] = {};
  if (typeof changes.name === "string") patch.name = changes.name;
  if (typeof changes.description === "string") {
    patch.description = changes.description;
    patch.short_description = changes.description;
  }
  if (typeof changes.stock === "number") {
    patch.stock_quantity = changes.stock;
    patch.stock_status = changes.stock > 0 ? "instock" : "outofstock";
  }
  if (typeof changes.active === "boolean") patch.status = changes.active ? "publish" : "draft";
  if (typeof changes.category === "string") {
    const categoryId = await resolveCategoryId(changes.category);
    if (categoryId) patch.categories = [{ id: categoryId }];
  }

  const meta: { key: string; value: string }[] = [];
  if (changes.images !== undefined) {patch.images=await validatedProductPhotos(changes.images as ProductPhoto[]);meta.push({key:"_iuw_image_url",value:""});}
  if (typeof changes.unit === "string") meta.push({ key: "_iuw_unit", value: changes.unit });

  const costRaw =
    typeof changes.costPrice === "number"
      ? changes.costPrice
      : typeof changes.price === "number"
        ? changes.price
        : undefined;
  if (costRaw != null) {
    const costCents = randsToCents(Number(costRaw));
    if (costCents < 0) throw validationError("Price cannot be negative.");
    const markupPercent = await markupForSupplier(owner!.supplier_id);
    const sellCents = sellingCentsFromCost(costCents, markupPercent);
    patch.regular_price = (sellCents / 100).toFixed(2);
    meta.push({ key: "_iuw_cost_cents", value: String(costCents) });
  }
  if (meta.length) patch.meta_data = meta;

  await updateWcProduct(Number(productId), patch);
  const row = (await listProductsFromWp({ productId: Number(productId) }))[0];
  const dto = row ? (await withProductPhotos([row]))[0]! : null;
  await writeAudit({
    session,
    action: "product.update",
    targetType: "product",
    targetId: productId,
    ip,
    after: dto,
  });
  return dto;
}

export async function deleteProductFor(session: SessionLike, productId: string, ip?: string) {
  const owner = await findProductOwner(Number(productId));
  assertOwnsRecord(session, owner ? { supplierId: owner.supplier_id } : null, "product");
  await deleteWcProduct(Number(productId));
  await softDeleteProductOwner(Number(productId));
  await writeAudit({ session, action: "product.delete", targetType: "product", targetId: productId, ip });
  return { id: productId };
}

export async function uploadProductImage(
  session: SessionLike,
  productId: string,
  buffer: Buffer,
  filename: string,
  ip?: string,
) {
  const owner = await findProductOwner(Number(productId));
  assertOwnsRecord(session, owner ? { supplierId: owner.supplier_id } : null, "product");
  const { url, mediaId } = await uploadImageBuffer(buffer, filename);
  await updateWcProduct(Number(productId), {
    images: [{ id: mediaId }],
    meta_data: [
      { key: "_iuw_supplier_id", value: owner!.supplier_id },
      { key: "_iuw_image_url", value: url },
    ],
  });
  const row = (await listProductsFromWp({ productId: Number(productId) }))[0];
  const dto = row ? { ...mapProduct(row), image: toCatalogImageUrl(row.image) || url } : { id: productId, image: url };
  await writeAudit({
    session,
    action: "product.image",
    targetType: "product",
    targetId: productId,
    ip,
    after: dto,
  });
  return dto;
}
