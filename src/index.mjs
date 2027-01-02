#!/usr/bin/env node
/**
 * x402-bazaar-mcp
 *
 * An MCP (Model Context Protocol) stdio server that auto-discovers every paid
 * endpoint in the x402 Bazaar catalog and registers each one as an MCP tool.
 *
 * THREE payment modes, in precedence order — the server works with ZERO config
 * (free tier) so an agent can try it instantly, then unlocks paid calls with a
 * prepaid credit token (no wallet, no signing) or a wallet key:
 *
 *   1. X402_CREDIT_TOKEN  – a prepaid credit token (ck_…) from the buy-credits
 *                           service. Sent as the `x-credit-token` header; each
 *                           call debits your balance. No private key, no signing.
 *   2. AGENT_PRIVATE_KEY  – hex private key of a Base wallet holding USDC. Signs
 *                           the x402 payment locally (never sent anywhere).
 *   3. (neither)          – FREE tier: one free full call/day per service, then a
 *                           preview. Zero config — great for trying the tools.
 *
 * Optional env:
 *   X402_BAZAAR_CATALOG – catalog URL (default: https://402.com.tr/api/catalog)
 */

import { MAX_PRICE_USD, payableTarget, payPolicy, PAY_ORIGIN } from "./pay-guard.mjs";
import { boundedFetch, failureText } from "./request.mjs";
import { formatRows, listCatalogServices, serviceId } from "./catalog-list.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
// NOTE: the wallet stack (viem + @x402) is imported LAZILY inside getPayingFetch()
// — free-tier and prepaid-credit callers never load it, so the server boots and
// serves those modes even without the crypto deps present, and startup is lighter.

// Keep in step with package.json and server.json — all three are published and
// a stale one here is what the MCP registry reports.
const VERSION = "0.3.6";

// ---------------------------------------------------------------------------
// 1. Config + payment mode
// ---------------------------------------------------------------------------

const CATALOG_URL =
  process.env.X402_BAZAAR_CATALOG ?? "https://402.com.tr/api/catalog";
// Base Builder Code (ERC-8021) attached to every wallet-mode payment as the
// client code `s`. Public by design — it is written into settlement calldata.
const BUILDER_CODE = "bc_pa0gqlv1";
const CREDIT_TOKEN = (process.env.X402_CREDIT_TOKEN ?? "").trim();
const HAS_WALLET = Boolean(process.env.AGENT_PRIVATE_KEY);
const MODE = CREDIT_TOKEN ? "credits" : HAS_WALLET ? "wallet" : "free";

// Wallet paying-fetch is built lazily — only needed when actually paying with a
// key. The crypto stack is dynamically imported here so free/credit callers never
// load viem/@x402 at all.
let _payingFetch = null;
async function getPayingFetch() {
  if (_payingFetch) return _payingFetch;
  const [
    { x402Client, wrapFetchWithPayment },
    { ExactEvmScheme },
    { BuilderCodeClientExtension },
    { privateKeyToAccount },
  ] = await Promise.all([
    import("@x402/fetch"),
    import("@x402/evm/exact/client"),
    import("@x402/extensions/builder-code"),
    import("viem/accounts"),
  ]);
  const rawKey = process.env.AGENT_PRIVATE_KEY;
  const privateKey = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
  const account = privateKeyToAccount(privateKey);
  const client = new x402Client();
  client.register("eip155:8453", new ExactEvmScheme(account));
  // The seller's Builder Code only reaches settlement calldata when the BUYER
  // echoes the extension: the resource server sends `paymentRequirements` to
  // /settle and route-level extensions never land there, so `paymentPayload`
  // is the sole carrier. Measured on-chain — every settlement from a client
  // without this line carries the facilitator's code and nothing else, so a
  // wallet-mode call through this package used to erase its own attribution.
  client.registerExtension(new BuilderCodeClientExtension(BUILDER_CODE));
  // Only ever pay 402.com.tr's own address, in Base USDC, under the price cap
  // (see pay-guard.mjs). A requirement that fails this is never signed.
  client.registerPolicy(payPolicy);
  // @x402 2.23 added a limit of its own, $1 by default, which refused larger
  // credit packs whatever X402_MAX_PRICE_USD said. Older versions lack the method.
  client.setSpendControls?.({ maxAmountPerPayment: `$${MAX_PRICE_USD}` });
  // Like the credit token, a signed payment never follows a redirect.
  const payFetch = (input, init) => boundedFetch(input, { ...init, redirect: "error" });
  _payingFetch = wrapFetchWithPayment(payFetch, client);
  return _payingFetch;
}

