import { q, one } from "../db/client.ts";

export type Tier = { code: string; label: string; aliases?: string[] };

export type Business = {
  id: number;
  slug: string;
  name: string;
  currency: string;
  locale: string;
  tiers: Tier[];
  rules: string[];
};

export type ProductPrice = { tier: string; amount: number; since: string };

export type CatalogProduct = {
  id: number;
  sku: string;
  name: string;
  category: string;
  unit: string;
  active: boolean;
  prices: ProductPrice[];
  discount: { minQty: number; amount: number } | null;
  updatedAt: string | null;
};

const PRODUCT_SELECT = /* sql */ `
  select p.id, p.sku, p.name, p.category, p.unit, p.active,
         coalesce((
           select json_agg(json_build_object(
                    'tier', pr.tier, 'amount', pr.amount, 'since', pr.valid_from))
           from prices pr
           where pr.product_id = p.id and pr.valid_to is null
         ), '[]'::json) as prices,
         (
           select json_build_object('minQty', vd.min_qty, 'amount', vd.discount_amount)
           from volume_discounts vd where vd.product_id = p.id
         ) as discount,
         (
           select max(pr.valid_from) from prices pr
           where pr.product_id = p.id and pr.valid_to is null
         ) as "updatedAt"
  from products p
`;

export async function getBusiness(slug: string): Promise<Business | undefined> {
  return one<Business>(
    `select id, slug, name, currency, locale, tiers, rules
       from businesses where slug = $1`,
    [slug],
  );
}

export async function listBusinesses(): Promise<Pick<Business, "slug" | "name" | "currency">[]> {
  return q(`select slug, name, currency from businesses order by name`);
}

/** Ordena los precios según el orden de tiers que declara el negocio. */
function sortPrices(products: CatalogProduct[], tiers: Tier[]): CatalogProduct[] {
  const rank = new Map(tiers.map((t, i) => [t.code, i]));
  for (const p of products) {
    p.prices.sort((a, b) => (rank.get(a.tier) ?? 99) - (rank.get(b.tier) ?? 99));
  }
  return products;
}

export async function listCatalog(
  business: Business,
  opts: { includeInactive?: boolean } = {},
): Promise<CatalogProduct[]> {
  const rows = await q<CatalogProduct>(
    `${PRODUCT_SELECT}
      where p.business_id = $1 ${opts.includeInactive ? "" : "and p.active"}
      order by p.sort_order, p.name`,
    [business.id],
  );
  return sortPrices(rows, business.tiers);
}

/**
 * Búsqueda difusa e insensible a acentos ("higado" -> "Hígado").
 * Trigram para el ranking + LIKE como red para substrings cortos.
 */
export async function searchProducts(
  business: Business,
  query: string,
  opts: { includeInactive?: boolean; limit?: number } = {},
): Promise<CatalogProduct[]> {
  const rows = await q<CatalogProduct>(
    `${PRODUCT_SELECT}
      where p.business_id = $1
        ${opts.includeInactive ? "" : "and p.active"}
        and (fold(p.name) % fold($2) or fold(p.name) like '%' || fold($2) || '%')
      order by similarity(fold(p.name), fold($2)) desc, p.sort_order
      limit $3`,
    [business.id, query, opts.limit ?? 8],
  );
  return sortPrices(rows, business.tiers);
}

export type PriceHistoryRow = {
  tier: string;
  amount: number;
  validFrom: string;
  validTo: string | null;
  actor: string;
};

export async function priceHistory(
  productId: number,
  opts: { tier?: string; limit?: number } = {},
): Promise<PriceHistoryRow[]> {
  return q<PriceHistoryRow>(
    `select tier, amount, valid_from as "validFrom", valid_to as "validTo", actor
       from prices
      where product_id = $1 and ($2::text is null or tier = $2)
      order by valid_from desc
      limit $3`,
    [productId, opts.tier ?? null, opts.limit ?? 10],
  );
}

/** Un producto del catálogo por id, acotado al negocio (evita fugas entre negocios). */
export async function getProduct(
  business: Business,
  id: number,
): Promise<CatalogProduct | undefined> {
  const rows = await q<CatalogProduct>(`${PRODUCT_SELECT} where p.id = $1 and p.business_id = $2`, [
    id,
    business.id,
  ]);
  return sortPrices(rows, business.tiers)[0];
}

/** Busca por SKU exacto dentro del negocio. Para detectar duplicados al crear. */
export async function findBySku(
  business: Business,
  sku: string,
): Promise<Pick<CatalogProduct, "id" | "name" | "sku"> | undefined> {
  return one(`select id, name, sku from products where business_id = $1 and sku = $2`, [
    business.id,
    sku,
  ]);
}
