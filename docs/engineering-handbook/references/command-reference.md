# Command Reference

## Local Development
```bash
# Backend API & Socket.IO on :3000
cd backend && npm install && npm start

# Backend with nodemon auto-reload
cd backend && npm run dev

# Frontend SPA on :3001
cd frontend && npm install && PORT=3001 npm start

# Local E2E Harness (no MongoDB or Google OAuth needed)
cd frontend && npm run build
cd ../backend && node test/e2e-server.js
```

## Testing & Build Validation
```bash
# Backend unit tests (in-memory fakeModels)
cd backend && npm test

# Single backend test file
cd backend && node --test test/converters.test.js

# Backend real MongoDB + Redis integration tests
cd backend && MONGOD_BIN=/path/to/mongod npm run test:integration

# Frontend unit tests
cd frontend && CI=true npx react-scripts test --watchAll=false

# Frontend production build (ESLint warnings fail in CI mode)
cd frontend && CI=true npm run build
```

## Database Migration
```bash
cd backend
node scripts/migrate-version-index.js
node scripts/migrate-version-index.js --apply
node scripts/migrate-version-index.js --apply --renumber
node scripts/migrate-version-index.js --rollback
```

## Docker Compose & High Availability
```bash
# Standard stack (:8080 web, :8081 api)
docker compose up -d --build --wait

# HA stack (3-member Mongo rs0 + 3 Redis + 3 Sentinels)
openssl rand -base64 756 > deploy/ha/mongo-keyfile && chmod 400 deploy/ha/mongo-keyfile
docker compose -f docker-compose.yml -f docker-compose.ha.yml up -d

# Graceful rolling stop
docker compose stop backend1
```

## Load & Chaos Benchmarks (`backend/load/`)
```bash
cd backend
node load/loadtest.js --users 10 --docs 2 --rate 2 --duration 60 --rest 4 --out /tmp/load.json
node load/failures.js --only 1,3 --users 12 --docs 4 --rate 2 --out /tmp/failures.json
```
