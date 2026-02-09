const fs = require("fs");
const path = require("path");
const readline = require("readline");
const express = require("express");
const sql = require("mssql");
require("dotenv").config();

const app = express();
app.use(express.json());

const STATUS = {
  running: false,
  startedAt: null,
  finishedAt: null,
  processed: 0,
  inserted: 0,
  invalid: 0,
  lastError: null,
  bytesRead: 0,
  fileSize: 0
};

const CONFIG = {
  port: parseInt(process.env.PORT || "3000", 10),
  inputFile: process.env.INPUT_FILE || path.resolve(__dirname, "..", "..", "data-generator", "challenge", "input", "CLIENTES_IN_0425.dat"),
  batchSize: parseInt(process.env.BATCH_SIZE || "1000", 10),
  startOnBoot: (process.env.START_ON_BOOT || "true").toLowerCase() === "true",
  autoInit: (process.env.AUTO_INIT || "true").toLowerCase() === "true",
  db: {
    user: process.env.DB_USER || "sa",
    password: process.env.DB_PASSWORD || "YourStrong!Passw0rd",
    server: process.env.DB_HOST || "localhost",
    port: parseInt(process.env.DB_PORT || "1433", 10),
    database: process.env.DB_NAME || "challenge",
    options: {
      encrypt: (process.env.DB_ENCRYPT || "false").toLowerCase() === "true",
      trustServerCertificate: (process.env.DB_TRUST_CERT || "true").toLowerCase() === "true"
    },
    pool: {
      max: parseInt(process.env.DB_POOL_MAX || "5", 10),
      min: 0,
      idleTimeoutMillis: 30000
    }
  }
};

let pool;
let activeStream = null;

function now() {
  return new Date().toISOString();
}

function parseBoolean(value) {
  if (value === undefined || value === null || value === "") return null;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

function parseDate(value) {
  if (!value) return null;
  const parts = value.split("/");
  if (parts.length !== 3) return null;
  const [mm, dd, yyyy] = parts.map((p) => parseInt(p, 10));
  if (!mm || !dd || !yyyy) return null;
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yyyy < 1900 || yyyy > 2100) return null;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (Number.isNaN(dt.getTime())) return null;
  return dt;
}

function createTableType() {
  const table = new sql.Table("Clientes");
  table.create = false;
  table.columns.add("NombreCompleto", sql.NVarChar(100), { nullable: false });
  table.columns.add("DNI", sql.BigInt, { nullable: false });
  table.columns.add("Estado", sql.VarChar(10), { nullable: false });
  table.columns.add("FechaIngreso", sql.Date, { nullable: false });
  table.columns.add("EsPEP", sql.Bit, { nullable: false });
  table.columns.add("EsSujetoObligado", sql.Bit, { nullable: true });
  table.columns.add("FechaCreacion", sql.DateTime, { nullable: false });
  return table;
}

function parseLine(line) {
  const parts = line.split("|");
  if (parts.length !== 7) return { valid: false };
  const [nombre, apellido, dniRaw, estado, fechaIngresoRaw, esPepRaw, esSujetoRaw] = parts.map((p) => p.trim());
  const dni = Number(dniRaw);
  const fechaIngreso = parseDate(fechaIngresoRaw);
  const esPep = parseBoolean(esPepRaw);
  const esSujeto = parseBoolean(esSujetoRaw);
  if (!nombre || !apellido || !dni || !estado || !fechaIngreso || esPep === null) {
    return { valid: false };
  }
  return {
    valid: true,
    row: {
      NombreCompleto: `${nombre} ${apellido}`.slice(0, 100),
      DNI: dni,
      Estado: estado.slice(0, 10),
      FechaIngreso: fechaIngreso,
      EsPEP: esPep,
      EsSujetoObligado: esSujeto,
      FechaCreacion: new Date()
    }
  };
}

async function flushBatch(table) {
  if (table.rows.length === 0) return 0;
  const request = new sql.Request(pool);
  await request.bulk(table);
  const inserted = table.rows.length;
  table.rows.length = 0;
  return inserted;
}

