const { pgp, connect } = require('../utils/dbConnection');

const tableName = 'adapter_stats';

// Reserve a unique observation key and withdraw the previous quote BEFORE
// fetching NAV. ON CONFLICT serializes reservations even in the same ms.
// Keep millisecond precision so pg's Date round-trip preserves exact equality.
const beginNavRun = async (adapter) => {
  const conn = await connect();
  return conn.one(
    `INSERT INTO adapter_stats (adapter, last_run_at, last_duration_ms, last_status)
     VALUES ($1, date_trunc('milliseconds', clock_timestamp()), 0, 'running')
     ON CONFLICT (adapter) DO UPDATE SET
       last_run_at = GREATEST(EXCLUDED.last_run_at,
         date_trunc('milliseconds', adapter_stats.last_run_at) + INTERVAL '1 millisecond'),
       last_duration_ms = 0, last_status = 'running', last_error = NULL
     RETURNING adapter, last_run_at AS "observedAt"`,
    [adapter]
  );
};

// A superseded worker must neither publish its own quote nor clear a newer one.
const finishNavRun = async (conn, run, status, error = null) => {
  const result = await conn.result(
    `UPDATE adapter_stats
     SET last_status = $3, last_error = $4,
         last_duration_ms = GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - last_run_at)) * 1000)::integer
     WHERE adapter = $1 AND last_run_at = $2 AND last_status = 'running'`,
    [run.adapter, run.observedAt, status, error]
  );
  return result.rowCount === 1;
};

const upsertAdapterStats = async (payload) => {
  const conn = await connect();

  const columns = [
    'adapter',
    'last_run_at',
    'last_duration_ms',
    'last_status',
    { name: 'last_error', def: null },
  ];
  const cs = new pgp.helpers.ColumnSet(columns, { table: tableName });
  const query =
    pgp.helpers.insert(payload, cs) +
    ' ON CONFLICT(adapter) DO UPDATE SET ' +
    cs.assignColumns({ from: 'EXCLUDED', skip: 'adapter' });

  return conn.result(query);
};

module.exports = {
  beginNavRun,
  finishNavRun,
  upsertAdapterStats,
};
