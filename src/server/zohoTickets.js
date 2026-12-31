'use strict';

const axios = require('axios');
const crypto = require('node:crypto');

const ALLOWED_ZOHO_DOMAINS = [
  'zoho.com',
  'zoho.in',
  'zoho.eu',
  'zoho.com.au',
  'zoho.jp',
  'zoho.com.cn',
];

let zohoHttpClient = {
  get: (url, config) => axios.get(url, config),
  post: (url, data, config) => axios.post(url, data, config),
  patch: (url, data, config) => axios.patch(url, data, config),
};

function setZohoHttpClient(client) {
  if (client && typeof client.get === 'function' && typeof client.post === 'function' && typeof client.patch === 'function') {
    zohoHttpClient = client;
  } else {
    zohoHttpClient = {
      get: (url, config) => axios.get(url, config),
      post: (url, data, config) => axios.post(url, data, config),
      patch: (url, data, config) => axios.patch(url, data, config),
    };
  }
}

function normalizeZohoDomain(domain) {
  const clean = String(domain || 'zoho.com').trim().toLowerCase();
  return ALLOWED_ZOHO_DOMAINS.includes(clean) ? clean : 'zoho.com';
}

function getZohoEndpoints(domain) {
  const d = normalizeZohoDomain(domain);
  return {
    domain: d,
    accountsBase: `https://accounts.${d}`,
    deskBase: `https://desk.${d}/api/v1`,
  };
}

function isZohoApiConfigured(settings = {}) {
  return Boolean(
    String(settings.zohoOrgId || '').trim() &&
    String(settings.zohoClientId || '').trim() &&
    String(settings.zohoClientSecret || '') &&
    String(settings.zohoRefreshToken || '')
  );
}

const tokenCache = {
  cacheKey: '',
  accessToken: '',
  expiresAtMs: 0,
};

function clearZohoTokenCache() {
  tokenCache.cacheKey = '';
  tokenCache.accessToken = '';
  tokenCache.expiresAtMs = 0;
}

async function getZohoAccessToken(settings = {}) {
  const { domain, accountsBase } = getZohoEndpoints(settings.zohoDomain);
  const clientId = String(settings.zohoClientId || '').trim();
  const clientSecret = String(settings.zohoClientSecret || '').trim();
  const refreshToken = String(settings.zohoRefreshToken || '').trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Zoho OAuth Client ID, Client Secret, and Refresh Token are required.');
  }

  const key = `${domain}|${clientId}|${refreshToken}`;
  if (tokenCache.cacheKey === key && tokenCache.accessToken && Date.now() < tokenCache.expiresAtMs) {
    return tokenCache.accessToken;
  }

  const params = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
  });

  const resp = await zohoHttpClient.post(
    `${accountsBase}/oauth/v2/token?${params.toString()}`,
    null,
    { timeout: 15000 }
  );

  const token = resp?.data?.access_token;
  if (!token) {
    const errMsg = resp?.data?.error || 'Failed to obtain Zoho OAuth access token';
    throw new Error(String(errMsg));
  }
  const expiresSec = parseInt(resp?.data?.expires_in || '3600', 10) || 3600;
  tokenCache.cacheKey = key;
  tokenCache.accessToken = token;
  tokenCache.expiresAtMs = Date.now() + Math.max(60, expiresSec - 60) * 1000;
  return token;
}

function buildZohoHeaders(accessToken, orgId) {
  return {
    Authorization: `Zoho-oauthtoken ${accessToken}`,
    orgId: String(orgId || '').trim(),
    'Content-Type': 'application/json',
  };
}

function normalizeZohoTicketPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.payload && typeof raw.payload === 'object'
    ? raw.payload
    : (raw.ticket && typeof raw.ticket === 'object' ? raw.ticket : raw);

  const zohoTicketId = String(src.id || src.ticketId || src.zohoTicketId || '').trim();
  if (!zohoTicketId) return null;

  const assigneeObj = src.assignee && typeof src.assignee === 'object' ? src.assignee : {};
  const ownerObj = src.owner && typeof src.owner === 'object' ? src.owner : {};
  const assigneeEmail = String(
    assigneeObj.email ||
    assigneeObj.emailId ||
    src.assigneeEmail ||
    ownerObj.email ||
    src.email ||
    ''
  ).trim().toLowerCase();

  const joinedAssigneeName = [assigneeObj.firstName, assigneeObj.lastName]
    .filter(Boolean)
    .join(' ')
    .trim();
  const assigneeName = String(
    assigneeObj.name ||
    joinedAssigneeName ||
    src.assigneeName ||
    ownerObj.name ||
    ''
  ).trim();

  return {
    zohoTicketId,
    ticketNumber: String(src.ticketNumber || src.ticketNo || zohoTicketId).trim(),
    subject: String(src.subject || src.title || '(No Subject)').trim(),
    description: String(src.description || src.summary || '').trim(),
    status: String(src.status || src.statusType || 'Open').trim() || 'Open',
    priority: String(src.priority || '').trim(),
    channel: String(src.channel || '').trim(),
    zohoWebUrl: String(src.webUrl || src.portalUrl || '').trim(),
    assigneeEmail,
    assigneeName,
    zohoCreatedTime: src.createdTime || null,
    zohoModifiedTime: src.modifiedTime || null,
    source: 'zoho',
    rawPayload: src,
  };
}

