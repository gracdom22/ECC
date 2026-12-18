import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Thin network/DB adapters and the process entrypoint; exercised by the live smoke run, not unit tests.
      // Network and database adapters: verified against the live services, not unit-tested.
      exclude: [
        'src/index.ts',
        'src/venues.ts',
        'src/clients/gamma.ts',
        'src/clients/clob.ts',
        'src/clients/oddsApi.ts',
        'src/clients/kalshi.ts',
        'src/clients/polyTrades.ts',
        'src/store/supabase.ts',
        'src/store/supabaseStrategies.ts',
        'src/weather/clients.ts',
        'src/weather/supabaseStore.ts',
      ],
      thresholds: { lines: 80, functions: 80, branches: 75, statements: 80 },
    },
  },
});
