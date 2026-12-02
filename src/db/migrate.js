const fs = require('fs');
const path = require('path');
const { pool } = require('./index');

async function runMigrations() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(sql);
  console.log('Database schema verified/applied successfully.');
}

module.exports = { runMigrations };