function extractZohoWebhookTickets(body) {
  const list = Array.isArray(body) ? body : [body];
  const out = [];
  for (const item of list) {
    const normalized = normalizeZohoTicketPayload(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function verifyZohoWebhookSecret(req, parsedUrl, configuredSecret) {
  const expected = String(configuredSecret || '').trim();
  if (!expected) return true;

  const authHdr = String(req.headers?.authorization || '');
  const bearer = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
  const candidate = String(
    req.headers?.['x-zoho-webhook-secret'] ||
    req.headers?.['x-webhook-secret'] ||
    bearer ||
    parsedUrl?.searchParams?.get('secret') ||
    ''
  ).trim();

  if (!candidate) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function testZohoConnection(settings = {}) {
  const orgId = String(settings.zohoOrgId || '').trim();
  if (!orgId) {
    throw new Error('Zoho Organization ID is required.');
  }
  const { domain, deskBase } = getZohoEndpoints(settings.zohoDomain);
  const token = await getZohoAccessToken(settings);
  const resp = await zohoHttpClient.get(`${deskBase}/tickets?limit=1&include=assignee`, {
    timeout: 15000,
    headers: buildZohoHeaders(token, orgId),
  });
  const count = Array.isArray(resp?.data?.data) ? resp.data.data.length : 0;
  return {
    ok: true,
    domain,
    orgId,
    sampleCount: count,
  };
}

async function syncTicketsFromZoho({ db, settings } = {}) {
  if (!isZohoApiConfigured(settings)) {
    throw new Error('Zoho Tickets API credentials are not configured in Admin Settings.');
  }
  const orgId = String(settings.zohoOrgId || '').trim();
  const { deskBase } = getZohoEndpoints(settings.zohoDomain);
  const token = await getZohoAccessToken(settings);

  const resp = await zohoHttpClient.get(
    `${deskBase}/tickets?include=assignee&limit=100&sortBy=-modifiedTime`,
    {
      timeout: 20000,
      headers: buildZohoHeaders(token, orgId),
    }
  );

  const rows = Array.isArray(resp?.data?.data) ? resp.data.data : [];
  const newlyAssigned = [];
  let synced = 0;

  for (const raw of rows) {
    const normalized = normalizeZohoTicketPayload(raw);
    if (!normalized) continue;
    const res = db.upsertTicket(normalized);
    synced += 1;
    if (res.newlyAssignedToUserId) {
      newlyAssigned.push({ userId: res.newlyAssignedToUserId, ticket: res.ticket });
    }
  }

  return { synced, newlyAssigned };
}

async function closeTicketInZoho({ ticket, resolutionNote = '', settings = {} } = {}) {
  if (!ticket || !ticket.zohoTicketId) {
    throw new Error('Ticket is missing a Zoho Ticket ID.');
  }
  if (!isZohoApiConfigured(settings)) {
    return { zohoSynced: false, warning: null };
  }

  const orgId = String(settings.zohoOrgId || '').trim();
  const { deskBase } = getZohoEndpoints(settings.zohoDomain);
  const token = await getZohoAccessToken(settings);
  const headers = buildZohoHeaders(token, orgId);
  const encodedId = encodeURIComponent(ticket.zohoTicketId);

  await zohoHttpClient.patch(
    `${deskBase}/tickets/${encodedId}`,
    { status: 'Closed' },
    { timeout: 15000, headers }
  );

  let warning = null;
  const cleanNote = String(resolutionNote || '').trim();
  if (cleanNote) {
    try {
      await zohoHttpClient.post(
        `${deskBase}/tickets/${encodedId}/comments`,
        { content: cleanNote, isPublic: false },
        { timeout: 12000, headers }
      );
    } catch (err) {
      warning = `Ticket closed in Zoho Desk, but adding resolution comment failed: ${err.message}`;
    }
  }

  return { zohoSynced: true, warning };
}

module.exports = {
  ALLOWED_ZOHO_DOMAINS,
  normalizeZohoDomain,
  getZohoEndpoints,
  isZohoApiConfigured,
  clearZohoTokenCache,
  getZohoAccessToken,
  normalizeZohoTicketPayload,
  extractZohoWebhookTickets,
  verifyZohoWebhookSecret,
  testZohoConnection,
  syncTicketsFromZoho,
  closeTicketInZoho,
  setZohoHttpClient,
};
