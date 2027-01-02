import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { boundedFetch, failureText } from "../src/request.mjs";
import { BASE_NETWORK, BASE_USDC, PAY_TO } from "../src/pay-guard.mjs";

// Everything stays on 127.0.0.1, with a random key that holds nothing.
let origin;
let paid = [];
const server = createServer((req, res) => {
  const signed = Boolean(req.headers["payment-signature"]);
  const id = new URL(req.url, "http://x").pathname.split("/").pop();
  if (signed) paid.push(id);
  if (id === "hang") return;
  res.setHeader("content-type", "application/json");
  if (id === "stall") return void res.write('{"data":');
  if (id === "catalog") return void res.end('{"services":[]}');
  if (signed && id === "moved") {
    res.writeHead(302, { location: `${origin}/api/x402/elsewhere` });
  } else if (!signed && id !== "elsewhere") {
    const accepts = [{ scheme: "exact", network: BASE_NETWORK, asset: BASE_USDC, payTo: PAY_TO, amount: id === "moved" ? "10000" : "5000000", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    const challenge = { x402Version: 2, resource: { url: `${origin}${req.url}`, description: "", mimeType: "application/json" }, accepts };
    res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") });
  }
  res.end('{"data":{"ok":true}}');
});

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

describe("time limit", () => {
  for (const id of ["hang", "stall"]) {
    it(`ends a call when the server ${id === "hang" ? "never answers" : "stops half way"}`, async () => {
      const call = boundedFetch(`${origin}/${id}`, {}, 200).then((r) => r.text());
      await assert.rejects(call, { name: "TimeoutError" });
    });
  }

  it("warns about a possible charge, except in free mode", () => {
    const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    assert.doesNotMatch(failureText(err, "free"), /charged/);
    assert.match(failureText(err, "wallet"), /may already have been charged/);
    assert.match(failureText(err, "credits"), /may already have been charged/);
  });
});

describe("wallet mode", () => {
  async function call(service, env = {}) {
    paid = [];
    const client = new Client({ name: "test", version: "1" });
    const wallet = { AGENT_PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`, X402_CREDIT_TOKEN: "" };
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["src/index.mjs"],
        stderr: "ignore",
        env: { ...process.env, X402_BAZAAR_CATALOG: `${origin}/catalog`, X402_PAY_ORIGIN: origin, X402_MAX_PRICE_USD: "", ...wallet, ...env },
      }),
    );
    try {
      const res = await client.callTool({ name: "call_x402_service", arguments: { service } });
      return { isError: Boolean(res.isError), text: res.content[0].text };
    } finally {
      await client.close();
    }
  }

  it("signs nothing above the default cap and says why", async () => {
    const res = await call("buy-credits");
    assert.equal(res.isError, true);
    assert.match(res.text, /Nothing was paid.*up to \$1 per call.*X402_MAX_PRICE_USD/);
    assert.deepEqual(paid, []);
  });

  it("pays a $5 pack once X402_MAX_PRICE_USD allows it", async () => {
    const res = await call("buy-credits", { X402_MAX_PRICE_USD: "5" });
    assert.equal(res.isError, false, res.text);
    assert.deepEqual(paid, ["buy-credits"]);
  });

  it("does not carry a signed payment over a redirect", async () => {
    const res = await call("moved");
    assert.equal(res.isError, true);
    assert.deepEqual(paid, ["moved"]);
  });
});
