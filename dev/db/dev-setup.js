// Creates a throwaway <id>_dev database and imports ../../backend/db/schema.sql
// into it, for local development with zero mff-core checkout present. Reuses
// the exact spawnSync pattern from mff-core's App_backend/install/setup-database.js
// (real argv arrays, not shell string interpolation - avoids the backtick/shell-
// injection class of bug that pattern was specifically written to avoid).
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env.dev') });
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const manifest = require('../../module.manifest.json');

const dbName = process.env.DB_NAME || `${manifest.id}_dev`;
const dbHost = process.env.DB_HOST || '127.0.0.1';
const dbUser = process.env.DB_USER || 'root';
const dbPassword = process.env.DB_PASSWORD || '';

if (dbName.includes('`')) {
  console.error('Error: DB_NAME cannot contain a backtick (`) character.');
  process.exit(1);
}

console.log('=========================================');
console.log(`Dev database setup for module '${manifest.id}'`);
console.log(`Database: ${dbName}  Host: ${dbHost}  User: ${dbUser}`);
console.log('=========================================\n');

try {
  const sql = `CREATE DATABASE IF NOT EXISTS \`${dbName}\`;`;
  let result = spawnSync('mysql', ['-h', dbHost, '-u', dbUser, `-p${dbPassword}`, '-e', sql], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Failed to create database');

  console.log('\nImporting schema...');
  const schemaPath = path.join(__dirname, '..', '..', 'backend', 'db', 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  result = spawnSync(
    'mysql',
    ['-h', dbHost, '-u', dbUser, `-p${dbPassword}`, dbName],
    { input: schemaSql, stdio: ['pipe', 'inherit', 'inherit'] }
  );
  if (result.status !== 0) throw new Error('Failed to import schema');

  console.log('\nDev database ready.');
} catch (err) {
  console.error('Error:', err.message);
  process.exit(1);
}
