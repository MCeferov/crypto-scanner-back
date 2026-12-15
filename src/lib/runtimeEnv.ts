/**
 * "Production kimi" davran: NODE_ENV=production VƏ YA tanınmış hostinqdə
 * işləyirik. Əvvəl NODE_ENV unudulsa server CORS-u istənilən origin-ə
 * (credentials ilə) açırdı və OTP kodlarını loga yazırdı. İndi deploy-da
 * NODE_ENV unudulsa belə təhlükəsiz rejim qalır; lokal `pnpm dev` dəyişmir.
 */
export function isProductionLike(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === "production") return true;
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") return false;
  return Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID || env.RENDER || env.FLY_APP_NAME || env.K_SERVICE);
}
