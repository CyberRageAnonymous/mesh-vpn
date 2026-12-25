import { corsHeaders, jsonHeaders, normalizeWsPath, type Env } from "./config";
import { landingPage } from "./landing";
import { handleVlessWebSocket } from "./proxy";
import { handleSubscription } from "./sub";

const VERSION = "0.1.0";

function healthResponse(request: Request): Response {
  const colo = (request as Request & { cf?: { colo?: string } }).cf?.colo ?? null;
  const body = {
    ok: true,
    service: "mesh-edge",
    colo,
    ts: Date.now(),
    v: VERSION,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: jsonHeaders(),
  });
}

function optionsResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(),
      "cache-control": "no-store",
    },
  });
}

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders(),
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      // CORS preflight for health/sub.
      return optionsResponse();
    }

    if (method === "GET" && (path === "/health" || path === "/health/")) {
      return healthResponse(request);
    }

    if (method === "GET" && path === "/sub") {
      return handleSubscription(request, env);
    }

    const wsPath = normalizeWsPath(env.WS_PATH);
    if (path === wsPath) {
      const upgrade = request.headers.get("Upgrade");
      if (upgrade && upgrade.toLowerCase() === "websocket") {
        return handleVlessWebSocket(request, env);
      }
      // Non-upgrade request to the WS endpoint: don't hint at a proxy.
      return notFound();
    }

    if (method === "GET" && path === "/") {
      return landingPage();
    }

    // Anything else: landing page keeps the surface harmless.
    // A plain 404 is also fine; landing is nicer.
    if (method === "GET") {
      return landingPage();
    }

    return notFound();
  },
};
