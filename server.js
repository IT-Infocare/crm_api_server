require('dotenv').config();
try {
  require('./src/utils/jwt').getSecret();
} catch (e) {
  console.error('[FATAL] ' + e.message);
  process.exit(1);
}
const app = require('./src/app');

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 Infocare CRM Standalone API Server is running!`);
  console.log(`📡 URL: http://localhost:${PORT}`);
  console.log(`🏥 Health Check: http://localhost:${PORT}/health`);
  console.log(`=======================================================`);
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

function shutdown(signal, exitCode = 0) {
  console.log(`[Server] Received ${signal}; closing gracefully...`);
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode || 1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] Uncaught Exception:', err);
  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL] Unhandled Rejection at:', promise, 'reason:', reason);
});
