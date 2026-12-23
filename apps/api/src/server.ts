import Fastify from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import multipart from '@fastify/multipart'
import sensible from '@fastify/sensible'
import { trustProxySetting, rateLimitKey, jwtVerifier, RATE_LIMIT_MAX } from './lib/rate-limit.js'
import { initSentry, sentryEnabled, registerSentryErrorHandler, captureException } from './lib/sentry.js'
import { authPlugin } from './plugins/auth.js'
import { onlyofficeCheckPlugin } from './plugins/onlyoffice-check.js'
import { minioPlugin } from './plugins/minio.js'
import { redisPlugin } from './plugins/redis.js'
import { bullPlugin } from './plugins/bull.js'
import { trpcPlugin } from './plugins/trpc.js'
import { healthRoutes }   from './routes/health.js'
import { wopiRoutes }    from './routes/wopi.js'
import { webhookRoutes } from './routes/webhooks.js'
import { oaiRoutes }     from './routes/oai.js'
import { rssRoutes }     from './routes/rss.js'

const PORT = Number(process.env.PORT ?? 3001)
const HOST = process.env.HOST ?? '0.0.0.0'
const IS_DEV = process.env.NODE_ENV !== 'production'

// Init as early as possible so plugin-registration failures are also caught.
initSentry()
process.on('uncaughtException', (err) => { captureException(err, { source: 'uncaughtException' }) })
process.on('unhandledRejection', (err) => { captureException(err, { source: 'unhandledRejection' }) })

export async function buildServer() {
  const app = Fastify({
    // tRPC batches procedures into one comma-separated path segment
    // (e.g. "a.byId,a.versions,b.list,…"); the router's default
    // maxParamLength of 100 silently 404s any batch longer than that.
    maxParamLength: 5000,
    // Use simple logger — no pino-pretty transport needed
    pluginTimeout: 60000,
    logger: {
      level: IS_DEV ? 'info' : 'warn',
      // Only use pino-pretty if the package is available
      ...(IS_DEV ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, ignore: 'pid,hostname' },
        }
      } : {})
    },
    // Only private-network proxies may name the client address (OBS-48).
    trustProxy: trustProxySetting(),
  })

  // Register sensible (adds httpErrors used in auth plugin)
  await app.register(sensible)

  registerSentryErrorHandler(app)
  app.log.info(sentryEnabled() ? '✅ Sentry error tracking enabled' : 'ℹ️  Sentry disabled (SENTRY_DSN not set)')

  // NOTE: do NOT register @fastify/compress here — it breaks the tRPC fastify
  // adapter (the adapter replies with a fetch Response object that compress
  // cannot serialize, turning every browser request into a 500). Response
  // compression belongs in the reverse proxy (nginx / k8s ingress gzip).

  // Security
  await app.register(helmet, { contentSecurityPolicy: false })
  await app.register(cors, {
    origin: process.env.APP_URL ?? 'http://localhost:3000',
    credentials: true,
  })
  // Per signed-in user, else per address (OBS-48).
  await app.register(rateLimit, { max: RATE_LIMIT_MAX, timeWindow: '1 minute', keyGenerator: req => rateLimitKey(req, jwtVerifier) })
  await app.register(multipart, {
    limits: { fileSize: 500 * 1024 * 1024 }, // 500MB
  })

  // Core plugins
  await app.register(redisPlugin)
  await app.register(minioPlugin)
  await app.register(bullPlugin)
  await app.register(authPlugin)
  await app.register(onlyofficeCheckPlugin)

  // Routes
  await app.register(healthRoutes,  { prefix: '/health' })
  await app.register(wopiRoutes,    { prefix: '/wopi' })
  await app.register(webhookRoutes, { prefix: '/webhooks' })
  await app.register(oaiRoutes,     { prefix: '/oai' })
  await app.register(rssRoutes,     { prefix: '/rss' })
  await app.register(trpcPlugin,    { prefix: '/trpc' })

  return app
}

async function start() {
  let app: Awaited<ReturnType<typeof buildServer>> | undefined

  try {
    app = await buildServer()
    await app.listen({ port: PORT, host: HOST })
    console.info(`✅ PubFlow API running → http://localhost:${PORT}`)
    console.info(`   Health check → http://localhost:${PORT}/health`)
  } catch (err) {
    console.error('❌ Failed to start API server:', err)
    process.exit(1)
  }
}

start()
