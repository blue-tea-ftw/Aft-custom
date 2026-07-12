const mineflayer = require('mineflayer');
const config = require('./settings.json');
const express = require('express');
const http = require('http');
const https = require('https');

// ============================================================
// EXPRESS SERVER - Keep host alive + simple status page
// ============================================================
const app = express();
const PORT = process.env.PORT || 5000;

let botState = {
  connected: false,
  startTime: Date.now(),
  reconnectAttempts: 0,
  tickFrozen: false
};

app.get('/', (req, res) => {
  res.json({
    name: config.name,
    status: botState.connected ? 'connected' : 'disconnected',
    uptimeSeconds: Math.floor((Date.now() - botState.startTime) / 1000),
    tickFrozen: botState.tickFrozen,
    playersOnline: bot ? Object.keys(bot.players).length : 0,
    server: `${config.server.ip}:${config.server.port}`
  });
});

app.get('/ping', (req, res) => res.send('pong'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] HTTP server started on port ${PORT}`);
});

// Self-ping to prevent host from sleeping (only useful on some hosts)
const SELF_PING_INTERVAL = 10 * 60 * 1000; // 10 minutes
setInterval(() => {
  const url = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  const protocol = url.startsWith('https') ? https : http;
  protocol.get(`${url}/ping`, () => {}).on('error', () => {});
}, SELF_PING_INTERVAL);

// ============================================================
// BOT CREATION WITH RECONNECTION LOGIC
// ============================================================
let bot = null;
let isReconnecting = false;
let reconnectTimeout = null;
let connectionTimeout = null;

function getReconnectDelay() {
  const attempts = botState.reconnectAttempts;
  // Back off hard after repeated failures (avoids hammering the server / getting flagged)
  if (attempts >= 10) return 5 * 60 * 1000; // 5 min
  if (attempts >= 5) return 60 * 1000;      // 1 min
  const baseDelay = config.utils['auto-reconnect-delay'] || 2000;
  const maxDelay = config.utils['max-reconnect-delay'] || 15000;
  return Math.min(baseDelay + attempts * 1000, maxDelay);
}

function scheduleReconnect() {
  if (isReconnecting) return;
  isReconnecting = true;
  botState.reconnectAttempts++;
  const delay = getReconnectDelay();
  console.log(`[Bot] Reconnecting in ${delay / 1000}s (attempt #${botState.reconnectAttempts})`);
  reconnectTimeout = setTimeout(() => {
    isReconnecting = false;
    createBot();
  }, delay);
}

function createBot() {
  if (isReconnecting && bot) return;

  if (bot) {
    try {
      bot.removeAllListeners();
      bot.end();
    } catch (e) {
      console.log('[Cleanup] Error ending previous bot:', e.message);
    }
    bot = null;
  }

  console.log(`[Bot] Connecting to ${config.server.ip}:${config.server.port}`);

  try {
    bot = mineflayer.createBot({
      username: config['bot-account'].username,
      password: config['bot-account'].password || undefined,
      auth: config['bot-account'].type,
      host: config.server.ip,
      port: config.server.port,
      version: config.server.version || false, // false = auto-detect
      hideErrors: false,
      checkTimeoutInterval: 120000 // 2 min - balance between avoiding false-positives and detecting real drops promptly
    });

    connectionTimeout = setTimeout(() => {
      if (!botState.connected) {
        console.log('[Bot] Connection timeout - no spawn received');
        scheduleReconnect();
      }
    }, 60000);

    bot.once('spawn', () => {
      clearTimeout(connectionTimeout);
      botState.connected = true;
      botState.reconnectAttempts = 0;
      isReconnecting = false;
      console.log('[Bot] Spawned successfully.');

      // Auto-login (only relevant on cracked/offline-mode servers using an auth plugin)
      if (config.utils['auto-auth'] && config.utils['auto-auth'].enabled) {
        const password = config.utils['auto-auth'].password;
        setTimeout(() => {
          bot.chat(`/register ${password} ${password}`);
          bot.chat(`/login ${password}`);
          console.log('[Auth] Sent login commands');
        }, 1000);
      }

      // Start watching player count for tick-freeze logic
      tickFreezeModule(bot);
    });

    bot.on('end', (reason) => {
      clearTimeout(connectionTimeout);
      console.log(`[Bot] Disconnected: ${reason || 'Unknown reason'}`);
      botState.connected = false;
      botState.tickFrozen = false;
      if (config.utils['auto-reconnect']) scheduleReconnect();
    });

    bot.on('kicked', (reason) => {
      clearTimeout(connectionTimeout);
      console.log(`[Bot] Kicked: ${reason}`);
      botState.connected = false;
      botState.tickFrozen = false;
      if (config.utils['auto-reconnect']) scheduleReconnect();
    });

    bot.on('error', (err) => {
      console.log(`[Bot] Error: ${err.message}`);
      // Some errors (e.g. keepalive timeout) don't reliably trigger 'end' on their
      // own. Force the connection closed so 'end' fires and the normal reconnect
      // path runs - avoids getting stuck "connected" with a dead socket.
      try {
        bot.end('error: ' + err.message);
      } catch (e) {
        // already ending/ended, ignore
      }
    });
  } catch (err) {
    console.log(`[Bot] Failed to create bot: ${err.message}`);
    scheduleReconnect();
  }
}

// ============================================================
// TICK FREEZE MODULE
// Freezes ticks when the bot is the only "player" online,
// unfreezes as soon as anyone else joins.
// Requires the bot to have OP, and server version 1.20.3+.
// ============================================================
let tickCheckTimer = null;

function tickFreezeModule(activeBot) {
  botState.tickFrozen = false; // reset on every (re)connect

  function checkPlayers() {
    if (tickCheckTimer) clearTimeout(tickCheckTimer);
    // Debounce so quick disconnect/reconnect blips don't trigger this
    tickCheckTimer = setTimeout(() => {
      if (!bot || !botState.connected) return;
      const online = Object.keys(bot.players).length; // includes the bot itself

      if (online === 1 && !botState.tickFrozen) {
        bot.chat('/tick freeze');
        botState.tickFrozen = true;
        console.log('[TickFreeze] Only bot online - froze ticks.');
      } else if (online > 1 && botState.tickFrozen) {
        bot.chat('/tick unfreeze');
        botState.tickFrozen = false;
        console.log('[TickFreeze] Player joined - unfroze ticks.');
      }
    }, 5000);
  }

  activeBot.on('playerJoined', checkPlayers);
  activeBot.on('playerLeft', checkPlayers);
  checkPlayers(); // run once immediately in case bot spawns already alone
}

// ============================================================
// CRASH RECOVERY
// ============================================================
process.on('uncaughtException', (err) => {
  console.log(`[FATAL] Uncaught Exception: ${err.message}`);
  botState.connected = false;
  if (config.utils['auto-reconnect']) {
    setTimeout(() => scheduleReconnect(), 1000);
  }
});

process.on('unhandledRejection', (reason) => {
  console.log(`[FATAL] Unhandled Rejection: ${reason}`);
});

process.on('SIGTERM', () => {
  console.log('[System] SIGTERM received. Exiting.');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('[System] Manual stop requested. Exiting...');
  process.exit(0);
});

// ============================================================
// START
// ============================================================
console.log('='.repeat(50));
console.log('  Minecraft Tick-Freeze Bot (simple)');
console.log('='.repeat(50));
console.log(`Server: ${config.server.ip}:${config.server.port}`);
console.log(`Version: ${config.server.version}`);
console.log(`Auto-Reconnect: ${config.utils['auto-reconnect'] ? 'Enabled' : 'Disabled'}`);
console.log('='.repeat(50));

createBot();