async function ensureDatabaseAndTable() {
  const masterConfig = { ...CONFIG.db, database: "master" };
  const masterPool = await new sql.ConnectionPool(masterConfig).connect();
  try {
    await masterPool.request().query(`
      IF DB_ID('${CONFIG.db.database}') IS NULL
      BEGIN
        CREATE DATABASE ${CONFIG.db.database};
      END
    `);
  } finally {
    await masterPool.close();
  }

  const targetPool = await new sql.ConnectionPool(CONFIG.db).connect();
  try {
    await targetPool.request().query(`
      IF OBJECT_ID('dbo.Clientes', 'U') IS NULL
      BEGIN
        CREATE TABLE dbo.Clientes (
          Id INT IDENTITY(1,1) PRIMARY KEY,
          NombreCompleto NVARCHAR(100) NOT NULL,
          DNI BIGINT NOT NULL,
          Estado VARCHAR(10) NOT NULL,
          FechaIngreso DATE NOT NULL,
          EsPEP BIT NOT NULL,
          EsSujetoObligado BIT NULL,
          FechaCreacion DATETIME NOT NULL DEFAULT (GETDATE())
        );
      END

      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Clientes_DNI' AND object_id = OBJECT_ID('dbo.Clientes'))
      BEGIN
        CREATE INDEX IX_Clientes_DNI ON dbo.Clientes (DNI);
      END
    `);
  } finally {
    await targetPool.close();
  }
}

async function ingestFile() {
  if (STATUS.running) return;
  STATUS.running = true;
  STATUS.startedAt = now();
  STATUS.finishedAt = null;
  STATUS.lastError = null;
  STATUS.processed = 0;
  STATUS.inserted = 0;
  STATUS.invalid = 0;
  STATUS.bytesRead = 0;

  const resolvedPath = path.resolve(CONFIG.inputFile);
  if (!fs.existsSync(resolvedPath)) {
    STATUS.running = false;
    STATUS.lastError = `File not found: ${resolvedPath}`;
    return;
  }

  const stats = fs.statSync(resolvedPath);
  STATUS.fileSize = stats.size;

  const fileStream = fs.createReadStream(resolvedPath, { encoding: "utf8" });
  activeStream = fileStream;

  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  const table = createTableType();
  let lineNumber = 0;

  try {
    for await (const line of rl) {
      lineNumber += 1;
      STATUS.processed += 1;
      STATUS.bytesRead = fileStream.bytesRead;

      if (!line) {
        STATUS.invalid += 1;
        continue;
      }

      const parsed = parseLine(line);
      if (!parsed.valid) {
        STATUS.invalid += 1;
        continue;
      }

      table.rows.add(
        parsed.row.NombreCompleto,
        parsed.row.DNI,
        parsed.row.Estado,
        parsed.row.FechaIngreso,
        parsed.row.EsPEP,
        parsed.row.EsSujetoObligado,
        parsed.row.FechaCreacion
      );

      if (table.rows.length >= CONFIG.batchSize) {
        const inserted = await flushBatch(table);
        STATUS.inserted += inserted;
      }

    }

    const inserted = await flushBatch(table);
    STATUS.inserted += inserted;
  } catch (error) {
    STATUS.lastError = `Line ${lineNumber}: ${error.message}`;
    STATUS.lastError = `Line ${lineNumber}: ${error.message}`;
  } finally {
    STATUS.finishedAt = now();
    STATUS.running = false;
    activeStream = null;
  }
}

app.get("/health", (_req, res) => {
  const mem = process.memoryUsage();
  res.json({
    status: "ok",
    running: STATUS.running,
    startedAt: STATUS.startedAt,
    finishedAt: STATUS.finishedAt,
    processed: STATUS.processed,
    inserted: STATUS.inserted,
    invalid: STATUS.invalid,
    lastError: STATUS.lastError,
    progress: STATUS.fileSize ? Number((STATUS.bytesRead / STATUS.fileSize).toFixed(4)) : 0,
    memory: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal
    }
  });
});

app.post("/ingest", async (_req, res) => {
  if (STATUS.running) {
    return res.status(409).json({ status: "busy" });
  }
  ingestFile().catch((err) => {
    STATUS.lastError = err.message;
  });
  return res.status(202).json({ status: "started" });
});

app.post("/stop", (_req, res) => {
  if (activeStream) {
    activeStream.destroy();
    activeStream = null;
    STATUS.running = false;
    STATUS.finishedAt = now();
    return res.json({ status: "stopped" });
  }
  return res.json({ status: "idle" });
});

async function start() {
  if (CONFIG.autoInit) {
    await ensureDatabaseAndTable();
  }
  pool = await new sql.ConnectionPool(CONFIG.db).connect();
  app.listen(CONFIG.port, () => {
    STATUS.startedAt = STATUS.startedAt || now();
  });

  if (CONFIG.startOnBoot) {
    ingestFile().catch((err) => {
      STATUS.lastError = err.message;
    });
  }
}

start().catch((err) => {
  STATUS.lastError = err.message;
  process.exit(1);
});