const log = (m) => process.stderr.write(`[x402-bazaar-mcp] ${m}\n`);

/**
 * Mode-aware fetch. Credits → add the header and use a plain fetch (no signing).
 * Wallet → the x402 paying fetch (auto-handles 402 → pay → retry). Free → plain
 * fetch (the server serves a free daily call / preview, or 402s for paid-only).
 */
async function payAwareFetch(target, opts = {}) {
  if (CREDIT_TOKEN) {
    // The credit token is a bearer secret: send it only to PAY_ORIGIN, and never
    // follow a redirect with it attached.
    if (!payableTarget(target)) {
      log(`not sending the credit token to ${String(target)} — it only goes to ${PAY_ORIGIN}`);
      return boundedFetch(target, opts);
    }
    return boundedFetch(target, {
      ...opts,
      redirect: "error",
      headers: { ...(opts.headers ?? {}), "x-credit-token": CREDIT_TOKEN },
    });
  }
  if (HAS_WALLET) {
    // A catalog entry pointing at another host is called unpaid: the wallet
    // signs nothing for origins other than PAY_ORIGIN.
    if (!payableTarget(target)) {
      log(`not paying ${String(target)} — wallet mode only pays ${PAY_ORIGIN}`);
      return boundedFetch(target, opts);
    }
    const pay = await getPayingFetch();
    return pay(target, opts);
  }
  // Free mode: the trial call has to be asked for. A bare request now answers
  // with the payment challenge instead, so that the discovery index can read
  // what each endpoint sells — endpoints that answered 200 to an unpaid GET were
  // never catalogued at all.
  return boundedFetch(target, {
    ...opts,
    headers: { ...(opts.headers ?? {}), "x-402-free": "1" },
  });
}

// ---------------------------------------------------------------------------
// 2. Create the MCP server
// ---------------------------------------------------------------------------

const server = new McpServer({ name: "x402-bazaar", version: VERSION });

// ---------------------------------------------------------------------------
// 3. Tool registration (typed inputs, mode-aware payment, pretty JSON output)
// ---------------------------------------------------------------------------

const registeredNames = new Set();

// What every tool returns. Declared loosely and with nothing required, because
// the inner `data` differs per service and claiming a field we do not always
// return would be worse than saying "an object" — an error path genuinely has
// no `data`, and promising one would make the schema a lie rather than a
// contract. Declaring this at all is what lets a client (and a registry's
// quality scorer) know the shape without spending a call to learn it.
const OUTPUT_SHAPE = {
  service: z.string().optional().describe("The service id that answered."),
  data: z
    .object({})
    .passthrough()
    .optional()
    .describe("The result payload. Shape is service-specific; every field is documented in the tool description."),
  checkedAt: z.string().optional().describe("ISO-8601 timestamp of when the underlying reads were taken."),
};

