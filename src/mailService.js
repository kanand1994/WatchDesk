'use strict';

const net = require('node:net');
const tls = require('node:tls');
const axios = require('axios');
const logger = require('./logger');
const { getSettings } = require('./config');

function isSmtpConfigured(settings = {}) {
  return Boolean(
    String(settings.smtpHost || '').trim() &&
    String(settings.smtpUser || '').trim() &&
    String(settings.smtpPass || '')
  );
}

function isGraphConfigured(settings = {}) {
  return Boolean(
    String(settings.graphTenantId || '').trim() &&
    String(settings.graphClientId || '').trim() &&
    String(settings.graphClientSecret || '') &&
    String(settings.graphSenderEmail || '').trim()
  );
}

function extractEmailAddress(value) {
  const str = String(value || '').trim();
  const m = str.match(/<([^>]+)>/);
  return (m ? m[1] : str).trim();
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function dotStuffBody(text) {
  return String(text || '')
    .replace(/\r?\n/g, '\r\n')
    .replace(/^\./gm, '..');
}

function createSmtpConnection(socket) {
  let buffer = '';
  const waiters = [];
  let closedErr = null;

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    while (waiters.length > 0) {
      const lines = buffer.split(/\r?\n/);
      // Keep incomplete trailing line in buffer
      const completeLines = lines.slice(0, -1);
      let consumedChars = 0;
      let code = null;
      const messages = [];
      let finished = false;

      for (const line of completeLines) {
        consumedChars += line.length + 2; // +\r\n (or \n handled conservatively)
        if (/^\d{3}-/.test(line)) {
          code = parseInt(line.slice(0, 3), 10);
          messages.push(line.slice(4));
        } else if (/^\d{3}(?: |$)/.test(line)) {
          code = parseInt(line.slice(0, 3), 10);
          messages.push(line.slice(4));
          finished = true;
          break;
        }
      }

      if (!finished) break;
      // Re-align buffer accurately by matching actual line ending length
      let idx = 0;
      for (let i = 0; i < messages.length; i++) {
        const nl = buffer.indexOf('\n', idx);
        if (nl === -1) break;
        idx = nl + 1;
      }
      buffer = buffer.slice(idx);
      const { resolve } = waiters.shift();
      resolve({ code, text: messages.join('\n') });
    }
  };

  const onError = (err) => {
    closedErr = err;
    while (waiters.length > 0) waiters.shift().reject(err);
  };

  const onClose = () => {
    const err = closedErr || new Error('SMTP connection closed unexpectedly');
    while (waiters.length > 0) waiters.shift().reject(err);
  };

  socket.setTimeout(15000, () => {
    socket.destroy(new Error('SMTP socket timeout'));
  });
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  function readResponse() {
    if (closedErr) return Promise.reject(closedErr);
    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  async function command(line, expectedCodes = [250]) {
    if (line !== null) {
      socket.write(`${line}\r\n`);
    }
    const resp = await readResponse();
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP error (${resp.code}): ${resp.text}`);
    }
    return resp;
  }

  function detach() {
    socket.removeListener('data', onData);
    socket.removeListener('error', onError);
    socket.removeListener('close', onClose);
  }

  return { readResponse, command, detach };
}

async function sendViaSmtp({ host, port = 587, secure = false, user, pass, from, to, subject, body }) {
  const cleanHost = String(host || '').trim();
  const cleanPort = parseInt(port, 10) || 587;
  const useTlsDirect = Boolean(secure) || cleanPort === 465;
  const fromEmail = extractEmailAddress(from || user);
  const toEmail = extractEmailAddress(to);

  if (!cleanHost || !user || !pass) {
    throw new Error('SMTP host, username, and password are required');
  }

  let socket = await new Promise((resolve, reject) => {
    const sock = useTlsDirect
      ? tls.connect({ host: cleanHost, port: cleanPort, servername: cleanHost })
      : net.connect({ host: cleanHost, port: cleanPort });
    sock.once('error', reject);
    sock.once(useTlsDirect ? 'secureConnect' : 'connect', () => {
      sock.removeListener('error', reject);
      resolve(sock);
    });
  });

  try {
    let conn = createSmtpConnection(socket);
    const greeting = await conn.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP greeting failed (${greeting.code}): ${greeting.text}`);
    }

    let ehlo = await conn.command('EHLO watchdesk.local', [250]);
    if (!useTlsDirect && /\bSTARTTLS\b/i.test(ehlo.text)) {
      await conn.command('STARTTLS', [220]);
      conn.detach();
      socket = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect({ socket, servername: cleanHost });
        tlsSock.once('error', reject);
        tlsSock.once('secureConnect', () => {
          tlsSock.removeListener('error', reject);
          resolve(tlsSock);
        });
      });
      conn = createSmtpConnection(socket);
      ehlo = await conn.command('EHLO watchdesk.local', [250]);
    }

    if (/\bPLAIN\b/i.test(ehlo.text)) {
      const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      await conn.command(`AUTH PLAIN ${token}`, [235]);
    } else {
      await conn.command('AUTH LOGIN', [334]);
      await conn.command(Buffer.from(String(user), 'utf8').toString('base64'), [334]);
      await conn.command(Buffer.from(String(pass), 'utf8').toString('base64'), [235]);
    }

    await conn.command(`MAIL FROM:<${fromEmail}>`, [250]);
    await conn.command(`RCPT TO:<${toEmail}>`, [250, 251]);
    await conn.command('DATA', [354]);

    const fromHeader = from && from.includes('<') ? sanitizeHeaderValue(from) : `<${fromEmail}>`;
    const messagePayload = [
      `From: ${fromHeader}`,
      `To: <${toEmail}>`,
      `Subject: ${sanitizeHeaderValue(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      dotStuffBody(body),
      '.',
    ].join('\r\n');

    await conn.command(messagePayload, [250]);
    await conn.command('QUIT', [221]).catch(() => {});
    return true;
  } finally {
    try { socket.end(); socket.destroy(); } catch (_) {}
  }
}

async function sendViaGraph({ tenantId, clientId, clientSecret, senderEmail, to, subject, body }) {
  const cleanTenant = String(tenantId || '').trim();
  const cleanClient = String(clientId || '').trim();
  const cleanSecret = String(clientSecret || '');
  const cleanSender = String(senderEmail || '').trim();
  const cleanTo = extractEmailAddress(to);

  if (!cleanTenant || !cleanClient || !cleanSecret || !cleanSender) {
    throw new Error('Microsoft Graph Tenant ID, Client ID, Client Secret, and Sender Email are required');
  }

  const tokenParams = new URLSearchParams({
    client_id: cleanClient,
    client_secret: cleanSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });

  const tokenRes = await axios.post(
    `https://login.microsoftonline.com/${encodeURIComponent(cleanTenant)}/oauth2/v2.0/token`,
    tokenParams.toString(),
    {
      timeout: 12000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }
  );

  const accessToken = tokenRes.data?.access_token;
  if (!accessToken) {
    throw new Error('Microsoft Graph token endpoint did not return an access_token');
  }

  await axios.post(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cleanSender)}/sendMail`,
    {
      message: {
        subject: sanitizeHeaderValue(subject),
        body: { contentType: 'Text', content: String(body || '') },
        toRecipients: [{ emailAddress: { address: cleanTo } }],
      },
      saveToSentItems: true,
    },
    {
      timeout: 12000,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    }
  );
  return true;
}

let smtpTransport = sendViaSmtp;
let graphTransport = sendViaGraph;

function setMailTransports(opts = {}) {
  const { smtp, graph } = opts || {};
  smtpTransport = typeof smtp === 'function' ? smtp : sendViaSmtp;
  graphTransport = typeof graph === 'function' ? graph : sendViaGraph;
}

/**
 * Sends a transactional system email (welcome / password reset credentials).
 * Primary: SMTP (configured in System Settings).
 * Automatic fallback: Microsoft Graph API (if SMTP is unconfigured or fails).
 */
async function sendSystemEmail({ to, subject, body }, settingsOverride = null) {
  const settings = settingsOverride || getSettings();
  const smtpReady = isSmtpConfigured(settings);
  const graphReady = isGraphConfigured(settings);

  if (!smtpReady && !graphReady) {
    throw new Error('Neither SMTP nor Microsoft Graph API is configured in System Settings');
  }

  let smtpErr = null;
  if (smtpReady) {
    try {
      await smtpTransport({
        host: settings.smtpHost,
        port: settings.smtpPort,
        secure: settings.smtpSecure,
        user: settings.smtpUser,
        pass: settings.smtpPass,
        from: settings.smtpFrom || settings.smtpUser,
        to,
        subject,
        body,
      });
      logger.success(`System email delivered via SMTP to [${to}]`);
      return { sent: true, channel: 'smtp' };
    } catch (err) {
      smtpErr = err;
      logger.warn(`SMTP email delivery failed for [${to}]: ${err.message}${graphReady ? ' — trying Microsoft Graph API fallback...' : ''}`);
    }
  }

  if (graphReady) {
    try {
      await graphTransport({
        tenantId: settings.graphTenantId,
        clientId: settings.graphClientId,
        clientSecret: settings.graphClientSecret,
        senderEmail: settings.graphSenderEmail,
        to,
        subject,
        body,
      });
      logger.success(`System email delivered via Microsoft Graph API to [${to}]`);
      return { sent: true, channel: 'graph', smtpError: smtpErr?.message || null };
    } catch (graphErr) {
      if (smtpErr) {
        throw new Error(`SMTP failed (${smtpErr.message}) and Microsoft Graph API fallback failed (${graphErr.message})`);
      }
      throw graphErr;
    }
  }

  throw smtpErr;
}

module.exports = {
  isSmtpConfigured,
  isGraphConfigured,
  sendViaSmtp,
  sendViaGraph,
  sendSystemEmail,
  setMailTransports,
  dotStuffBody,
};
