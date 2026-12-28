// Idle work arrives every few seconds; pg-pool's 10-second default closed and
// reopened a connection several times a minute. Idle clients never hold a CLI
// open, so a command that does not close its pool still exits when done.
export const POSTGRES_IDLE_POOL_OPTIONS = {
  idleTimeoutMillis: 5 * 60_000,
  allowExitOnIdle: true,
} as const;
