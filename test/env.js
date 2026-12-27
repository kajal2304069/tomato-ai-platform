Object.assign(process.env, {
  ADMIN_TOKEN: 'test-admin', EVAL_HOOKS: '1', PORT: '18080', BREAKER_COOLDOWN_MS: '500',
  GROQ_API_KEY: 'x', GROQ_BASE_URL: 'http://127.0.0.1:18101/v1',
  GEMINI_API_KEY: 'x', GEMINI_BASE_URL: 'http://127.0.0.1:18102/v1',
  DATABASE_URL: process.env.TEST_DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_test',
  REDIS_URL: process.env.TEST_REDIS_URL || 'redis://localhost:6379/5',
});
