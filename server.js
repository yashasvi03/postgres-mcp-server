const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { Client, Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3003;

// Middleware
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/analytics_db',
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Connection test
pool.on('connect', () => {
  console.log('✅ Connected to PostgreSQL analytics_db');
});

pool.on('error', (err) => {
  console.error('❌ PostgreSQL connection error:', err);
});

// Health check endpoint
app.get('/health', async (req, res) => {
  try {
    const client = await pool.connect();
    const result = await client.query('SELECT NOW() as timestamp, current_database() as database');
    client.release();
    
    res.json({
      status: 'healthy',
      database: result.rows[0].database,
      timestamp: result.rows[0].timestamp,
      uptime: process.uptime()
    });
  } catch (error) {
    res.status(500).json({
      status: 'unhealthy',
      error: error.message
    });
  }
});

// Get database schema information
app.get('/api/schema', async (req, res) => {
  try {
    const client = await pool.connect();
    
    // Get all tables with row counts
    const tablesQuery = `
      SELECT 
        schemaname,
        tablename,
        tableowner
      FROM pg_tables 
      WHERE schemaname = 'public' 
      ORDER BY tablename
    `;
    
    const tablesResult = await client.query(tablesQuery);
    
    // Get row counts for each table
    const tablesWithCounts = await Promise.all(
      tablesResult.rows.map(async (table) => {
        try {
          const countResult = await client.query(`SELECT COUNT(*) as count FROM "${table.tablename}"`);
          return {
            ...table,
            row_count: parseInt(countResult.rows[0].count)
          };
        } catch (error) {
          return {
            ...table,
            row_count: 'error',
            error: error.message
          };
        }
      })
    );
    
    client.release();
    
    res.json({
      database: 'analytics_db',
      total_tables: tablesWithCounts.length,
      tables: tablesWithCounts
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get table structure
app.get('/api/tables/:tableName/structure', async (req, res) => {
  try {
    const { tableName } = req.params;
    const client = await pool.connect();
    
    const structureQuery = `
      SELECT 
        column_name,
        data_type,
        is_nullable,
        column_default,
        character_maximum_length,
        numeric_precision,
        numeric_scale
      FROM information_schema.columns 
      WHERE table_schema = 'public' 
        AND table_name = $1
      ORDER BY ordinal_position
    `;
    
    const result = await client.query(structureQuery, [tableName]);
    client.release();
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: `Table '${tableName}' not found` });
    }
    
    res.json({
      table: tableName,
      columns: result.rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Execute raw SQL query
app.post('/api/query', async (req, res) => {
  try {
    const { sql, params = [] } = req.body;
    
    if (!sql) {
      return res.status(400).json({ error: 'SQL query is required' });
    }
    
    // Basic safety check - only allow SELECT statements for now
    const trimmedSQL = sql.trim().toLowerCase();
    if (!trimmedSQL.startsWith('select') && !trimmedSQL.startsWith('with')) {
      return res.status(403).json({ 
        error: 'Only SELECT and WITH queries are allowed' 
      });
    }
    
    const client = await pool.connect();
    const startTime = Date.now();
    
    const result = await client.query(sql, params);
    
    const executionTime = Date.now() - startTime;
    client.release();
    
    res.json({
      rows: result.rows,
      rowCount: result.rowCount,
      executionTime: `${executionTime}ms`,
      fields: result.fields?.map(field => ({
        name: field.name,
        dataTypeID: field.dataTypeID
      }))
    });
  } catch (error) {
    res.status(500).json({ 
      error: error.message,
      hint: error.hint || null,
      position: error.position || null
    });
  }
});

// Get table data with pagination
app.get('/api/tables/:tableName/data', async (req, res) => {
  try {
    const { tableName } = req.params;
    const { 
      limit = 10, 
      offset = 0, 
      orderBy = '', 
      orderDirection = 'ASC' 
    } = req.query;
    
    const client = await pool.connect();
    
    // Build query
    let query = `SELECT * FROM "${tableName}"`;
    const params = [];
    
    if (orderBy) {
      query += ` ORDER BY "${orderBy}" ${orderDirection.toUpperCase()}`;
    }
    
    query += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), parseInt(offset));
    
    const result = await client.query(query, params);
    
    // Get total count
    const countResult = await client.query(`SELECT COUNT(*) as total FROM "${tableName}"`);
    const totalRows = parseInt(countResult.rows[0].total);
    
    client.release();
    
    res.json({
      table: tableName,
      data: result.rows,
      pagination: {
        limit: parseInt(limit),
        offset: parseInt(offset),
        totalRows: totalRows,
        hasMore: (parseInt(offset) + result.rows.length) < totalRows
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Analytics endpoints specific to pharmaceutical manufacturing
app.get('/api/analytics/jobs/summary', async (req, res) => {
  try {
    const client = await pool.connect();
    
    const query = `
      SELECT 
        COUNT(*) as total_jobs,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed_jobs,
        COUNT(CASE WHEN status = 'in_progress' THEN 1 END) as in_progress_jobs,
        COUNT(CASE WHEN status = 'failed' THEN 1 END) as failed_jobs,
        COUNT(CASE WHEN created_at >= NOW() - INTERVAL '24 hours' THEN 1 END) as jobs_last_24h
      FROM jobs
    `;
    
    const result = await client.query(query);
    client.release();
    
    res.json({
      summary: result.rows[0],
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/exceptions/recent', async (req, res) => {
  try {
    const { hours = 24 } = req.query;
    const client = await pool.connect();
    
    const query = `
      SELECT 
        id,
        title,
        description,
        severity,
        status,
        created_at,
        updated_at
      FROM exceptions 
      WHERE created_at >= NOW() - INTERVAL '${parseInt(hours)} hours'
      ORDER BY created_at DESC
      LIMIT 50
    `;
    
    const result = await client.query(query);
    client.release();
    
    res.json({
      exceptions: result.rows,
      timeframe: `${hours} hours`,
      count: result.rows.length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Server error:', error);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? error.message : 'Something went wrong'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: 'Endpoint not found',
    availableEndpoints: [
      'GET /health',
      'GET /api/schema',
      'GET /api/tables/:tableName/structure',
      'POST /api/query',
      'GET /api/tables/:tableName/data',
      'GET /api/analytics/jobs/summary',
      'GET /api/analytics/exceptions/recent'
    ]
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 PostgreSQL MCP Wrapper running on port ${PORT}`);
  console.log(`📊 Database: analytics_db`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
  console.log(`📋 API docs: http://localhost:${PORT}/api/schema`);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n🛑 Shutting down gracefully...');
  await pool.end();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n🛑 Shutting down gracefully...');
  await pool.end();
  process.exit(0);
});