function registerService(service) {
  // MCP tool names must use underscores (not dashes).
  const toolName = (service.id ?? service.name ?? "unknown").replace(/-/g, "_");
  if (registeredNames.has(toolName)) return false; // already registered
  registeredNames.add(toolName);

  // Build a typed zod schema per input key from the catalog's { type, required,
  // description }. Use coercion so an agent can pass strings for number/boolean.
  const inputShape = {};
  const inputDef = service.input ?? {};
  for (const key of Object.keys(inputDef)) {
    const def = inputDef[key] ?? {};
    const t = typeof def === "object" ? def.type : null;
    const desc = (typeof def === "object" ? def.description : def) ?? key;
    let base;
    if (t === "number" || t === "integer") base = z.coerce.number();
    else if (t === "boolean") base = z.coerce.boolean();
    else base = z.string();
    base = base.describe(typeof desc === "string" ? desc : key);
    inputShape[key] = def && def.required ? base : base.optional();
  }

  const description =
    service.description ??
    `Call the ${service.name ?? service.id} endpoint (paid via x402 on Base).`;
  const method = (service.method ?? "GET").toUpperCase();

  // Nearly every endpoint is a read: it answers from live chain or third-party
  // data and changes nothing on the caller's behalf. `buy-credits` is the one
  // exception — its whole purpose is to take a USDC payment and mint a token.
  // Telling an agent that call is read-only and idempotent would invite it to
  // retry a failed-looking request and pay twice, so it is annotated honestly.
  const mutates = (service.id ?? "") === "buy-credits";

  // registerTool (not the deprecated 4-arg `server.tool`) is the only form that
  // carries outputSchema and annotations — the two things a registry scanner
  // reads and, until now, found missing on this server.
  server.registerTool(
    toolName,
    {
      title: service.name ?? toolName,
      description,
      inputSchema: inputShape,
      // passthrough at the root: answers also carry builderCode, receipt,
      // paidVia, preview and unlock, and a strict root made clients that
      // validate structuredContent reject every successful call (#7).
      outputSchema: z.object(OUTPUT_SHAPE).passthrough(),
      annotations: {
        title: service.name ?? toolName,
        readOnlyHint: !mutates,
        destructiveHint: false,
        idempotentHint: !mutates,
        // Almost every answer comes from live chain or third-party data, not
        // from a closed table.
        openWorldHint: true,
      },
    },
    async (args) => {
    let response;
    let text;
    try {
      let target = service.endpoint;
      let opts = {};
      if (method === "GET") {
        const url = new URL(service.endpoint);
        for (const [k, v] of Object.entries(args)) {
          if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
        }
        target = url.toString();
      } else {
        opts = {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(args),
        };
      }
      response = await payAwareFetch(target, opts);
      text = await response.text();
    } catch (err) {
      return {
        content: [{ type: "text", text: `[x402-bazaar-mcp] Request failed: ${failureText(err, MODE)}` }],
        isError: true,
      };
    }

    // Pretty-print JSON so the LLM gets a readable, structured result, and keep
    // the parsed object — declaring an outputSchema obliges every non-error
    // result to carry structuredContent, and the SDK throws without it.
    const ct = response.headers.get("content-type") ?? "";
    let structured = null;
    if (ct.includes("application/json")) {
      try {
        const parsed = JSON.parse(text);
        text = JSON.stringify(parsed, null, 2);
        // structuredContent must be an object; an array or scalar body would
        // fail the schema, so it travels as text only.
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) structured = parsed;
      } catch {
        /* leave as-is */
      }
    }

    // A 402 in free/credits mode is expected sometimes (quota used, paid-only
    // service, or empty balance). Turn it into an actionable hint instead of a
    // bare error so the agent/operator knows exactly how to unlock the call.
    if (response.status === 402) {
      const hint =
        MODE === "credits"
          ? "Prepaid credits exhausted or invalid — top up with the buy_credits tool, or set a funded X402_CREDIT_TOKEN. No USDC on Base? Buy the credit token with USDC, USDT or NEAR on NEAR via NEAR Intents at https://402.com.tr/credits."
          : MODE === "wallet"
            ? "Wallet could not settle the payment — check the AGENT_PRIVATE_KEY wallet's USDC balance on Base."
            : "This call needs payment (free daily quota used, or a paid-only service). Set X402_CREDIT_TOKEN (recommended — buy once, no wallet) or AGENT_PRIVATE_KEY. No USDC on Base? Buy the credit token with USDC, USDT or NEAR on NEAR via NEAR Intents at https://402.com.tr/credits.";
      text = `${text}\n\n[x402-bazaar-mcp] 402 Payment Required — ${hint}`;
    }

      // A 200 that did not parse as a JSON object cannot satisfy the declared
      // output schema. Say so rather than inventing a wrapper around it: the
      // gateway always answers JSON, so this means something upstream is wrong.
      if (response.ok && !structured) {
        return {
          content: [
            {
              type: "text",
              text: `${text}\n\n[x402-bazaar-mcp] Upstream returned ${response.status} with a non-JSON body, so no structured result is available.`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text }],
        ...(structured ? { structuredContent: structured } : {}),
        isError: !response.ok,
      };
    },
  );

  return true;
}

// ---------------------------------------------------------------------------
// 3b. Static tools — ALWAYS present, before and independent of the catalog.
//
// Every per-service tool above is registered only after the catalog loads over
// the network. A registry scanner that samples tools/list the instant we connect
// — or whose sandbox can't reach the catalog at all — therefore saw ZERO tools
// and listed the server as empty (mcprush did exactly this). These two guarantee
// a real, useful surface immediately, and let an agent drive the whole catalog
// through one call even before the dynamic tools arrive.
// ---------------------------------------------------------------------------

const X402_ORIGIN = (() => {
  try { return new URL(CATALOG_URL).origin; } catch { return "https://402.com.tr"; }
})();

