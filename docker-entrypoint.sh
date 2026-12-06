#!/bin/sh
# Apply any new database migrations, then start the API. Set RUN_MIGRATIONS=false to skip
# (for example when a second API server shares the database and the first already migrates).
set -e
if [ "${RUN_MIGRATIONS:-true}" != "false" ]; then
  echo "Applying database migrations..."
  node dist/db/migrate.js
fi
exec node dist/server.js
