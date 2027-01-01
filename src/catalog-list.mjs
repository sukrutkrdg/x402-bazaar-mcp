/**
 * Rows returned by list_x402_services.
 *
 * The public catalog publishes each service's short text as `description` and
 * sends no `tagline`. Reading only `tagline` left the text out of every row, and
 * a query matched only the id and the name. Rows keep the key `tagline`, which
 * is what this tool has always promised.
 */
export function serviceText(service) {
  const text = service?.description ?? service?.tagline;
  return typeof text === "string" ? text : "";
}

/** ["address (required)", "format"]: what to put in call_x402_service params. */
export function serviceInputs(service) {
  return Object.entries(service?.input ?? {}).map(([name, def]) => (def?.required ? `${name} (required)` : name));
}

/** A service id as the site spells it. Tool names use "_", ids use "-". */
export function serviceId(value) {
  return String(value ?? "").trim().replace(/_/g, "-").replace(/[^a-z0-9-]/gi, "");
}

/** Every word of the query has to appear, in any order: "rug check" finds "check … rug". */
export function listCatalogServices(services, { query, category } = {}) {
  const list = Array.isArray(services) ? services : [];
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const c = String(category ?? "").trim().toLowerCase();
  return list
    .filter((s) => !c || String(s.category ?? "").toLowerCase() === c)
    .filter((s) => {
      const text = `${s.id ?? ""} ${s.name ?? ""} ${serviceText(s)}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((s) => ({
      id: s.id,
      name: s.name,
      price: s.price,
      category: s.category,
      tagline: serviceText(s),
      inputs: serviceInputs(s),
    }));
}

/** One row per line: still JSON, and about a third smaller than indented JSON. */
export function formatRows(rows) {
  return `{"count":${rows.length},"services":[${rows.map((r) => `\n${JSON.stringify(r)}`).join(",")}\n]}`;
}
