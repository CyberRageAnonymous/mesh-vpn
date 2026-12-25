// A plain landing page. It should look normal and not mention VPN/proxy/tunnel.

export function landingPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mesh</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background:
        radial-gradient(1200px 600px at 10% 10%, rgba(99, 102, 241, 0.18), transparent 60%),
        radial-gradient(900px 500px at 90% 80%, rgba(14, 165, 233, 0.14), transparent 60%),
        #0b1020;
      color: #e5e7eb;
      padding: 24px;
    }
    .card {
      width: min(680px, 100%);
      padding: 40px 36px;
      border-radius: 20px;
      background: rgba(255,255,255,0.04);
      border: 1px solid rgba(255,255,255,0.08);
      box-shadow: 0 20px 60px rgba(0,0,0,0.35);
      backdrop-filter: blur(10px);
    }
    .badge {
      display: inline-block;
      padding: 6px 10px;
      border-radius: 999px;
      font-size: 12px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #a5b4fc;
      background: rgba(99,102,241,0.12);
      border: 1px solid rgba(99,102,241,0.2);
      margin-bottom: 18px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: clamp(28px, 5vw, 42px);
      line-height: 1.1;
      font-weight: 650;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0;
      color: #a1a1aa;
      font-size: 16px;
      line-height: 1.7;
      max-width: 52ch;
    }
    .footer {
      margin-top: 28px;
      padding-top: 18px;
      border-top: 1px solid rgba(255,255,255,0.08);
      display: flex;
      justify-content: space-between;
      gap: 12px;
      color: #71717a;
      font-size: 13px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #34d399;
      box-shadow: 0 0 0 4px rgba(52, 211, 153, 0.12);
      display: inline-block;
      margin-right: 8px;
      vertical-align: middle;
    }
  </style>
</head>
<body>
  <main class="card" aria-label="Status">
    <div class="badge">Mesh</div>
    <h1>Everything is running.</h1>
    <p>This endpoint is online and ready to serve requests. If you reached this page by accident, there is nothing else to do here.</p>
    <div class="footer">
      <span><span class="dot" aria-hidden="true"></span>Service online</span>
      <span id="ts"></span>
    </div>
  </main>
  <script>
    document.getElementById('ts').textContent = new Date().toISOString().slice(0, 10);
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
