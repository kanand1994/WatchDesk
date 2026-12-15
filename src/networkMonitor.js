'use strict';

/**
 * networkMonitor.js
 *
 * Fail-proof internet connectivity monitoring.
 * Multi-target parallel probing via TCP socket, DNS resolution, and HTTPS.
 * Includes consecutive retry validation to eliminate false positives from minor packet jitter.
 */

const net = require('net');
const dns = require('dns').promises;
const https = require('https');
const logger = require('./logger');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Tests raw TCP connection to a host:port (e.g. 1.1.1.1:53, 8.8.8.8:53).
 */
function probeTcp(host, port, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    socket.setTimeout(timeout);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error(`TCP timeout to ${host}:${port}`));
    });
    socket.on('error', (err) => {
      socket.destroy();
      reject(err);
    });
    socket.connect(port, host);
  });
}

/**
 * Tests DNS lookup for a domain.
 */
function probeDns(hostname) {
  return dns.lookup(hostname).then(() => true);
}

/**
 * Tests HTTPS response from a high-availability URL.
 */
function probeHttps(url, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout }, (res) => {
      if (res.statusCode >= 200 && res.statusCode < 500) {
        resolve(true);
      } else {
        reject(new Error(`HTTPS status ${res.statusCode}`));
      }
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTPS timeout to ${url}`));
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * Performs a single parallel race probe across diverse global targets.
 * If ANY probe succeeds, internet is active.
 *
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function singleProbe(timeoutMs = 2500) {
  try {
    await Promise.any([
      probeTcp('1.1.1.1', 53, timeoutMs),
      probeTcp('8.8.8.8', 53, timeoutMs),
      probeDns('google.com'),
      probeDns('microsoft.com'),
      probeHttps('https://1.1.1.1', timeoutMs),
    ]);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Checks internet availability with multi-stage consecutive retry validation.
 * Avoids false alarms from a 100ms Wi-Fi packet drop.
 *
 * @param {object} options
 * @param {number} options.retries - Number of failed attempts before declaring offline (default: 3)
 * @param {number} options.retryDelayMs - Delay between failed attempts (default: 2000)
 * @param {number} options.timeoutMs - Timeout per probe (default: 2500)
 * @returns {Promise<boolean>} true if internet is available, false if definitively DOWN
 */
async function isInternetAvailable({
  retries = 3,
  retryDelayMs = 2000,
  timeoutMs = 2500,
} = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const online = await singleProbe(timeoutMs);
    if (online) {
      return true;
    }

    if (attempt < retries) {
      logger.warn(`Internet probe attempt ${attempt}/${retries} failed. Verifying in ${retryDelayMs}ms...`);
      await sleep(retryDelayMs);
    }
  }

  // All consecutive retries failed -> Internet is disconnected/cut
  return false;
}

/**
 * Quick single-check probe (no retries), useful for diagnostics.
 */
async function quickCheck() {
  const start = Date.now();
  const online = await singleProbe(2000);
  return {
    online,
    latencyMs: Date.now() - start,
    timestamp: new Date().toISOString(),
  };
}

module.exports = {
  isInternetAvailable,
  quickCheck,
};
