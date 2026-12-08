// Cloudflare Worker — Proxy sicuro per EuroBudget Web -> Notion API
// 1. Custodisce il NOTION_TOKEN come Secret lato server (mai esposto al browser).
// 2. Verifica il Google Access Token dell'utente e consente l'accesso SOLO alle 5 email della famiglia.
// 3. Permette CORS solo da https://alexguai.github.io e http://localhost:8080.

const ALLOWED_ORIGINS = new Set([
  'https://alexguai.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
]);

const ALLOWED_EMAILS = new Set([
  'alessandro.guaitini@gmail.com',
  'guaitinifamiglia@gmail.com',
  'jenniferguaitini@gmail.com',
  'marialindachristian@gmail.com',
  'guaitini67@gmail.com',
]);

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.has(origin) ? origin : 'https://alexguai.github.io';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Google-Token, Notion-Version',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin),
    },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    // Preflight CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse({ message: 'Origine non autorizzata.' }, 403, origin);
    }

    if (!env.NOTION_TOKEN) {
      return jsonResponse({ message: 'NOTION_TOKEN non configurato nei Secret del Worker.' }, 500, origin);
    }

    // Verifica identità tramite Google Access Token
    const googleToken = request.headers.get('X-Google-Token');
    if (!googleToken) {
      return jsonResponse({ message: 'Accesso richiesto: effettua prima il login con Google.' }, 401, origin);
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${googleToken}` },
    });
    if (!userRes.ok) {
      return jsonResponse({ message: 'Token Google non valido o scaduto. Rifai il login.' }, 401, origin);
    }
    const userInfo = await userRes.json();
    const email = (userInfo.email || '').toLowerCase();
    if (!userInfo.email_verified || !ALLOWED_EMAILS.has(email)) {
      return jsonResponse({ message: 'Account Google non autorizzato per questo spazio famiglia.' }, 403, origin);
    }

    // Consenti solo gli endpoint Notion usati da EuroBudget Web
    const url = new URL(request.url);
    const path = url.pathname;
    const isAllowedPath =
      path === '/pages' ||
      /^\/blocks\/[a-f0-9-]+\/children$/i.test(path);

    if (!isAllowedPath) {
      return jsonResponse({ message: 'Endpoint Notion non consentito.' }, 403, origin);
    }

    // Inoltra la richiesta a Notion API
    const notionUrl = `https://api.notion.com/v1${path}${url.search}`;
    const bodyText = (request.method === 'POST' || request.method === 'PATCH')
      ? await request.text()
      : undefined;

    const notionRes = await fetch(notionUrl, {
      method: request.method,
      headers: {
        'Authorization': `Bearer ${env.NOTION_TOKEN}`,
        'Notion-Version': request.headers.get('Notion-Version') || '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: bodyText,
    });

    const respText = await notionRes.text();
    return new Response(respText, {
      status: notionRes.status,
      headers: {
        'Content-Type': 'application/json',
        ...corsHeaders(origin),
      },
    });
  },
};
