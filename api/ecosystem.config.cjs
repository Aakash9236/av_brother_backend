module.exports = {
  apps: [
    {
      name: 'av-brothers-api',
      script: 'dist/main.js',
      instances: process.env.WEB_CONCURRENCY || 'max',
      exec_mode: 'cluster',
      max_memory_restart: '512M',
      watch: false,
      kill_timeout: 5000,
      wait_ready: false,
      env_production: {
        NODE_ENV: 'production',
        PORT: process.env.PORT || 4000,
      },
    },
  ],
};
