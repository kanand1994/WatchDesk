'use strict';

/**
 * Minimal Asterisk REST Interface (ARI) client over localhost using built-in fetch.
 * Only what WatchDesk needs: originate, get channel, hang up, endpoint state, reachability.
 */
function createAriClient({ url, user, password, timeoutMs = 5000, fetchImpl = globalThis.fetch }) {
  const auth = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');

  async function request(method, pathAndQuery, body) {
    const res = await fetchImpl(`${url}${pathAndQuery}`, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { status: res.status, ok: res.ok, data };
  }

  return {
    async originate({ endpoint, channelId, context, extension = 's', priority = 1, timeoutSec, callerId, variables = {} }) {
      const qs = new URLSearchParams({
        endpoint,
        channelId,
        context,
        extension,
        priority: String(priority),
        timeout: String(timeoutSec),
        callerId,
      });
      const res = await request('POST', `/channels?${qs}`, { variables });
      if (!res.ok) {
        const msg = (res.data && res.data.message) || `HTTP ${res.status}`;
        throw new Error(`ARI originate failed: ${msg}`);
      }
      return res.data;
    },

    /** Returns the channel JSON, or null once Asterisk has destroyed it. */
    async getChannel(channelId) {
      const res = await request('GET', `/channels/${encodeURIComponent(channelId)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`ARI get channel failed: HTTP ${res.status}`);
      return res.data;
    },

    async hangup(channelId) {
      const res = await request('DELETE', `/channels/${encodeURIComponent(channelId)}`);
      return res.ok || res.status === 404;
    },

    /** true when ARI answers an authenticated request; never throws. */
    async ping() {
      try { return (await request('GET', '/asterisk/info')).ok; } catch (_) { return false; }
    },

    /** Returns endpoint JSON ({ state: 'online'|'offline'|'unknown', ... }), or null on 404. */
    async getEndpoint(tech, resource) {
      const res = await request('GET', `/endpoints/${encodeURIComponent(tech)}/${encodeURIComponent(resource)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`ARI get endpoint failed: HTTP ${res.status}`);
      return res.data;
    },
  };
}

module.exports = { createAriClient };