function registerStaticTools() {
  server.registerTool(
    "list_x402_services",
    {
      title: "List x402 Bazaar services",
      description:
        "List every service in the x402 Bazaar catalog (id, name, price, category, tagline, inputs). Call this first to discover what is available, then call a service by its own tool or via call_x402_service. Free, no payment.",
      inputSchema: {
        query: z.string().optional().describe("Words to look for in the id, name and tagline; every word must appear. Case-insensitive, e.g. \"rug check\"."),
        category: z.string().optional().describe("Filter by category (e.g. Onchain, Markets, AI)."),
      },
      annotations: { title: "List x402 Bazaar services", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, category } = {}) => {
      try {
        const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(10000) });
        // An error answer is not an empty catalog: say so instead of "count: 0".
        if (!res.ok) throw new Error(`catalog answered HTTP ${res.status}`);
        const cat = await res.json();
        let services = cat.services ?? cat ?? [];
        if (!Array.isArray(services)) services = [];
        const rows = listCatalogServices(services, { query, category });
        return { content: [{ type: "text", text: formatRows(rows) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[x402-bazaar-mcp] Could not load catalog: ${err?.message ?? err}` }], isError: true };
      }
    },
  );
  registeredNames.add("list_x402_services");

  server.registerTool(
    "call_x402_service",
    {
      title: "Call any x402 Bazaar service",
      description:
        "Call any x402 Bazaar service by id with its parameters. Pays via the configured mode (free daily call / prepaid credit token / wallet). Use list_x402_services to see ids and inputs. Example: service=\"token-risk\", params={ \"address\": \"0x…\" }.",
      inputSchema: {
        service: z.string().describe("The service id, e.g. \"token-risk\" or \"price-impact\"."),
        params: z.object({}).passthrough().optional().describe("The service's input parameters as an object."),
      },
      annotations: { title: "Call any x402 Bazaar service", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ service, params } = {}) => {
      const id = serviceId(service);
      if (!id) return { content: [{ type: "text", text: "[x402-bazaar-mcp] Provide a service id (see list_x402_services)." }], isError: true };
      try {
        const url = new URL(`/api/x402/${id}`, X402_ORIGIN);
        for (const [k, v] of Object.entries(params ?? {})) {
          if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
        }
        const response = await payAwareFetch(url.toString());
        let text = await response.text();
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* leave as-is */ }
        if (response.status === 402) {
          text += "\n\n[x402-bazaar-mcp] 402 Payment Required — set X402_CREDIT_TOKEN or AGENT_PRIVATE_KEY (buy credits with USDC/USDT/NEAR at https://402.com.tr/credits).";
        }
        return { content: [{ type: "text", text }], isError: !response.ok };
      } catch (err) {
        return { content: [{ type: "text", text: `[x402-bazaar-mcp] Request failed: ${failureText(err, MODE)}` }], isError: true };
      }
    },
  );
  registeredNames.add("call_x402_service");
}

// Register the static tools NOW, so tools/list is never empty.
registerStaticTools();

// ---------------------------------------------------------------------------
// 4. Load the catalog (non-fatal) + register tools. Refresh hourly so newly
//    listed services show up without restarting the server.
// ---------------------------------------------------------------------------

async function loadCatalog() {
  let services = [];
  try {
    const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const catalog = await res.json();
      services = catalog.services ?? catalog ?? [];
    } else {
      log(`WARN: catalog HTTP ${res.status}`);
    }
  } catch (err) {
    log(`WARN: catalog fetch failed: ${err.message}`);
  }
  if (!Array.isArray(services)) services = [];

  let added = 0;
  for (const service of services) {
    if (registerService(service)) added++;
  }
  return { total: services.length, added };
}

// Kick the catalog load off immediately and give it a few seconds to populate the
// tool list BEFORE we connect — so a client/registry scanner sees the full list.
// But never let a slow or blocked catalog delay (or fail) the MCP `initialize`
// handshake: some registry scanners (e.g. Smithery) abort init if it stalls. If
// the fetch is still running when we connect, it finishes in the background and
// the SDK emits tools/list_changed.
const catalogReady = loadCatalog()
  .then(({ total, added }) =>
    log(
      `v${VERSION} — mode: ${MODE} — ${added} tool(s) registered (catalog: ${total}).` +
        (MODE === "free" ? " Free tier active; set X402_CREDIT_TOKEN or AGENT_PRIVATE_KEY for paid calls." : ""),
    ),
  )
  .catch((err) => log(`Catalog load failed (server still starts): ${err.message}`));
await Promise.race([catalogReady, new Promise((r) => setTimeout(r, 4000))]);

// ---------------------------------------------------------------------------
// 5. Connect via stdio transport (standard MCP pattern)
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
log(`Server connected — ${registeredNames.size} tool(s) so far.`);

// Hourly refresh — registers any newly listed services (idempotent via the
// registeredNames set; the SDK emits tools/list_changed for new tools).
setInterval(() => {
  loadCatalog()
    .then(({ added }) => added && log(`Catalog refresh: +${added} new tool(s).`))
    .catch((err) => log(`Catalog refresh failed: ${err.message}`));
}, 60 * 60 * 1000).unref?.();
